// The editor on a phone, and on the narrower screens between a phone and a
// desktop (docs/mobile-plan.md): nothing is cut off out of reach.
import { expect, test } from "@playwright/test";
import { createFakeAnthropic } from "../../dev/fake-anthropic.js";
import { createFake, createNotesFake, frame, frameReady, openEditor } from "./support.mjs";

const WORKER = "https://site-editor-auth.thomaswhite.workers.dev";
const LINE = "<p>Pick whatever sounds a bit interesting.</p>";
const PHONE = { width: 360, height: 780 };
const UNDER = { width: 1000, height: 800 };

// `until`: a promise Claude's answers wait for, so a test can act while it works.
async function routeClaude(page, anthropic, { until = null } = {}) {
  await page.route(`${WORKER}/claude/**`, async (route) => {
    const request = route.request();
    const cors = { "Access-Control-Allow-Origin": request.headers().origin || "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    await until;
    const response = await anthropic.fetch(request.url(), { method: request.method(), headers: request.headers(), body: request.postDataBuffer() ?? undefined });
    return route.fulfill({ status: response.status, headers: { ...Object.fromEntries(response.headers), ...cors }, body: await response.text() });
  });
}

// A Claude that changes one line of the homepage, so a change waits for review.
const changingClaude = (line = "<p>Pick whatever sounds interesting.</p>") =>
  createFakeAnthropic({
    turns: [
      {
        content: [{ type: "tool_use", id: "toolu_1", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "index.html", old_str: LINE, new_str: line } }],
        stop_reason: "tool_use",
      },
      { content: [{ type: "text", text: "I changed one line of index.html." }], stop_reason: "end_turn" },
    ],
  });

// Whether a person can get at a control: scrolled into view (which only a box
// that scrolls allows), it is inside the screen and the topmost element at its
// own centre. A control cut off by a box that doesn't scroll fails this.
async function unreachable(page, locator) {
  const failed = [];
  for (const control of await locator.all()) {
    if (!(await control.isVisible())) continue;
    await control.evaluate((element) => element.scrollIntoView({ block: "nearest", inline: "nearest" }));
    const problem = await control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const name = `${element.tagName.toLowerCase()} "${(element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 30)}"`;
      const { clientWidth: width, clientHeight: height } = document.documentElement;
      if (box.top < 0 || box.left < 0 || box.bottom > height + 0.5 || box.right > width + 0.5) return `${name} is outside the screen (${Math.round(box.top)} to ${Math.round(box.bottom)} of ${height})`;
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      // A label's box holds its control, so either may be the topmost.
      if (!top || !(element.contains(top) || top.contains(element))) return `${name} is covered or cut off`;
      return null;
    });
    if (problem) failed.push(problem);
  }
  return failed;
}

const controls = (panel) => panel.locator("button, select, input:not([type=file]), textarea, summary, a[href]");

// The controls in sight that a finger would miss: under 44 pixels tall. A
// tick box counts by the label around it, which is what gets pressed; a link
// in a sentence isn't a control here, a link drawn as a button is.
const tooSmall = (scope) =>
  scope.locator("button, select, input:not([type=file]), textarea, summary, a.button").evaluateAll((elements) =>
    elements.flatMap((element) => {
      const pressed = element.matches("input[type=checkbox], input[type=radio]") ? element.closest("label") || element : element;
      const box = pressed.getBoundingClientRect();
      if (!box.width || !box.height || element.ownerDocument.defaultView.getComputedStyle(element).visibility === "hidden") return [];
      const name = `${element.tagName.toLowerCase()} "${(element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 30)}"`;
      return box.height < 43.5 ? [`${name} is ${Math.round(box.height)} pixels tall`] : [];
    }),
  );

// A dialog as the whole screen: its title at the top, its actions at the bottom.
async function fillsTheScreen(dialog) {
  await expect(dialog).toBeVisible();
  expect(await dialog.boundingBox()).toEqual({ x: 0, y: 0, ...PHONE });
  expect((await dialog.locator(".dialog-header").boundingBox()).y).toBe(0);
  const actions = await dialog.locator(".dialog-actions").boundingBox();
  expect(actions.y + actions.height).toBeCloseTo(PHONE.height, 0);
  expect(await dialog.evaluate((element) => element.ownerDocument.documentElement.scrollWidth)).toBe(PHONE.width);
}

