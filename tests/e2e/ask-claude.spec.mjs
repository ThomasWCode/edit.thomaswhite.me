import { expect, test } from "@playwright/test";
import { createFakeAnthropic } from "../../dev/fake-anthropic.js";
import { activeTarget } from "../../src/config.js";
import { gitBlobSha } from "../../src/github-client.js";
import { TARGET, createFake, frame, frameReady, openEditor, readFixture, typeAtEnd } from "./support.mjs";

const WORKER = "https://site-editor-auth.thomaswhite.workers.dev";
const LINE = "<p>Pick whatever sounds a bit interesting.</p>";
const view = (path, id = "toolu_1") => ({ type: "tool_use", id, name: "str_replace_based_edit_tool", input: { command: "view", path } });

// The Worker's /claude route, answered by the scripted Anthropic in
// dev/fake-anthropic.js. Each answer arrives whole, not streamed in pieces.
// The body goes on as bytes: an upload is multipart, with binary parts.
async function routeClaude(page, anthropic) {
  await page.route(`${WORKER}/claude/**`, async (route) => {
    const request = route.request();
    const cors = { "Access-Control-Allow-Origin": request.headers().origin || "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const response = await anthropic.fetch(request.url(), { method: request.method(), headers: request.headers(), body: request.postDataBuffer() ?? undefined });
    return route.fulfill({ status: response.status, headers: { ...Object.fromEntries(response.headers), ...cors }, body: await response.text() });
  });
}

async function send(page, text) {
  await page.locator(".claude-input").fill(text);
  await page.locator(".claude-actions button", { hasText: "Send" }).click();
}

test("Ask Claude changes a page with its tools, shows the cost, and keeps the conversation over a reload", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "text", text: "I'll read the page first." }, view("index.html")], stop_reason: "tool_use" },
      {
        content: [{ type: "tool_use", id: "toolu_2", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "index.html", old_str: LINE, new_str: "<p>Pick whatever sounds interesting.</p>" } }],
        stop_reason: "tool_use",
      },
      { content: [{ type: "thinking", thinking: "Done." }, { type: "text", text: "I changed one line of index.html." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });

  await page.locator("#claude-button").click();
  await expect(page.locator("#claude-panel")).toBeVisible();
  await expect(page.locator("#panel")).toBeHidden();
  await send(page, "Make the last line of the intro shorter.");

  await expect(page.locator(".claude-tool")).toHaveText(["Read index.html", "Changed index.html"]);
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("I changed one line of index.html.");
  await expect(frame(page).locator("p", { hasText: "Pick whatever sounds interesting." })).toBeVisible();
  // The change waits for review, left out of Save.
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  await expect(page.locator("#page-list .file-badge--claude")).toHaveCount(1);
  await expect(page.locator("#save-button")).toHaveText("Save");
  await expect(page.locator("#status-line")).toHaveText("Claude's changes to Home wait for your review in Ask Claude.");
  // Three responses of 100 input and 20 output tokens at Opus 5.5's prices.
  await expect(page.locator(".claude-total")).toHaveText("This conversation: $0.0024");
  await expect(page.locator(".claude-cost")).toHaveText("Opus 5.5, medium effort: $0.0024");

  // What reached the Worker: Tom's token, the request the plan describes, and his message.
  expect(anthropic.requests).toHaveLength(3);
  const [first, second] = anthropic.requests;
  expect(first.headers.get("x-github-token")).toBe("ghu_test");
  expect(first.headers.get("x-api-key")).toBeNull();
  expect(first.body).toMatchObject({ model: "claude-opus-5-5", output_config: { effort: "medium" }, thinking: { type: "adaptive", display: "summarized" } });
  expect(first.body.system).toMatch(/^You are editing Tom White's personal website/);
  expect(first.body.tools.map((tool) => tool.name)).toEqual(["str_replace_based_edit_tool", "search_site", "run_checks", "view_image", "place_upload", "prepare_media", "github"]);
  expect(first.body.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "(Tom has index.html open in the editor.)\nMake the last line of the intro shorter." }] },
  ]);
  // Claude read the working copy, numbered as the text editor tool shows it.
  const read = second.body.messages.at(-1).content[0];
  expect(read).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
  expect(read.content).toContain(LINE);
  expect(fake.requests.some((request) => request.method === "POST")).toBe(false);

  await page.reload();
  await expect(page.locator("#claude-panel")).toBeVisible();
  await expect(page.locator(".claude-tool")).toHaveText(["Read index.html", "Changed index.html"]);
  await expect(page.locator(".claude-total")).toHaveText("This conversation: $0.0024");
  await expect(frame(page).locator("p", { hasText: "Pick whatever sounds interesting." })).toBeVisible();
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");

  // The undo steps don't survive the reload, so typing and Undo can't end the review.
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds interesting." }), " Really.");
  await page.keyboard.press("Enter");
  await page.locator("#undo-button").click();
  await expect(frame(page).locator("p", { hasText: "Pick whatever sounds interesting." })).not.toContainText("Really.");
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  await expect(page.locator("#save-button")).toHaveText("Save");
});

