// Ask Claude's panel: the model and effort, the conversation, and Tom's next
// message with any quotes. It runs claude-loop.js's runRequest with the tools
// over the editor's workspace (app.js), so Claude's changes land in the
// working copies, never on GitHub: Tom reviews them before he saves.
//
// What each request costs is shown as it arrives, with the conversation's
// running total; nothing stops because of cost (decision 7). The conversation
// is kept in IndexedDB (claude-store.js), so a reload or a sign-in round trip
// keeps it. Claude's Markdown is shown as elements built from
// claude-markdown.js's tree, its text set as text, never parsed as HTML.

import { isSignedOut } from "./claude-client.js";
import { addUserTurn, MAX_TOOL_TURNS, runRequest } from "./claude-loop.js";
import { parseMarkdown } from "./claude-markdown.js";
import { DEFAULT_EFFORT, DEFAULT_MODEL, EFFORTS, formatDollars, MODELS, modelInfo } from "./claude-params.js";
import { citedSources, fetchLine, searchLine, systemPrompt, toolLine, userContent } from "./claude-prompt.js";
import { conversationTools, createToolRunner, toolsFor, WEB_SEARCH_MAX_USES } from "./claude-tools.js";
import { imagesIn, MAX_CONVERSATION_IMAGES, MAX_REQUEST_IMAGES } from "./claude-uploads.js";
import { button, externalLink, h } from "./dom.js";
import { searchInWorker } from "./search-runner.js";
import { checkUpload, prepareUpload } from "./upload-media.js";

const MODEL_KEY = "siteEditor.claude.model";
const EFFORT_KEY = "siteEditor.claude.effort";
const WEB_SEARCH_KEY = "siteEditor.claude.webSearch";
const EFFORT_LABELS = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
const CARRY_ON = "Carry on from where you stopped.";
// A quote longer than this is cut, so one stray select-all doesn't fill the context.
const QUOTE_LIMIT = 20_000;
// How often an answer arriving is drawn again (see drawStreamed()).
const DRAW_EVERY_MS = 50;
const STOP_NOTES = {
  max_tokens: "Claude reached the longest answer it can give at once. Continue asks it to carry on.",
  turn_limit: `Claude used the tools ${MAX_TOOL_TURNS} times without finishing. Continue lets it carry on.`,
  refusal: "Claude declined to carry on with this. Send a different request, or start a new conversation.",
  stopped: "Stopped. Any changes Claude made before the Stop are kept for your review.",
};
// Stops after which Continue makes sense.
const CONTINUABLE = new Set(["max_tokens", "turn_limit"]);
// Uploads live a week on Anthropic's side. The history names them for good,
// so a day before the first one expires the conversation closes: it can be
// read, not continued (every later request would fail).
const UPLOAD_EXPIRY_SECONDS = 7 * 24 * 60 * 60;
const CLOSE_AFTER_MS = 6 * 24 * 60 * 60 * 1000;
// An original no conversation names (its tab lost the conversation to another
// tab's write, say) goes after a day: an upload under way is newer than that.
const ORPHAN_AFTER_MS = 24 * 60 * 60 * 1000;
const ACCEPT = "image/png,image/jpeg,image/gif,image/webp,video/mp4,video/quicktime,video/webm,application/pdf,.txt,.md,.csv,.html,.htm,.json";

const modelLabel = (id) => modelInfo(id)?.label ?? id;
// Where an upload's original is kept: its own key, unique across tabs (ids
// repeat when two tabs share a conversation); a conversation stored before
// keys has only its id.
const uploadKey = (upload) => upload.key ?? upload.id;

// The tools are set with `system` as the conversation starts and kept for it:
// Claude's thinking blocks are bound to the tools they were made with, so a
// request with other tools fails. webSearch says whether Tom ticked Web. One
// stored before the tools were kept has no `tools` (sent toolsFor's), and one
// stored before web search has no webSearch either.
function emptyConversation() {
  return { version: 2, system: null, tools: null, webSearch: false, messages: [], items: [], dollars: 0, unpriced: 0, lastStop: null, uploads: [] };
}

