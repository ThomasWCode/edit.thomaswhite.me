import { expect, test } from "@playwright/test";
import { sourceHash } from "../../src/drafting.js";
import { gitBlobSha } from "../../src/github-client.js";
import { REPO, TARGET, createFake, frame, frameReady, openEditor, readFixture, save, typeAtEnd } from "./support.mjs";

const treeWrites = (fake) => fake.requests.filter((request) => request.method === "POST" && request.path === "/git/trees");

async function openPage(page, label) {
  await page.locator("#page-list .file-link", { hasText: label }).first().click();
  await expect(page.locator("#stage-title")).toHaveText(label);
  await frameReady(page);
}

test("signs in from the Worker's fragment and clears it from the address bar", async ({ page, baseURL }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await expect(page).toHaveURL(`${baseURL}/`);
  const session = await page.evaluate(() => JSON.parse(localStorage.getItem("siteEditor.session.v1")));
  expect(session).toMatchObject({ login: "ThomasWCode", userId: 172206513, accessToken: "ghu_test", refreshToken: "ghr_test" });
  await expect(page.locator("#account-summary")).toHaveText("ThomasWCode");
});

test("lists the pages in the site's order, then the record and the blog sources", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const labels = page.locator("#page-list .file-link-label");
  await expect(labels).toHaveCount(18);
  await expect(labels.nth(0)).toHaveText("Home");
  await expect(labels.nth(1)).toHaveText("Programming");
  await expect(labels.nth(2)).toHaveText("Physics & Ideas");
  await expect(labels.last()).toHaveText("Gravatar");
  await expect(page.locator("#record-list .file-link-label")).toHaveText(["Record"]);
  await expect(page.locator("#blog-source-list .file-link-label")).toHaveText(["bridging-the-gap", "how-this-site-works"]);
});

test("typing in a paragraph and saving commits exactly that line", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const paragraph = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." });
  await typeAtEnd(page, paragraph, " Really.");
  await page.keyboard.press("Enter");
  await expect(paragraph).not.toHaveAttribute("contenteditable", "true");
  await expect(page.locator("#save-button")).toHaveText("Save (1)");
  await save(page);
  await expect(page.locator("#status-line")).toContainText("1 file differs from main");

  const [tree] = treeWrites(fake);
  expect(tree.body.tree).toHaveLength(1);
  expect(tree.body.tree[0]).toMatchObject({ path: "index.html", mode: "100644", type: "blob" });
  expect(tree.body.tree[0].content).toBe(
    readFixture("index.html").replace("<p>Pick whatever sounds a bit interesting.</p>", "<p>Pick whatever sounds a bit interesting. Really.</p>"),
  );
  const commit = fake.requests.find((request) => request.method === "POST" && request.path === "/git/commits");
  expect(commit.body.message).toBe(
    "Home: add “Really.”\n\nHome (index.html)\n- “Pick whatever sounds a bit interesting.” → “Pick whatever sounds a bit interesting. Really.”\n",
  );
  const ref = fake.requests.find((request) => request.method === "PATCH" && request.path === "/git/refs/heads/edits");
  expect(ref.body.force).toBe(false);
  expect(fake.checkRuns()).toHaveLength(0);
});

test("formatting keys, line breaks and pasted markup never reach the page", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const paragraph = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." });
  await typeAtEnd(page, paragraph, " A");
  await page.keyboard.press("Control+B");
  await page.keyboard.type("B");
  // A script-made paste: engines differ on which event carries script-made
  // clipboard data (WebKit: the paste event; Firefox: beforeinput), and the
  // editor handles both, as it does real pastes.
  await paragraph.evaluate((element) => {
    const data = new DataTransfer();
    data.setData("text/plain", "C\nD");
    data.setData("text/html", "<b>C</b><br>D");
    const before = element.innerHTML;
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    if (element.innerHTML === before) {
      element.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertFromPaste", dataTransfer: data, bubbles: true, cancelable: true }));
    }
  });
  expect(await paragraph.evaluate((element) => element.innerHTML)).toBe("Pick whatever sounds a bit interesting. ABC D");
  // Shift+Enter finishes the block like Enter, without a line break.
  await page.keyboard.press("Shift+Enter");
  await expect(paragraph).not.toHaveAttribute("contenteditable", "true");
  expect(await paragraph.evaluate((element) => element.innerHTML)).toBe("Pick whatever sounds a bit interesting. ABC D");
  await save(page);
  expect(treeWrites(fake)[0].body.tree[0].content).toContain("<p>Pick whatever sounds a bit interesting. ABC D</p>");
});

