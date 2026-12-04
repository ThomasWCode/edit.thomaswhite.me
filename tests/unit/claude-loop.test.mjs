import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeAnthropic } from "../../dev/fake-anthropic.js";
import { createClaudeClient } from "../../src/claude-client.js";
import { addUserTurn, replayContent, runRequest } from "../../src/claude-loop.js";
import { createToolRunner, PAGE_MANIFEST, TOOLS } from "../../src/claude-tools.js";
import { targets } from "../../src/config.js";
import { searchLines } from "../../src/search-lines.js";

const search = async (files, query) => searchLines(files, query);

// The real SDK, straight to the fake (the Worker's part is claude-client.test.mjs's).
const load = () => import("../../vendor/anthropic-sdk.js");
async function setup(turns, options = {}) {
  const anthropic = createFakeAnthropic({ turns, ...options });
  const client = await createClaudeClient({ workerUrl: "https://worker.test", fetch: anthropic.fetch, getAccessToken: async () => "ghu_1", load });
  return { anthropic, client };
}

function workspace(files) {
  const map = new Map(Object.entries(files));
  return {
    map,
    paths: () => [...map.keys()],
    readText: async (path) => map.get(path) ?? null,
    writeText: async (path, text) => void map.set(path, text),
    readImage: async () => null,
    runChecks: async () => [],
  };
}

const SITE = { "physics.html": "<p>then see which patterns survive.</p>\n", [PAGE_MANIFEST]: "export const pages = [];\n" };
const BASE = { model: "claude-opus-5-5", effort: "medium", system: "Edit the site.", tools: TOOLS };
const prompt = (text) => [{ role: "user", content: [{ type: "text", text }] }];
const tool = (id, input) => ({ type: "tool_use", id, name: "str_replace_based_edit_tool", input });

test("a request views, edits and finishes, with every result sent back and the cost added up", async () => {
  const { anthropic, client } = await setup([
    { content: [{ type: "thinking", thinking: "Look first." }, tool("toolu_1", { command: "view", path: "/physics.html" })], stop_reason: "tool_use" },
    { content: [tool("toolu_2", { command: "str_replace", path: "physics.html", old_str: "see", new_str: "watch" })], stop_reason: "tool_use", usage: { cache_read_input_tokens: 1000 } },
    { content: [{ type: "text", text: "Changed “see” to “watch”." }], stop_reason: "end_turn" },
  ]);
  const space = workspace(SITE);
  const events = [];
  const outcome = await runRequest({
    ...BASE,
    client,
    messages: prompt("Use watch, not see."),
    runTool: createToolRunner({ workspace: space, target: targets.preview, search }),
    onEvent: (event) => events.push(event),
  });
  assert.equal(outcome.stopped, "end_turn");
  assert.equal(outcome.toolTurns, 2);
  assert.equal(space.map.get("physics.html"), "<p>then watch which patterns survive.</p>\n");
  // Opus: 100 in at $4 and 20 out at $20 per million each turn; 1,000 read at $0.20 once.
  assert.ok(Math.abs(outcome.dollars - (3 * (100 * 4 + 20 * 20) + 1000 * 0.2) / 1e6) < 1e-12);

  // The second request carried the first turn back, thinking included, then its result.
  const second = anthropic.requests[1].body;
  assert.equal(second.model, "claude-opus-5-5");
  assert.deepEqual(second.thinking, { type: "adaptive", display: "summarized" });
  assert.deepEqual(second.messages.map((message) => message.role), ["user", "assistant", "user"]);
  assert.deepEqual(second.messages[1].content.map((block) => block.type), ["thinking", "tool_use"]);
  assert.equal(second.messages[1].content[0].signature, "sig_fake");
  assert.equal(second.messages[2].content[0].tool_use_id, "toolu_1");
  assert.match(second.messages[2].content[0].content, /see which patterns/);

  assert.deepEqual(events.filter((event) => event.type === "thinking").map((event) => event.text), ["Look first."]);
  assert.equal(events.filter((event) => event.type === "text").map((event) => event.text).join(""), "Changed “see” to “watch”.");
  assert.deepEqual(events.filter((event) => event.type === "tool").map((event) => event.effects.changed), [[], ["physics.html"]]);
  assert.deepEqual(outcome.messages.at(-1), { role: "assistant", content: [{ type: "text", text: "Changed “see” to “watch”." }] });
  // The history after each round of tools, ending with their results, for the
  // panel to keep while the request runs.
  const histories = events.filter((event) => event.type === "history").map((event) => event.messages);
  assert.deepEqual(histories.map((messages) => messages.length), [3, 5]);
  assert.deepEqual(histories[1], outcome.messages.slice(0, 5));
  assert.equal(histories[1].at(-1).content[0].tool_use_id, "toolu_2");
});