// On a phone Ask Claude opens from the bar of views; under the page, from the top bar.
for (const [name, viewport, opener] of [
  ["on a phone", PHONE, "#view-claude"],
  ["under the page on a narrower screen", UNDER, "#claude-button"],
]) {
  test.describe(name, () => {
    test.use({ viewport, hasTouch: true });

    test("every control of Ask Claude can be reached, with a change waiting for review and with the settings open", async ({ page }) => {
      const fake = await createFake();
      const anthropic = changingClaude();
      await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
      const panel = page.locator("#claude-panel");
      await page.locator(opener).click();
      await expect(panel).toBeVisible();

      // The settings are one line, the model, the effort and the cost.
      const line = panel.locator(".claude-settings-line");
      await expect(line).toHaveText("Opus 5.5 · Medium · $0.0000");
      await expect(line).toHaveAttribute("aria-expanded", "false");
      await expect(panel.locator(".claude-select").first()).toBeHidden();
      expect(await unreachable(page, controls(panel))).toEqual([]);
      // The web, ticked before the conversation starts, is in the line too.
      await line.click();
      await panel.getByLabel("Web").check();
      await expect(line).toHaveText("Opus 5.5 · Medium · Web · $0.0000");
      await panel.getByLabel("Web").uncheck();
      await expect(line).toHaveText("Opus 5.5 · Medium · $0.0000");
      await line.click();

      await panel.locator(".claude-input").fill("Make the last line of the intro shorter.");
      await panel.locator(".claude-actions button", { hasText: "Send" }).click();
      await expect(panel.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
      await expect(panel.locator(".claude-item--assistant .claude-text").last()).toHaveText("I changed one line of index.html.");
      await expect(line).toHaveText("Opus 5.5 · Medium · $0.0016");
      expect(await unreachable(page, controls(panel))).toEqual([]);
      // The conversation is more than the few lines it had: its last words show.
      await expect(panel.locator(".claude-item--assistant .claude-text").last()).toBeInViewport();

      // Open, the pickers and the cost can be reached too, and the line follows them.
      await line.click();
      await expect(line).toHaveAttribute("aria-expanded", "true");
      await expect(panel.locator(".claude-total")).toBeVisible();
      expect(await unreachable(page, controls(panel))).toEqual([]);
      await panel.getByLabel("Effort").selectOption("high");
      await expect(line).toHaveText("Opus 5.5 · High · $0.0016");
      await panel.getByLabel("Model").selectOption({ label: "Sonnet 5.5" });
      await expect(line).toHaveText("Sonnet 5.5 · High · $0.0016");
      await line.click();
      await expect(panel.locator(".claude-total")).toBeHidden();

      // Review is reached and opens the change.
      await panel.locator(".claude-review button", { hasText: "Review" }).click();
      await expect(page.locator("#review-dialog")).toBeVisible();
      await page.locator("#review-dialog .dialog-actions button", { hasText: "Accept" }).click();
      // In the page, which on a phone is behind the panel.
      await expect(frame(page).locator("p", { hasText: "Pick whatever sounds interesting." })).toHaveCount(1);
    });
  });
}

test.describe("on a phone, one view at a time", () => {
  test.use({ viewport: PHONE, hasTouch: true });

  const height = async (locator) => (await locator.boundingBox()).height;
  const pressed = (page) => page.locator(".viewbar-tab[aria-pressed=true]");

  test("the page has the whole screen, each tab opens its panel at full height over it, and a tapped paragraph stays on the page and names its tab", async ({ page }) => {
    const notesFake = await createNotesFake();
    const fake = await createFake({ others: [notesFake] });
    await openEditor(page, fake);
    const bar = await height(page.locator("#viewbar"));
    const top = await height(page.locator(".topbar"));
    const room = PHONE.height - bar - top;

    // The page's view: no panel, and the frame takes what the two bars leave.
    await expect(pressed(page)).toHaveText("Page");
    for (const panel of ["#panel", "#claude-panel", "#notes-panel", "#panel-toggle", "#claude-button", "#notes-button"]) await expect(page.locator(panel)).toBeHidden();
    expect(await height(page.locator("#page-frame"))).toBeCloseTo(room, 0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(PHONE.width);

    // A tapped paragraph is ready to type in, the page still in view; its tab names it.
    const line = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." });
    await line.click();
    await expect(line).toHaveAttribute("contenteditable", "true");
    await expect(page.locator("#view-selection")).toHaveText("Paragraph");
    await expect(pressed(page)).toHaveText("Page");
    await expect(page.locator("#panel")).toBeHidden();

    // Its tab opens the selection panel, as tall as the page was; the page is out of sight and of touch.
    await page.locator("#view-selection").click();
    await expect(pressed(page)).toHaveText("Paragraph");
    await expect(page.locator("#panel h2").first()).toHaveText("Paragraph");
    expect(await height(page.locator("#panel"))).toBeCloseTo(room, 0);
    await expect(page.locator("#page-frame")).toBeHidden();

    // Ask Claude, without the keyboard: the message box isn't focused.
    await page.locator("#view-claude").click();
    await expect(pressed(page)).toHaveId("view-claude");
    await expect(page.locator("#panel")).toBeHidden();
    expect(await height(page.locator("#claude-panel"))).toBeCloseTo(room, 0);
    await expect(page.locator(".claude-input")).not.toBeFocused();
    await expect(page.locator(".claude-head")).toBeHidden();
    expect(await unreachable(page, controls(page.locator("#claude-panel")))).toEqual([]);

    // Notes.
    await page.locator("#view-notes").click();
    await expect(pressed(page)).toHaveText("Notes");
    await expect(page.locator("#claude-panel")).toBeHidden();
    expect(await height(page.locator("#notes-panel"))).toBeCloseTo(room, 0);
    await expect(page.getByLabel("New note")).not.toBeFocused();
    await expect(page.locator(".notes-head")).toBeHidden();
    expect(await unreachable(page, controls(page.locator("#notes-panel")))).toEqual([]);

    // The view is kept over a reload, and the page comes back as it was left.
    await page.reload();
    await frameReady(page);
    await expect(pressed(page)).toHaveText("Notes");
    await expect(page.locator("#notes-panel")).toBeVisible();
    await page.locator("#view-page").click();
    await expect(page.locator("#notes-panel")).toBeHidden();
    await expect(page.locator("#page-frame")).toBeVisible();

    // A window widened past a phone's shows the same panel beside the page.
    await page.locator("#view-notes").click();
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect(page.locator("#viewbar")).toBeHidden();
    await expect(page.locator("#notes-panel")).toBeVisible();
    await expect(page.locator("#page-frame")).toBeVisible();
    await expect(page.locator("#notes-button")).toHaveAttribute("aria-pressed", "true");
  });

  test("the top bar is one row of the open file, More, Undo and Save; More unfolds the rest; a file from the list shows in the page's view", async ({ page }) => {
    const fake = await createFake();
    await openEditor(page, fake);
    const more = page.locator("#topbar-toggle");
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(more).toHaveText("More ▾");
    await expect(page.locator("#sidebar-toggle")).toHaveText("Home");
    await expect(page.locator("#status-line")).toBeVisible();
    for (const hidden of ["#draft-mode-button", "#publish-button", "#account", ".stage-bar"]) await expect(page.locator(hidden)).toBeHidden();
    // One row: the four share a line.
    const tops = await page.locator("#sidebar-toggle, #topbar-toggle, #undo-button, #save-button").evaluateAll((buttons) => buttons.map((button) => Math.round(button.getBoundingClientRect().top + button.getBoundingClientRect().height / 2)));
    expect(new Set(tops).size).toBe(1);

    await more.click();
    await expect(more).toHaveText("Less ▴");
    for (const shown of ["#draft-mode-button", "#publish-button", "#account", "#live-link", "#discard-button"]) await expect(page.locator(shown)).toBeVisible();
    expect(await unreachable(page, page.locator(".topbar button, .topbar summary, .stage-bar button, .stage-bar a[href]"))).toEqual([]);
    // Drafts on stays in sight once folded again.
    await page.locator("#draft-mode-button").click();
    await more.click();
    await expect(page.locator("#draft-mode-button")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(PHONE.width);

    // From a panel's view, a file chosen from the list shows: the page's view, under its name.
    await page.locator("#view-selection").click();
    await page.locator("#sidebar-toggle").click();
    await page.locator("#page-list .file-link", { hasText: "Physics" }).first().click();
    await expect(page.locator("#sidebar-toggle")).toHaveText("Physics & Ideas");
    await expect(pressed(page)).toHaveText("Page");
    await expect(page.locator("#sidebar")).not.toBeInViewport();
  });

  test("what Tom asks to go to is shown in the page's view: a draft from the panel's list, and a new post source", async ({ page }) => {
    const notesFake = await createNotesFake();
    const fake = await createFake({ others: [notesFake] });
    await openEditor(page, fake);
    await frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).click();
    await page.locator("#view-selection").click();
    await page.locator("#panel").getByRole("button", { name: "Make this a draft" }).click();
    await page.locator("#panel .draft-go").first().click();
    await expect(pressed(page)).toHaveText("Page");
    await expect(page.locator("#page-frame")).toBeVisible();

    await page.locator("#view-notes").click();
    await page.locator("#sidebar-toggle").click();
    await page.locator("#new-post-button").click();
    await page.locator("#confirm-dialog").getByLabel("Post title").fill("A post from the phone");
    await page.locator("#confirm-dialog").getByRole("button", { name: "Create" }).click();
    await expect(pressed(page)).toHaveText("Page");
    await expect(page.locator("#markdown-editor")).toBeVisible();
  });

  test("a note longer than a line is as tall as its text when Notes opens from the page, where the editor sizes it itself", async ({ page }) => {
    const notesFake = await createNotesFake();
    const fake = await createFake({ others: [notesFake] });
    // A browser without field-sizing, where the Notes panel measures each text box.
    await page.addInitScript(() => {
      const css = globalThis.CSS;
      const supports = css.supports.bind(css);
      css.supports = (...query) => (query[0] === "field-sizing" ? false : supports(...query));
    });
    await openEditor(page, fake);
    await page.locator("#view-notes").click();
    await page.getByLabel("New note").fill("Look again at the footer's links on every page of the site, the old ones most of all");
    await page.locator("#notes-panel").getByRole("button", { name: "Add" }).click();
    const note = page.locator(".notes-text");
    const fits = async () => {
      await expect.poll(() => note.evaluate((text) => text.scrollHeight - text.clientHeight)).toBeLessThanOrEqual(1);
      expect((await note.boundingBox()).height).toBeGreaterThan(40);
    };
    await fits();
    // Notes is still open behind the page: over a reload its text is drawn out of sight.
    await page.locator("#view-page").click();
    await page.reload();
    await frameReady(page);
    await expect(pressed(page)).toHaveText("Page");
    await page.locator("#view-notes").click();
    await expect(note).toBeVisible();
    await fits();
  });

  test("Claude finishing never moves Tom: its tab counts the change and a toast leads to the review, two taps from the page", async ({ page }) => {
    const fake = await createFake();
    const anthropic = changingClaude();
    // Claude answers only once Tom is back on the page.
    let onThePage;
    const until = new Promise((resolve) => {
      onThePage = resolve;
    });
    await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic, { until }) });
    await page.locator("#view-claude").click();
    await page.locator(".claude-input").fill("Make the last line of the intro shorter.");
    await page.locator(".claude-actions button", { hasText: "Send" }).click();
    // Tom goes back to the page while Claude works.
    await page.locator("#view-page").click();
    await expect(page.locator("#view-claude")).toHaveAttribute("aria-label", "Claude, working");
    onThePage();
    await expect(frame(page).locator("p", { hasText: "Pick whatever sounds interesting." })).toBeVisible();
    await expect(pressed(page)).toHaveText("Page");
    await expect(page.locator("#view-claude-count")).toHaveText("1");
    await expect(page.locator("#view-claude")).toHaveAttribute("aria-label", "Claude, 1 file to review");
    const toast = page.locator("#toast");
    await expect(toast).toContainText("Claude changed Home.");
    await toast.getByRole("button", { name: "Review" }).click();
    await expect(page.locator("#review-dialog")).toBeVisible();
    await expect(page.locator("#review-dialog .dialog-title")).toHaveText("Claude's change to Home");
    await page.locator("#review-dialog .dialog-actions button", { hasText: "Close" }).click();
    // The toast's Review left him in Ask Claude, the change's box above the conversation.
    await expect(pressed(page)).toHaveId("view-claude");
    await expect(page.locator(".claude-review")).toBeInViewport();

    // Without the toast: the tab, then Review.
    await page.locator("#view-page").click();
    await page.locator("#view-claude").click();
    await page.locator(".claude-review button", { hasText: "Review" }).click();
    await page.locator("#review-dialog .dialog-actions button", { hasText: "Accept" }).click();
    await expect(page.locator("#view-claude-count")).toBeHidden();
    await expect(page.locator("#view-claude")).toHaveAttribute("aria-label", "Claude");
  });

  test("words selected in the page are still there to quote from Ask Claude, and the page keeps its place behind it", async ({ page }) => {
    const fake = await createFake();
    await openEditor(page, fake);
    const line = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." });
    await line.scrollIntoViewIfNeeded();
    await line.click();
    await line.evaluate((element) => {
      const walker = element.ownerDocument.createTreeWalker(element, element.ownerDocument.defaultView.NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.data.indexOf("whatever sounds");
        if (at === -1) continue;
        element.ownerDocument.getSelection().setBaseAndExtent(node, at, node, at + "whatever sounds".length);
        return;
      }
    });
    const scrolled = () => page.locator("#page-frame").evaluate((iframe) => iframe.contentWindow.scrollY);
    const before = await scrolled();
    expect(before).toBeGreaterThan(0);

    await page.locator("#view-claude").click();
    await page.locator(".claude-actions button", { hasText: "Quote selection" }).click();
    await expect(page.locator(".claude-quote-chip")).toHaveCount(1);
    await expect(page.locator(".claude-quote-chip")).toContainText("“whatever sounds”");

    await page.locator("#view-page").click();
    expect(await scrolled()).toBe(before);
    // The block's toolbar is back over it, inside the screen.
    const toolbar = page.locator(".edit-toolbar");
    await expect(toolbar).toBeVisible();
    const box = await toolbar.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
    // Its Quote, with Ask Claude open behind the page, shows the panel with the quote.
    await toolbar.locator(".edit-toolbar-button", { hasText: "Quote" }).click();
    await expect(pressed(page)).toHaveId("view-claude");
    await expect(page.locator(".claude-quote-chip")).toHaveCount(2);
  });

  test("while the keyboard is up the bar of views hides, and comes back with it down", async ({ page }) => {
    const fake = await createFake();
    await openEditor(page, fake);
    await page.locator("#view-claude").click();
    const bar = page.locator("#viewbar");
    await expect(bar).toBeVisible();
    // The keyboard resizes the layout (the viewport's interactive-widget): a shorter window, with the message box focused.
    await page.locator(".claude-input").focus();
    await page.setViewportSize({ width: PHONE.width, height: 440 });
    await expect(bar).toBeHidden();
    expect(await unreachable(page, controls(page.locator("#claude-panel")))).toEqual([]);
    await page.setViewportSize(PHONE);
    await expect(bar).toBeVisible();
    // A shorter window with nothing to type into is no keyboard.
    await page.locator("#view-page").click();
    await page.setViewportSize({ width: PHONE.width, height: 440 });
    await expect(bar).toBeVisible();
    expect(await page.locator('meta[name="viewport"]').getAttribute("content")).toContain("interactive-widget=resizes-content");
  });
});