test("clicking a link never navigates; it opens the link in the panel to change its address", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const link = frame(page).locator("a", { hasText: "more of what I read" });
  await link.click();
  await expect(frame(page).locator("h1")).toHaveText("Hi, I’m Tom.");
  const panel = page.locator("#panel");
  await expect(panel.getByRole("heading", { name: "Link" })).toBeVisible();
  const address = panel.getByRole("textbox", { name: "Link address" }).first();
  await expect(address).toHaveValue("/physics/#reading");
  await address.fill("/physics/#questions");
  await address.press("Enter");
  await expect(page.locator("#save-button")).toHaveText("Save (1)");
  await save(page);
  expect(treeWrites(fake)[0].body.tree[0].content).toBe(
    readFixture("index.html").replace('<a href="/physics/#reading">', '<a href="/physics/#questions">'),
  );
});

test("the keyboard reaches a block with Tab and types at its end", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const eyebrow = frame(page).locator("p.eyebrow", { hasText: "Heyyy" });
  await eyebrow.focus();
  await expect(eyebrow).toHaveAttribute("contenteditable", "true");
  await page.keyboard.type("y");
  await page.keyboard.press("Tab");
  await expect(eyebrow).not.toHaveAttribute("contenteditable", "true");
  await expect(eyebrow).toHaveText("Heyyyy");
  await expect(page.locator("#save-button")).toHaveText("Save (1)");
});

test("the preview asks the site for its styles and pictures, never the editor's own origin", async ({ page, baseURL }) => {
  const fake = await createFake();
  const editorPaths = /^\/(index\.html|editor\.css|frame\.css|favicon\.(ico|png)|src\/.+|vendor\/.+)?$/;
  const strays = [];
  const site = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === baseURL && !editorPaths.test(url.pathname)) strays.push(url.pathname);
    if (url.origin === TARGET.assets) site.push(url.pathname);
  });
  await openEditor(page, fake);
  // Programming has pictures in srcset, which Firefox preloads too.
  await openPage(page, "Programming");
  expect(site).toContain("/CSS/general.css");
  expect(strays).toEqual([]);
});

test("a draft note's Done removes only its draft markers", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await openPage(page, "Programming");
  const note = frame(page).locator("p.draft-note", { hasText: "Two or three screenshots" });
  await note.click();
  await page.locator(".edit-toolbar button", { hasText: "Done" }).click();
  await page.locator("#confirm-dialog .button--primary").click();
  await expect(frame(page).locator("p", { hasText: "Two or three screenshots" })).not.toHaveClass(/draft-note/);
  await save(page);
  const content = treeWrites(fake)[0].body.tree[0].content;
  const before = readFixture("programming.html");
  expect(content).toBe(
    before.replace('<p class="draft-note" data-draft>\n                Two or three screenshots', "<p>\n                Two or three screenshots"),
  );
});

test("a placeholder still asks before Done after an item is added above it", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await openPage(page, "Physics & Ideas");
  // A new item before the list's last one shifts that item's key.
  await frame(page).locator("li", { hasText: "Andrew Doig" }).locator(".compact-list-label").click();
  await page.locator(".edit-toolbar button", { hasText: "+" }).click();
  await page.keyboard.type("A new book");
  await page.keyboard.press("Enter");
  const last = frame(page).locator("li", { hasText: "Dennis E. Taylor" });
  await last.locator(".draft-inline").click();
  await page.locator(".edit-toolbar button", { hasText: "Done" }).click();
  const confirm = page.locator("#confirm-dialog");
  await expect(confirm).toContainText("still has its placeholder text");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(last.locator(".draft-inline")).toHaveCount(1);
});

test("+ adds a paragraph after the selected one, ready to be typed over", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).click();
  await page.locator(".edit-toolbar button", { hasText: "+" }).click();
  const added = frame(page).locator("p", { hasText: "New paragraph" });
  await expect(added).toHaveAttribute("contenteditable", "true");
  await page.keyboard.type("Hello there.");
  await page.keyboard.press("Enter");
  await save(page);
  expect(treeWrites(fake)[0].body.tree[0].content).toContain(
    "<p>Pick whatever sounds a bit interesting.</p>\n            <p>Hello there.</p>\n",
  );
});

