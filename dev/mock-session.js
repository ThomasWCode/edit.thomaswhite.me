// ?mock=1 (loopback only): a signed-in session against the in-memory fake
// GitHub, seeded with the test fixtures that scripts/serve.mjs serves at
// /dev/site/. Nothing leaves the browser; reloading starts again from the
// fixtures. A small panel moves the fake's state for trying the awkward cases.

import { SignedOutError } from "../src/auth.js";
import { createClaudeClient } from "../src/claude-client.js";
import { notes as notesRepo } from "../src/config.js";
import { button, h } from "../src/dom.js";
import { createFakeAnthropic } from "./fake-anthropic.js";
import { createFakeGitHub } from "./fake-github.js";

// A stand-in for Claude, so Ask Claude can be tried without a model or cost:
// it reads the open file, adds "(mock)" to a page's <title>, then says what it
// did; with Web ticked, it makes up a search first, and reads the page it
// found when the conversation has web fetch. Tests script their
// own turns first (siteEditorMock.anthropic.script).
function mockClaude(body) {
  const last = body.messages.at(-1);
  const blocks = Array.isArray(last.content) ? last.content : [{ type: "text", text: last.content }];
  const usage = { input_tokens: 1200, output_tokens: 80, cache_read_input_tokens: body.messages.length > 1 ? 3000 : 0 };
  const toolUse = (input) => ({ type: "tool_use", id: `toolu_mock${body.messages.length}`, name: "str_replace_based_edit_tool", input });
  const result = blocks.find((block) => block.type === "tool_result");
  if (!result) {
    const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    const open = /\(Tom has (.+?) open in the editor\.\)/.exec(text)?.[1];
    const id = `srvtoolu_mock${body.messages.length}`;
    const url = "https://example.org/mock-search";
    const search = body.tools?.some((tool) => tool.name === "web_search")
      ? [
          { type: "server_tool_use", id, name: "web_search", input: { query: "mock search" } },
          { type: "web_search_tool_result", tool_use_id: id, content: [{ type: "web_search_result", url, title: "A made-up result", encrypted_content: "mock", page_age: null }] },
          { type: "text", text: "The mock found a page.", citations: [{ type: "web_search_result_location", url, title: "A made-up result", cited_text: "Made up.", encrypted_index: "mock" }] },
        ]
      : [];
    // With web fetch too (a conversation that keeps its tools), it reads the page it found.
    const fetched = search.length && body.tools.some((tool) => tool.name === "web_fetch")
      ? [
          { type: "server_tool_use", id: `${id}f`, name: "web_fetch", input: { url } },
          {
            type: "web_fetch_tool_result",
            tool_use_id: `${id}f`,
            content: { type: "web_fetch_result", url, content: { type: "document", source: { type: "text", media_type: "text/plain", data: "Made up." }, title: "A made-up page" }, retrieved_at: "2026-12-05T12:00:00Z" },
          },
        ]
      : [];
    const serverUse = search.length ? { web_search_requests: 1, ...(fetched.length ? { web_fetch_requests: 1 } : {}) } : null;
    return {
      usage: serverUse ? { ...usage, server_tool_use: serverUse } : usage,
      stop_reason: "tool_use",
      content: [
        { type: "thinking", thinking: "This is the mock: no model and no cost. It reads the open file, then changes a page's title." },
        ...search,
        ...fetched,
        { type: "text", text: open ? `I'll read ${open} first.` : "I'll look at the file list first." },
        toolUse({ command: "view", path: open || "/" }),
      ],
    };
  }
  const call = body.messages.at(-2).content.find((block) => block.type === "tool_use" && block.id === result.tool_use_id);
  const content = typeof result.content === "string" ? result.content : "";
  const title = /<title>([^<\n]*)<\/title>/.exec(content);
  if (call?.input.command === "view" && !result.is_error && title && !title[1].endsWith("(mock)")) {
    return {
      usage,
      stop_reason: "tool_use",
      content: [toolUse({ command: "str_replace", path: call.input.path, old_str: title[0], new_str: `<title>${title[1]} (mock)</title>` })],
    };
  }
  const did = result.is_error ? `The tool refused: ${content}` : call?.input.command === "str_replace" ? `I added “(mock)” to the title of ${call.input.path}.` : "I only read it.";
  return { usage, content: [{ type: "text", text: `(mock) ${did} There is no model behind this mock.` }] };
}

async function fetchText(path) {
  const response = await fetch(path, { cache: "no-store" });
  return response.ok ? response.text() : null;
}

