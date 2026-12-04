import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeAnthropic } from "../../dev/fake-anthropic.js";
import { CLAUDE_HEADERS, createClaudeClient, isSignedOut } from "../../src/claude-client.js";
import { createHandler } from "../../worker/index.mjs";

const WORKER = "https://site-editor-auth.thomaswhite.workers.dev";
const EDITOR = "https://edit.thomaswhite.me";
const ENV = {
  GITHUB_CLIENT_ID: "Iv23lixP9BDtnDivY3vr",
  GITHUB_CLIENT_SECRET: "test-secret",
  ALLOWED_USER_IDS: "172206513",
  ALLOWED_LOGINS: "ThomasWCode",
  EDITOR_ORIGINS: EDITOR,
  CLAUDE_HOMEPAGE_API_KEY: "sk-ant-test",
};

// The real SDK, through the client's fetch, into the real Worker, whose own
// fetch answers GitHub's identity check and passes Anthropic's requests to the
// fake. `browser` records what crossed from the page to the Worker.
function wire(turns) {
  const anthropic = createFakeAnthropic({ turns });
  const tokensChecked = [];
  const handle = createHandler({
    fetch: async (input, init = {}) => {
      const url = String(input);
      if (url === "https://api.github.com/user") {
        tokensChecked.push(new Headers(init.headers).get("Authorization"));
        return new Response(JSON.stringify({ id: 172206513, login: "ThomasWCode" }), { status: 200 });
      }
      return anthropic.fetch(input, init);
    },
    randomBytes: (length) => new Uint8Array(length),
    now: () => Date.now(),
  });
  const browser = [];
  const fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    browser.push({ url: String(input), method: init.method, headers });
    return handle(await asBrowser(input, init), ENV);
  };
  return { anthropic, browser, tokensChecked, fetch, handle };
}

const load = () => import("../../vendor/anthropic-sdk.js");

// The request as a browser sends it: with its Origin, and with the body's
// length (Node's Request leaves Content-Length out; a browser never does for
// a string or a form).
async function asBrowser(input, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("Origin", EDITOR);
  if (init.body === undefined || init.body === null) return new Request(String(input), { ...init, headers });
  const draft = new Request(String(input), { ...init, headers, duplex: "half" });
  const bytes = new Uint8Array(await draft.arrayBuffer());
  const sent = new Headers(draft.headers);
  sent.set("Content-Length", String(bytes.length));
  return new Request(String(input), { method: init.method, headers: sent, body: bytes, signal: init.signal });
}

test("a streamed message goes from the SDK through the Worker and back, with only the allowed headers", async () => {
  const { anthropic, browser, tokensChecked, fetch, handle } = wire([
    { content: [{ type: "thinking", thinking: "Look at the page." }, { type: "text", text: "Here is the change." }], stop_reason: "end_turn" },
    { content: [{ type: "text", text: "Again." }], stop_reason: "end_turn" },
  ]);
  let token = 0;
  const client = await createClaudeClient({ workerUrl: WORKER, fetch, getAccessToken: async () => `ghu_${++token}`, load });
  const texts = [];
  const stream = client.beta.messages.stream({
    model: "claude-opus-5-5",
    max_tokens: 1000,
    messages: [{ role: "user", content: "Change the heading" }],
    betas: ["server-side-fallback-2026-07-01"],
  });
  stream.on("text", (text) => texts.push(text));
  const message = await stream.finalMessage();
  assert.equal(message.stop_reason, "end_turn");
  assert.deepEqual(message.content.map((block) => block.type), ["thinking", "text"]);
  assert.equal(message.content[1].text, "Here is the change.");
  assert.deepEqual(texts, ["Here is th", "e change."]);

  const preflight = await handle(new Request(`${WORKER}/claude/v1/messages`, { method: "OPTIONS", headers: { Origin: EDITOR } }), ENV);
  const allowed = preflight.headers.get("Access-Control-Allow-Headers").toLowerCase().split(/,\s*/);
  for (const name of browser[0].headers.keys()) assert.ok(allowed.includes(name), `${name} would fail the browser's preflight`);
  assert.equal(browser[0].headers.get("authorization"), null, "the placeholder key never leaves the page");
  assert.ok([...browser[0].headers.keys()].every((name) => [...CLAUDE_HEADERS, "x-github-token"].includes(name)));

  const sent = anthropic.requests[0];
  assert.equal(sent.headers.get("x-api-key"), "sk-ant-test");
  assert.equal(sent.headers.get("anthropic-beta"), "server-side-fallback-2026-07-01");
  assert.equal(sent.body.model, "claude-opus-5-5");

  await client.messages.create({ model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }], stream: true });
  assert.deepEqual(tokensChecked, ["Bearer ghu_1", "Bearer ghu_2"], "the GitHub token is read again for each request");
});