test("the Record tab edits docs/record.md as plain text", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await page.locator("#record-list .file-link").click();
  const editor = page.locator("#markdown-editor");
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue(readFixture("docs/record.md"));
  await editor.press("Control+End");
  await editor.type("- A new fact.\n");
  await save(page);
  const [tree] = treeWrites(fake);
  expect(tree.body.tree[0].path).toBe("docs/record.md");
  expect(tree.body.tree[0].content).toBe(`${readFixture("docs/record.md")}- A new fact.\n`);
});

test("Publish opens the pull request, waits for green checks, then merges and moves edits up to the merge", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await openPage(page, "Physics & Ideas");
  await typeAtEnd(page, frame(page).locator("p.eyebrow", { hasText: "Thinking about things" }), " (and stuff)");
  await page.keyboard.press("Enter");
  await save(page);

  await page.locator("#publish-button").click();
  const dialog = page.locator("#publish-dialog");
  await expect(dialog.getByLabel("Pull request title")).toHaveValue("Physics & Ideas: add “(and stuff)”");
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(dialog.getByRole("link", { name: "#1 Physics & Ideas: add “(and stuff)”" })).toBeVisible();
  const merge = dialog.getByRole("button", { name: "Merge", exact: true });
  expect(fake.pulls()).toHaveLength(1);
  expect(fake.requests.filter((request) => request.path.includes("dispatches"))).toHaveLength(0);
  await expect(merge).toBeDisabled();
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(merge).toBeEnabled();
  await merge.click();
  await expect(dialog).toContainText("Merged.");
  expect(fake.head("edits")).toBe(fake.head("main"));
  expect(fake.requests.filter((request) => request.method === "DELETE")).toHaveLength(0);
  expect(fake.fileAt("main", "physics.html")).toContain("Thinking about things (and stuff)");
  expect(fake.commit(fake.head("main")).parents).toHaveLength(2);
});

