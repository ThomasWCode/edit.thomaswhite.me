// Runs a search_site search in its own Web Worker (search-worker.js), with one
// time budget for the whole search, start-up included. A search that runs
// over it, fails, or is stopped (Tom's Stop) has its worker terminated, and a
// fresh worker serves the next search. Covered by tests/e2e/ask-claude.spec.mjs.
import { SearchTimeout } from "./search-lines.js";

export const SEARCH_BUDGET_MS = 2000;

export function searchInWorker(files, query, { signal = null, budgetMs = SEARCH_BUDGET_MS } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./search-worker.js", import.meta.url), { type: "module" });
    let timer = null;
    const finish = (settle, value) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
      settle(value);
    };
    const onAbort = () => finish(reject, new DOMException("Stopped.", "AbortError"));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort);
    timer = setTimeout(() => finish(reject, new SearchTimeout(budgetMs)), budgetMs);
    worker.onmessage = (event) => finish(resolve, event.data);
    worker.onerror = (event) => {
      event.preventDefault();
      finish(reject, new Error(`The search failed: ${event.message || "the worker stopped"}.`));
    };
    worker.onmessageerror = () => finish(reject, new Error("The search's result couldn't be read."));
    worker.postMessage({ files, query });
  });
}