test("the Worker's refusals and Anthropic's errors reach the SDK as its typed errors", async () => {
  const { fetch } = wire([{ error: { status: 429, type: "rate_limit_error", message: "Slow down", headers: { "retry-after": "1" } } }]);
  const client = await createClaudeClient({ workerUrl: WORKER, fetch, getAccessToken: async () => "ghu_1", load });
  const { Anthropic } = await load();
  await assert.rejects(
    client.withOptions({ maxRetries: 0 }).messages.create({ model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
    (error) => error instanceof Anthropic.RateLimitError && /Slow down/.test(error.message),
  );

  const stranger = createHandler({
    fetch: async () => new Response(JSON.stringify({ id: 1, login: "someone" }), { status: 200 }),
    randomBytes: (length) => new Uint8Array(length),
    now: () => Date.now(),
  });
  const refused = await createClaudeClient({
    workerUrl: WORKER,
    fetch: async (input, init) => stranger(await asBrowser(input, init), ENV),
    getAccessToken: async () => "ghu_other",
    load,
  });
  await assert.rejects(
    refused.withOptions({ maxRetries: 0 }).messages.create({ model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
    (error) => error instanceof Anthropic.PermissionDeniedError && /owner/.test(error.message),
  );
});

test("a token GitHub rejects is refreshed once and the request sent again; a sign-in that ended is one AuthenticationError", async () => {
  const anthropic = createFakeAnthropic({ turns: [{ content: [{ type: "text", text: "Hi." }], stop_reason: "end_turn" }] });
  const checked = [];
  const handle = createHandler({
    fetch: async (input, init = {}) => {
      if (String(input) === "https://api.github.com/user") {
        const token = new Headers(init.headers).get("Authorization");
        checked.push(token);
        const ok = token === "Bearer ghu_fresh";
        return new Response(JSON.stringify(ok ? { id: 172206513, login: "ThomasWCode" } : { message: "Bad credentials" }), { status: ok ? 200 : 401 });
      }
      return anthropic.fetch(input, init);
    },
    randomBytes: (length) => new Uint8Array(length),
    now: () => Date.now(),
    sleep: async () => {},
  });
  const fetch = async (input, init) => handle(await asBrowser(input, init), ENV);
  const asked = [];
  const getAccessToken = async ({ rejected = null } = {}) => {
    asked.push(rejected);
    return rejected ? "ghu_fresh" : "ghu_stale";
  };
  const client = await createClaudeClient({ workerUrl: WORKER, fetch, getAccessToken, load });
  // The fake answers every message with a stream, as the panel will ask for.
  const message = await client.messages.stream({ model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }).finalMessage();
  assert.equal(message.content[0].text, "Hi.");
  assert.deepEqual(asked, [null, "ghu_stale"], "the rejected token is named, as github-client.js does");
  assert.deepEqual(checked, ["Bearer ghu_stale", "Bearer ghu_fresh"]);

  // auth.js throws SignedOutError when the session is gone: no retries, one clear error.
  const { Anthropic } = await load();
  let calls = 0;
  const ended = await createClaudeClient({
    workerUrl: WORKER,
    fetch: async (...args) => {
      calls += 1;
      return fetch(...args);
    },
    getAccessToken: async () => {
      const error = new Error("Your sign-in has expired. Sign in again.");
      error.name = "SignedOutError";
      throw error;
    },
    load,
  });
  await assert.rejects(
    ended.messages.create({ model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
    (error) => error instanceof Anthropic.AuthenticationError && isSignedOut(error) && /sign-in has expired/.test(error.message),
  );
  assert.equal(calls, 0, "nothing was sent, and the SDK didn't retry");
});