test("past the undo limit, undoing every step left can't end a review: the state before Claude is gone", async ({ page }) => {
  const fake = await createFake();
  // 51 changes, one more than the 50 undo steps kept.
  const bang = (count) => `interesting.${"!".repeat(count)}</p>`;
  const changes = Array.from({ length: 51 }, (_, index) => ({
    type: "tool_use",
    id: `toolu_${index + 1}`,
    name: "str_replace_based_edit_tool",
    input: { command: "str_replace", path: "index.html", old_str: bang(index), new_str: bang(index + 1) },
  }));
  const anthropic = createFakeAnthropic({
    turns: [
      { content: changes, stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await send(page, "Add some excitement.");
  // Each change renders the preview again and waits for it to load: 51 take
  // about 9 seconds in Firefox, too close to the usual 10.
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Done.", { timeout: 30_000 });
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");

  for (let step = 0; step < 50; step += 1) await page.locator("#undo-button").click();
  await expect(page.locator("#undo-button")).toBeDisabled();
  // Claude's first change is still there, and still waits for review.
  await expect(frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting.!" })).toBeVisible();
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  await expect(page.locator("#save-button")).toHaveText("Save");
});

test("a search whose expression backtracks for ever is stopped at its budget, and the editor keeps working", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "tool_use", id: "toolu_1", name: "search_site", input: { pattern: "(.+)+NO_MATCH", regex: true } }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "I'll search for plain text instead." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  // The longest the main thread goes without running a timer.
  await page.evaluate(() => {
    let last = globalThis.performance.now();
    globalThis.longestGap = 0;
    globalThis.setInterval(() => {
      const now = globalThis.performance.now();
      globalThis.longestGap = Math.max(globalThis.longestGap, now - last);
      last = now;
    }, 50);
  });
  await send(page, "Find every mention of something.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("I'll search for plain text instead.");
  await expect(page.locator(".claude-tool--error")).toHaveText(/^Searched for “\(\.\+\)\+NO_MATCH”: refused\. The search took over 2 seconds/);
  // The worker ground for two seconds; the editor never stalled meanwhile.
  expect(await page.evaluate(() => globalThis.longestGap)).toBeLessThan(500);
  const result = anthropic.requests[1].body.messages.at(-1).content[0];
  expect(result).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1", is_error: true });
  expect(result.content).toMatch(/^The search took over 2 seconds and was stopped\./);
});

const storedConversations = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = globalThis.indexedDB.open("siteEditor.claude", 1);
        request.onsuccess = () => {
          const all = request.result.transaction("conversations").objectStore("conversations").getAll();
          all.onsuccess = () => resolve(all.result.length);
        };
      }),
  );

test("a fast second Send makes no second request, and Sign out clears the stored conversation", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({ turns: [{ content: [{ type: "text", text: "Hello." }], stop_reason: "end_turn" }] });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  // Both presses in one tick, before the first send has awaited anything.
  await page.evaluate(() => {
    const input = document.querySelector(".claude-input");
    const press = () => input.dispatchEvent(new globalThis.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    input.value = "Hi.";
    press();
    input.value = "Hi again.";
    press();
  });
  await expect(page.locator(".claude-item--assistant .claude-text")).toHaveText(["Hello."]);
  await expect(page.locator(".claude-actions button", { hasText: "Send" })).toBeEnabled();
  expect(anthropic.requests).toHaveLength(1);
  await expect(page.locator(".claude-note")).toHaveCount(0);
  expect(await storedConversations(page)).toBe(1);

  await page.locator("#account-summary").click();
  await page.locator("#sign-out-button").click();
  await expect(page.locator("#signin-view")).toBeVisible();
  expect(await storedConversations(page)).toBe(0);
});

test("Claude's changes are reviewed: a page accepted and saved as Tom's edit, a new page and a private file rejected", async ({ page }) => {
  const fake = await createFake();
  const record = readFixture("docs/record.md");
  const interests = record.split("\n").find((line) => line.startsWith("- Interests:"));
  const edit = (id, input) => ({ type: "tool_use", id, name: "str_replace_based_edit_tool", input });
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [
          edit("toolu_1", { command: "str_replace", path: "index.html", old_str: LINE, new_str: "<p>Pick whatever sounds interesting.</p>" }),
          edit("toolu_2", { command: "create", path: "talks.html", file_text: '---\npermalink: /talks/\n---\n<main id="main-content"><h1>Talks</h1></main>\n' }),
          edit("toolu_3", { command: "str_replace", path: "docs/record.md", old_str: interests, new_str: `${interests} Chess.` }),
        ],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "Three files changed." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await send(page, "Tidy the intro, add a talks page and note chess in the Record.");

  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (3 files)");
  await expect(page.locator(".claude-note", { hasText: "Claude changed docs/record.md, a private file." })).toBeVisible();
  const row = (path) => page.locator(".claude-review-file").filter({ has: page.locator(`.claude-review-name[title="${path}"]`) });
  await expect(row("talks.html").locator(".file-badge--claude-flag")).toHaveText("new page");
  await expect(row("docs/record.md").locator(".file-badge--claude-flag")).toHaveText("private");
  // A flagged file is accepted or rejected only from its review.
  await expect(row("docs/record.md").locator("button")).toHaveText(["Review"]);
  await expect(row("index.html").locator("button")).toHaveText(["Review", "Accept", "Reject"]);

  // The new page: reviewed, then rejected, so it goes.
  await row("talks.html").locator("button", { hasText: "Review" }).click();
  const dialog = page.locator("#review-dialog");
  await expect(dialog.locator(".notice--warning")).toContainText("tests/support/page-manifest.mjs");
  await expect(dialog.locator(".hunk-row--add")).toContainText(['+ <main id="main-content"><h1>Talks</h1></main>']);
  await dialog.locator(".dialog-actions button", { hasText: "Reject (remove the file)" }).click();
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (2 files)");
  await expect(page.locator("#page-list .file-link-label", { hasText: "Talks" })).toHaveCount(0);

  // Home accepted: an ordinary unsaved change, saved with the Record still waiting.
  await row("index.html").locator("button", { hasText: "Accept" }).click();
  await expect(page.locator("#save-button")).toHaveText("Save (1)");
  await page.locator("#save-button").click();
  await expect(page.locator("#save-dialog")).toContainText("Claude's changes to Record wait for your review, so they aren't in this save.");
  await page.locator("#save-dialog .dialog-actions .button--primary").click();
  await expect(page.locator("#save-dialog")).toBeHidden();
  await expect(page.locator("#status-line")).toHaveText("Claude's changes to Record wait for your review in Ask Claude.");
  const [tree] = fake.requests.filter((request) => request.method === "POST" && request.path === "/git/trees");
  expect(tree.body.tree.map((file) => file.path)).toEqual(["index.html"]);
  expect(tree.body.tree[0].content).toBe(readFixture("index.html").replace(LINE, "<p>Pick whatever sounds interesting.</p>"));

  // The Record rejected: back as it was, nothing left to save or review.
  await row("docs/record.md").locator("button", { hasText: "Review" }).click();
  await expect(dialog.locator(".hunk-row--add")).toContainText([`+ ${interests} Chess.`]);
  await dialog.locator(".dialog-actions button", { hasText: "Reject" }).click();
  await expect(page.locator(".claude-review")).toBeHidden();
  await expect(page.locator("#save-button")).toHaveText("Save");
  await expect(page.locator("#record-list .file-badge")).toHaveCount(0);
});

test("the preview shows a stylesheet Claude changed from its working copy: over a reload, until Reject, and once saved, read from edits after a reload", async ({ page }) => {
  const fake = await createFake();
  const placeholder = "(placeholder for CSS/general.css)";
  const rule = 'main { outline: 7px solid rgb(1, 2, 3); background-image: url("/Images/apple-day.png"); }';
  const restyle = (id) => ({
    content: [{ type: "tool_use", id, name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "CSS/general.css", old_str: placeholder, new_str: rule } }],
    stop_reason: "tool_use",
  });
  const anthropic = createFakeAnthropic({
    turns: [
      restyle("toolu_1"),
      { content: [{ type: "text", text: "Outlined." }], stop_reason: "end_turn" },
      restyle("toolu_2"),
      { content: [{ type: "text", text: "Outlined again." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  const stylesheet = frame(page).locator('link[rel="stylesheet"][href*="general.css"], link[rel="stylesheet"][href^="blob:"]').first();
  const main = frame(page).locator("main");
  const outline = () => main.evaluate((element) => element.ownerDocument.defaultView.getComputedStyle(element).outlineColor);
  const styled = async () => {
    await frameReady(page);
    await expect(stylesheet).toHaveAttribute("href", /^blob:/);
    await expect.poll(outline).toBe("rgb(1, 2, 3)");
    // A blob: URL has no folder: the address is made absolute on the site.
    expect(await main.evaluate((element) => element.ownerDocument.defaultView.getComputedStyle(element).backgroundImage)).toBe(`url("${TARGET.assets}/Images/apple-day.png")`);
  };

  // Changed while Home is open: Home is drawn again with it.
  await page.locator("#claude-button").click();
  await send(page, "Outline the page.");
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  await styled();

  // Still waiting for review after a reload.
  await page.reload();
  await styled();

  // Rejected: the stylesheet as edits has it again (still the editor's copy, as the file is open in it).
  const row = page.locator(".claude-review-file").filter({ has: page.locator('.claude-review-name[title="CSS/general.css"]') });
  await row.locator("button", { hasText: "Reject" }).click();
  await expect(page.locator(".claude-review")).toBeHidden();
  await frameReady(page);
  await expect.poll(outline).not.toBe("rgb(1, 2, 3)");

  // Accepted and saved: shown from edits, as the site has it only once published, over a reload too.
  await send(page, "Outline it after all.");
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  await row.locator("button", { hasText: "Accept" }).click();
  await page.locator("#save-button").click();
  await page.locator("#save-dialog .dialog-actions .button--primary").click();
  await expect(page.locator("#save-dialog")).toBeHidden();
  await styled();
  // Saved, it is no longer a working copy: after a reload it is read from edits, as main and edits differ on it.
  const saved = await gitBlobSha(`${rule}\n`);
  const read = () => fake.requests.filter((request) => request.method === "GET" && request.path === `/git/blobs/${saved}`).length;
  const before = read();
  await page.reload();
  await styled();
  expect(read()).toBeGreaterThan(before);
  await expect(page.locator(".claude-review")).toBeHidden();
});

test("a stylesheet Claude changed that the open page doesn't link leaves the page as drawn", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [{ type: "tool_use", id: "toolu_1", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "CSS/blog.css", old_str: "(placeholder for CSS/blog.css)", new_str: "main { outline: 7px solid rgb(1, 2, 3); }" } }],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "Outlined the blog." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  // A mark on the frame's document, which a redraw would replace.
  await frame(page).locator("body").evaluate((body) => body.setAttribute("data-test-drawn", "once"));
  await page.locator("#claude-button").click();
  await send(page, "Outline the blog.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Outlined the blog.");
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  await expect(frame(page).locator("body")).toHaveAttribute("data-test-drawn", "once");
});

test("a stylesheet Claude changed shows an image it placed from the image's bytes, not from the site that hasn't got it yet, over a reload", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [
          { type: "tool_use", id: "toolu_1", name: "place_upload", input: { upload: "u1", path: "Images/banner.png" } },
          {
            type: "tool_use",
            id: "toolu_2",
            name: "str_replace_based_edit_tool",
            input: { command: "str_replace", path: "CSS/general.css", old_str: "(placeholder for CSS/general.css)", new_str: 'main { background-image: url("../Images/banner.png"); }' },
          },
        ],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "The banner is behind the page." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  const png = await squarePng(page, 24);
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: png });
  await send(page, "Put this behind the page.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("The banner is behind the page.");

  const main = frame(page).locator("main");
  // The image the stylesheet loads: a blob: URL, which loads as the placed
  // 24-pixel square (the CSP's connect-src leaves blob: out, so it is loaded
  // as an image, not fetched).
  const shownWidth = async () => {
    await frameReady(page);
    const background = await main.evaluate((element) => element.ownerDocument.defaultView.getComputedStyle(element).backgroundImage);
    if (!background.startsWith('url("blob:')) return background;
    return page.evaluate(async (url) => {
      const image = document.createElement("img");
      image.src = url;
      await image.decode();
      return image.naturalWidth;
    }, background.slice(5, -2));
  };
  await expect.poll(shownWidth).toBe(24);
  // Its bytes are kept, so a reload shows it the same way.
  await page.reload();
  await expect.poll(shownWidth).toBe(24);
});

test("an image saved but not yet published is read from edits after a reload, for the page and the stylesheets that name it", async ({ page }) => {
  const fake = await createFake();
  const figure = '<img src="/Images/banner.png" alt="A banner" width="24" height="24">';
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [
          { type: "tool_use", id: "toolu_1", name: "place_upload", input: { upload: "u1", path: "Images/banner.png" } },
          { type: "tool_use", id: "toolu_2", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "index.html", old_str: LINE, new_str: `${LINE}\n${figure}` } },
          {
            type: "tool_use",
            id: "toolu_3",
            name: "str_replace_based_edit_tool",
            input: { command: "str_replace", path: "CSS/index.css", old_str: "(placeholder for CSS/index.css)", new_str: 'main { background-image: url("../Images/banner.png"); }' },
          },
        ],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "The banner is in the page and behind it." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  const png = await squarePng(page, 24);
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: png });
  await send(page, "Put this in the page and behind it.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("The banner is in the page and behind it.");

  // Accepted and saved: on edits, not on the site until Publish.
  const row = (path) => page.locator(".claude-review-file").filter({ has: page.locator(`.claude-review-name[title="${path}"]`) });
  await row("Images/banner.png").locator("button", { hasText: "Review" }).click();
  await page.locator("#review-dialog .dialog-actions button", { hasText: "Accept" }).click();
  await row("index.html").locator("button", { hasText: "Accept" }).click();
  await row("CSS/index.css").locator("button", { hasText: "Accept" }).click();
  await expect(page.locator(".claude-review")).toBeHidden();
  await page.locator("#save-button").click();
  await page.locator("#save-dialog .dialog-actions .button--primary").click();
  await expect(page.locator("#save-dialog")).toBeHidden();
  await expect(page.locator("#save-button")).toHaveText("Save");
  await expect(page.locator("#status-line")).not.toHaveText("Working on GitHub…");
  expect(Buffer.from(fake.fileAt("edits", "Images/banner.png"))).toEqual(png);

  // After a reload the tab no longer has its bytes: they are read from edits by the blob's SHA.
  const sha = await gitBlobSha(png);
  const reads = () => fake.requests.filter((request) => request.method === "GET" && request.path === `/git/blobs/${sha}`).length;
  const before = reads();
  await page.reload();
  await frameReady(page);
  const image = frame(page).locator('img[alt="A banner"]');
  await expect(image).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => image.evaluate((element) => element.naturalWidth)).toBe(24);
  const main = frame(page).locator("main");
  await expect.poll(() => main.evaluate((element) => element.ownerDocument.defaultView.getComputedStyle(element).backgroundImage)).toMatch(/^url\("blob:/);
  expect(reads()).toBe(before + 1);

  // Opening Home from another page while its image is read (only Home and
  // CSS/index.css, which only Home links, name it): the other page is hidden
  // meanwhile, so nothing typed into it can reach Home.
  await page.locator("#page-list .file-link", { hasText: "Physics & Ideas" }).first().click();
  await frameReady(page);
  await page.reload();
  await frameReady(page);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const blob = (url) => new URL(url).pathname.endsWith(`/git/blobs/${sha}`);
  await page.route(blob, async (route) => {
    await held;
    await route.fallback();
  });
  await page.locator("#page-list .file-link", { hasText: "Home" }).first().click();
  await expect(page.locator("#frame-wrap")).toBeHidden();
  await expect(page.locator("#stage-message")).toHaveText("Loading Home…");
  release();
  await expect(page.locator("#frame-wrap")).toBeVisible();
  await frameReady(page);
  await expect(image).toHaveAttribute("src", /^blob:/);
  await expect(page.locator("#stage-message")).toHaveText("");
});

// The edits branch, made from main as the editor's first Save makes it.
const makeEdits = (fake) =>
  fake.fetch(`https://api.github.com/repos/${TARGET.owner}/${TARGET.repo}/git/refs`, {
    method: "POST",
    headers: { Authorization: "Bearer ghu_test", "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "refs/heads/edits", sha: fake.head("main") }),
  });

test("saved media is found by its name: from a stylesheet's own folder, and percent-encoded", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await makeEdits(fake);
  const figure = '<img src="/Images/my%20photo.png" alt="Mine" width="24" height="24">';
  await fake.commitAs("edits", {
    "Images/my photo.png": "pixels one",
    "CSS/hero.png": "pixels two",
    "index.html": fake.fileAt("main", "index.html").replace(LINE, `${LINE}\n${figure}`),
    "CSS/index.css": "main { background-image: url(hero.png); }\n",
  });
  await page.reload();
  await frameReady(page);
  await expect(frame(page).locator('img[alt="Mine"]')).toHaveAttribute("src", /^blob:/);
  const main = frame(page).locator("main");
  await expect.poll(() => main.evaluate((element) => element.ownerDocument.defaultView.getComputedStyle(element).backgroundImage)).toMatch(/^url\("blob:/);
});

test("a page Claude changed to name saved media isn't drawn over another page Tom opened while the media was read", async ({ page }) => {
  const fake = await createFake();
  const figure = '<img src="/Images/later.png" alt="Later" width="24" height="24">';
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "tool_use", id: "toolu_1", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "index.html", old_str: LINE, new_str: `${LINE}\n${figure}` } }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Added the picture." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  // Saved on edits from another device, not yet published, and named by no page yet.
  await makeEdits(fake);
  await fake.commitAs("edits", { "Images/later.png": "pixels" });
  await page.reload();
  await frameReady(page);
  let release;
  let asked;
  const held = new Promise((resolve) => (release = resolve));
  const reading = new Promise((resolve) => (asked = resolve));
  const sha = await gitBlobSha("pixels");
  await page.route((url) => new URL(url).pathname.endsWith(`/git/blobs/${sha}`), async (route) => {
    asked();
    await held;
    await route.fallback();
  });
  await page.locator("#claude-button").click();
  await send(page, "Add the later picture to the intro.");
  await reading;
  // While Home's picture is read, Tom opens another page, which is drawn.
  await page.locator("#page-list .file-link", { hasText: "Physics & Ideas" }).first().click();
  await frameReady(page);
  release();
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Added the picture.");
  await frameReady(page);
  await expect(frame(page).locator('img[alt="Later"]')).toHaveCount(0);
  await expect(page.locator('#page-list [aria-current="page"]')).toContainText("Physics & Ideas");
});

test("Save's checks judge the site as the commit leaves it: a link to a page still waiting for review is missing", async ({ page }) => {
  const fake = await createFake();
  const edit = (id, input) => ({ type: "tool_use", id, name: "str_replace_based_edit_tool", input });
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [
          edit("toolu_1", { command: "create", path: "talks.html", file_text: "---\npermalink: /talks/\n---\n\n<!doctype html>\n<html><head><title>Talks</title></head><body><main id=\"main-content\"><h1>Talks</h1></main></body></html>\n" }),
          edit("toolu_2", { command: "str_replace", path: "index.html", old_str: LINE, new_str: '<p>Pick whatever sounds a bit interesting, or see <a href="/talks/">my talks</a>.</p>' }),
        ],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "Added a talks page and a link to it." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await send(page, "Add a talks page and link to it from Home.");
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (2 files)");
  const row = (path) => page.locator(".claude-review-file").filter({ has: page.locator(`.claude-review-name[title="${path}"]`) });

  // Home accepted, the new page still waiting: the link would point at nothing.
  await row("index.html").locator("button", { hasText: "Accept" }).click();
  await page.locator("#save-button").click();
  const save = page.locator("#save-dialog");
  await expect(save).toContainText("“/talks/” is not a page or a file in the site repository.");
  await expect(save.locator(".dialog-actions .button--primary")).toBeDisabled();
  await save.locator(".dialog-actions button", { hasText: "Cancel" }).click();

  // The page accepted too: both go in one save, and the link is found.
  await row("talks.html").locator("button", { hasText: "Review" }).click();
  await page.locator("#review-dialog .dialog-actions button", { hasText: "Accept" }).click();
  await expect(page.locator(".claude-review")).toBeHidden();
  await page.locator("#save-button").click();
  await expect(save).not.toContainText("is not a page or a file");
  await expect(save.locator(".dialog-actions .button--primary")).toHaveText("Save 2 files");
  await expect(save.locator(".dialog-actions .button--primary")).toBeEnabled();
});

test("a block is quoted from its toolbar into the next message, and a refused tool call says why", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [{ type: "tool_use", id: "toolu_1", name: "str_replace_based_edit_tool", input: { command: "create", path: "worker/index.mjs", file_text: "x" } }],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "That needs a Claude Code session." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();

  await frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).click();
  await page.locator(".edit-toolbar-button", { hasText: "Quote" }).click();
  await expect(page.locator(".claude-quote-chip")).toContainText("Pick whatever sounds a bit interesting.");
  await send(page, "Is this too casual?");

  await expect(page.locator(".claude-tool--error")).toContainText("Created worker/index.mjs: refused.");
  await expect(page.locator(".claude-quote-chip")).toHaveCount(0);
  await expect(page.locator(".claude-item--user .claude-quote")).toContainText("index.html (a paragraph)");
  expect(anthropic.requests[0].body.messages[0].content[0]).toEqual({
    type: "text",
    text: "Quoted from index.html (a paragraph):\n<quote>\nPick whatever sounds a bit interesting.\n</quote>",
  });
  await expect(page.locator("#save-button")).toHaveText("Save");
});