test("several tool calls in one turn get their results in one user message, in order", async () => {
  const { anthropic, client } = await setup([
    { content: [tool("toolu_a", { command: "view", path: "physics.html" }), tool("toolu_b", { command: "view", path: "nope.html" })], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" },
  ]);
  await runRequest({ ...BASE, client, messages: prompt("Look."), runTool: createToolRunner({ workspace: workspace(SITE), target: targets.preview, search }) });
  const results = anthropic.requests[1].body.messages[2].content;
  assert.deepEqual(results.map((block) => [block.tool_use_id, block.is_error ?? false]), [["toolu_a", false], ["toolu_b", true]]);
});

test("Stop during the tool calls answers the ones not run, so the history stays valid", async () => {
  const { anthropic, client } = await setup([
    { content: [tool("toolu_a", { command: "view", path: "physics.html" }), tool("toolu_b", { command: "view", path: "physics.html" })], stop_reason: "tool_use" },
  ]);
  const controller = new AbortController();
  const runTool = createToolRunner({ workspace: workspace(SITE), target: targets.preview, search });
  const outcome = await runRequest({
    ...BASE,
    client,
    messages: prompt("Look."),
    signal: controller.signal,
    runTool: async (block) => {
      const ran = await runTool(block);
      controller.abort();
      return ran;
    },
  });
  assert.equal(outcome.stopped, "stopped");
  assert.equal(anthropic.requests.length, 1);
  const results = outcome.messages.at(-1).content;
  assert.deepEqual(results.map((block) => block.tool_use_id), ["toolu_a", "toolu_b"]);
  assert.equal(results[1].is_error, true);
  assert.match(results[1].content, /stopped the request/);
});

test("Stop mid-stream ends the request and keeps nothing of the cut-off turn", async () => {
  const { client } = await setup([{ content: [{ type: "text", text: "A long answer that is still streaming." }], stop_reason: "end_turn" }], { delayMs: 20 });
  const controller = new AbortController();
  const given = prompt("Write a lot.");
  const running = runRequest({ ...BASE, client, messages: given, signal: controller.signal, runTool: async () => assert.fail("no tools") });
  setTimeout(() => controller.abort(), 30);
  const outcome = await running;
  assert.equal(outcome.stopped, "stopped");
  assert.deepEqual(outcome.messages, given);
});

test("the tool-turn limit stops a long run with a valid history, and Continue carries on", async () => {
  const turns = Array.from({ length: 3 }, (_, index) => ({ content: [tool(`toolu_${index}`, { command: "view", path: "physics.html" })], stop_reason: "tool_use" }));
  const { client } = await setup([...turns, { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" }]);
  const runTool = createToolRunner({ workspace: workspace(SITE), target: targets.preview, search });
  const first = await runRequest({ ...BASE, client, messages: prompt("Look."), runTool, maxToolTurns: 3 });
  assert.equal(first.stopped, "turn_limit");
  assert.equal(first.messages.at(-1).role, "user");
  const next = await runRequest({ ...BASE, client, messages: first.messages, runTool, maxToolTurns: 3 });
  assert.equal(next.stopped, "end_turn");
});

test("max_tokens keeps the text but not a tool call cut short", async () => {
  const { client } = await setup([
    { content: [{ type: "text", text: "Part of it" }, tool("toolu_cut", { command: "view", path: "physics.html" })], stop_reason: "max_tokens" },
  ]);
  const outcome = await runRequest({ ...BASE, client, messages: prompt("Write."), runTool: async () => assert.fail("not run") });
  assert.equal(outcome.stopped, "max_tokens");
  assert.deepEqual(outcome.messages.at(-1).content.map((block) => block.type), ["text"]);
});

test("a refusal or an API error leaves Tom's message last, and his next one joins it", async () => {
  const { client } = await setup([
    { content: [], stop_reason: "refusal" },
    { error: { status: 400, type: "invalid_request_error", message: "bad" } },
  ]);
  const given = prompt("First.");
  const refused = await runRequest({ ...BASE, client, messages: given, runTool: async () => assert.fail("no tools") });
  assert.equal(refused.stopped, "refusal");
  assert.deepEqual(refused.messages, given);
  const failed = await runRequest({ ...BASE, client, messages: given, runTool: async () => assert.fail("no tools") });
  assert.equal(failed.stopped, "error");
  assert.equal(failed.error.status, 400);
  const joined = addUserTurn(failed.messages, "Second.");
  assert.deepEqual(joined, [{ role: "user", content: [{ type: "text", text: "First." }, { type: "text", text: "Second." }] }]);
  assert.deepEqual(addUserTurn([...given, { role: "assistant", content: "Hi" }], "Next.").at(-1), { role: "user", content: [{ type: "text", text: "Next." }] });
});

test("after a fallback, thinking and tool calls from before it aren't sent back, and the model change is reported", async () => {
  const content = [
    { type: "thinking", thinking: "x", signature: "s" },
    { type: "text", text: "Partial." },
    { type: "tool_use", id: "toolu_x", name: "search_site", input: {} },
    { type: "mystery_block" },
    { type: "fallback", from: { model: "claude-fable-5-2" }, to: { model: "claude-opus-5" } },
    { type: "thinking", thinking: "y", signature: "t" },
    { type: "text", text: "Rest." },
  ];
  assert.deepEqual(replayContent(content).map((block) => block.type), ["text", "fallback", "thinking", "text"]);
  assert.deepEqual(replayContent(content.slice(0, 3)), content.slice(0, 3), "no fallback: everything goes back unchanged");

  const iterations = [
    { type: "message", model: null, input_tokens: 100, output_tokens: 5 },
    { type: "fallback_message", model: "claude-opus-5-5", input_tokens: 100, output_tokens: 20 },
  ];
  const { client } = await setup([
    { content: [{ type: "fallback", from: { model: "claude-fable-5-2" }, to: { model: "claude-opus-5-5" } }, { type: "text", text: "Answer." }], stop_reason: "end_turn", model: "claude-opus-5-5", iterations },
  ]);
  const events = [];
  const outcome = await runRequest({ ...BASE, model: "claude-fable-5-2", client, messages: prompt("Hi."), runTool: async () => assert.fail("no tools"), onEvent: (event) => events.push(event) });
  assert.deepEqual(events.filter((event) => event.type === "fallback"), [{ type: "fallback", from: "claude-fable-5-2", to: "claude-opus-5-5" }]);
  // Each attempt at its own model's price: Fable's declined one, then Opus's.
  assert.ok(Math.abs(outcome.dollars - ((100 * 8 + 5 * 40) + (100 * 4 + 20 * 20)) / 1e6) < 1e-12);
  assert.equal(outcome.unpriced, 0);
});

test("a tool call from before a fallback is neither run nor answered: only the ones sent back are", async () => {
  const { client } = await setup([
    {
      content: [
        tool("toolu_old", { command: "str_replace", path: "physics.html", old_str: "see", new_str: "spot" }),
        { type: "fallback", from: { model: "claude-fable-5-2" }, to: { model: "claude-opus-5-5" } },
        tool("toolu_new", { command: "view", path: "physics.html" }),
      ],
      stop_reason: "tool_use",
      model: "claude-opus-5-5",
    },
    { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn", model: "claude-opus-5-5" },
  ]);
  const space = workspace(SITE);
  const runTool = createToolRunner({ workspace: space, target: targets.preview, search });
  const outcome = await runRequest({ ...BASE, model: "claude-fable-5-2", client, messages: prompt("Hi."), runTool });
  assert.equal(outcome.stopped, "end_turn");
  assert.equal(space.map.get("physics.html"), SITE["physics.html"], "the dropped edit changed nothing");
  const [, assistant, results] = outcome.messages;
  assert.deepEqual(assistant.content.filter((block) => block.type === "tool_use").map((block) => block.id), ["toolu_new"]);
  assert.deepEqual(results.content.map((block) => block.tool_use_id), ["toolu_new"], "no orphaned result");
});