test.describe("on a phone, for fingers", () => {
  test.use({ viewport: PHONE, hasTouch: true });

  test("every control in each view is at least 44 pixels tall", async ({ page }) => {
    const notesFake = await createNotesFake();
    const fake = await createFake({ others: [notesFake] });
    const anthropic = changingClaude();
    await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
    const app = page.locator("#app");

    // The page's view: the top row and the bar of views, then everything More unfolds.
    expect(await tooSmall(app)).toEqual([]);
    await page.locator("#topbar-toggle").click();
    await expect(page.locator(".stage-bar")).toBeVisible();
    expect(await tooSmall(app)).toEqual([]);
    await page.locator("#topbar-toggle").click();

    // The Pages drawer's rows.
    await page.locator("#sidebar-toggle").click();
    const rows = page.locator("#page-list .file-link");
    await expect(rows.first()).toBeInViewport();
    expect(await rows.evaluateAll((links) => links.filter((link) => link.getBoundingClientRect().height < 43.5).length)).toBe(0);
    await rows.filter({ hasText: "Home" }).first().click();

    // A selected paragraph's toolbar, then its panel.
    await frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).click();
    await expect(page.locator(".edit-toolbar")).toBeVisible();
    expect(await tooSmall(app)).toEqual([]);
    await page.locator("#view-selection").click();
    await expect(page.locator("#panel")).toBeVisible();
    expect(await tooSmall(app)).toEqual([]);

    // Ask Claude with a change waiting and its settings open.
    await page.locator("#view-claude").click();
    await page.locator(".claude-input").fill("Make the last line of the intro shorter.");
    await page.locator(".claude-actions button", { hasText: "Send" }).click();
    await expect(page.locator(".claude-review h3")).toHaveText("Claude's changes (1 file)");
    await page.locator(".claude-settings-line").click();
    await expect(page.locator(".claude-total")).toBeVisible();
    expect(await tooSmall(app)).toEqual([]);

    // Notes, with a note to tick, reword and delete.
    await page.locator("#view-notes").click();
    await page.getByLabel("New note").fill("Check the footer's links");
    await page.locator("#notes-panel").getByRole("button", { name: "Add" }).click();
    await expect(page.locator(".notes-item")).toHaveCount(1);
    expect(await tooSmall(app)).toEqual([]);
    // The tick box is pressed by the label around it.
    const tick = page.locator(".notes-tick");
    const box = await tick.boundingBox();
    await tick.click({ position: { x: 4, y: box.height - 4 } });
    await expect(page.locator(".notes-done")).toBeChecked();
  });

  test("the review, Save and Publish are the whole screen, with their actions at the bottom, and a long changed line wraps", async ({ page }) => {
    const fake = await createFake();
    const anthropic = changingClaude("<p>Pick whatever sounds interesting, then pick another one after it, and then one more for luck.</p>");
    await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
    await page.locator("#view-claude").click();
    await page.locator(".claude-input").fill("Make the last line of the intro longer.");
    await page.locator(".claude-actions button", { hasText: "Send" }).click();
    await page.locator(".claude-review button", { hasText: "Review" }).click();

    const review = page.locator("#review-dialog");
    await fillsTheScreen(review);
    expect(await tooSmall(review)).toEqual([]);
    // The changed line is longer than the screen is wide: it wraps, and nothing scrolls sideways.
    const added = review.locator(".hunk-row--add").first();
    await expect(added).toContainText("one more for luck");
    expect(await added.evaluate((row) => row.getBoundingClientRect().height / parseFloat(row.ownerDocument.defaultView.getComputedStyle(row).lineHeight))).toBeGreaterThan(1.5);
    expect(await review.locator(".hunk").first().evaluate((hunk) => hunk.scrollWidth - hunk.clientWidth)).toBeLessThanOrEqual(1);
    await review.locator(".dialog-actions button", { hasText: "Accept" }).click();
    await expect(review).toBeHidden();

    // Save, gone through.
    await page.locator("#save-button").click();
    const save = page.locator("#save-dialog");
    await fillsTheScreen(save);
    await save.locator(".hunks > summary").first().click();
    expect(await tooSmall(save)).toEqual([]);
    await save.locator(".dialog-actions .button--primary").click();
    await expect(save).toBeHidden();
    await expect(page.locator("#save-button")).toHaveText("Save");

    // Publish, gone through to the merge.
    await page.locator("#topbar-toggle").click();
    await page.locator("#publish-button").click();
    const publish = page.locator("#publish-dialog");
    await fillsTheScreen(publish);
    expect(await tooSmall(publish)).toEqual([]);
    await publish.getByRole("button", { name: "Publish", exact: true }).click();
    const merge = publish.getByRole("button", { name: "Merge", exact: true });
    await expect(merge).toBeDisabled();
    await fillsTheScreen(publish);
    expect(await tooSmall(publish)).toEqual([]);
    await publish.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(merge).toBeEnabled();
    await merge.click();
    await expect(publish).toContainText("Merged.");
    await fillsTheScreen(publish);
  });
});