// A stored conversation, a version 1 one (before uploads) brought up to 2.
function asConversation(value) {
  if (!value || !Array.isArray(value.messages) || !Array.isArray(value.items)) return null;
  if (value.version === 1) return { ...value, version: 2, uploads: [] };
  return value.version === 2 && Array.isArray(value.uploads) ? value : null;
}

// Images in uploads about to be sent: one per image, a video's frames.
const imageCount = (uploads) => uploads.reduce((count, upload) => count + (upload.kind === "image" ? 1 : upload.kind === "video" ? upload.frames : 0), 0);

// The API's own message when it gave one, else the error's.
function errorText(error) {
  const detail = error?.error?.error?.message;
  if (detail) return error.status ? `${detail} (${error.status})` : detail;
  if (error?.name === "APIConnectionError") return "Couldn't reach Anthropic through the sign-in service. Check the connection and try again.";
  return error?.message || String(error);
}

// Claude's Markdown in `element` (claude-markdown.js), built as elements with
// every piece of text set as text.
function showMarkdown(element, text) {
  element.replaceChildren(...parseMarkdown(text).map(markdownBlock));
  return element;
}

// Its headings sit under the panel's own h2: # is an h3, ## an h4, and so on.
function markdownBlock(block) {
  switch (block.type) {
    case "paragraph":
      return h("p", {}, block.children.map(markdownInline));
    case "heading":
      return h(`h${Math.min(block.level + 2, 6)}`, { class: "claude-heading" }, block.children.map(markdownInline));
    case "code":
      return h("pre", { class: "claude-code-block", dataset: block.lang ? { lang: block.lang } : null }, h("code", {}, block.text));
    case "rule":
      return h("hr", {});
    case "quote":
      return h("blockquote", { class: "claude-blockquote" }, block.children.map(markdownBlock));
    case "list":
      return h(
        block.ordered ? "ol" : "ul",
        { class: `claude-list${block.tight ? "" : " claude-list--loose"}`, start: block.ordered && block.start !== 1 ? block.start : null },
        block.items.map((item) =>
          h(
            "li",
            { class: item.task === null ? null : "claude-task" },
            item.task === null ? null : h("input", { type: "checkbox", disabled: true, checked: item.task, "aria-label": item.task ? "Done" : "Not done" }),
            // A tight list's paragraphs are just their text.
            item.children.map((child) => (block.tight && child.type === "paragraph" ? h("span", {}, child.children.map(markdownInline)) : markdownBlock(child))),
          ),
        ),
      );
    case "table": {
      const cell = (tag, content, column) => h(tag, { class: block.align[column] ? `claude-align-${block.align[column]}` : null }, content.map(markdownInline));
      return h(
        "div",
        { class: "claude-table" },
        h("table", {}, h("thead", {}, h("tr", {}, block.head.map((content, column) => cell("th", content, column)))), h("tbody", {}, block.rows.map((row) => h("tr", {}, row.map((content, column) => cell("td", content, column)))))),
      );
    }
    default:
      return null;
  }
}