test("an attached image is sent to Claude, placed by it, shown in the page, reviewed and saved as its exact bytes", async ({ page }) => {
  const fake = await createFake();
  const edit = (id, input) => ({ type: "tool_use", id, name: "str_replace_based_edit_tool", input });
  const figure = '<img src="/Images/square.png" alt="A green square" width="40" height="30">';
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [
          { type: "tool_use", id: "toolu_1", name: "place_upload", input: { upload: "u1", path: "Images/square.png" } },
          edit("toolu_2", { command: "str_replace", path: "index.html", old_str: LINE, new_str: `${LINE}\n${figure}` }),
        ],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "Placed the square under the intro." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  // A real 40×30 PNG, drawn by the browser.
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: 40, height: 30 });
    const context = canvas.getContext("2d");
    context.fillStyle = "#214e3b";
    context.fillRect(0, 0, 40, 30);
    return canvas.toDataURL("image/png");
  });
  const png = Buffer.from(dataUrl.split(",")[1], "base64");

  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "square.png", mimeType: "image/png", buffer: png });
  await expect(page.locator(".claude-attach-chip")).toContainText("square.png");
  await send(page, "Put this square under the intro.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Placed the square under the intro.");
  await expect(page.locator(".claude-attach-chip")).toHaveCount(0);
  await expect(page.locator(".claude-upload")).toHaveText(["u1: square.png"]);

  // Sent through the Files API, then named and shown to Claude in Tom's message.
  const [uploaded] = anthropic.requests.filter((request) => request.path.endsWith("/v1/files"));
  expect(uploaded.method).toBe("POST");
  const first = anthropic.requests.find((request) => request.body);
  expect(first.body.messages[0].content.slice(0, 2)).toEqual([
    { type: "text", text: "Upload u1: square.png (image/png, 1 KB, 40×30)." },
    { type: "image", source: { type: "file", file_id: "file_fake1" } },
  ]);
  expect(first.body.tools.map((tool) => tool.name)).toContain("place_upload");

  // The page shows the placed file from its bytes, before it is on the site.
  const image = frame(page).locator('img[alt="A green square"]');
  await expect(image).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => image.evaluate((element) => element.naturalWidth)).toBe(40);

  // Reviewed: a new file is accepted only from its review, which shows it.
  const row = (path) => page.locator(".claude-review-file").filter({ has: page.locator(`.claude-review-name[title="${path}"]`) });
  await expect(row("Images/square.png").locator(".file-badge--claude-flag")).toHaveText("new file");
  await row("Images/square.png").locator("button", { hasText: "Review" }).click();
  const dialog = page.locator("#review-dialog");
  await expect(dialog.locator(".binary-media")).toBeVisible();
  await dialog.locator(".dialog-actions button", { hasText: "Accept" }).click();
  await row("index.html").locator("button", { hasText: "Accept" }).click();
  await expect(page.locator(".claude-review")).toBeHidden();

  await page.locator("#save-button").click();
  const save = page.locator("#save-dialog");
  await expect(save.locator(".dialog-actions .button--primary")).toHaveText("Save 2 files");
  await save.locator(".dialog-actions .button--primary").click();
  await expect(save).toBeHidden();
  await expect(page.locator("#save-button")).toHaveText("Save");
  await expect(page.locator("#status-line")).not.toHaveText("Working on GitHub…");
  expect(Buffer.from(fake.fileAt("edits", "Images/square.png"))).toEqual(png);
  expect(fake.fileAt("edits", "index.html")).toContain(figure);
  // Still shown from its bytes: the site has it only once published.
  await expect(image).toHaveAttribute("src", /^blob:/);

  // Saved, its bytes are GitHub's: Claude can still look at it.
  anthropic.script([
    { content: [{ type: "tool_use", id: "toolu_3", name: "view_image", input: { path: "Images/square.png" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Still green." }], stop_reason: "end_turn" },
  ]);
  await send(page, "Look at the square again.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Still green.");
  const looked = anthropic.requests.at(-1).body.messages.at(-1).content.find((block) => block.type === "tool_result");
  expect(looked.is_error).toBeFalsy();
  expect(looked.content[1].source.data).toBe(png.toString("base64"));
});

// The keys of one of the file store's object stores (src/file-store.js).
const fileStoreKeys = (page, name) =>
  page.evaluate(
    (name) =>
      new Promise((resolve) => {
        const request = globalThis.indexedDB.open("siteEditor.files", 1);
        request.onsuccess = () => {
          const keys = request.result.transaction(name).objectStore(name).getAllKeys();
          keys.onsuccess = () => resolve(keys.result.map(String));
        };
      }),
    name,
  );

test("a placed file outlives a reload, Reject removes its bytes, and New conversation deletes the upload", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "tool_use", id: "toolu_1", name: "place_upload", input: { upload: "u1", path: "Images/notes.png" } }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Placed it." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: 20, height: 20 });
    return canvas.toDataURL("image/png");
  });
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "notes.png", mimeType: "image/png", buffer: Buffer.from(dataUrl.split(",")[1], "base64") });
  await send(page, "Place this as Images/notes.png.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Placed it.");
  expect(await fileStoreKeys(page, "uploads")).toHaveLength(1);
  expect(await fileStoreKeys(page, "working")).toEqual([expect.stringMatching(/:Images\/notes\.png$/)]);

  // Over a reload the file still waits for review, its bytes still shown.
  await page.reload();
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  await page.locator("#other-list .file-link").click();
  await expect(page.locator("#binary-view .binary-media")).toBeVisible();
  await expect(page.locator("#binary-view")).toContainText("Images/notes.png: image/png");

  // Rejected: the file and its bytes go.
  const row = page.locator(".claude-review-file").filter({ has: page.locator('.claude-review-name[title="Images/notes.png"]') });
  await row.locator("button", { hasText: "Review" }).click();
  await page.locator("#review-dialog .dialog-actions button", { hasText: "Reject" }).click();
  await expect(page.locator(".claude-review")).toBeHidden();
  await expect(page.locator("#other-list .file-link")).toHaveCount(0);
  await expect.poll(() => fileStoreKeys(page, "working")).toEqual([]);

  // New conversation deletes the upload from Anthropic and from the browser.
  await page.locator(".claude-actions button", { hasText: "New conversation" }).click();
  await page.locator("#confirm-dialog .dialog-actions .button--primary").click();
  await expect.poll(() => anthropic.requests.filter((request) => request.method === "DELETE").map((request) => request.path)).toEqual(["/claude/v1/files/file_fake1"]);
  await expect.poll(() => fileStoreKeys(page, "uploads")).toEqual([]);
});

