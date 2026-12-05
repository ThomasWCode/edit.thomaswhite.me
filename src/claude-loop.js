// One Ask Claude request: from Tom's prompt, through Claude's tool calls, to
// the end of the turn. Pure apart from the SDK client and the tool runner it
// is given, so the tests drive it through the real SDK and a fake Anthropic.
//
// The history stays valid whatever happens: every tool call gets its result
// in one user message, a Stop gives the calls not yet run an error result,
// and a turn that failed or was refused is left out. Each response's cost
// (claude-params.js) is reported as it arrives, so the panel's total is
// always up to date; nothing stops because of cost (decision 7).

import { claudeParams, responseCost } from "./claude-params.js";

export const MAX_TOOL_TURNS = 40;
const STOPPED_RESULT = "Tom stopped the request before this ran.";
// Blocks the API may not accept back from before a fallback (see replayContent).
const PRE_FALLBACK_DROPPED = new Set(["thinking", "redacted_thinking", "tool_use"]);
const KNOWN_BLOCKS = new Set(["text", "thinking", "redacted_thinking", "tool_use", "fallback", "server_tool_use", "web_search_tool_result", "web_fetch_tool_result"]);
// The results of server tools (claude-tools.js's WEB_SEARCH and WEB_FETCH),
// each naming its server_tool_use block by tool_use_id.
const SERVER_RESULTS = new Set(["web_search_tool_result", "web_fetch_tool_result"]);
const isServerResult = (block) => SERVER_RESULTS.has(block.type);

// Adds Tom's next message. After a refusal or an error the conversation
// already ends with his last one, so the new one joins it.
export function addUserTurn(messages, content) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  const last = messages.at(-1);
  if (last?.role === "user") {
    const earlier = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
    return [...messages.slice(0, -1), { role: "user", content: [...earlier, ...blocks] }];
  }
  return [...messages, { role: "user", content: blocks }];
}

// The assistant content to send back. After a fallback mid-answer, the API
// takes back only text and server tools' calls with their results from before
// the last fallback block: thinking, tool calls and a server tool's call
// without its result made before it (and any block type this editor doesn't
// know) are left out, and the fallback block stays where it was.
export function replayContent(content) {
  const boundary = content.findLastIndex((block) => block.type === "fallback");
  const before = content.slice(0, Math.max(boundary, 0));
  const answered = new Set(before.filter(isServerResult).map((block) => block.tool_use_id));
  const paired = new Set(before.filter((block) => block.type === "server_tool_use" && answered.has(block.id)).map((block) => block.id));
  return content.filter((block, index) => {
    if (index >= boundary) return true;
    if (PRE_FALLBACK_DROPPED.has(block.type)) return false;
    if (block.type === "server_tool_use") return paired.has(block.id);
    if (isServerResult(block)) return paired.has(block.tool_use_id);
    return KNOWN_BLOCKS.has(block.type);
  });
}

// A server tool's call cut off before its result came can't be sent back.
function withoutUnanswered(content) {
  const answered = new Set(content.filter(isServerResult).map((block) => block.tool_use_id));
  return content.filter((block) => block.type !== "server_tool_use" || answered.has(block.id));
}

function isAbort(error, signal) {
  return signal?.aborted || error?.name === "APIUserAbortError" || error?.name === "AbortError";
}

// Runs until Claude ends its turn, or stops. Returns { messages, stopped,
// dollars, unpriced, toolTurns, error? }, where stopped is "end_turn",
// "max_tokens", "refusal", "turn_limit", "stopped" or "error".
// onEvent receives:
//   { type: "text" | "thinking", text }   streamed deltas
//   { type: "message", message, dollars, unpriced }   each complete response
//   { type: "fallback", from, to }        another model took over
//   { type: "tool", block, result, effects }   each tool call and its result
//   { type: "search", block, result }     each web search (its server_tool_use
//                                         block, or null) and its results, as
//                                         they arrive
//   { type: "fetch", block, result }      each web fetch, the same way
//   { type: "history", messages }         the history after each round of tools,
//                                         which have already changed the files
export async function runRequest({
  client,
  model,
  effort,
  system,
  tools,
  messages: given,
  runTool,
  signal,
  onEvent = () => {},
  maxToolTurns = MAX_TOOL_TURNS,
}) {
  const messages = [...given];
  let dollars = 0;
  let unpriced = 0;
  let toolTurns = 0;
  const done = (stopped, extra = {}) => ({ messages, stopped, dollars, unpriced, toolTurns, ...extra });
  // Web searches and fetches asked for, by id: one asked beside a tool call
  // runs, and answers, in the next response.
  const serverCalls = new Map();

  for (;;) {
    let message;
    try {
      const stream = client.beta.messages.stream(claudeParams({ model, effort, system, tools, messages }), { signal });
      stream.on("streamEvent", (event) => {
        if (event.type !== "content_block_delta") return;
        if (event.delta.type === "text_delta") onEvent({ type: "text", text: event.delta.text });
        else if (event.delta.type === "thinking_delta") onEvent({ type: "thinking", text: event.delta.thinking });
      });
      stream.on("contentBlock", (block) => {
        if (block.type === "server_tool_use") serverCalls.set(block.id, block);
        else if (block.type === "web_search_tool_result") onEvent({ type: "search", block: serverCalls.get(block.tool_use_id) ?? null, result: block });
        else if (block.type === "web_fetch_tool_result") onEvent({ type: "fetch", block: serverCalls.get(block.tool_use_id) ?? null, result: block });
      });
      message = await stream.finalMessage();
    } catch (error) {
      if (isAbort(error, signal)) return done("stopped");
      return done("error", { error });
    }

    const cost = responseCost(message.usage, model);
    dollars += cost.dollars;
    unpriced += cost.unpriced;
    onEvent({ type: "message", message, ...cost });
    for (const block of message.content) {
      if (block.type === "fallback") onEvent({ type: "fallback", from: block.from?.model ?? model, to: block.to?.model ?? message.model });
    }

    switch (message.stop_reason) {
      case "tool_use": {
        // Only the calls sent back are run: one from before a fallback is
        // dropped from the history, so it must not change anything either.
        const content = replayContent(message.content);
        messages.push({ role: "assistant", content });
        const calls = content.filter((block) => block.type === "tool_use");
        if (!calls.length) return done("end_turn");
        const results = [];
        for (const block of calls) {
          if (signal?.aborted) {
            results.push({ type: "tool_result", tool_use_id: block.id, content: STOPPED_RESULT, is_error: true });
            continue;
          }
          const { result, effects } = await runTool(block);
          results.push(result);
          onEvent({ type: "tool", block, result, effects });
        }
        messages.push({ role: "user", content: results });
        onEvent({ type: "history", messages: [...messages] });
        toolTurns += 1;
        if (signal?.aborted) return done("stopped");
        if (toolTurns >= maxToolTurns) return done("turn_limit");
        break;
      }
      case "pause_turn":
        // The API paused a long turn: send it back as it is to carry on.
        messages.push({ role: "assistant", content: replayContent(message.content) });
        break;
      case "max_tokens": {
        // A tool call cut short can't be answered, so it is left out, as is a
        // search or fetch cut off before its results; with no text left, nothing of
        // the turn is kept, and Continue asks again.
        const kept = withoutUnanswered(replayContent(message.content)).filter((block) => block.type !== "tool_use");
        if (kept.some((block) => block.type === "text")) messages.push({ role: "assistant", content: kept });
        return done("max_tokens");
      }
      case "refusal":
        return done("refusal", { message });
      default:
        messages.push({ role: "assistant", content: replayContent(message.content) });
        return done("end_turn");
    }
  }
}
