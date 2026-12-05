// A scripted Anthropic Messages API for the tests and the ?mock=1 session: it
// answers at the fetch level with the same server-sent events the real API
// streams, so the vendored SDK parses them exactly as it parses Anthropic's.
// No test spends money.
//
// Each turn is a message as the API would finish it: { content: [blocks],
// stop_reason, usage?, model? }, where a block is { type: "text", text,
// citations? }, { type: "thinking", thinking }, { type: "tool_use", id, name,
// input }, { type: "server_tool_use", id, name, input },
// { type: "web_search_tool_result" | "web_fetch_tool_result", tool_use_id, content }, or
// { type: "fallback", from: { model }, to: { model } }.
// A turn can also be a function of the request body, or an error:
// { error: { status, type, message, headers? } }.

const encoder = new TextEncoder();

function event(name, data) {
  return `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
}

// The SSE text for one finished message, cut into the events the API sends.
export function sseFor(message, { id = "msg_fake", model = "claude-opus-5-5" } = {}) {
  const usage = { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...(message.usage || {}) };
  const parts = [
    event("message_start", {
      message: {
        id,
        type: "message",
        role: "assistant",
        model: message.model || model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...usage, output_tokens: 1 },
      },
    }),
  ];
  message.content.forEach((block, index) => {
    if (block.type === "text") {
      parts.push(event("content_block_start", { index, content_block: { type: "text", text: "" } }));
      // Two deltas, so a test sees text arrive in pieces.
      const half = Math.ceil(block.text.length / 2);
      for (const piece of [block.text.slice(0, half), block.text.slice(half)]) {
        if (piece) parts.push(event("content_block_delta", { index, delta: { type: "text_delta", text: piece } }));
      }
      for (const citation of block.citations || []) parts.push(event("content_block_delta", { index, delta: { type: "citations_delta", citation } }));
    } else if (block.type === "thinking") {
      parts.push(event("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } }));
      parts.push(event("content_block_delta", { index, delta: { type: "thinking_delta", thinking: block.thinking } }));
      parts.push(event("content_block_delta", { index, delta: { type: "signature_delta", signature: "sig_fake" } }));
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      parts.push(event("content_block_start", { index, content_block: { type: block.type, id: block.id, name: block.name, input: {} } }));
      parts.push(event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }));
    } else if (block.type === "web_search_tool_result" || block.type === "web_fetch_tool_result") {
      // Search and fetch results arrive whole, as the block's start.
      parts.push(event("content_block_start", { index, content_block: { type: block.type, tool_use_id: block.tool_use_id, content: block.content } }));
    } else if (block.type === "fallback") {
      // A fallback block arrives whole, as an ordinary block start.
      parts.push(event("content_block_start", { index, content_block: { type: "fallback", from: block.from, to: block.to } }));
    } else {
      throw new Error(`fake-anthropic: unknown block type ${block.type}`);
    }
    parts.push(event("content_block_stop", { index }));
  });
  parts.push(
    event("message_delta", {
      delta: { stop_reason: message.stop_reason || "end_turn", stop_sequence: null, ...(message.delta || {}) },
      usage: {
        output_tokens: usage.output_tokens,
        ...(usage.server_tool_use ? { server_tool_use: usage.server_tool_use } : {}),
        ...(message.iterations ? { iterations: message.iterations } : {}),
      },
    }),
  );
  parts.push(event("message_stop", {}));
  return parts.join("");
}

// A fetch that answers POST …/v1/messages from `turns`, in order, and records
// each request's parsed body and headers in `requests`. Files are answered
// with made-up ids. `delayMs` spaces the events, so a test can press Stop
// mid-stream. Once the turns run out, `otherwise` (a function of the request
// body, if given) answers; script(turns) adds turns to the queue.
export function createFakeAnthropic({ turns = [], delayMs = 0, otherwise = null } = {}) {
  const queue = [...turns];
  const requests = [];
  let files = 0;
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers);
    if (method === "POST" && url.pathname.endsWith("/v1/files")) {
      files += 1;
      requests.push({ path: url.pathname, method, headers });
      return json(200, { id: `file_fake${files}`, type: "file", filename: "upload", mime_type: "application/octet-stream", size_bytes: 1 });
    }
    if (method === "DELETE" && /\/v1\/files\//.test(url.pathname)) {
      requests.push({ path: url.pathname, method, headers });
      return json(200, { id: url.pathname.split("/").pop(), type: "file_deleted" });
    }
    if (method !== "POST" || !url.pathname.endsWith("/v1/messages")) return json(404, { type: "error", error: { type: "not_found_error", message: "Not found" } });
    const body = JSON.parse(typeof init.body === "string" ? init.body : await new Response(init.body).text());
    requests.push({ path: url.pathname, method, headers, body });
    let turn = queue.length ? queue.shift() : otherwise;
    if (typeof turn === "function") turn = turn(body);
    if (!turn) return json(500, { type: "error", error: { type: "api_error", message: "fake-anthropic: no turn scripted" } });
    if (turn.error) {
      const { status, type, message, headers: extra = {} } = turn.error;
      return json(status, { type: "error", error: { type, message } }, extra);
    }
    const text = sseFor(turn, { model: body.model, id: `msg_fake${requests.length}` });
    const stream = new ReadableStream({
      async start(controller) {
        for (const chunk of text.split(/(?<=\n\n)/)) {
          if (init.signal?.aborted) break;
          if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream", "request-id": `req_fake${requests.length}` } });
  };
  return { fetch, requests, remaining: () => queue.length, script: (more) => queue.push(...more) };
}

function json(status, value, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json", ...headers } });
}