test("where IndexedDB refuses a Blob (as WebKit can), an upload and a placed file are kept as bytes and outlive a reload", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "tool_use", id: "toolu_1", name: "place_upload", input: { upload: "u1", path: "Images/notes.png" } }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Placed it." }], stop_reason: "end_turn" },
    ],
  });
  // WebKit's refusal, in every engine.
  await page.addInitScript(() => {
    const put = globalThis.IDBObjectStore.prototype.put;
    globalThis.IDBObjectStore.prototype.put = function (value, key) {
      if (value?.blob instanceof globalThis.Blob) throw new globalThis.DOMException("Error preparing Blob/File data to be stored in object store", "UnknownError");
      return put.call(this, value, key);
    };
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "notes.png", mimeType: "image/png", buffer: await squarePng(page, 20) });
  await send(page, "Place this as Images/notes.png.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Placed it.");
  expect(await fileStoreKeys(page, "uploads")).toHaveLength(1);
  expect(await fileStoreKeys(page, "working")).toEqual([expect.stringMatching(/:Images\/notes\.png$/)]);

  // Over a reload its bytes come back as the picture.
  await page.reload();
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  await page.locator("#other-list .file-link").click();
  await expect(page.locator("#binary-view")).toContainText("Images/notes.png: image/png");
  await expect.poll(() => page.locator("#binary-view .binary-media").evaluate((element) => element.naturalWidth)).toBe(20);
});

// A square PNG of `size` pixels, drawn by the browser.
const squarePng = async (page, size) =>
  Buffer.from(
    (
      await page.evaluate((size) => {
        const canvas = document.createElement("canvas");
        Object.assign(canvas, { width: size, height: size });
        return canvas.toDataURL("image/png");
      }, size)
    ).split(",")[1],
    "base64",
  );

test("two tabs sharing a conversation keep each upload's own original, so Claude places the file it saw", async ({ page, context }) => {
  const fake = await createFake();
  const said = (text) => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });
  const first = createFakeAnthropic({
    turns: [said("Got it."), { content: [{ type: "tool_use", id: "toolu_1", name: "place_upload", input: { upload: "u1", path: "Images/first.png" } }], stop_reason: "tool_use" }, said("Placed it.")],
  });
  const second = createFakeAnthropic({ turns: [said("Got it too.")] });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, first) });
  const other = await context.newPage();
  await openEditor(other, fake, { beforeLoad: (page) => routeClaude(page, second) });

  // Each tab names its upload u1: the conversation each holds has none yet.
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "first.png", mimeType: "image/png", buffer: await squarePng(page, 20) });
  await send(page, "Keep this one.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Got it.");
  await other.locator("#claude-button").click();
  await other.locator(".claude-picker").setInputFiles({ name: "second.png", mimeType: "image/png", buffer: await squarePng(other, 30) });
  await send(other, "And this one.");
  await expect(other.locator(".claude-item--assistant .claude-text").last()).toHaveText("Got it too.");
  await expect(other.locator(".claude-upload")).toHaveText(["u1: second.png"]);

  // The first tab's u1 is still its own 20-pixel square.
  await send(page, "Place it as Images/first.png.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Placed it.");
  await page.locator("#other-list .file-link").click();
  await expect.poll(() => page.locator("#binary-view .binary-media").evaluate((element) => element.naturalWidth)).toBe(20);
  expect(await fileStoreKeys(page, "uploads")).toHaveLength(2);
});

test("a duplicated tab takes an id of its own: it starts with the placed files it was copied with, and never sweeps the other tab's", async ({ page, context }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "tool_use", id: "toolu_1", name: "place_upload", input: { upload: "u1", path: "Images/kept.png" } }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Placed it." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "kept.png", mimeType: "image/png", buffer: await squarePng(page, 20) });
  await send(page, "Place it as Images/kept.png.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Placed it.");
  const id = await page.evaluate(() => globalThis.sessionStorage.getItem("siteEditor.tab"));
  const kept = expect.stringMatching(new RegExp(`:${id}:Images/kept\\.png$`));
  await expect.poll(() => fileStoreKeys(page, "working")).toEqual([kept]);

  // A tab duplicated before the file was placed: the same id, no working
  // copy naming it. Its start (and a reload) leaves the first tab's file be.
  const early = await context.newPage();
  await early.addInitScript((id) => {
    if (globalThis.sessionStorage.getItem("test.seeded")) return;
    globalThis.sessionStorage.setItem("siteEditor.tab", id);
    globalThis.sessionStorage.setItem("test.seeded", "1");
  }, id);
  await openEditor(early, fake);
  await early.reload();
  await expect(frame(early).locator("h1")).toHaveText("Hi, I’m Tom.");
  expect(await fileStoreKeys(page, "working")).toContainEqual(kept);
  expect(await early.evaluate(() => globalThis.sessionStorage.getItem("siteEditor.tab"))).not.toBe(id);

  // A tab duplicated after: all of its sessionStorage, so it has the file too,
  // shown from bytes of its own.
  const copied = await page.evaluate(() => Object.entries(globalThis.sessionStorage));
  const late = await context.newPage();
  await late.addInitScript((copied) => {
    if (globalThis.sessionStorage.getItem("test.seeded")) return;
    for (const [key, value] of copied) globalThis.sessionStorage.setItem(key, value);
    globalThis.sessionStorage.setItem("test.seeded", "1");
  }, copied);
  await openEditor(late, fake);
  const lateId = await late.evaluate(() => globalThis.sessionStorage.getItem("siteEditor.tab"));
  expect(lateId).not.toBe(id);
  await late.locator("#other-list .file-link").click();
  await expect.poll(() => late.locator("#binary-view .binary-media").evaluate((element) => element.naturalWidth)).toBe(20);
  await expect.poll(() => fileStoreKeys(page, "working")).toEqual(expect.arrayContaining([kept, expect.stringMatching(new RegExp(`:${lateId}:Images/kept\\.png$`))]));

  // The first tab still has its file over a reload.
  await page.reload();
  await page.locator("#other-list .file-link").click();
  await expect.poll(() => page.locator("#binary-view .binary-media").evaluate((element) => element.naturalWidth)).toBe(20);
});

test("view_image shows a placed image larger than Claude may see scaled down, as the history keeps it", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "tool_use", id: "toolu_1", name: "place_upload", input: { upload: "u1", path: "Images/wide.png" } }], stop_reason: "tool_use" },
      { content: [{ type: "tool_use", id: "toolu_2", name: "view_image", input: { path: "Images/wide.png" } }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Seen it." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  const wide = Buffer.from(
    (
      await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        Object.assign(canvas, { width: 3000, height: 20 });
        return canvas.toDataURL("image/png");
      })
    ).split(",")[1],
    "base64",
  );
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "wide.png", mimeType: "image/png", buffer: wide });
  await send(page, "Place this and look at it.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Seen it.");
  const looked = anthropic.requests.at(-1).body.messages.at(-1).content.find((block) => block.type === "tool_result");
  expect(looked.content[0].text).toMatch(/, shown scaled down to 2576×17\)$/);
  // A PNG's width and height are in its IHDR chunk, from byte 16.
  const shown = Buffer.from(looked.content[1].source.data, "base64");
  expect([shown.readUInt32BE(16), shown.readUInt32BE(20)]).toEqual([2576, 17]);
  // The placed file itself keeps every pixel.
  await page.locator("#other-list .file-link").click();
  await expect.poll(() => page.locator("#binary-view .binary-media").evaluate((element) => element.naturalWidth)).toBe(3000);
});

// Claude places an upload, then asks Prepare media for its web copies.
const mediaTurns = (done) => [
  { content: [{ type: "tool_use", id: "toolu_1", name: "place_upload", input: { upload: "u1", path: "Images/talk.png" } }], stop_reason: "tool_use" },
  { content: [{ type: "tool_use", id: "toolu_2", name: "prepare_media", input: { items: [{ source: "Images/talk.png", widths: [960, 480] }] } }], stop_reason: "tool_use" },
  { content: [{ type: "text", text: done }], stop_reason: "end_turn" },
];
const mediaResult = (anthropic) => anthropic.requests.at(-1).body.messages.at(-1).content.find((block) => block.type === "tool_result");

