// Ask Claude's panel: the model and effort, the conversation, and Tom's next
// message with any quotes. It runs claude-loop.js's runRequest with the tools
// over the editor's workspace (app.js), so Claude's changes land in the
// working copies, never on GitHub: Tom reviews them before he saves.
//
// What each request costs is shown as it arrives, with the conversation's
// running total; nothing stops because of cost (decision 7). The conversation
// is kept in IndexedDB (claude-store.js), so a reload or a sign-in round trip
// keeps it. Text from Claude is shown as text, never parsed as HTML.

import { isSignedOut } from "./claude-client.js";
import { addUserTurn, MAX_TOOL_TURNS, runRequest } from "./claude-loop.js";
import { DEFAULT_EFFORT, DEFAULT_MODEL, EFFORTS, formatDollars, MODELS, modelInfo } from "./claude-params.js";
import { systemPrompt, toolLine, userContent } from "./claude-prompt.js";
import { createToolRunner, TOOLS } from "./claude-tools.js";
import { button, h } from "./dom.js";
import { searchInWorker } from "./search-runner.js";

const MODEL_KEY = "siteEditor.claude.model";
const EFFORT_KEY = "siteEditor.claude.effort";
const EFFORT_LABELS = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
const CARRY_ON = "Carry on from where you stopped.";
// A quote longer than this is cut, so one stray select-all doesn't fill the context.
const QUOTE_LIMIT = 20_000;
const STOP_NOTES = {
  max_tokens: "Claude reached the longest answer it can give at once. Continue asks it to carry on.",
  turn_limit: `Claude used the tools ${MAX_TOOL_TURNS} times without finishing. Continue lets it carry on.`,
  refusal: "Claude declined to carry on with this. Send a different request, or start a new conversation.",
  stopped: "Stopped. Any changes Claude made before the Stop are kept for your review.",
};
// Stops after which Continue makes sense.
const CONTINUABLE = new Set(["max_tokens", "turn_limit"]);

const modelLabel = (id) => modelInfo(id)?.label ?? id;

function emptyConversation() {
  return { version: 1, system: null, messages: [], items: [], dollars: 0, unpriced: 0, lastStop: null };
}

function isConversation(value) {
  return Boolean(value && value.version === 1 && Array.isArray(value.messages) && Array.isArray(value.items));
}

// The API's own message when it gave one, else the error's.
function errorText(error) {
  const detail = error?.error?.error?.message;
  if (detail) return error.status ? `${detail} (${error.status})` : detail;
  if (error?.name === "APIConnectionError") return "Couldn't reach Anthropic through the sign-in service. Check the connection and try again.";
  return error?.message || String(error);
}

function snippet(text, length) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