test("Publish lists the author check with CI's checks, and Fix author check comments its fix on the pull request", async ({ page }) => {
  const fake = await createFake();
  fake.settings.authorCheck = "failure";
  await openEditor(page, fake);
  await openPage(page, "Physics & Ideas");
  await typeAtEnd(page, frame(page).locator("p.eyebrow", { hasText: "Thinking about things" }), " (and stuff)");
  await page.keyboard.press("Enter");
  await save(page);

  await page.locator("#publish-button").click();
  const dialog = page.locator("#publish-dialog");
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(dialog.getByRole("link", { name: /^#1 / })).toBeVisible();
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(dialog.locator(".check--failed")).toContainText("author-check failed: 1 problem(s)");
  const merge = dialog.getByRole("button", { name: "Merge", exact: true });
  await expect(merge).toBeDisabled();
  await dialog.getByRole("button", { name: "Fix author check", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Fix author check", exact: true })).toHaveCount(0);
  expect(fake.comments(1).map((comment) => comment.body)[0]).toBe("/author-check fix");

  // The fix's push starts no CI: Start checks runs it on the rewritten head.
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await dialog.getByRole("button", { name: "Start checks", exact: true }).click();
  await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(merge).toBeEnabled();
  await expect(dialog.locator(".check--passed")).toHaveCount(4);
});

test("commit messages and pull requests: generated, editable, or suggested by AI without private text", async ({ page }) => {
  const fake = await createFake();
  const worker = await openEditor(page, fake);
  const paragraph = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." });
  await typeAtEnd(page, paragraph, " Really.");
  await page.keyboard.press("Enter");
  await page.locator("#record-list .file-link").click();
  const record = page.locator("#markdown-editor");
  await record.press("Control+End");
  await record.type("- A private fact.\n");
  await page.waitForTimeout(600);

  await page.locator("#save-button").click();
  const saveDialog = page.locator("#save-dialog");
  const subject = saveDialog.getByLabel("Commit message");
  await expect(subject).toHaveValue("Home and the Record: 1 wording change, 1 line added");
  await saveDialog.getByRole("button", { name: "Suggest with AI" }).click();
  await expect(subject).toHaveValue("Add “Really.” to the homepage");
  await expect(saveDialog.getByLabel("Details")).toHaveValue("Home gains one word.");
  await subject.fill("Home: add “Really.”; a fact for the Record");
  await saveDialog.locator(".dialog-actions .button--primary").click();
  await expect(saveDialog).toBeHidden();
  await expect(page.locator("#save-button")).toHaveText("Save");
  const commit = fake.requests.find((request) => request.method === "POST" && request.path === "/git/commits");
  expect(commit.body.message).toBe("Home: add “Really.”; a fact for the Record\n\nHome gains one word.\n");

  // What went to the AI: the page's change, and the Record only as a count.
  const [asked] = worker.describes;
  expect(asked).toMatchObject({ access_token: expect.stringMatching(/^ghu_test/), kind: "commit" });
  expect(asked.changes).toEqual([
    { file: "Home", path: "index.html", changes: ["“Pick whatever sounds a bit interesting.” → “Pick whatever sounds a bit interesting. Really.”"] },
    { file: "Record", path: "docs/record.md", changes: ["1 change (private file: content not shared)"] },
  ]);
  expect(JSON.stringify(worker.describes)).not.toContain("private fact");

  await page.locator("#publish-button").click();
  const publish = page.locator("#publish-dialog");
  const prTitle = publish.getByLabel("Pull request title");
  await expect(prTitle).toHaveValue("Home and the Record: 1 wording change, 1 line added");
  await publish.getByRole("button", { name: "Suggest with AI" }).click();
  await expect(prTitle).toHaveValue("Publish a word on Home and a Record fact");
  await publish.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(publish.getByRole("link", { name: "#1 Publish a word on Home and a Record fact" })).toBeVisible();
  const [pull] = fake.pulls();
  expect(pull.body.startsWith("One word on Home and a fact in the Record.\n\n<!-- editor:changes -->")).toBe(true);
  expect(pull.body).toContain("**Home** (`index.html`)");
  expect(worker.describes[1].kind).toBe("pr");
  expect(JSON.stringify(worker.describes)).not.toContain("private fact");
});

test("drafts: in draft mode a change to live text waits as a new version, and publishing it makes the change", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const toggle = page.locator("#draft-mode-button");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#status-line")).toContainText("Drafts on");

  const live = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).first();
  await typeAtEnd(page, live, " Really.");
  await page.keyboard.press("Enter");
  const copy = frame(page).locator('p[data-draft="replace"]');
  await expect(copy).toHaveText("Pick whatever sounds a bit interesting. Really.");
  await expect(frame(page).locator("p:not([data-draft])", { hasText: "Pick whatever" })).toHaveText("Pick whatever sounds a bit interesting.");
  // The page's list names it a new version, to publish, not a placeholder to finish.
  const listed = page.locator("#panel .draft-item", { hasText: "Really." });
  await expect(listed.locator(".tag")).toHaveText("New version");
  await expect(listed.getByRole("button", { name: "Publish" })).toBeVisible();
  await save(page);
  const saved = fake.fileAt("edits", "index.html");
  expect(saved).toContain(
    `<p>Pick whatever sounds a bit interesting.</p>\n            <p data-draft="replace" data-draft-of="${sourceHash("<p>Pick whatever sounds a bit interesting.</p>")}">Pick whatever sounds a bit interesting. Really.</p>\n`,
  );
  const commit = fake.commit(fake.head("edits"));
  expect(commit.message.split("\n")[0]).toBe("Home: draft add “Really.”");

  await toggle.click();
  await copy.click();
  await page.locator(".edit-toolbar button", { hasText: "Publish new version" }).click();
  await expect(frame(page).locator("[data-draft]")).toHaveCount(fake.fileAt("main", "index.html").match(/data-draft/g)?.length ?? 0);
  await save(page);
  expect(fake.fileAt("edits", "index.html")).toBe(
    readFixture("index.html").replace("<p>Pick whatever sounds a bit interesting.</p>", "<p>Pick whatever sounds a bit interesting. Really.</p>"),
  );
});

test("drafts: whole paragraphs and chosen words kept off the live site, and × marking a removal", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const paragraph = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." });
  await paragraph.click();
  await page.locator("#panel").getByRole("button", { name: "Make this a draft" }).click();
  await expect(frame(page).locator('p[data-draft="new"]')).toHaveText("Pick whatever sounds a bit interesting.");
  await page.locator("#undo-button").click();
  await expect(frame(page).locator('p[data-draft="new"]')).toHaveCount(0);

  // Select "interesting" by keyboard, then keep just that word off the live site.
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }), "");
  await page.keyboard.press("ArrowLeft");
  for (let index = 0; index < "interesting".length; index += 1) await page.keyboard.press("Shift+ArrowLeft");
  await page.locator("#panel").getByRole("button", { name: "Keep them off the live site" }).click();
  await expect(frame(page).locator('span[data-draft="new"]')).toHaveText("interesting");

  // Words selected in one block never apply to the next block clicked.
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Anything big, small" }), "");
  for (let index = 0; index < "need.".length; index += 1) await page.keyboard.press("Shift+ArrowLeft");
  await frame(page).locator("p", { hasText: "Physics student, volunteer developer" }).click();
  await page.locator("#panel").getByRole("button", { name: "Keep them off the live site" }).click();
  await expect(page.locator("#toast")).toContainText("Select some words in this block first");
  await expect(frame(page).locator('span[data-draft="new"]')).toHaveCount(1);

  await page.locator("#draft-mode-button").click();
  const item = frame(page).locator("li", { hasText: "Building VAXTB" });
  await item.locator(".compact-list-text").click();
  await page.locator(".edit-toolbar button", { hasText: "×" }).click();
  await expect(page.locator("#confirm-dialog")).toBeHidden();
  await expect(frame(page).locator('li[data-draft="remove"]')).toContainText("Building VAXTB");
  // + after a block that is itself a draft lands outside it, so the new item is a draft of its own.
  await frame(page).locator('li[data-draft="remove"] .compact-list-text').click();
  await page.locator(".edit-toolbar button", { hasText: "+" }).click();
  await expect(frame(page).locator('li[data-draft="new"]')).toContainText("New item");
  await save(page);
  const saved = fake.fileAt("edits", "index.html");
  expect(saved).toContain('<p>Pick whatever sounds a bit <span data-draft="new">interesting</span>.</p>');
  expect(saved).toMatch(/<li data-draft="remove">\s*<span class="compact-list-label">VAXTB<\/span>/);
  expect(saved).toMatch(/<li data-draft="new">\s*<span class="compact-list-label">/);
});