test("Prepare media, once Tom agrees: the placed original goes to editor-media, and the copies wait for review and are saved as Tom's", async ({ page }) => {
  test.slow();
  // The run is still going at its first listing, so its link shows.
  const fake = await createFake({ workflowReads: 2 });
  const anthropic = createFakeAnthropic({ turns: mediaTurns("Made the web copies.") });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  const png = await squarePng(page, 40);
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "talk.png", mimeType: "image/png", buffer: png });
  await send(page, "Put this on the site with its web copies.");

  // Nothing leaves before Tom says so.
  const dialog = page.locator("#confirm-dialog");
  await expect(dialog).toContainText("Send this file to Prepare media?");
  await expect(dialog.locator(".media-sources li")).toHaveText([/^Images\/talk\.png · .*placed by Claude, not yet saved$/]);
  expect(fake.head("editor-media")).toBeNull();
  // The page's clock is moved on by hand through the polls' waits.
  await page.clock.install();
  await dialog.locator(".dialog-actions button", { hasText: "Send it" }).click();
  // The wait shows in the conversation for as long as the run lasts.
  await expect(page.locator(".claude-waiting")).toHaveText(/^Prepare media is running on GitHub/);
  // Once GitHub lists the run, the line links to it.
  await page.clock.runFor(5_000);
  await expect(page.locator(".claude-waiting a")).toHaveAttribute("href", /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+/);
  await page.clock.runFor(15_000);
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Made the web copies.", { timeout: 20_000 });
  await expect(page.locator(".claude-waiting")).toHaveCount(0);

  // The request: main's files, the original by its blob, and what to make.
  const request = fake.commit(fake.commit(fake.head("editor-media")).parents[0]);
  expect(request.message).toMatch(/^Media request /);
  expect(Buffer.from(fake.fileAt("editor-media", "Images/talk.png"))).toEqual(png);
  expect(JSON.parse(fake.fileAt("editor-media", "media-request.json")).items).toEqual([{ kind: "image", source: "Images/talk.png", widths: [480, 960] }]);
  // Named by that commit, the original's blob is what Save sends.
  expect((await storedBinary(page, "Images/talk.png")).sha).toBe(await gitBlobSha(png));
  expect(mediaResult(anthropic).content).toBe(
    [
      "Prepare media made 2 files:",
      "Images/optimized/talk-480.webp (image, 480×360, 1 KB): new, waiting for Tom's review.",
      "Images/optimized/talk-960.webp (image, 960×720, 1 KB): new, waiting for Tom's review.",
    ].join("\n"),
  );

  // Reviewed and saved: the copies go by their blobs, in Tom's commit.
  const row = (path) => page.locator(".claude-review-file").filter({ has: page.locator(`.claude-review-name[title="${path}"]`) });
  for (const path of ["Images/talk.png", "Images/optimized/talk-480.webp", "Images/optimized/talk-960.webp"]) {
    await expect(row(path).locator(".file-badge--claude-flag")).toHaveText("new file");
    await row(path).locator("button", { hasText: "Review" }).click();
    await page.locator("#review-dialog .dialog-actions button", { hasText: "Accept" }).click();
  }
  await expect(page.locator(".claude-review")).toBeHidden();
  await page.locator("#save-button").click();
  const save = page.locator("#save-dialog");
  await expect(save.locator(".dialog-actions .button--primary")).toHaveText("Save 3 files");
  await save.locator(".dialog-actions .button--primary").click();
  await expect(save).toBeHidden();
  await expect(page.locator("#save-button")).toHaveText("Save");
  expect(Buffer.from(fake.fileAt("edits", "Images/talk.png"))).toEqual(png);
  expect(fake.fileAt("edits", "Images/optimized/talk-960.webp")).toBe(fake.fileAt("editor-media", "Images/optimized/talk-960.webp"));
  expect(fake.commit(fake.head("edits")).author.name).not.toMatch(/\[bot\]/);
});

test("a copy Prepare media made still waits for review when its bytes can't be fetched for the preview, and outlives a reload", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({ turns: mediaTurns("Made the web copies.") });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  // The fake's stand-in bytes for the 480-pixel copy; fetching them fails.
  const sha = await gitBlobSha(new TextEncoder().encode("image Images/optimized/talk-480.webp 480x360"));
  const blocked = (url) => new URL(url).pathname.endsWith(`/git/blobs/${sha}`);
  await page.route(blocked, (route) => route.abort());
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "talk.png", mimeType: "image/png", buffer: await squarePng(page, 40) });
  await send(page, "Put this on the site with its web copies.");
  // Placed: a mark on the frame's document, which a redraw would replace.
  await expect(page.locator("#confirm-dialog")).toBeVisible();
  await frame(page).locator("body").evaluate((body) => body.setAttribute("data-test-drawn", "once"));
  await page.locator("#confirm-dialog .dialog-actions button", { hasText: "Send it" }).click();
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Made the web copies.", { timeout: 20_000 });
  expect(mediaResult(anthropic).content).toContain("Images/optimized/talk-480.webp (image, 480×360, 1 KB): new, waiting for Tom's review.");
  // Nothing on the open page names a copy, so it is left as drawn.
  await expect(frame(page).locator("body")).toHaveAttribute("data-test-drawn", "once");

  // Recorded as a working file: over a reload it still waits, and can be
  // reviewed without its picture while the bytes still can't be fetched.
  await page.reload();
  const row = page.locator(".claude-review-file").filter({ has: page.locator('.claude-review-name[title="Images/optimized/talk-480.webp"]') });
  await expect(row.locator(".file-badge--claude-flag")).toHaveText("new file");
  await row.locator("button", { hasText: "Review" }).click();
  const review = page.locator("#review-dialog");
  await expect(review.locator(".dialog-actions button", { hasText: "Accept" })).toBeVisible();
  await expect(review.locator(".binary-media")).toHaveCount(0);
  await review.locator(".dialog-actions button", { hasText: "Close" }).click();

  // Once they come, opening the file shows it.
  await page.unroute(blocked);
  await page.locator("#other-list .file-link", { hasText: "talk-480.webp" }).click();
  await expect(page.locator("#binary-view .binary-media")).toBeVisible();
});

test("a stylesheet that names a copy before Prepare media makes it shows the copy once made", async ({ page }) => {
  const fake = await createFake();
  const named = {
    content: [
      {
        type: "tool_use",
        id: "toolu_0",
        name: "str_replace_based_edit_tool",
        input: { command: "str_replace", path: "CSS/general.css", old_str: "(placeholder for CSS/general.css)", new_str: 'main { background-image: url("../Images/optimized/talk-960.webp"); }' },
      },
    ],
    stop_reason: "tool_use",
  };
  const anthropic = createFakeAnthropic({ turns: [named, ...mediaTurns("Made the web copies.")] });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "talk.png", mimeType: "image/png", buffer: await squarePng(page, 40) });
  await send(page, "Put this behind the page with its web copies.");
  await page.locator("#confirm-dialog .dialog-actions button", { hasText: "Send it" }).click();
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Made the web copies.", { timeout: 20_000 });
  // Drawn again once the copy is made: the stylesheet loads it from its bytes, not from the site.
  await frameReady(page);
  const main = frame(page).locator("main");
  await expect.poll(() => main.evaluate((element) => element.ownerDocument.defaultView.getComputedStyle(element).backgroundImage)).toMatch(/^url\("blob:/);
});

// A placed file's stored record (its working copy in sessionStorage).
const storedBinary = (page, path) => {
  const { owner, repo } = activeTarget();
  return page.evaluate((key) => JSON.parse(globalThis.sessionStorage.getItem(key) ?? "null")?.binary ?? null, `siteEditor.working.v1:${owner}/${repo}:${path}`);
};

test("a request that fails before its commit lands leaves the placed original saved from its bytes, not by a blob nothing names", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({ turns: mediaTurns("The request failed.") });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  const png = await squarePng(page, 40);
  // The blob is made; the request's tree is not.
  await page.route(
    (url) => new URL(url).pathname.endsWith("/git/trees"),
    (route) => (route.request().method() === "POST" ? route.abort() : route.fallback()),
  );
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "talk.png", mimeType: "image/png", buffer: png });
  await send(page, "Put this on the site with its web copies.");
  await page.locator("#confirm-dialog .dialog-actions button", { hasText: "Send it" }).click();
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("The request failed.");
  expect(mediaResult(anthropic).is_error).toBe(true);
  expect(fake.requests.filter((request) => request.method === "POST" && request.path.endsWith("/git/blobs"))).toHaveLength(1);
  expect(fake.head("editor-media")).toBeNull();
  expect(await storedBinary(page, "Images/talk.png")).toEqual(expect.not.objectContaining({ sha: expect.anything() }));
});

test("Prepare media declined: nothing goes to GitHub, and Claude is told so", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({ turns: mediaTurns("Tom said no, so the page still needs its copies.") });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "talk.png", mimeType: "image/png", buffer: await squarePng(page, 40) });
  await send(page, "Put this on the site with its web copies.");
  await page.locator("#confirm-dialog .dialog-actions button", { hasText: "Don't send" }).click();
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Tom said no, so the page still needs its copies.");

  const result = mediaResult(anthropic);
  expect(result.is_error).toBe(true);
  expect(result.content).toMatch(/^Tom declined to send the files to GitHub, so nothing was sent and nothing was made\./);
  await expect(page.locator(".claude-tool--error")).toContainText("Asked Prepare media for Images/talk.png: refused.");
  expect(fake.head("editor-media")).toBeNull();
  expect(fake.workflowRuns().filter((run) => run.name === "Prepare media")).toEqual([]);
  expect(fake.requests.filter((request) => request.method === "POST" && /\/git\/(blobs|trees|commits)$/.test(request.path))).toEqual([]);
});

test("a pasted picture is attached, but text copied with a picture of it (as Word and Excel copy) pastes as text", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, createFakeAnthropic()) });
  await page.locator("#claude-button").click();
  const png = [...(await squarePng(page, 10))];
  // Whether the box let the paste through as text (its default).
  const paste = (text) =>
    page.locator(".claude-input").evaluate(
      (input, [png, text]) => {
        const data = new DataTransfer();
        if (text) data.setData("text/plain", text);
        data.items.add(new globalThis.File([new Uint8Array(png)], "image.png", { type: "image/png" }));
        const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
        // Firefox's constructor copies only the strings of `clipboardData`,
        // never its files, so the event is given the DataTransfer itself.
        Object.defineProperty(event, "clipboardData", { value: data });
        input.dispatchEvent(event);
        return !event.defaultPrevented;
      },
      [png, text],
    );
  expect(await paste("Quarterly results")).toBe(true);
  await expect(page.locator(".claude-attach-chip")).toHaveCount(0);
  expect(await paste(null)).toBe(false);
  await expect(page.locator(".claude-attach-chip")).toContainText("image.png");
});