function markdownInline(node) {
  switch (node.type) {
    case "text":
      return node.text;
    case "break":
      return h("br", {});
    case "code":
      return h("code", { class: "claude-code" }, node.text);
    case "strong":
    case "em":
    case "del":
      return h(node.type, {}, node.children.map(markdownInline));
    // A link the editor won't follow (a relative path, javascript:) is its text.
    case "link":
      return node.href ? h("a", { href: node.href, title: node.title, target: "_blank", rel: "noopener noreferrer" }, node.children.map(markdownInline)) : h("span", {}, node.children.map(markdownInline));
    // Images aren't loaded (the CSP allows the site's own only): a link to one.
    case "image":
      return node.href ? h("a", { href: node.href, target: "_blank", rel: "noopener noreferrer", class: "claude-image-link" }, `Image: ${node.alt || node.href}`) : `[Image: ${node.alt}]`;
    default:
      return null;
  }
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
// waiting for review. files: the upload store (file-store.js), or null for
// no uploads.
export function createClaudePanel({ root, target, workspace, getClient, store, storage, currentPath, takeQuote, setBusy, canStart = () => null, onSignedOut, confirm, toast, review = null, files = null, now = () => Date.now() }) {
  // The tools see the uploads of this conversation; placing one gives app.js
  // the original's bytes, kept in the file store.
  const toolWorkspace = {
    ...workspace,
    upload: (id) => conversation.uploads.find((upload) => upload.id === id) ?? null,
    async placeUpload(id, path) {
      const upload = conversation.uploads.find((item) => item.id === id);
      const kept = upload && files && (await files.uploads.get(uploadKey(upload)));
      if (!upload || !kept) throw new Error(`Upload ${id}'s file isn't kept in this browser any more.`);
      const { mediaType, size, width = null, height = null, location = false } = upload;
      await workspace.placeBinary(path, { blob: kept.blob, mediaType, size, width, height, location });
    },
    // The history goes with every request: the images in it, and those the
    // round of tools now running has shown, which join it as the round ends.
    imageRoom: () => MAX_REQUEST_IMAGES - imagesIn(conversation.messages) - roundImages,
    // Prepare media waits on GitHub for a minute or two; Stop ends the wait,
    // and closes Tom's dialog if it is still open. A line in the conversation
    // says so for as long as it runs, with the run's link once GitHub lists
    // it; it isn't kept, as the tool's own line follows.
    async prepareMedia(items) {
      let waiting = null;
      try {
        return await workspace.prepareMedia(items, {
          signal: running?.signal,
          onStatus: ({ phase, url }) => {
            if (phase !== "running") return;
            if (!waiting) {
              waiting = h("p", { class: "claude-tool claude-waiting", role: "status" }, "Prepare media is running on GitHub: it takes a minute or two.");
              const near = isNearEnd();
              log.append(waiting);
              scrollToEnd(near);
            }
            if (url && /^https:\/\/github\.com\//.test(url) && !waiting.querySelector("a")) waiting.append(" ", externalLink(url, "See the run"));
          },
        });
      } finally {
        waiting?.remove();
      }
    },
  };
  let roundImages = 0;
  // A search stops with Tom's Stop, as well as at its time budget.
  const runTool = createToolRunner({ workspace: toolWorkspace, target, search: (texts, query) => searchInWorker(texts, query, { signal: running?.signal }) });
  let conversation = emptyConversation();
  let quotes = [];
  // Files Tom attached for his next message: [{ file, kind }].
  let attached = [];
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
    {
      class: "text-input claude-select",
      "aria-label": "Effort",
      onChange: () => {
        writeSetting(storage, EFFORT_KEY, effortSelect.value);
        renderSettingsLine();
      },
    },
    EFFORTS.map((effort) => h("option", { value: effort }, EFFORT_LABELS[effort])),
  );
  effortSelect.value = readSetting(storage, EFFORT_KEY, EFFORTS, DEFAULT_EFFORT);
  // Off unless Tom ticks it; remembered per device, for each new conversation
  // (in memory too, should the browser refuse to store it). Once a
  // conversation has started, the box shows its own setting, locked.
  let webSearchWanted = readSetting(storage, WEB_SEARCH_KEY, ["on", "off"], "off") === "on";
  const webSearchBox = h("input", {
    type: "checkbox",
    class: "claude-check",
    onChange: () => {
      webSearchWanted = webSearchBox.checked;
      writeSetting(storage, WEB_SEARCH_KEY, webSearchWanted ? "on" : "off");
      renderSettingsLine();
    },
  });
  webSearchBox.checked = webSearchWanted;
  const webSearchLabel = h("label", { class: "claude-setting claude-setting--check" }, webSearchBox, "Web");

  const total = h("p", { class: "claude-total", title: "An estimate from Anthropic's prices. The Claude Console has the exact figure." });
  // Under the page (narrower screens, editor.css) the settings and the cost
  // fold into this one line, the model, the effort and the cost, so the
  // conversation gets the room; it opens them. Beside the page they always
  // show, and the line doesn't.
  const settingsLine = h("button", {
    type: "button",
    class: "button button--quiet button--small claude-settings-line",
    "aria-expanded": "false",
    "aria-controls": "claude-settings",
    title: "The model, the effort, the web and this conversation's cost",
    onClick: () => showSettings(root.dataset.settings !== "open"),
  });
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
    // A pasted image or file is attached, not pasted as text. Text pastes as
    // text, even when the clipboard holds a picture of it too (Word and Excel
    // add one).
    onPaste: (event) => {
      if (!files || !event.clipboardData?.files.length || event.clipboardData.types.includes("text/plain")) return;
      event.preventDefault();
      attach([...event.clipboardData.files]);
    },
  });
  const picker = h("input", { type: "file", multiple: true, accept: ACCEPT, hidden: true, class: "claude-picker", "aria-label": "Files for Claude" });
  picker.addEventListener("change", () => {
    attach([...picker.files]);
    picker.value = "";
  });
  const attachButton = button("Attach", () => picker.click(), { small: true, title: "Attach images, videos, PDFs or text files to your next message (or drop or paste them here)" });
  attachButton.hidden = !files;
  const closedNote = h("p", { class: "notice notice--warning claude-closed", hidden: true }, "This conversation's uploads expire a week after they were sent, so it's closed: start a new conversation to carry on. Claude's changes stay in the files.");
  if (files) {
    root.addEventListener("dragover", (event) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    });
    root.addEventListener("drop", (event) => {
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      attach([...event.dataTransfer.files]);
    });
  }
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
    settingsLine,
    h(
      "div",
      { class: "claude-settings-body", id: "claude-settings" },
      h(
        "div",
        { class: "claude-settings" },
        h("label", { class: "claude-setting" }, "Model ", modelSelect),
        h("label", { class: "claude-setting" }, "Effort ", effortSelect),
        webSearchLabel,
      ),
      total,
    ),
    review,
    log,
    closedNote,
    tray,
    input,
    picker,
    h("div", { class: "button-row claude-actions" }, sendButton, stopButton, continueButton, attachButton, quoteButton, newButton),
  );

  const ready = (async () => {
    const stored = asConversation(await store.load().catch(() => null));
    if (stored) conversation = stored;
    renderAll();
    sweepUploads().catch(() => {});
  })();

  // Originals the stored conversation doesn't name, a day old.
  async function sweepUploads() {
    if (!files) return;
    const named = new Set(conversation.uploads.map(uploadKey));
    for (const key of await files.uploads.keys()) {
      if (named.has(key)) continue;
      const kept = await files.uploads.get(key);
      if (kept && now() - (kept.at ?? 0) > ORPHAN_AFTER_MS) await files.uploads.remove(key);
    }
  }

  // Closed once its first upload sent to the Files API is six days old (see
  // CLOSE_AFTER_MS); a text file is in the message itself, and never expires.
  const isClosed = () => conversation.uploads.some((upload) => upload.fileIds.length && now() - upload.sentAt > CLOSE_AFTER_MS);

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
          item.uploads?.length ? h("ul", { class: "claude-uploads" }, item.uploads.map((upload) => h("li", { class: "claude-upload" }, `${upload.id}: ${upload.name}`))) : null,
          h("p", { class: "claude-text" }, item.text),
        ),
      };
    }
    if (item.type === "assistant") {
      const thinkingText = showMarkdown(h("div", { class: "claude-thinking-text claude-markdown" }), item.thinking);
      const thinking = h("details", { class: "claude-thinking", hidden: !item.thinking }, h("summary", {}, "Thinking"), thinkingText);
      const text = showMarkdown(h("div", { class: "claude-text claude-markdown" }), item.text);
      return { element: h("div", { class: "claude-item claude-item--assistant" }, thinking, text), thinking, thinkingText, text };
    }
    if (item.type === "tool") return { element: h("p", { class: `claude-tool${item.error ? " claude-tool--error" : ""}` }, item.line) };
    if (item.type === "cost") return { element: h("p", { class: "claude-cost" }, item.text) };
    if (item.type === "sources") {
      const links = (item.sources || []).filter(({ url }) => /^https?:\/\//i.test(url)).map(({ url, title }) => h("li", {}, externalLink(url, title || url)));
      return { element: h("div", { class: "claude-sources" }, h("p", { class: "claude-sources-head" }, "Sources"), h("ul", {}, links)) };
    }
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
    const nodes = liveNodes();
    if (kind === "thinking") {
      nodes.item.thinking += text;
      nodes.thinking.hidden = false;
    } else {
      nodes.item.text += text;
    }
    toDraw.add(nodes);
    drawTimer ??= setTimeout(drawStreamed, DRAW_EVERY_MS);
  }

  // A piece can change how the text before it reads (it closes a `span`, or
  // makes a line a table), so the answer so far is shown again whole: at most
  // every DRAW_EVERY_MS, and once more as each response ends.
  const toDraw = new Set();
  let drawTimer = null;
  function drawStreamed() {
    clearTimeout(drawTimer);
    drawTimer = null;
    if (!toDraw.size) return;
    const near = isNearEnd();
    for (const nodes of toDraw) {
      showMarkdown(nodes.thinkingText, nodes.item.thinking);
      showMarkdown(nodes.text, nodes.item.text);
    }
    toDraw.clear();
    scrollToEnd(near);
  }

  const isNearEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  function scrollToEnd(near) {
    if (near) log.scrollTop = log.scrollHeight;
  }

  function renderTotal() {
    const unpriced = conversation.unpriced ? ` (and ${conversation.unpriced} response${conversation.unpriced === 1 ? "" : "s"} from a model without a price here)` : "";
    total.textContent = `This conversation: ${formatDollars(conversation.dollars)}${unpriced}`;
    renderSettingsLine();
  }

  // The cost carries a "+" when a response had no price here, so the line
  // never reads lower than the full figure under it without saying so.
  function renderSettingsLine() {
    const web = webSearchBox.checked ? " · Web" : "";
    settingsLine.textContent = `${modelLabel(modelSelect.value)} · ${EFFORT_LABELS[effortSelect.value]}${web} · ${formatDollars(conversation.dollars)}${conversation.unpriced ? "+" : ""}`;
  }

  function showSettings(open) {
    root.dataset.settings = open ? "open" : "closed";
    settingsLine.setAttribute("aria-expanded", String(open));
  }

  function renderControls() {
    const busy = running !== null;
    const closed = isClosed();
    closedNote.hidden = !closed;
    sendButton.disabled = busy || closed;
    attachButton.disabled = busy || closed;
    stopButton.hidden = !busy;
    continueButton.hidden = busy || closed || !CONTINUABLE.has(conversation.lastStop);
    newButton.disabled = busy;
    modelSelect.disabled = busy;
    effortSelect.disabled = busy;
    const started = conversation.system !== null;
    webSearchBox.checked = started ? conversation.webSearch === true : webSearchWanted;
    webSearchBox.disabled = busy || started;
    webSearchLabel.title = started
      ? `The web is ${webSearchBox.checked ? "on" : "off"} for this conversation: Claude's earlier thinking is tied to its tools, so New conversation changes it.`
      : `Let Claude search the web and read pages in this conversation: up to ${WEB_SEARCH_MAX_USES} searches a request, at $10 per 1,000 searches, plus what it reads as input.`;
    root.dataset.running = String(busy);
    // The Web box follows the conversation once it has started.
    renderSettingsLine();
  }

  function renderTray() {
    tray.replaceChildren(
      ...attached.map(({ file }, index) =>
        h(
          "li",
          { class: "claude-quote-chip claude-attach-chip" },
          h("span", {}, `${file.name} (${sizeText(file.size)})`),
          button("×", () => {
            attached.splice(index, 1);
            renderTray();
          }, { kind: "quiet", small: true, title: `Remove ${file.name}` }),
        ),
      ),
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
    tray.hidden = !quotes.length && !attached.length;
  }

  const sizeText = (size) => (size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`);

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
    if (running || shutDown || isClosed() || refusedStart()) return;
    const text = input.value.trim();
    if (!text) {
      toast(quotes.length || attached.length ? "Say what Claude should do with what you attached." : "Write what Claude should do first.", "warning");
      input.focus();
      return;
    }
    begin();
    await ready;
    let uploads = [];
    if (attached.length) {
      try {
        uploads = await sendUploads(attached, running.signal);
      } catch (error) {
        if (running.signal.aborted) note("Stopped before the message was sent. Your files are still attached.");
        else if (isSignedOut(error)) {
          note("You're signed out, so the files couldn't be sent. Sign in again, then send your message again.", "error");
          onSignedOut();
        } else note(`The files couldn't be sent, so neither was the message: ${errorText(error)}`, "error");
        release();
        return;
      }
    }
    if (conversation.system === null) {
      conversation.system = systemPrompt({ siteAgents: await readSiteAgents() });
      conversation.webSearch = webSearchWanted;
      conversation.tools = conversationTools({ web: webSearchWanted });
    }
    conversation.messages = addUserTurn(conversation.messages, userContent({ text, openPath: currentPath(), quotes, uploads }));
    conversation.uploads.push(...uploads);
    addItem({ type: "user", text, quotes, uploads: uploads.map(({ id, name }) => ({ id, name })) });
    input.value = "";
    quotes = [];
    attached = [];
    renderTray();
    await run();
  }

  // Each attached file as Claude will see it, sent to the Files API through
  // the Worker. All or nothing: if one fails, the files already sent are
  // deleted, and Tom's message waits with its attachments.
  async function sendUploads(list, signal) {
    const prepared = [];
    for (const { file, kind } of list) prepared.push({ ...(await prepareUpload(file, kind)), file });
    const images = imagesIn(conversation.messages) + imageCount(prepared.map(({ meta }) => meta));
    if (images > MAX_CONVERSATION_IMAGES) {
      throw new Error(`that would make ${images} images in this conversation (video frames count), over the ${MAX_CONVERSATION_IMAGES} it can hold. Start a new conversation for these.`);
    }
    const client = await getClient();
    const sentIds = [];
    const keys = [];
    try {
      const uploads = [];
      for (const [index, { meta, sends, text, file }] of prepared.entries()) {
        const fileIds = [];
        for (const { blob, name } of sends) {
          const sent = await client.files.upload({ file: new File([blob], name, { type: blob.type || meta.mediaType }), expires_in_seconds: UPLOAD_EXPIRY_SECONDS }, { signal });
          sentIds.push(sent.id);
          fileIds.push(sent.id);
        }
        const id = `u${conversation.uploads.length + index + 1}`;
        const key = crypto.randomUUID();
        uploads.push({ id, key, ...meta, fileIds, sentAt: now(), ...(text === null ? {} : { text }) });
        // The original, for place_upload; kept for this tab only if refused.
        keys.push(key);
        await files.uploads.put(key, { blob: file });
      }
      return uploads;
    } catch (error) {
      for (const id of sentIds) client.files.delete(id).catch(() => {});
      for (const key of keys) files.uploads.remove(key).catch(() => {});
      throw error;
    }
  }

  // Checks each file as it is attached, so one Claude can't read is refused at once.
  async function attach(list) {
    if (!files || running || isClosed()) return;
    for (const file of list) {
      const kind = await checkUpload(file);
      if (kind.kind === "refused") toast(kind.reason, "warning");
      else attached.push({ file, kind });
    }
    renderTray();
    setOpen(true);
    input.focus();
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

  // Lets the panel go again after begin(), whatever happened.
  function release() {
    drawStreamed();
    live = null;
    running = null;
    setBusy(false);
    renderControls();
  }

  // Runs the request begin() claimed, and always lets the panel go again.
  async function run() {
    const model = modelSelect.value;
    const effort = effortSelect.value;
    const tools = conversation.tools ?? toolsFor({ webSearch: conversation.webSearch === true });
    let dollars = 0;
    let unpriced = 0;
    let searches = 0;
    let fetches = 0;
    roundImages = 0;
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
        tools,
        messages: conversation.messages,
        runTool,
        signal: running.signal,
        onEvent: (event) => {
          if (event.type === "text" || event.type === "thinking") streamed(event.type, event.text);
          else if (event.type === "message") {
            drawStreamed();
            live = null;
            dollars += event.dollars;
            unpriced += event.unpriced;
            searches += event.searches;
            fetches += event.fetches;
            conversation.dollars += event.dollars;
            conversation.unpriced += event.unpriced;
            // The pages the answer cites or read, under it.
            const sources = citedSources(event.message.content);
            if (sources.length) addItem({ type: "sources", sources });
            renderTotal();
            // So a reload mid-request still shows what has been spent.
            persist();
          } else if (event.type === "search") {
            // Text after the search starts a new answer item below its line.
            drawStreamed();
            live = null;
            addItem({ type: "tool", ...searchLine(event.block, event.result) });
          } else if (event.type === "fetch") {
            drawStreamed();
            live = null;
            addItem({ type: "tool", ...fetchLine(event.block, event.result) });
          } else if (event.type === "fallback") {
            note(`${modelLabel(event.from)} couldn't answer this, so ${modelLabel(event.to)} took over, at its own price.`, "warning");
          } else if (event.type === "tool") {
            roundImages += imagesIn([event.result]);
            told(event);
          } else if (event.type === "history") {
            roundImages = 0;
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
      const fetched = fetches ? `, ${fetches} page${fetches === 1 ? "" : "s"} read` : "";
      const extra = `${searches ? `, ${searches} web search${searches === 1 ? "" : "es"} included` : ""}${fetched}${unpriced ? `, and ${unpriced} unpriced` : ""}${result.stopped === "stopped" ? " (the stopped answer isn't counted)" : ""}`;
      addItem({ type: "cost", text: `${modelLabel(model)}, ${EFFORT_LABELS[effort].toLowerCase()} effort: ${formatDollars(dollars)}${extra}` });
    } finally {
      release();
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
    renderSettingsLine();
    // The prompt cache is per model, so the next request reads the whole
    // conversation again at the new model's price.
    if (conversation.messages.length) note(`Now using ${modelLabel(modelSelect.value)}. Its first request reads the whole conversation again, at its price.`);
  }

  async function startAgain() {
    if (running) return;
    if (conversation.items.length) {
      const confirmed = await confirm({
        title: "Start a new conversation?",
        message: "This conversation, its uploads and its running cost are cleared. Changes Claude made stay in the files for you to review.",
        confirm: "New conversation",
      });
      if (!confirmed) return;
    }
    const uploads = conversation.uploads;
    conversation = emptyConversation();
    await store.clear();
    renderAll();
    input.focus();
    await forgetUploads(uploads);
  }

  // Deletes uploads from Anthropic and from this browser. A file the Files API
  // can't delete now (signed out, offline) still expires after a week.
  async function forgetUploads(uploads) {
    if (!uploads.length) return;
    let client = null;
    try {
      client = await getClient();
    } catch {
      // Left to expire.
    }
    for (const upload of uploads) {
      for (const id of upload.fileIds) await client?.files.delete(id).catch(() => {});
      await files?.uploads.remove(uploadKey(upload));
    }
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

  // `focus: false` leaves the message box alone: on a phone, focusing it
  // brings the keyboard up over a conversation Tom may only want to read.
  function setOpen(open, { focus = true } = {}) {
    if (open === isOpen) return;
    isOpen = open;
    root.hidden = !open;
    for (const listener of openListeners) listener(open);
    if (open && focus) input.focus();
  }

  renderTray();
  renderControls();
  renderSettingsLine();
  showSettings(false);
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
