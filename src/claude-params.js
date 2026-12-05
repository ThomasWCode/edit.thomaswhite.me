// Ask Claude's requests and what they cost. Pure (no DOM, no network), so the
// panel and the tests share it, like describeParams in the Worker.
//
// Every request asks for summarised thinking, the chosen effort and automatic
// prompt caching (the conversation so far is read from the cache on the next
// turn). The models that have a server-side fallback get it, so a declined
// request is answered by another model rather than refused.
//
// Prices are US dollars per million tokens, from Anthropic's price list on
// 4 December 2026. Cache writes cost 1.25 times the input price (kept five
// minutes) or twice it (an hour); cache reads have their own price per model.
// Haiku costs more once a prompt is over 100,000 tokens. A web search costs
// $10 per 1,000 searches on top (a failed one is free; its results are
// priced as input tokens like any other).

export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
export const WEB_SEARCH_DOLLARS = 10 / 1000;
export const MAX_TOKENS = 64000;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const HAIKU_LONG_PROMPT = 100_000;
const MILLION = 1_000_000;

export const MODELS = [
  {
    id: "claude-haiku-5-5",
    label: "Haiku 5.5",
    fallback: false,
    price: { input: 0.1, output: 0.5, cacheRead: 0.01 },
    longPrice: { input: 0.5, output: 2.5, cacheRead: 0.05 },
  },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", fallback: true, price: { input: 2, output: 10, cacheRead: 0.1 } },
  { id: "claude-opus-5-5", label: "Opus 5.5", fallback: true, price: { input: 4, output: 20, cacheRead: 0.2 } },
  { id: "claude-fable-5-2", label: "Fable 5.2", fallback: true, price: { input: 8, output: 40, cacheRead: 0.2 } },
];
// The plan's first choice; the panel remembers Tom's own per device.
export const DEFAULT_MODEL = "claude-opus-5-5";
export const DEFAULT_EFFORT = "medium";

export function modelInfo(id) {
  return MODELS.find((model) => model.id === id) ?? null;
}

// The body for client.beta.messages.stream(). `system` and `tools` come from
// the panel; `messages` is the conversation so far.
export function claudeParams({ model, effort, system, tools, messages }) {
  const info = modelInfo(model);
  if (!info) throw new Error(`Unknown model: ${model}`);
  if (!EFFORTS.includes(effort)) throw new Error(`Unknown effort: ${effort}`);
  return {
    model,
    max_tokens: MAX_TOKENS,
    system,
    tools,
    messages,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort },
    cache_control: { type: "ephemeral" },
    ...(info.fallback ? { betas: [FALLBACK_BETA], fallbacks: "default" } : {}),
  };
}

function promptTokens(usage) {
  return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

// One attempt's cost, or null when the model isn't in the table (a fallback
// to a model this editor doesn't list).
function attemptCost(usage, modelId) {
  const info = modelInfo(modelId);
  if (!info) return null;
  const price = info.longPrice && promptTokens(usage) > HAIKU_LONG_PROMPT ? info.longPrice : info.price;
  // Writes kept an hour cost twice the input price; the rest keep five minutes.
  const written = usage.cache_creation_input_tokens ?? 0;
  const hourLong = Math.min(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0, written);
  return (
    ((usage.input_tokens ?? 0) * price.input +
      (written - hourLong) * price.input * 1.25 +
      hourLong * price.input * 2 +
      (usage.cache_read_input_tokens ?? 0) * price.cacheRead +
      (usage.output_tokens ?? 0) * price.output) /
    MILLION
  );
}

// What one response cost: { dollars, unpriced }. With a fallback, the
// top-level usage covers only the attempt that answered, and usage.iterations
// lists every attempt, so it is summed instead. `unpriced` counts attempts by
// a model the table doesn't know; their cost is left out of `dollars`.
// Searches are priced whichever model ran them: from the attempts when they
// count them, else from the top-level usage.
export function responseCost(usage, model) {
  const attempts = Array.isArray(usage?.iterations) && usage.iterations.length ? usage.iterations : [usage ?? {}];
  let dollars = 0;
  let unpriced = 0;
  for (const attempt of attempts) {
    const cost = attemptCost(attempt, attempt.model ?? model);
    if (cost === null) unpriced += 1;
    else dollars += cost;
  }
  const counted = attempts.filter((attempt) => attempt.server_tool_use);
  const counting = counted.length ? counted : [usage ?? {}];
  const searches = counting.reduce((sum, attempt) => sum + serverRequests(attempt, "web_search_requests"), 0);
  // Fetches cost only their pages' tokens, already in the usage: counted, not priced.
  const fetches = counting.reduce((sum, attempt) => sum + serverRequests(attempt, "web_fetch_requests"), 0);
  return { dollars: dollars + searches * WEB_SEARCH_DOLLARS, unpriced, searches, fetches };
}

function serverRequests(usage, name) {
  const count = usage.server_tool_use?.[name];
  return Number.isInteger(count) && count > 0 ? count : 0;
}

// "$0.0123" below a dollar (four places, so small turns still show), "$1.23" above.
export function formatDollars(dollars) {
  return `$${dollars.toFixed(dollars < 1 ? 4 : 2)}`;
}