test("a placed file whose bytes weren't kept over a reload can be discarded, and stays gone", async ({ page }) => {
  const fake = await createFake();
  const path = "Images/lost.png";
  const { owner, repo } = activeTarget();
  const key = `siteEditor.working.v1:${owner}/${repo}:${path}`;
  // Its record, without its bytes (IndexedDB refused them, then a reload).
  const record = JSON.stringify({ loadedSha: null, original: "", working: "", log: [], isNew: true, binary: { mediaType: "image/png", size: 100, width: 2, height: 2, location: false } });
  await openEditor(page, fake, {
    beforeLoad: (page) =>
      page.addInitScript(([key, record]) => {
        if (globalThis.sessionStorage.getItem("test.seeded")) return;
        globalThis.sessionStorage.setItem(key, record);
        globalThis.sessionStorage.setItem("test.seeded", "1");
      }, [key, record]),
  });
  await page.locator("#other-list .file-link").click();
  await expect(page.locator("#discard-button")).toBeEnabled();
  await page.locator("#discard-button").click();
  await page.locator("#confirm-dialog .dialog-actions button", { hasText: "Discard changes" }).click();
  await expect(page.locator("#other-list .file-link")).toHaveCount(0);
  expect(await page.evaluate((key) => globalThis.sessionStorage.getItem(key), key)).toBeNull();
  await page.reload();
  await expect(frame(page).locator("h1")).toHaveText("Hi, I’m Tom.");
  await expect(page.locator("#other-list .file-link")).toHaveCount(0);
});

// How many uploads the stored conversation names.
const storedUploads = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = globalThis.indexedDB.open("siteEditor.claude", 1);
        request.onsuccess = () => {
          const all = request.result.transaction("conversations").objectStore("conversations").getAll();
          all.onsuccess = () => resolve(all.result.reduce((count, conversation) => count + conversation.uploads.length, 0));
        };
      }),
  );

// Moves every upload of the stored conversation `ms` into the past.
const ageUploads = (page, ms) =>
  page.evaluate(
    (ms) =>
      new Promise((resolve) => {
        const request = globalThis.indexedDB.open("siteEditor.claude", 1);
        request.onsuccess = () => {
          const transaction = request.result.transaction("conversations", "readwrite");
          const cursor = transaction.objectStore("conversations").openCursor();
          cursor.onsuccess = () => {
            if (!cursor.result) return;
            const conversation = cursor.result.value;
            for (const upload of conversation.uploads) upload.sentAt -= ms;
            cursor.result.update(conversation);
            cursor.result.continue();
          };
          transaction.oncomplete = () => resolve();
        };
      }),
    ms,
  );

test("a conversation with only an attached text file stays open past a week; one with an image closes", async ({ page }) => {
  const fake = await createFake();
  const said = (text) => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });
  const anthropic = createFakeAnthropic({ turns: [said("Read it."), said("Seen it.")] });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  const week = 7 * 24 * 60 * 60 * 1000;
  const sendButton = page.locator(".claude-actions button", { hasText: "Send" });

  await page.locator("#claude-button").click();
  await page.locator(".claude-picker").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Some notes.\n") });
  await send(page, "Read my notes.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Read it.");
  // The text is in the message itself: nothing of it expires.
  await expect.poll(() => storedUploads(page)).toBe(1);
  await ageUploads(page, week);
  await page.reload();
  await expect(page.locator(".claude-upload").first()).toBeVisible();
  await expect(page.locator(".claude-closed")).toBeHidden();
  await expect(sendButton).toBeEnabled();

  // An image goes through the Files API, which keeps it a week.
  await page.locator(".claude-picker").setInputFiles({ name: "square.png", mimeType: "image/png", buffer: await squarePng(page, 20) });
  await send(page, "And this.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Seen it.");
  await expect.poll(() => storedUploads(page)).toBe(2);
  await ageUploads(page, week);
  await page.reload();
  await expect(page.locator(".claude-upload").first()).toBeVisible();
  await expect(page.locator(".claude-closed")).toBeVisible();
  await expect(sendButton).toBeDisabled();
});

test("Ask Claude widens from its left edge, by dragging or the keys, keeps its width over a request and a reload, and leaves the selection panel's alone", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({ turns: [{ content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" }] });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  const claude = page.locator("#claude-panel");
  const handle = page.locator(".claude-resize");
  const width = async (locator) => Math.round((await locator.boundingBox()).width);
  await page.locator("#claude-button").click();
  const usual = await width(claude);
  expect(usual).toBe(336);
  const frameBefore = await width(page.locator("#page-frame"));

  // Dragged 200 pixels to the left: Claude is wider, the page narrower.
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 100);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 100, box.y + 100);
  await page.mouse.move(box.x + box.width / 2 - 200, box.y + 100);
  await page.mouse.up();
  await expect.poll(() => width(claude)).toBe(536);
  expect(await width(page.locator("#page-frame"))).toBeLessThan(frameBefore - 150);
  await expect(handle).toHaveAttribute("aria-valuenow", "536");

  // Kept while a request runs and after it.
  await send(page, "Hello.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Done.");
  expect(await width(claude)).toBe(536);

  // Kept over a reload; the selection panel keeps its own width.
  await page.reload();
  await expect(frame(page).locator("h1")).toHaveText("Hi, I’m Tom.");
  await expect.poll(() => width(claude)).toBe(536);
  await page.locator(".claude-head button", { hasText: "Hide" }).click();
  await expect.poll(() => width(page.locator("#panel"))).toBe(usual);

  // The keys: End leaves the page 320 pixels beside the file list, Home and a
  // double-click give back the usual width.
  await page.locator("#claude-button").click();
  await handle.focus();
  await page.keyboard.press("End");
  const sidebar = await width(page.locator("#sidebar"));
  await expect.poll(() => width(claude)).toBe(1366 - sidebar - 320);
  await page.keyboard.press("Home");
  await expect.poll(() => width(claude)).toBe(usual);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => width(claude)).toBe(usual + 32);

  // At its widest with the file list folded, the list unfolded still leaves the
  // page its 320 pixels; folded again, or after a reload, the width chosen is back.
  await page.locator("#files-toggle").click();
  await handle.focus();
  await page.keyboard.press("End");
  await expect.poll(() => width(claude)).toBe(1366 - 320);
  await page.reload();
  await expect(frame(page).locator("h1")).toHaveText("Hi, I’m Tom.");
  await expect.poll(() => width(claude)).toBe(1366 - 320);
  await page.locator("#files-toggle").click();
  await expect.poll(() => width(claude)).toBe(1366 - sidebar - 320);
  expect(await width(page.locator("#page-frame"))).toBeGreaterThanOrEqual(320 - 2);
  // A click on the edge that doesn't move keeps the width chosen.
  await handle.click();
  await page.locator("#files-toggle").click();
  await expect.poll(() => width(claude)).toBe(1366 - 320);
  await page.locator("#files-toggle").click();
  await handle.dblclick();
  await expect.poll(() => width(claude)).toBe(usual);
  expect(await page.evaluate(() => globalThis.localStorage.getItem("siteEditor.claude.width"))).toBeNull();
});

test("Ask Claude and a quote for it unfold the side panel, and its fold outlives a reload with Claude open", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, createFakeAnthropic()) });
  const claude = page.locator("#claude-panel");
  const side = page.locator("#side-toggle");
  await page.locator("#claude-button").click();
  await expect(claude).toBeVisible();
  await side.click();
  await expect(claude).toBeHidden();

  // Ask Claude, open but folded away, shows it rather than closing it.
  await page.locator("#claude-button").click();
  await expect(claude).toBeVisible();
  await expect(side).toHaveAttribute("aria-expanded", "true");

  // Folded with Claude open, it stays folded over a reload.
  await side.click();
  await page.reload();
  await expect(frame(page).locator("h1")).toHaveText("Hi, I’m Tom.");
  await expect(page.locator("#claude-button")).toHaveAttribute("aria-pressed", "true");
  await expect(side).toHaveAttribute("aria-expanded", "false");
  await expect(claude).toBeHidden();

  // A quote for Claude unfolds it, so it lands where Tom sees it.
  await frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).click();
  await page.locator(".edit-toolbar-button", { hasText: "Quote" }).click();
  await expect(claude).toBeVisible();
  await expect(page.locator(".claude-quote-chip")).toContainText("Pick whatever sounds a bit interesting.");
});

// A file's blob held back until `release()`, so a test can act while it loads.
async function holdBlob(page, path) {
  const sha = await gitBlobSha(readFixture(path));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  await page.route(`https://api.github.com/repos/**/git/blobs/${sha}`, async (route) => {
    await gate;
    await route.fallback();
  });
  return release;
}

test("a Save waiting for the site to load leaves out a file Claude changed meanwhile, and says why", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [{ type: "tool_use", id: "toolu_1", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "index.html", old_str: " Mine.</p>", new_str: " Mine, and Claude's.</p>" } }],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "Added to your line." }], stop_reason: "end_turn" },
    ],
  });
  let release;
  await openEditor(page, fake, {
    beforeLoad: async (page) => {
      await routeClaude(page, anthropic);
      release = await holdBlob(page, "physics.html");
    },
  });
  await page.locator("#claude-button").click();
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }), " Mine.");
  await page.keyboard.press("Enter");
  // Save waits for Physics; Claude changes Home before it has loaded.
  await page.locator("#save-button").click();
  await send(page, "Add to my line.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Added to your line.");
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  release();

  await expect(page.locator("#toast")).toContainText("Claude's changes to Home wait for your review: accept them in Ask Claude to save them.");
  await expect(page.locator("#save-dialog")).toBeHidden();
  expect(fake.requests.filter((request) => request.path === "/git/trees")).toHaveLength(0);
});

test("a file opened while Claude reads it is shown as it is, not overwritten by the text box", async ({ page }) => {
  const fake = await createFake();
  const record = readFixture("docs/record.md");
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [view("docs/record.md")], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Read it." }], stop_reason: "end_turn" },
    ],
  });
  let release;
  await openEditor(page, fake, {
    beforeLoad: async (page) => {
      await routeClaude(page, anthropic);
      release = await holdBlob(page, "docs/record.md");
    },
  });
  await page.locator("#claude-button").click();
  await send(page, "What's in my Record?");
  // Claude waits on the Record; Tom opens it too, and both see it load.
  await expect.poll(() => anthropic.requests.length).toBe(1);
  await page.waitForTimeout(200);
  await page.locator("#record-list .file-link").click();
  release();

  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Read it.");
  await expect(page.locator("#markdown-editor")).toHaveValue(record);
  await expect(page.locator("#record-list .file-badge")).toHaveCount(0);
  const result = anthropic.requests[1].body.messages.at(-1).content[0];
  expect(result).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
  expect(result.content).toContain(record.split("\n")[0]);
});

