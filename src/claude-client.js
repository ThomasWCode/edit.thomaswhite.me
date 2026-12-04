// Ask Claude's client: the official Anthropic SDK (vendor/anthropic-sdk.js),
// pointed at the sign-in Worker's /claude routes, which add the key and check
// the sign-in. The SDK is loaded only when the panel first needs it.
//
// Every request goes out with only the headers the Worker accepts (its CORS
// list), so an SDK upgrade that adds headers of its own can't break the
// preflight, and the SDK's placeholder key never leaves the browser. The
// GitHub token is read for each request, not once: a conversation can outlive
// it, and auth.js refreshes it.

export const CLAUDE_HEADERS = ["content-type", "accept", "anthropic-beta", "anthropic-version"];
// The SDK needs a key to start; the Worker never forwards it.
const PLACEHOLDER_KEY = "held-by-the-worker";

export function workerFetch({ fetch, getAccessToken }) {
  return async (input, init = {}) => {
    const given = new Headers(init.headers);
    const headers = new Headers();
    for (const name of CLAUDE_HEADERS) {
      const value = given.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set("X-GitHub-Token", await getAccessToken());
    return fetch(input, { ...init, headers });
  };
}

// `load` returns the vendored SDK module; the tests pass their own.
export async function createClaudeClient({ workerUrl, fetch, getAccessToken, load = () => import("../vendor/anthropic-sdk.js") }) {
  const { Anthropic } = await load();
  return new Anthropic({
    apiKey: PLACEHOLDER_KEY,
    baseURL: `${workerUrl}/claude`,
    fetch: workerFetch({ fetch, getAccessToken }),
    dangerouslyAllowBrowser: true,
    maxRetries: 2,
  });
}