test("saved edits catch up with main when the editor opens, and Update from main works before publishing", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }), " Saved.");
  await page.keyboard.press("Enter");
  await save(page);
  const saved = fake.head("edits");

  // main moves on elsewhere; reopened with nothing unsaved, the editor brings it in.
  await fake.commitAs("main", { "docs/record.md": `${fake.fileAt("main", "docs/record.md")}\nMerged elsewhere.\n` });
  await page.reload();
  await expect(page.locator("#status-line")).toContainText("Brought main's 1 newer commit into your saved edits");
  expect(fake.commit(fake.head("edits")).parents).toEqual([saved, fake.head("main")]);
  await expect(frame(page).locator("p", { hasText: "Pick whatever" })).toHaveText("Pick whatever sounds a bit interesting. Saved.");

  // With unsaved typing, loading leaves edits alone; once saved, Publish offers the update.
  await fake.commitAs("main", { "docs/record.md": `${fake.fileAt("main", "docs/record.md")}\nAgain.\n` });
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Anything big, small" }), " Unsaved.");
  await page.keyboard.press("Enter");
  await page.reload();
  await expect(page.locator("#save-button")).toHaveText("Save (1)");
  await save(page);
  expect(fake.commit(fake.head("edits")).parents).toHaveLength(1);
  await page.locator("#publish-button").click();
  const publish = page.locator("#publish-dialog");
  await expect(publish).toContainText("main has 1 newer commit than your saved edits");
  await publish.getByRole("button", { name: "Update from main" }).click();
  await expect(page.locator("#toast")).toContainText("Brought in main's changes");
  expect(fake.commit(fake.head("edits")).parents).toHaveLength(2);
  expect(fake.fileAt("edits", "docs/record.md")).toContain("Again.");
  // Only main's own pushes ran the site's checks: nothing ran for edits.
  expect(fake.checkRuns().filter((run) => run.event !== "push")).toHaveLength(0);
});

