import assert from "node:assert/strict";
import { test } from "node:test";
import {
  claudeParams,
  EFFORTS,
  FALLBACK_BETA,
  formatDollars,
  MAX_TOKENS,
  MODELS,
  responseCost,
  WEB_SEARCH_DOLLARS,
} from "../../src/claude-params.js";

const BASE = { system: "Edit the site.", tools: [{ type: "text_editor_20250728", name: "str_replace_based_edit_tool" }], messages: [{ role: "user", content: "Hi" }] };

test("the four models and five efforts Tom chose", () => {
  assert.deepEqual(MODELS.map((model) => model.id), ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"]);
  assert.deepEqual(EFFORTS, ["low", "medium", "high", "xhigh", "max"]);
});

test("a request asks for summarised thinking, the effort and automatic caching", () => {
  const params = claudeParams({ ...BASE, model: "claude-opus-5-5", effort: "xhigh" });
  assert.deepEqual(params, {
    model: "claude-opus-5-5",
    max_tokens: MAX_TOKENS,
    system: BASE.system,
    tools: BASE.tools,
    messages: BASE.messages,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "xhigh" },
    cache_control: { type: "ephemeral" },
    betas: [FALLBACK_BETA],
    fallbacks: "default",
  });
});

test("Haiku has no server-side fallback, so it is sent without one", () => {
  const params = claudeParams({ ...BASE, model: "claude-haiku-5-5", effort: "low" });
  assert.equal("fallbacks" in params, false);
  assert.equal("betas" in params, false);
});

test("an unknown model or effort is refused before anything is sent", () => {
  assert.throws(() => claudeParams({ ...BASE, model: "claude-opus-4-8", effort: "low" }), /Unknown model/);
  assert.throws(() => claudeParams({ ...BASE, model: "claude-sonnet-5-5", effort: "extreme" }), /Unknown effort/);
});

test("cost counts input, cache writes, cache reads and output at the model's prices", () => {
  // Sonnet: $2 in, $2.50 written (1.25×), $0.10 read, $10 out per million.
  const usage = { input_tokens: 4, cache_creation_input_tokens: 1303, cache_read_input_tokens: 2000, output_tokens: 80 };
  const { dollars, unpriced } = responseCost(usage, "claude-sonnet-5-5");
  assert.equal(unpriced, 0);
  assert.ok(Math.abs(dollars - (4 * 2 + 1303 * 2.5 + 2000 * 0.1 + 80 * 10) / 1e6) < 1e-12);
});

test("cache writes kept an hour cost twice the input price", () => {
  const usage = { input_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 }, output_tokens: 0 };
  const { dollars } = responseCost(usage, "claude-opus-5-5");
  assert.ok(Math.abs(dollars - (400 * 4 * 1.25 + 600 * 4 * 2) / 1e6) < 1e-12);
});

test("Haiku's long-prompt price starts above 100,000 prompt tokens", () => {
  const short = responseCost({ input_tokens: 100_000, output_tokens: 1000 }, "claude-haiku-5-5").dollars;
  const long = responseCost({ input_tokens: 100_001, output_tokens: 1000 }, "claude-haiku-5-5").dollars;
  assert.ok(Math.abs(short - (100_000 * 0.1 + 1000 * 0.5) / 1e6) < 1e-12);
  assert.ok(Math.abs(long - (100_001 * 0.5 + 1000 * 2.5) / 1e6) < 1e-12);
});

test("with a fallback every attempt in usage.iterations is counted, priced by its own model", () => {
  // The API names no model (null) for the attempt by the model that was asked for.
  const usage = {
    input_tokens: 100,
    output_tokens: 50,
    iterations: [
      { type: "message", model: null, input_tokens: 100, output_tokens: 10 },
      { type: "fallback_message", model: "claude-sonnet-5-5", input_tokens: 100, output_tokens: 50 },
    ],
  };
  const { dollars, unpriced } = responseCost(usage, "claude-opus-5-5");
  assert.equal(unpriced, 0);
  assert.ok(Math.abs(dollars - ((100 * 4 + 10 * 20) + (100 * 2 + 50 * 10)) / 1e6) < 1e-12);
});

test("an attempt by a model the editor doesn't list is counted as unpriced, not guessed", () => {
  const usage = { iterations: [{ type: "fallback_message", model: "claude-opus-5", input_tokens: 10, output_tokens: 10 }] };
  assert.deepEqual(responseCost(usage, "claude-fable-5-2"), { dollars: 0, unpriced: 1, searches: 0, fetches: 0 });
});

test("web fetches are counted, not priced: their pages are input tokens", () => {
  const plain = { input_tokens: 100, output_tokens: 10 };
  const base = responseCost(plain, "claude-sonnet-5-5").dollars;
  const fetched = responseCost({ ...plain, server_tool_use: { web_fetch_requests: 2 } }, "claude-sonnet-5-5");
  assert.equal(fetched.fetches, 2);
  assert.equal(fetched.searches, 0);
  assert.ok(Math.abs(fetched.dollars - base) < 1e-12);
  assert.equal(responseCost({ ...plain, server_tool_use: { web_fetch_requests: -1 } }, "claude-sonnet-5-5").fetches, 0);
});

test("each web search adds $10 per 1,000 on top of the tokens, whichever model ran it", () => {
  const plain = { input_tokens: 100, output_tokens: 10 };
  const base = responseCost(plain, "claude-sonnet-5-5").dollars;
  const searched = responseCost({ ...plain, server_tool_use: { web_search_requests: 3 } }, "claude-sonnet-5-5");
  assert.equal(searched.searches, 3);
  assert.ok(Math.abs(searched.dollars - (base + 3 * WEB_SEARCH_DOLLARS)) < 1e-12);
  assert.equal(WEB_SEARCH_DOLLARS, 0.01);
  // Counted in the attempts when they carry it, so a fallback's searches are neither lost nor counted twice.
  const iterations = [
    { type: "message", model: null, input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 1 } },
    { type: "fallback_message", model: "claude-opus-5-5", input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 2 } },
  ];
  assert.equal(responseCost({ server_tool_use: { web_search_requests: 2 }, iterations }, "claude-fable-5-2").searches, 3);
  // Otherwise from the top level.
  assert.equal(responseCost({ server_tool_use: { web_search_requests: 2 }, iterations: iterations.map(({ server_tool_use: _left, ...rest }) => rest) }, "claude-fable-5-2").searches, 2);
  assert.equal(responseCost({ server_tool_use: { web_search_requests: -1 } }, "claude-opus-5-5").searches, 0);
});

test("dollars show four places below a dollar and two above", () => {
  assert.equal(formatDollars(0.00412), "$0.0041");
  assert.equal(formatDollars(0), "$0.0000");
  assert.equal(formatDollars(1.234), "$1.23");
});