test("while Claude works the page scrolls and other files open to read, but nothing can be typed in or made", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [view("physics.html")], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Read it." }], stop_reason: "end_turn" },
    ],
  });
  let release;
  await openEditor(page, fake, {
    beforeLoad: async (page) => {
      await routeClaude(page, anthropic);
      release = await holdBlob(page, "physics.html");
    },
  });
  const line = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." });
  const home = page.locator("#page-list .file-link").filter({ has: page.locator(".file-link-label", { hasText: /^Home$/ }) });
  await page.locator("#claude-button").click();
  await send(page, "What's on my Physics page?");
  // Claude waits on Physics.
  await expect.poll(() => anthropic.requests.length).toBe(1);
  await expect(page.locator("#app")).toHaveAttribute("data-claude", "working");

  // The page scrolls under the wheel.
  const box = await page.locator("#page-frame").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 600);
  await expect.poll(() => page.locator("#page-frame").evaluate((iframe) => iframe.contentWindow.scrollY)).toBeGreaterThan(0);
  // A block is selected but can't be typed in, and its toolbar only quotes.
  await line.scrollIntoViewIfNeeded();
  await line.click();
  await page.keyboard.type(" Mine.");
  await expect(line).not.toHaveAttribute("contenteditable", "true");
  await expect(line).not.toContainText("Mine.");
  await expect(page.locator(".edit-toolbar-button")).toHaveText(["Quote"]);
  // Words selected in it are what Quote takes (back in view: the space typed
  // above scrolled the page, as nothing took it).
  await line.scrollIntoViewIfNeeded();
  await line.evaluate((element) => {
    const walker = element.ownerDocument.createTreeWalker(element, element.ownerDocument.defaultView.NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf("whatever sounds");
      if (at === -1) continue;
      element.ownerDocument.getSelection().setBaseAndExtent(node, at, node, at + "whatever sounds".length);
      return;
    }
  });
  await page.locator(".edit-toolbar-button", { hasText: "Quote" }).click();
  await expect(page.locator(".claude-quote-chip")).toHaveCount(1);
  await expect(page.locator(".claude-quote-chip")).toContainText("“whatever sounds”");
  // Another file opens, to read only; nothing new can be made.
  await page.locator("#record-list .file-link").click();
  await expect(page.locator("#markdown-editor")).toBeVisible();
  await expect(page.locator("#markdown-editor")).toHaveJSProperty("readOnly", true);
  await expect(page.locator("#new-post-button")).toBeDisabled();
  await home.click();
  await expect(home).toHaveAttribute("aria-current", "page");
  release();

  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Read it.");
  await expect(page.locator("#app")).toHaveAttribute("data-claude", "idle");
  await expect(page.locator("#new-post-button")).toBeEnabled();
  await typeAtEnd(page, line, " Mine.");
  await page.keyboard.press("Enter");
  await expect(line).toContainText("Mine.");
  await page.locator("#record-list .file-link").click();
  await expect(page.locator("#markdown-editor")).toHaveJSProperty("readOnly", false);
  expect(anthropic.requests).toHaveLength(2);
});

test("signed out mid-request, the conversation is kept up to the last tool result", async ({ page }) => {
  const fake = await createFake();
  const signedOut = { error: { status: 401, type: "authentication_error", message: "Sign in again." } };
  // Twice: the editor refreshes the token once and tries again.
  const anthropic = createFakeAnthropic({ turns: [{ content: [view("index.html")], stop_reason: "tool_use" }, signedOut, signedOut] });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await send(page, "Read the home page.");
  await expect(page.locator("#signin-view")).toBeVisible();

  const messages = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = globalThis.indexedDB.open("siteEditor.claude", 1);
        request.onsuccess = () => {
          const all = request.result.transaction("conversations").objectStore("conversations").getAll();
          all.onsuccess = () => resolve(all.result[0].messages);
        };
      }),
  );
  expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  expect(messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
});

test("Send waits while a Save is on its way; after it, Undo ends Claude's review only once both its changes are undone", async ({ page }) => {
  const fake = await createFake();
  const change = (id, from, to) => ({ type: "tool_use", id, name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "index.html", old_str: from, new_str: to } });
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [change("toolu_1", " Mine.</p>", " Mine. One.</p>"), change("toolu_2", " One.</p>", " One. Two.</p>")], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Two changes." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  // The commit's tree is held back until Claude has finished.
  let release;
  let held = false;
  const gate = new Promise((resolve) => (release = resolve));
  await page.route("https://api.github.com/repos/**/git/trees", async (route) => {
    if (route.request().method() === "POST") {
      held = true;
      await gate;
    }
    await route.fallback();
  });
  await page.locator("#claude-button").click();
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }), " Mine.");
  await page.keyboard.press("Enter");
  await page.locator("#save-button").click();
  await page.locator("#save-dialog .dialog-actions .button--primary").click();
  await expect.poll(() => held).toBe(true);

  // Claude would change the file the save is committing: Send is refused, the message kept.
  await send(page, "Add two words.");
  await expect(page.locator("#toast")).toContainText("GitHub is still working on a save");
  expect(anthropic.requests).toHaveLength(0);
  await expect(page.locator(".claude-input")).toHaveValue("Add two words.");
  release();
  await expect(page.locator("#status-line")).not.toHaveText("Working on GitHub…");
  expect(fake.fileAt("edits", "index.html")).toContain("interesting. Mine.</p>");

  await page.locator(".claude-actions button", { hasText: "Send" }).click();
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Two changes.");

  // One Undo takes back Claude's second change; its first still waits for review.
  await page.locator("#undo-button").click();
  await expect(frame(page).locator("p", { hasText: "Mine. One." })).toBeVisible();
  await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
  await expect(page.locator("#save-button")).toHaveText("Save");
  // The second takes back the first, and the review ends with nothing to save.
  await page.locator("#undo-button").click();
  await expect(page.locator(".claude-review")).toBeHidden();
  await expect(frame(page).locator("p", { hasText: "interesting. Mine." })).not.toContainText("One.");
  await expect(page.locator("#save-button")).toHaveText("Save");
});

test("a page change that would leave the page uneditable is refused, and Claude is told why", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [{ type: "tool_use", id: "toolu_1", name: "str_replace_based_edit_tool", input: { command: "create", path: "talks.html", file_text: "<!doctype html>\n<html><body><main><h1>Talks</h1></main></body></html>\n" } }],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "I'll add the front matter." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await send(page, "Add a talks page.");
  await expect(page.locator(".claude-tool--error")).toContainText("Created talks.html: refused.");
  await expect(page.locator(".claude-review")).toBeHidden();
  await expect(page.locator("#page-list .file-link-label", { hasText: "Talks" })).toHaveCount(0);
  const result = anthropic.requests[1].body.messages.at(-1).content[0];
  expect(result).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1", is_error: true });
  expect(result.content).toContain("talks.html a page the editor can't edit: This page has no front matter");
});

test("a file kept aside under “No longer on GitHub” can't be made again by Claude, so Tom's kept edits stay his", async ({ page }) => {
  const fake = await createFake();
  const path = "CSS/old.css";
  const { owner, repo } = activeTarget();
  const key = `siteEditor.working.v1:${owner}/${repo}:${path}`;
  const kept = JSON.stringify({ loadedSha: "0".repeat(40), original: "a {}\n", working: "a { color: red; }\n", log: [], isNew: false });
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "tool_use", id: "toolu_1", name: "str_replace_based_edit_tool", input: { command: "create", path, file_text: "b {}\n" } }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "It's kept aside." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, {
    beforeLoad: async (page) => {
      await page.addInitScript(([key, kept]) => globalThis.sessionStorage.getItem(key) || globalThis.sessionStorage.setItem(key, kept), [key, kept]);
      await routeClaude(page, anthropic);
    },
  });
  await expect(page.locator("#gone-list .file-link")).toHaveCount(1);
  await page.locator("#claude-button").click();
  await send(page, "Make a new old.css.");
  await expect(page.locator(".claude-tool--error")).toContainText(`Created ${path}: refused.`);
  const result = anthropic.requests[1].body.messages.at(-1).content[0];
  expect(result.content).toContain("has unsaved edits kept aside under “No longer on GitHub”");
  await expect(page.locator(".claude-review")).toBeHidden();
  await expect(page.locator("#gone-list .file-link")).toHaveCount(1);
  expect(await page.evaluate((key) => globalThis.sessionStorage.getItem(key), key)).toBe(kept);
});

test("typing in a file after Claude changed it is flagged in its review, as Reject takes it back too", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      {
        content: [{ type: "tool_use", id: "toolu_1", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "index.html", old_str: LINE, new_str: "<p>Pick whatever sounds interesting.</p>" } }],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "Tidied." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await send(page, "Tidy the intro.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Tidied.");
  const review = page.locator(".claude-review-file").locator("button", { hasText: "Review" });
  const dialog = page.locator("#review-dialog");
  const notice = dialog.locator(".notice--warning", { hasText: "changed since Claude first changed it" });

  // Claude's change alone: no notice.
  await review.click();
  await expect(dialog.locator(".hunk-row--add")).toContainText(["+ <p>Pick whatever sounds interesting.</p>"]);
  await expect(notice).toHaveCount(0);
  await dialog.locator(".dialog-actions button", { hasText: "Close" }).click();

  // Tom's typing since shows as part of the change: the review says so.
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds interesting." }), " Mine.");
  await page.keyboard.press("Enter");
  await review.click();
  await expect(dialog.locator(".hunk-row--add")).toContainText(["+ <p>Pick whatever sounds interesting. Mine.</p>"]);
  await expect(notice).toBeVisible();
});

test("the history is kept after each round of tools, so a reload mid-request doesn't lose what Claude did", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [view("index.html")], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Read it." }], stop_reason: "end_turn" },
    ],
  });
  // The second request is held until the test ends, as if Claude were still thinking.
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  await openEditor(page, fake, {
    beforeLoad: async (page) => {
      await routeClaude(page, anthropic);
      await page.route(`${WORKER}/claude/**`, async (route) => {
        if (route.request().method() === "POST" && anthropic.requests.length >= 1) await gate;
        await route.fallback();
      });
    },
  });
  await page.locator("#claude-button").click();
  await send(page, "Read the home page.");
  await expect(page.locator(".claude-tool")).toContainText("index.html");
  const roles = () =>
    page.evaluate(
      () =>
        new Promise((resolve) => {
          const request = globalThis.indexedDB.open("siteEditor.claude", 1);
          request.onsuccess = () => {
            const all = request.result.transaction("conversations").objectStore("conversations").getAll();
            all.onsuccess = () => resolve(all.result[0]?.messages.map((message) => message.role) ?? []);
          };
        }),
    );
  await expect.poll(roles).toEqual(["user", "assistant", "user"]);
  release();
});