test("a baseline bot commit does not block a save; another device's edit to the page does", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const paragraph = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." });
  await typeAtEnd(page, paragraph, " One.");
  await page.keyboard.press("Enter");
  await save(page);

  await fake.commitAs("edits", { "tests/visual/home.png": "pixels" }, { bot: true });
  await typeAtEnd(page, paragraph, " Two.");
  await page.keyboard.press("Enter");
  await save(page);
  expect(fake.fileAt("edits", "index.html")).toContain("interesting. One. Two.</p>");
  expect(fake.fileAt("edits", "tests/visual/home.png")).toBe("pixels");

  await fake.commitAs("edits", { "index.html": `${fake.fileAt("edits", "index.html")}<!-- elsewhere -->\n` });
  await typeAtEnd(page, paragraph, " Three.");
  await page.keyboard.press("Enter");
  await page.locator("#save-button").click();
  await page.locator("#save-dialog .dialog-actions .button--primary").click();
  const conflict = page.locator("#confirm-dialog");
  await expect(conflict).toContainText("index.html changed on GitHub");
  await conflict.getByRole("button", { name: "Reload those files" }).click();
  await expect(frame(page).locator("p", { hasText: "Pick whatever" })).toHaveText("Pick whatever sounds a bit interesting. One. Two.");
  expect(fake.fileAt("edits", "index.html")).toContain("<!-- elsewhere -->");
  // The typing the reload replaced is kept aside to copy from.
  const panel = page.locator("#panel");
  await expect(panel).toContainText("changed on GitHub after your unsaved edits");
  await panel.getByRole("button", { name: "Show them" }).click();
  await expect(page.locator("#save-dialog")).toContainText("Three.");
});

test("locked parts refuse editing and say why", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const heading = frame(page).locator("h1");
  await heading.click();
  await expect(heading).not.toHaveAttribute("contenteditable", "true");
  await expect(page.locator("#panel")).toContainText("status-page monitor");
  await frame(page).locator(".site-footer").click();
  await expect(page.locator("#panel")).toContainText("Header and footer");

  await openPage(page, "CV");
  await expect(page.locator("#panel")).toContainText("Read-only");
  await frame(page).locator("main p").first().click();
  await expect(frame(page).locator("[contenteditable]")).toHaveCount(0);
});

test("an expired token is refreshed through the Worker and the request retried", async ({ page }) => {
  const fake = await createFake();
  const worker = await openEditor(page, fake);
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }), " Yes.");
  await page.keyboard.press("Enter");
  fake.revokeToken("ghu_test");
  await save(page);
  expect(worker.refreshes).toEqual([{ refresh_token: "ghr_test" }]);
  const session = await page.evaluate(() => JSON.parse(localStorage.getItem("siteEditor.session.v1")));
  expect(session.accessToken).toBe("ghu_test2");
  expect(fake.fileAt("edits", "index.html")).toContain("interesting. Yes.</p>");
});

test("Sign out revokes the token through the Worker and shows the sign-in screen", async ({ page }) => {
  const fake = await createFake();
  const worker = await openEditor(page, fake);
  await page.locator("#account-summary").click();
  await page.locator("#sign-out-button").click();
  await expect(page.locator("#signin-view")).toBeVisible();
  await expect(page.locator("#signin-message")).toHaveText("Signed out.");
  expect(worker.logouts).toEqual([{ access_token: "ghu_test", everywhere: false }]);
  expect(await page.evaluate(() => localStorage.getItem("siteEditor.session.v1"))).toBeNull();
});

test("unsaved edits survive a reload, and the phone preview is 390 pixels wide", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }), " Kept.");
  await page.keyboard.press("Enter");
  await page.reload();
  await expect(frame(page).locator("p", { hasText: "Pick whatever" })).toHaveText("Pick whatever sounds a bit interesting. Kept.");
  await expect(page.locator("#save-button")).toHaveText("Save (1)");

  await page.getByRole("button", { name: "Phone", exact: true }).click();
  await expect(page.locator("#frame-wrap")).toHaveAttribute("data-width", "phone");
  expect(Math.round((await page.locator("#page-frame").boundingBox()).width)).toBeLessThanOrEqual(390);
});