export async function createMockSession({ target }) {
  // Every path in the site repository (FILES.txt), with real contents for the
  // fixtures (manifest.json, listed by scripts/serve.mjs) and a placeholder
  // for the rest (images, CSS), which the editor never reads.
  const list = ((await fetchText("dev/site/FILES.txt")) || "").split("\n").filter(Boolean);
  const fixtures = new Set(JSON.parse((await fetchText("dev/site/manifest.json")) || "[]"));
  const files = new Map();
  await Promise.all(
    list.map(async (path) => {
      const text = fixtures.has(path) ? await fetchText(`dev/site/${path.split("/").map(encodeURIComponent).join("/")}`) : null;
      files.set(path, text ?? `(placeholder for ${path})\n`);
    }),
  );
  // The editor's own repository, for Tom's notes (config.js, `notes`): a
  // notes branch appears with the first note.
  const notesFake = await createFakeGitHub({ owner: notesRepo.owner, repo: notesRepo.repo, files: new Map([["README.md", "# edit.thomaswhite.me\n"]]) });
  const fake = await createFakeGitHub({ owner: target.owner, repo: target.repo, files, ciReads: 3, workflowReads: 3, others: [notesFake] });

  let signedIn = true;
  const listeners = new Set();
  const user = { login: "ThomasWCode", userId: 172206513 };
  const notify = () => listeners.forEach((listener) => listener(signedIn ? user : null));
  const auth = {
    currentUser: () => (signedIn ? user : null),
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    completeSignInFromFragment: () => null,
    async getAccessToken() {
      if (!signedIn) throw new SignedOutError();
      return "mock-token";
    },
    signIn: () => location.reload(),
    async signOut() {
      signedIn = false;
      notify();
      return true;
    },
  };

  function mountPanel(app) {
    const status = h("p", { class: "dev-panel-status" }, "Fake GitHub, seeded from tests/fixtures/site.");
    const say = (text) => {
      status.textContent = text;
    };
    const panel = h(
      "details",
      // Closed on a phone, where open it would cover most of the page.
      { class: "dev-panel", open: !window.matchMedia("(max-width: 760px)").matches },
      h("summary", {}, "Mock GitHub"),
      status,
      button("Bot commits a PNG to edits", async () => {
        if (!fake.head("edits")) return say("There is no edits branch yet: save first.");
        await fake.commitAs("edits", { "tests/visual/site.visual.spec.mjs-snapshots/home-desktop-visual-chromium-win32.png": `pixels ${Date.now()}` }, { bot: true, message: "Regenerate Win32 visual baselines" });
        say("The baseline bot moved edits (PNG only): the next save still commits on top.");
      }, { small: true }),
      button("Another device edits this page", async () => {
        const entry = app.current;
        const branch = fake.head("edits") ? "edits" : "main";
        if (!entry || entry.status !== "ready") return;
        await fake.commitAs(branch, { [entry.path]: `${fake.fileAt(branch, entry.path)}<!-- edited elsewhere -->\n` });
        say(`${entry.path} changed on ${branch}: saving it now is a conflict.`);
      }, { small: true }),
      button("Main moves on", async () => {
        await fake.commitAs("main", { "docs/record.md": `${fake.fileAt("main", "docs/record.md")}\nA change merged elsewhere.\n` });
        say(fake.head("edits") ? "main has a newer commit: saved edits catch up on the next load, or with Update from main in Publish." : "main has a newer commit.");
      }, { small: true }),
      button("Next CI: browser job fails", () => {
        fake.settings.conclusions["Browser and visual tests"] = "failure";
        say("CI runs started from now fail the browser job.");
      }, { small: true }),
      button("Next CI passes", () => {
        fake.settings.conclusions["Browser and visual tests"] = "success";
        say("CI runs started from now pass.");
      }, { small: true }),
      button("Next push: author check fails", () => {
        fake.settings.authorCheck = "failure";
        say("The author check fails on the next pull request or push to it; Fix author check in Publish repairs it.");
      }, { small: true }),
      button("Merges conflict", () => {
        fake.settings.conflicts = !fake.settings.conflicts;
        say(fake.settings.conflicts ? "The pull request now conflicts with main." : "Conflicts cleared.");
      }, { small: true }),
      button("Another device adds a note", async () => {
        const text = notesFake.fileAt("notes", notesRepo.path);
        if (text === null) return say("There are no notes on GitHub yet: add one first.");
        await notesFake.commitAs("notes", { [notesRepo.path]: `${text}- [ ] Added on another device\n` });
        say("Another device saved a note: it is merged in with your next change, or at the next load.");
      }, { small: true }),
      button("Expire the token once", () => {
        fake.settings.expireNextRequest = true;
        say("The next GitHub request answers 401; the client refreshes and retries.");
      }, { small: true }),
    );
    document.body.append(panel);
  }

  // A stand-in for the Worker's AI suggestions: no network, no Claude.
  async function suggest(kind, changes) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const pages = changes.map((change) => change.file);
    const lines = changes.flatMap((change) => change.changes.map((line) => `${change.file}: ${line}`));
    return {
      title: `(mock suggestion) Edit ${pages.join(" and ")}`.slice(0, 72),
      body: kind === "pr" ? `A mock summary of ${lines.length} change(s) on ${pages.join(" and ")}.` : lines.slice(0, 4).join("\n"),
    };
  }

  // Ask Claude against the stand-in above, through the real SDK client.
  const anthropic = createFakeAnthropic({ delayMs: 40, otherwise: mockClaude });
  const claudeClient = () => createClaudeClient({ workerUrl: "https://claude.mock.invalid", fetch: anthropic.fetch, getAccessToken: (options) => auth.getAccessToken(options) });

  return { auth, fetch: (input, init) => fake.fetch(input, init), fake, mountPanel, suggest, anthropic, claudeClient };
}