test.describe("under the page on a narrower screen", () => {
  test.use({ viewport: UNDER, hasTouch: true });

  test("the toast's Review shows Ask Claude again when the panel was hidden while Claude worked", async ({ page }) => {
    const fake = await createFake();
    const anthropic = changingClaude();
    let hidden;
    const until = new Promise((resolve) => {
      hidden = resolve;
    });
    await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic, { until }) });
    await page.locator("#claude-button").click();
    await page.locator(".claude-input").fill("Make the last line of the intro shorter.");
    await page.locator(".claude-actions button", { hasText: "Send" }).click();
    await page.getByRole("button", { name: "Hide panel" }).click();
    await expect(page.locator("#claude-panel")).toBeHidden();
    hidden();
    await page.locator("#toast").getByRole("button", { name: "Review" }).click();
    await page.locator("#review-dialog .dialog-actions button", { hasText: "Close" }).click();
    await expect(page.locator("#claude-panel")).toBeVisible();
    await expect(page.locator(".claude-review")).toBeInViewport();
    await expect(page.getByRole("button", { name: "Hide panel" })).toHaveAttribute("aria-expanded", "true");
  });
});

test("beside the page, Ask Claude's settings always show and there is no line to fold them", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await page.locator("#claude-button").click();
  const panel = page.locator("#claude-panel");
  await expect(panel.locator(".claude-settings-line")).toBeHidden();
  await expect(panel.getByLabel("Model")).toBeVisible();
  await expect(panel.locator(".claude-total")).toBeVisible();
});