test("on a phone, Drafts on never widens the page, and the top bars fold away behind More", async ({ page }) => {
  const fake = await createFake();
  await page.setViewportSize({ width: 390, height: 844 });
  await openEditor(page, fake);
  const pageWidth = () => page.evaluate(() => document.documentElement.scrollWidth);
  expect(await pageWidth()).toBe(390);
  // The top bars start folded, the page with the room; More unfolds them.
  const frameHeight = async () => (await page.locator("#page-frame").boundingBox()).height;
  const before = await frameHeight();
  await expect(page.locator("#topbar-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".stage-bar")).toBeHidden();
  await page.locator("#topbar-toggle").click();
  await expect(page.locator("#topbar-toggle")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".stage-bar")).toBeVisible();
  expect(await frameHeight()).toBeLessThan(before - 60);
  // Tab must follow the rows: each control in the markup's order sits further
  // along its row, or on a lower one.
  const tabFollowsRows = () =>
    page.evaluate(() => {
      const boxes = [...document.querySelectorAll(".topbar :is(button, summary, a)")]
        .map((element) => element.getBoundingClientRect())
        .filter((box) => box.width > 0);
      return boxes.every((box, index) => {
        const before = boxes[index - 1];
        return !before || box.top >= before.bottom - 4 || (Math.abs(box.top - before.top) < 4 && box.left > before.left);
      });
    });
  expect(await tabFollowsRows()).toBe(true);

  await page.locator("#draft-mode-button").click();
  await expect(page.locator("#status-line")).toContainText("Drafts on");
  expect(await pageWidth()).toBe(390);
  await frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).click();
  expect(await pageWidth()).toBe(390);

  // Folded again: one row and the status under it, Drafts still in sight while on.
  await page.locator("#topbar-toggle").click();
  await expect(page.locator("#topbar-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#status-line")).toBeVisible();
  await expect(page.locator(".stage-bar")).toBeHidden();
  await expect(page.locator("#save-button")).toBeVisible();
  await expect(page.locator("#draft-mode-button")).toBeVisible();
  await expect(page.locator("#publish-button")).toBeHidden();
  expect(await tabFollowsRows()).toBe(true);
  expect(await frameHeight()).toBe(before);
  expect(await pageWidth()).toBe(390);

  // An unfolded top bar is kept over a reload, as a folded one is.
  await page.locator("#topbar-toggle").click();
  await page.reload();
  await frameReady(page);
  await expect(page.locator(".stage-bar")).toBeVisible();
  await page.locator("#topbar-toggle").click();
  await page.reload();
  await frameReady(page);
  await expect(page.locator(".stage-bar")).toBeHidden();
  await expect(page.locator("#status-line")).toBeVisible();
});

test("beside the page, the file list and the side panel fold away to give the page the room, and stay folded over a reload", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const frameWidth = async () => (await page.locator("#page-frame").boundingBox()).width;
  const full = await frameWidth();
  const files = page.locator("#files-toggle");
  const side = page.locator("#side-toggle");

  await files.click();
  await expect(files).toHaveAttribute("aria-expanded", "false");
  await expect(files).toHaveAttribute("title", "Show the file list");
  await expect(page.locator("#sidebar")).toBeHidden();
  await side.click();
  await expect(side).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#panel")).toBeHidden();
  // The page takes the whole width, and stays editable.
  expect(await frameWidth()).toBeGreaterThan(full + 500);
  await frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).click();
  await expect(page.locator("#panel")).toBeHidden();

  await page.reload();
  await frameReady(page);
  await expect(page.locator("#sidebar")).toBeHidden();
  await expect(page.locator("#panel")).toBeHidden();
  await files.click();
  await side.click();
  await expect(page.locator("#sidebar")).toBeVisible();
  await expect(page.locator("#panel")).toBeVisible();
  await expect.poll(frameWidth).toBe(full);

  // On a narrower screen the panel folds under the page instead: only the
  // file list's toggle shows beside it, and the page fills the row.
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(side).toBeHidden();
  await files.click();
  await expect(page.locator("#sidebar")).toBeHidden();
  expect((await page.locator("#page-frame").boundingBox()).x).toBeLessThan(10);
});