test("Ask Claude shows its Markdown as elements, its text as text, over a reload", async ({ page }) => {
  const fake = await createFake();
  const answer = [
    "## What I changed",
    "",
    "I made the intro **shorter** and *calmer*, in `index.html`:",
    "",
    "1. Read the page",
    "2. Changed one line",
    "   - [x] checked the links",
    "",
    "| File | Lines |",
    "|---|--:|",
    "| `index.html` | 1 |",
    "",
    "> Quoted *note*",
    "",
    "```powershell",
    "npm test",
    "```",
    "",
    "See [the site](https://new.thomaswhite.me/) or [this](javascript:alert(1)). <b>Not bold</b> and a lone ` stays.",
  ].join("\n");
  const anthropic = createFakeAnthropic({ turns: [{ content: [{ type: "thinking", thinking: "Check **this**." }, { type: "text", text: answer }], stop_reason: "end_turn" }] });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await send(page, "What did you change?");

  const shown = async () => {
    const text = page.locator(".claude-item--assistant .claude-text").last();
    await expect(text.locator("h4")).toHaveText("What I changed");
    await expect(text.locator("strong")).toHaveText("shorter");
    await expect(text.locator("em")).toHaveText(["calmer", "note"]);
    await expect(text.locator("code.claude-code")).toHaveText(["index.html", "index.html"]);
    await expect(text.locator("ol > li")).toHaveCount(2);
    await expect(text.locator("ol ul input[type=checkbox]")).toBeChecked();
    await expect(text.locator("table th")).toHaveText(["File", "Lines"]);
    await expect(text.locator("table td.claude-align-right")).toHaveText("1");
    await expect(text.locator("blockquote")).toHaveText("Quoted note");
    await expect(text.locator("pre.claude-code-block")).toHaveText("npm test");
    await expect(text.locator("pre.claude-code-block")).toHaveAttribute("data-lang", "powershell");
    // Only the http link is a link; the HTML is text.
    await expect(text.locator("a")).toHaveCount(1);
    await expect(text.locator("a")).toHaveAttribute("href", "https://new.thomaswhite.me/");
    await expect(text.locator("a")).toHaveAttribute("rel", "noopener noreferrer");
    await expect(text.locator("b")).toHaveCount(0);
    await expect(text.locator("p").last()).toHaveText("See the site or this. <b>Not bold</b> and a lone ` stays.");
    await expect(page.locator(".claude-thinking-text strong").last()).toHaveText("this");
  };
  await shown();
  await page.reload();
  await expect(page.locator("#claude-panel")).toBeVisible();
  await shown();
});

test("Web is off until ticked, fixed for each conversation, and its searches, pages read, sources and price are shown over a reload", async ({ page }) => {
  const fake = await createFake();
  const prize = "https://example.org/prize";
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "text", text: "Ask me something." }], stop_reason: "end_turn" },
      {
        content: [
          { type: "text", text: "I'll check." },
          { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "physics prize" } },
          { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url: prize, title: "Prize page", encrypted_content: "enc", page_age: null }] },
          { type: "server_tool_use", id: "srvtoolu_2", name: "web_fetch", input: { url: prize } },
          {
            type: "web_fetch_tool_result",
            tool_use_id: "srvtoolu_2",
            content: { type: "web_fetch_result", url: prize, content: { type: "document", source: { type: "text", media_type: "text/plain", data: "A team won." }, title: "Prize page" }, retrieved_at: "2026-12-05T12:00:00Z" },
          },
          { type: "text", text: "It went to a team.", citations: [{ type: "web_search_result_location", url: prize, title: "Prize page", cited_text: "A team won.", encrypted_index: "idx" }] },
        ],
        stop_reason: "end_turn",
        usage: { server_tool_use: { web_search_requests: 1, web_fetch_requests: 1 } },
      },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  const box = page.getByRole("checkbox", { name: "Web" });
  await expect(box).not.toBeChecked();
  await send(page, "Hello.");
  await expect(page.locator(".claude-cost")).toHaveText("Opus 5.5, medium effort: $0.0008");
  // A new conversation always reads GitHub; the web only once ticked.
  expect(anthropic.requests[0].body.tools.map((tool) => tool.name).slice(-1)).toEqual(["github"]);
  // Claude's thinking is bound to the tools, so a started conversation keeps its own.
  await expect(box).toBeDisabled();
  await expect(page.locator(".claude-setting--check")).toHaveAttribute("title", /off for this conversation.*New conversation changes it/);

  await page.locator(".claude-actions button", { hasText: "New conversation" }).click();
  await page.locator("#confirm-dialog .dialog-actions .button--primary").click();
  await expect(box).toBeEnabled();
  await box.check();
  await send(page, "Who won the prize?");
  await expect(page.locator(".claude-cost").last()).toHaveText("Opus 5.5, medium effort: $0.0108, 1 web search included, 1 page read");
  expect(anthropic.requests[1].body.tools.slice(-2)).toEqual([
    { type: "web_search_20260318", name: "web_search", max_uses: 10, allowed_callers: ["direct"] },
    { type: "web_fetch_20260318", name: "web_fetch", allowed_callers: ["direct"], citations: { enabled: true }, max_content_tokens: 30000 },
  ]);

  const shown = async () => {
    await expect(box).toBeChecked();
    await expect(box).toBeDisabled();
    await expect(page.locator(".claude-tool")).toHaveText(["Searched the web for “physics prize”: 1 result", "Read https://example.org/prize: “Prize page”"]);
    // The search's and fetch's lines sit between the text before them and the text after them.
    await expect(page.locator(".claude-item--assistant .claude-text").nth(-2)).toHaveText("I'll check.");
    await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("It went to a team.");
    await expect(page.locator(".claude-sources a")).toHaveText(["Prize page"]);
    await expect(page.locator(".claude-sources a")).toHaveAttribute("href", prize);
    await expect(page.locator(".claude-sources a")).toHaveAttribute("rel", "noopener noreferrer");
    await expect(page.locator(".claude-total")).toHaveText("This conversation: $0.0108");
  };
  await shown();
  await page.reload();
  await expect(page.locator("#claude-panel")).toBeVisible();
  await shown();

  // The choice is remembered for the next conversation.
  await page.locator(".claude-actions button", { hasText: "New conversation" }).click();
  await page.locator("#confirm-dialog .dialog-actions .button--primary").click();
  await expect(box).toBeEnabled();
  await expect(box).toBeChecked();
});

// The stored conversation without its field `field`.
const dropStored = (page, field) =>
  page.evaluate(
    (field) =>
      new Promise((resolve) => {
        const request = globalThis.indexedDB.open("siteEditor.claude", 1);
        request.onsuccess = () => {
          const transaction = request.result.transaction("conversations", "readwrite");
          const cursor = transaction.objectStore("conversations").openCursor();
          cursor.onsuccess = () => {
            if (!cursor.result) return;
            const conversation = cursor.result.value;
            delete conversation[field];
            cursor.result.update(conversation);
            cursor.result.continue();
          };
          transaction.oncomplete = () => resolve();
        };
      }),
    field,
  );

test("the github tool reads GitHub as Tom, a public repository without his sign-in when GitHub refuses it, and shows each read", async ({ page }) => {
  const fake = await createFake();
  // As GitHub may for a repository the editor's App isn't installed on.
  fake.settings.tokenReachesElsewhere = false;
  const github = (id, path) => ({ type: "tool_use", id, name: "github", input: { path } });
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [github("toolu_g1", "repos/example-org/example-project/issues/7/comments"), github("toolu_g2", "repos/example-org/example-project/pulls/7/reviews")], stop_reason: "tool_use" },
      { content: [github("toolu_g3", "repos/example-org/example-project/git/refs")], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "You asked for a confirmation on the delete button." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await send(page, "What did I comment on example-project's pull request 7?");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("You asked for a confirmation on the delete button.");
  await expect(page.locator(".claude-tool")).toHaveText([
    "Read GitHub: repos/example-org/example-project/issues/7/comments",
    "Read GitHub: repos/example-org/example-project/pulls/7/reviews",
    /^Read GitHub: repos\/example-org\/example-project\/git\/refs: refused\. .*isn't one of the paths this tool reads/,
  ]);
  const [comments, reviews] = anthropic.requests[1].body.messages.at(-1).content;
  expect(comments.is_error).toBeUndefined();
  expect(comments.content).toContain("(read without Tom's sign-in, as a public repository)");
  expect(JSON.parse(comments.content.split("\n")[1])).toEqual([
    { id: 501, user: "ThomasWCode", body: "Checked it on a phone: the delete button needs a confirmation.", created_at: "2026-12-02T18:00:00Z", html_url: "https://github.com/example-org/example-project/pull/7#issuecomment-501" },
  ]);
  expect(reviews.content).toContain('"state":"COMMENTED"');
  // Refused to the token once; after that the repository is read without it.
  const reads = fake.requests.filter((request) => request.path.includes("example-project"));
  expect(reads.map((request) => request.path)).toEqual([
    "/repos/example-org/example-project/issues/7/comments",
    "/repos/example-org/example-project/issues/7/comments",
    "/repos/example-org/example-project/pulls/7/reviews",
  ]);
  // Nothing that writes, and nothing off the list, reached GitHub.
  expect(fake.requests.filter((request) => request.path.includes("example-project") && request.method !== "GET")).toEqual([]);
});

test("a conversation stored before conversations kept their tools carries on with the tools it started with", async ({ page }) => {
  const fake = await createFake();
  const anthropic = createFakeAnthropic({
    turns: [
      { content: [{ type: "text", text: "First." }], stop_reason: "end_turn" },
      { content: [{ type: "text", text: "Second." }], stop_reason: "end_turn" },
    ],
  });
  await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
  await page.locator("#claude-button").click();
  await page.getByRole("checkbox", { name: "Web" }).check();
  await send(page, "Hello.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("First.");
  const started = anthropic.requests[0].body.tools.map((tool) => tool.name);
  expect(started.slice(-3)).toEqual(["github", "web_search", "web_fetch"]);
  // Stored as it was before this change: web search ticked, no tools kept.
  await dropStored(page, "tools");
  await page.reload();
  await expect(page.locator("#claude-panel")).toBeVisible();
  await send(page, "Again.");
  await expect(page.locator(".claude-item--assistant .claude-text").last()).toHaveText("Second.");
  expect(anthropic.requests[1].body.tools.map((tool) => tool.name)).toEqual([...started.slice(0, -3), "web_search"]);
});
