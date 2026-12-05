// What a new version changes compared with the live element before it is
// marked word by word in the preview: the words it drops in the live element,
// the words it adds in the new version (docs/how-it-works.md, "Drafts"). The
// marks are CSS highlights over ranges of the frame's text, so the frame holds
// the page's own elements and nothing else.
import { expect, test } from "@playwright/test";
import { createFake, frame, frameReady, openEditor, save, typeAtEnd } from "./support.mjs";

const LIVE = "<p>Pick whatever sounds a bit interesting.</p>";
const NEW_VERSION = '<p data-draft="replace" data-draft-of="00000000">Pick whichever sounds <em>really</em> interesting.</p>';

// A fake whose homepage already holds a new version, as one saved earlier.
async function fakeWithNewVersion() {
  const fake = await createFake();
  await fake.commitAs("main", { "index.html": fake.fileAt("main", "index.html").replace(LIVE, `${LIVE}\n            ${NEW_VERSION}`) });
  return fake;
}

// The words under each highlight of the frame, read from the editor's page as
// the editor reaches them (the frame runs no script); null without a highlight.
const marks = (page) =>
  page.evaluate(() => {
    const view = document.getElementById("page-frame").contentWindow;
    const words = (name) => {
      const highlight = view.CSS.highlights && view.CSS.highlights.get(name);
      return highlight ? Array.from(highlight, (range) => range.toString()) : null;
    };
    return { dropped: words("draft-dropped"), added: words("draft-added") };
  });

test("a new version's words are marked against the live element, and the marks follow typing", async ({ page, browserName }) => {
  const fake = await fakeWithNewVersion();
  await openEditor(page, fake);
  const live = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." });
  const copy = frame(page).locator('p[data-draft="replace"]');
  await expect.poll(() => marks(page)).toEqual({ dropped: ["whatever", "a bit"], added: ["whichever", "really"] });

  // Marked without an element added: the frame is read back into the source.
  await expect(live.locator("*")).toHaveCount(0);
  await expect(copy.locator("*")).toHaveCount(1);
  await expect(frame(page).locator("main ins, main del, main mark")).toHaveCount(0);
  // With words marked in it, the live element is dimmed less, so they can be read.
  await expect(live).toHaveAttribute("data-edit-dropped", "");
  await expect(live).toHaveCSS("opacity", "0.8");

  // The site's colours, from frame.css. Only Chromium answers for a highlight's style.
  if (browserName === "chromium") {
    const style = (locator, name) =>
      locator.evaluate((element, highlight) => {
        const computed = element.ownerDocument.defaultView.getComputedStyle(element, `::highlight(${highlight})`);
        return { background: computed.backgroundColor, color: computed.color, line: computed.textDecorationLine };
      }, name);
    expect(await style(copy, "draft-added")).toEqual({ background: "rgb(205, 235, 211)", color: "rgb(18, 53, 36)", line: "none" });
    expect(await style(live, "draft-dropped")).toEqual({ background: "rgb(246, 205, 197)", color: "rgb(107, 29, 18)", line: "line-through" });
  }

  // Typing in the new version: each keystroke marks it again, before the block is finished.
  await typeAtEnd(page, copy, " Honest");
  await expect.poll(() => marks(page)).toEqual({ dropped: ["whatever", "a bit"], added: ["whichever", "really", "Honest"] });
  for (let count = 0; count < " Honest".length; count += 1) await page.keyboard.press("Backspace");
  await expect.poll(() => marks(page)).toEqual({ dropped: ["whatever", "a bit"], added: ["whichever", "really"] });
  for (let count = 0; count < " interesting.".length; count += 1) await page.keyboard.press("Backspace");
  await expect.poll(() => marks(page)).toEqual({ dropped: ["whatever", "a bit interesting."], added: ["whichever", "really"] });

  // Finished and saved, the typed text is the page's, with no mark in it.
  await page.keyboard.press("Enter");
  await expect(page.locator("#save-button")).toHaveText("Save (1)");
  expect(await marks(page)).toEqual({ dropped: ["whatever", "a bit interesting."], added: ["whichever", "really"] });
  await save(page);
  expect(fake.fileAt("edits", "index.html")).toContain(`${LIVE}\n            ${NEW_VERSION.replace(" interesting.", "")}`);
  expect(await marks(page)).toEqual({ dropped: ["whatever", "a bit interesting."], added: ["whichever", "really"] });

  // Discarded, nothing is left to mark.
  await copy.click();
  await page.locator(".edit-toolbar button", { hasText: "Discard new version" }).click();
  await page.locator("#confirm-dialog .dialog-actions button", { hasText: "Discard draft" }).click();
  await expect(copy).toHaveCount(0);
  await expect.poll(() => marks(page)).toEqual({ dropped: [], added: [] });
});

test("a new version made by typing is marked when it is made, after a reload, and not once published", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  expect(await marks(page)).toEqual({ dropped: [], added: [] });
  await page.locator("#draft-mode-button").click();
  await typeAtEnd(page, frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).first(), " Really.");
  await page.keyboard.press("Enter");
  const copy = frame(page).locator('p[data-draft="replace"]');
  await expect(copy).toHaveText("Pick whatever sounds a bit interesting. Really.");
  await expect.poll(() => marks(page)).toEqual({ dropped: [], added: ["Really."] });
  // Nothing of the live paragraph is dropped: it is dimmed as any live element with a new version waiting.
  const live = frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting." }).first();
  await expect(live).not.toHaveAttribute("data-edit-dropped");
  await expect(live).toHaveCSS("opacity", "0.5");

  // The frame drawn again, from the unsaved work kept for the tab.
  await page.reload();
  await expect(copy).toHaveCount(1);
  await frameReady(page);
  await expect.poll(() => marks(page)).toEqual({ dropped: [], added: ["Really."] });

  await copy.click();
  await page.locator(".edit-toolbar button", { hasText: "Publish new version" }).click();
  await expect(copy).toHaveCount(0);
  await expect(frame(page).locator("p", { hasText: "Pick whatever sounds a bit interesting. Really." })).toHaveCount(1);
  await expect.poll(() => marks(page)).toEqual({ dropped: [], added: [] });
});

test("without the CSS Custom Highlight API the preview is unmarked and typing still works", async ({ page }) => {
  // In every frame, the preview's included, before any of its own code runs.
  await page.addInitScript(() => {
    delete globalThis.Highlight;
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const fake = await fakeWithNewVersion();
  await openEditor(page, fake);
  const copy = frame(page).locator('p[data-draft="replace"]');
  await expect(copy).toHaveCount(1);
  expect(await page.evaluate(() => typeof document.getElementById("page-frame").contentWindow.Highlight)).toBe("undefined");
  expect(await marks(page)).toEqual({ dropped: null, added: null });
  await typeAtEnd(page, copy, " Honest");
  await page.keyboard.press("Enter");
  await expect(copy).toHaveText("Pick whichever sounds really interesting. Honest");
  await expect(page.locator("#save-button")).toHaveText("Save (1)");
  expect(errors).toEqual([]);
});