test("typing in a block that was never finished survives a reload", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }), " Unfinished");
  await page.waitForTimeout(1200);
  await page.reload();
  await expect(frame(page).locator("p", { hasText: "Pick whatever" })).toHaveText("Pick whatever sounds a bit interesting. Unfinished");
  await expect(page.locator("#save-button")).toHaveText("Save (1)");

  // In draft mode (remembered for the tab) the unfinished words are mirrored as
  // the draft they will become, so even a crash can't make them live.
  await page.locator("#draft-mode-button").click();
  const anything = frame(page).locator("p", { hasText: "Anything big, small" });
  await typeAtEnd(page, anything, " Or small.");
  await page.waitForTimeout(1200);
  const mirrored = await page.evaluate((repo) => JSON.parse(globalThis.sessionStorage.getItem(`siteEditor.working.v1:${repo}:index.html`)).working, REPO);
  expect(mirrored).toMatch(/<p data-draft="replace" data-draft-of="[0-9a-f]{8}">\s*Anything big, small[^<]*what you need\. Or small\.\s*<\/p>/);
  expect(mirrored).toMatch(/<p>\s*Anything big, small[^<]*what you need\.\s*<\/p>/);
  await page.reload();
  await expect(page.locator("#draft-mode-button")).toHaveAttribute("aria-pressed", "true");
  await expect(frame(page).locator('p[data-draft="replace"]')).toContainText("what you need. Or small.");
  await expect(frame(page).locator("p:not([data-draft])", { hasText: "Anything big, small" })).not.toContainText("Or small.");
});

test("unsaved Record edits made to an older version are kept aside, not overwritten", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await page.locator("#record-list .file-link").click();
  const editor = page.locator("#markdown-editor");
  await editor.press("Control+End");
  await editor.type("- Typed before the file changed.\n");
  await page.waitForTimeout(600);
  await fake.commitAs("main", { "docs/record.md": `${fake.fileAt("main", "docs/record.md")}- Added on another device.\n` });
  await page.reload();
  await page.locator("#record-list .file-link").click();
  const panel = page.locator("#panel");
  await expect(panel).toContainText("changed on GitHub after your unsaved edits");
  await expect(editor).toHaveValue(/Added on another device/);
  await editor.press("Control+End");
  await editor.type("- New typing.\n");
  await page.waitForTimeout(600);
  await page.reload();
  await page.locator("#record-list .file-link").click();
  await expect(panel).toContainText("changed on GitHub after your unsaved edits");

  // A second change on GitHub sets the new typing aside too, next to the first;
  // saving other work to the file keeps both.
  await fake.commitAs("main", { "docs/record.md": `${fake.fileAt("main", "docs/record.md")}- Added again.\n` });
  await page.reload();
  await page.locator("#record-list .file-link").click();
  await expect(editor).toHaveValue(/Added again/);
  await editor.press("Control+End");
  await editor.type("- Saved typing.\n");
  await save(page);
  expect(fake.fileAt("edits", "docs/record.md")).toContain("- Saved typing.\n");
  await page.reload();
  await page.locator("#record-list .file-link").click();
  await expect(panel).toContainText("changed on GitHub after your unsaved edits");
  await panel.getByRole("button", { name: "Show them" }).click();
  const shown = page.locator("#save-dialog");
  await expect(shown).toContainText("Typed before the file changed.");
  await expect(shown).toContainText("New typing.");
});

test("Save waits until every page has loaded, so the site-wide checks see the whole site", async ({ page }) => {
  const fake = await createFake();
  const blob = await gitBlobSha(readFixture("programming.html"));
  let failing = true;
  await openEditor(page, fake, {
    beforeLoad: (target) =>
      target.route(`https://api.github.com/repos/**/git/blobs/${blob}`, (route) =>
        failing
          ? route.fulfill({ status: 502, headers: { "access-control-allow-origin": "*" }, body: '{"message":"Server Error"}' })
          : route.fallback(),
      ),
  });
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }), " Blocked?");
  await page.keyboard.press("Enter");
  await page.locator("#save-button").click();
  await expect(page.locator("#toast")).toContainText("Couldn't load Programming");
  await expect(page.locator("#save-dialog")).toBeHidden();
  expect(fake.requests.filter((request) => request.path === "/git/trees")).toHaveLength(0);

  failing = false;
  await save(page);
  expect(fake.fileAt("edits", "index.html")).toContain("interesting. Blocked?</p>");
});