function readSetting(storage, key, allowed, fallback) {
  try {
    const value = storage.getItem(key);
    return allowed.includes(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function writeSetting(storage, key, value) {
  try {
    storage.setItem(key, value);
  } catch {
    // A convenience only: the choice lasts until the page is reloaded.
  }
}

// root: the panel's <aside>. workspace and target: for the tools (app.js's
// claudeWorkspace). getClient(): the SDK client, made on first use.
// currentPath(): the file open in the editor. takeQuote(): the selection in
// the open file as { path, what, text }, or null. setBusy(on): pauses editing
// while Claude works. canStart(): null, or why Claude can't start now (the
// editor is saving or publishing). confirm(options): the editor's confirm
// dialog. review: the element app.js keeps current with Claude's changes
// waiting for review.
export function createClaudePanel({ root, target, workspace, getClient, store, storage, currentPath, takeQuote, setBusy, canStart = () => null, onSignedOut, confirm, toast, review = null }) {
  // A search stops with Tom's Stop, as well as at its time budget.
  const runTool = createToolRunner({ workspace, target, search: (files, query) => searchInWorker(files, query, { signal: running?.signal }) });
  let conversation = emptyConversation();
  let quotes = [];
  let running = null;
  let live = null;
  let saveRefused = false;
  let isOpen = false;
  // Set when the editor stops (Sign out): nothing more is run or kept.
  let shutDown = false;
  const openListeners = new Set();

  const modelIds = MODELS.map((model) => model.id);
  const modelSelect = h(
    "select",
    { class: "text-input claude-select", "aria-label": "Model", onChange: changeModel },
    MODELS.map((model) => h("option", { value: model.id }, model.label)),
  );
  modelSelect.value = readSetting(storage, MODEL_KEY, modelIds, DEFAULT_MODEL);
  const effortSelect = h(
    "select",
    { class: "text-input claude-select", "aria-label": "Effort", onChange: () => writeSetting(storage, EFFORT_KEY, effortSelect.value) },
    EFFORTS.map((effort) => h("option", { value: effort }, EFFORT_LABELS[effort])),
  );
  effortSelect.value = readSetting(storage, EFFORT_KEY, EFFORTS, DEFAULT_EFFORT);

  const total = h("p", { class: "claude-total", title: "An estimate from Anthropic's prices. The Claude Console has the exact figure." });
  const log = h("div", { class: "claude-log", role: "log", "aria-label": "Conversation with Claude" });
  const tray = h("ul", { class: "claude-quotes", "aria-label": "Quotes for your next message" });
  const input = h("textarea", {
    class: "text-input claude-input",
    rows: 4,
    placeholder: "Ask Claude to change the site…",
    "aria-label": "Message to Claude",
    onKeydown: (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        sendMessage();
      }
    },
  });
  const sendButton = button("Send", () => sendMessage(), { kind: "primary", small: true, title: "Send (Ctrl+Enter)" });
  const stopButton = button("Stop", () => running?.abort(), { small: true });
  const continueButton = button("Continue", () => carryOn(), { small: true });
  const quoteButton = button("Quote selection", quoteSelection, { small: true, title: "Quote the words selected in the open file in your next message" });
  const newButton = button("New conversation", startAgain, { kind: "quiet", small: true });

  root.replaceChildren(
    h(
      "div",
      { class: "claude-head" },
      h("h2", {}, "Ask Claude"),
      button("Hide", () => setOpen(false), { kind: "quiet", small: true, title: "Hide Ask Claude and show the selection panel" }),
    ),
    h("div", { class: "claude-settings" }, h("label", { class: "claude-setting" }, "Model ", modelSelect), h("label", { class: "claude-setting" }, "Effort ", effortSelect)),
    total,
    review,
    log,
    tray,
    input,
    h("div", { class: "button-row claude-actions" }, sendButton, stopButton, continueButton, quoteButton, newButton),
  );

  const ready = (async () => {
    const stored = await store.load().catch(() => null);
    if (isConversation(stored)) conversation = stored;
    renderAll();
  })();

  // ---- Showing the conversation -------------------------------------------------

  function renderAll() {
    log.replaceChildren(...conversation.items.map((item) => renderItem(item).element));
    if (!conversation.items.length) log.append(h("p", { class: "claude-empty" }, "Ask for a change. Claude reads your unsaved edits, and you review everything it changes before saving."));
    renderTotal();
    renderControls();
    scrollToEnd(true);
  }

  function renderItem(item) {
    if (item.type === "user") {
      return {
        element: h(
          "div",
          { class: "claude-item claude-item--user" },
          (item.quotes || []).map((quote) => h("blockquote", { class: "claude-quote" }, h("span", { class: "claude-quote-source" }, `${quote.path}${quote.what ? ` (${quote.what})` : ""}`), snippet(quote.text, 240))),
          h("p", { class: "claude-text" }, item.text),
        ),
      };
    }
    if (item.type === "assistant") {
      const thinkingText = h("p", { class: "claude-thinking-text" }, item.thinking);
      const thinking = h("details", { class: "claude-thinking", hidden: !item.thinking }, h("summary", {}, "Thinking"), thinkingText);
      const text = h("p", { class: "claude-text" }, item.text);
      return { element: h("div", { class: "claude-item claude-item--assistant" }, thinking, text), thinking, thinkingText, text };
    }
    if (item.type === "tool") return { element: h("p", { class: `claude-tool${item.error ? " claude-tool--error" : ""}` }, item.line) };
    if (item.type === "cost") return { element: h("p", { class: "claude-cost" }, item.text) };
    return { element: h("p", { class: `notice notice--${item.tone || "info"} claude-note`, role: item.tone === "warning" ? "alert" : null }, item.text) };
  }

  function addItem(item) {
    log.querySelector(".claude-empty")?.remove();
    conversation.items.push(item);
    const near = isNearEnd();
    log.append(renderItem(item).element);
    scrollToEnd(near);
  }

  const note = (text, tone = "info") => addItem({ type: "note", text, tone });

  // The answer being streamed: one item per response, filled as text arrives.
  function liveNodes() {
    if (!live) {
      const item = { type: "assistant", text: "", thinking: "" };
      conversation.items.push(item);
      log.querySelector(".claude-empty")?.remove();
      live = { item, ...renderItem(item) };
      log.append(live.element);
    }
    return live;
  }

  function streamed(kind, text) {
    const near = isNearEnd();
    const nodes = liveNodes();
    if (kind === "thinking") {
      nodes.item.thinking += text;
      nodes.thinking.hidden = false;
      nodes.thinkingText.append(text);
    } else {
      nodes.item.text += text;
      nodes.text.append(text);
    }
    scrollToEnd(near);
  }

  const isNearEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  function scrollToEnd(near) {
    if (near) log.scrollTop = log.scrollHeight;
  }

  function renderTotal() {
    const unpriced = conversation.unpriced ? ` (and ${conversation.unpriced} response${conversation.unpriced === 1 ? "" : "s"} from a model without a price here)` : "";
    total.textContent = `This conversation: ${formatDollars(conversation.dollars)}${unpriced}`;
  }

  function renderControls() {
    const busy = running !== null;
    sendButton.disabled = busy;
    stopButton.hidden = !busy;
    continueButton.hidden = busy || !CONTINUABLE.has(conversation.lastStop);
    newButton.disabled = busy;
    modelSelect.disabled = busy;
    effortSelect.disabled = busy;
    root.dataset.running = String(busy);
  }

  function renderTray() {
    tray.replaceChildren(
      ...quotes.map((quote, index) =>
        h(
          "li",
          { class: "claude-quote-chip" },
          h("span", {}, `“${snippet(quote.text, 60)}”, ${quote.path}`),
          button("×", () => {
            quotes.splice(index, 1);
            renderTray();
          }, { kind: "quiet", small: true, title: "Remove this quote" }),
        ),
      ),
    );
    tray.hidden = !quotes.length;
  }

  async function persist() {
    if (shutDown) return;
    const kept = await store.save(conversation);
    if (!kept && !saveRefused) {
      saveRefused = true;
      toast("The browser wouldn't store this conversation, so a reload will lose it (your edits and Claude's changes are kept).", "warning");
    }
  }

  // ---- Talking to Claude -----------------------------------------------------------

  // Claude changes files, so it waits while GitHub works on them.
  function refusedStart() {
    const wait = canStart();
    if (wait) toast(wait, "warning");
    return Boolean(wait);
  }

  async function sendMessage() {
    if (running || shutDown || refusedStart()) return;
    const text = input.value.trim();
    if (!text) {
      toast(quotes.length ? "Say what Claude should do with the quote." : "Write what Claude should do first.", "warning");
      input.focus();
      return;
    }
    begin();
    await ready;
    if (conversation.system === null) conversation.system = systemPrompt({ siteAgents: await readSiteAgents() });
    conversation.messages = addUserTurn(conversation.messages, userContent({ text, openPath: currentPath(), quotes }));
    addItem({ type: "user", text, quotes });
    input.value = "";
    quotes = [];
    renderTray();
    await run();
  }

  async function carryOn() {
    if (running || shutDown || refusedStart()) return;
    begin();
    // After a cut-off answer, Claude is asked to carry on; after the tool
    // limit, the conversation already ends with the tools' results.
    if (conversation.messages.at(-1)?.role === "assistant") {
      conversation.messages = addUserTurn(conversation.messages, CARRY_ON);
      addItem({ type: "user", text: "Continue.", quotes: [] });
    }
    await run();
  }

  async function readSiteAgents() {
    try {
      return await workspace.readText("AGENTS.md");
    } catch {
      return null;
    }
  }

  // Claims the panel for one request before anything is awaited, so a second
  // Send (or Ctrl+Enter) can't start another on the same conversation.
  function begin() {
    running = new AbortController();
    renderControls();
    setBusy(true);
  }

  // Runs the request begin() claimed, and always lets the panel go again.
  async function run() {
    const model = modelSelect.value;
    const effort = effortSelect.value;
    let dollars = 0;
    let unpriced = 0;
    try {
      let client;
      try {
        client = await getClient();
      } catch (error) {
        note(`Ask Claude couldn't start: ${errorText(error)}`, "error");
        return;
      }
      conversation.lastStop = null;
      await persist();
      const result = await runRequest({
        client,
        model,
        effort,
        system: conversation.system,
        tools: TOOLS,
        messages: conversation.messages,
        runTool,
        signal: running.signal,
        onEvent: (event) => {
          if (event.type === "text" || event.type === "thinking") streamed(event.type, event.text);
          else if (event.type === "message") {
            live = null;
            dollars += event.dollars;
            unpriced += event.unpriced;
            conversation.dollars += event.dollars;
            conversation.unpriced += event.unpriced;
            renderTotal();
            // So a reload mid-request still shows what has been spent.
            persist();
          } else if (event.type === "fallback") {
            note(`${modelLabel(event.from)} couldn't answer this, so ${modelLabel(event.to)} took over, at its own price.`, "warning");
          } else if (event.type === "tool") {
            told(event);
          } else if (event.type === "history") {
            // Kept as each round of tools ends: they have changed the files,
            // so after a reload or a sign-out mid-request Claude still knows
            // what it did.
            conversation.messages = event.messages;
            persist();
          }
        },
      });
      live = null;
      conversation.messages = result.messages;
      conversation.lastStop = result.stopped;
      if (result.stopped === "error") {
        if (isSignedOut(result.error)) {
          note("You're signed out, so Claude couldn't carry on. Sign in again, then send your message again.", "error");
          // Kept first: signing out stops the panel, and nothing is kept after.
          await persist();
          onSignedOut();
        } else note(`Claude couldn't answer: ${errorText(result.error)}`, "error");
      } else if (STOP_NOTES[result.stopped]) note(STOP_NOTES[result.stopped], result.stopped === "stopped" ? "info" : "warning");
      // Anthropic charges for a stopped answer up to the Stop, but its usage never arrives.
      const extra = `${unpriced ? `, and ${unpriced} unpriced` : ""}${result.stopped === "stopped" ? " (the stopped answer isn't counted)" : ""}`;
      addItem({ type: "cost", text: `${modelLabel(model)}, ${EFFORT_LABELS[effort].toLowerCase()} effort: ${formatDollars(dollars)}${extra}` });
    } finally {
      live = null;
      running = null;
      setBusy(false);
      renderControls();
      await persist();
    }
  }

  // A tool call, as a line, with an alert for each private file read or changed.
  function told({ block, result, effects }) {
    addItem({ type: "tool", line: toolLine(block, result), error: Boolean(result.is_error) });
    for (const path of effects.privateRead) {
      note(`Claude read ${path}, a private file.`, "warning");
      toast(`Claude read the private file ${path}.`, "warning");
    }
    for (const path of effects.privateChanged) {
      note(`Claude changed ${path}, a private file. Review the change before you save.`, "warning");
      toast(`Claude changed the private file ${path}.`, "warning");
    }
  }

  function changeModel() {
    writeSetting(storage, MODEL_KEY, modelSelect.value);
    // The prompt cache is per model, so the next request reads the whole
    // conversation again at the new model's price.
    if (conversation.messages.length) note(`Now using ${modelLabel(modelSelect.value)}. Its first request reads the whole conversation again, at its price.`);
  }

  async function startAgain() {
    if (running) return;
    if (conversation.items.length) {
      const confirmed = await confirm({
        title: "Start a new conversation?",
        message: "This conversation and its running cost are cleared. Changes Claude made stay in the files for you to review.",
        confirm: "New conversation",
      });
      if (!confirmed) return;
    }
    conversation = emptyConversation();
    await store.clear();
    renderAll();
    input.focus();
  }

  // ---- Quotes -----------------------------------------------------------------

  function addQuote(quote) {
    let text = quote.text;
    if (text.length > QUOTE_LIMIT) {
      text = `${text.slice(0, QUOTE_LIMIT)}…`;
      toast(`That quote was cut to its first ${QUOTE_LIMIT.toLocaleString("en-GB")} characters.`, "warning");
    }
    quotes.push({ path: quote.path, what: quote.what || "", text });
    renderTray();
    setOpen(true);
    input.focus();
  }

  function quoteSelection() {
    const quote = takeQuote();
    if (quote) addQuote(quote);
    else toast("Select some words in the open file first, then choose Quote selection.", "warning");
  }

  // ---- Open and closed --------------------------------------------------------------

  function setOpen(open) {
    if (open === isOpen) return;
    isOpen = open;
    root.hidden = !open;
    for (const listener of openListeners) listener(open);
    if (open) input.focus();
  }

  renderTray();
  renderControls();
  root.hidden = true;

  return {
    get isOpen() {
      return isOpen;
    },
    get isRunning() {
      return running !== null;
    },
    setOpen,
    toggle: () => setOpen(!isOpen),
    onOpenChange(listener) {
      openListeners.add(listener);
    },
    addQuote,
    // Stops a running request and keeps nothing more (the editor is stopping).
    stop() {
      shutDown = true;
      running?.abort();
    },
    // For the tests: wait for the stored conversation to load.
    ready,
  };
}
