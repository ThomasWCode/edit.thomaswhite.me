// Tom's notes: a checklist in the side panel's place, saved to notes.md on the
// notes branch of the editor's own repository (docs/how-it-works.md, "Notes").
import { expect, test } from "@playwright/test";
import { notes as notesRepo } from "../../src/config.js";
import { createFake, createNotesFake, frame, openEditor } from "./support.mjs";

const { branch, path } = notesRepo;

async function setup() {
  const notesFake = await createNotesFake();
  const fake = await createFake({ others: [notesFake] });
  return { fake, notesFake };
}

const saved = (notesFake) => () => notesFake.fileAt(branch, path);

test("a note is added, ticked, reworded and deleted, saved to the notes branch, and kept over a reload", async ({ page }) => {
  const { fake, notesFake } = await setup();
  await openEditor(page, fake);
  const panel = page.locator("#notes-panel");
  await expect(panel).toBeHidden();
  await page.locator("#notes-button").click();
  await expect(panel).toBeVisible();
  await expect(page.locator("#panel")).toBeHidden();
  await expect(page.locator("#notes-button")).toHaveAttribute("aria-pressed", "true");
  await expect(panel.locator(".notes-status")).toHaveText("Saved");
  await expect(panel.getByText("No notes yet.")).toBeVisible();

  // Typed and added with Enter; the box keeps focus for the next one.
  const input = panel.getByLabel("New note");
  await expect(input).toBeFocused();
  await input.fill("Rewrite the Physics intro");
  await input.press("Enter");
  await input.fill("Check the TEDx date");
  await panel.getByRole("button", { name: "Add" }).click();
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [ ] Rewrite the Physics intro\n- [ ] Check the TEDx date\n");
  await expect(panel.locator(".notes-status")).toHaveText("Saved");
  // The branch holds the notes alone; the site's repository is untouched.
  expect(notesFake.ancestors(notesFake.head(branch)).has(notesFake.head("main"))).toBe(false);
  expect(notesFake.fileAt(branch, "README.md")).toBeNull();
  expect(fake.head("edits")).toBeNull();

  await panel.getByLabel("Done: Rewrite the Physics intro").check();
  const second = panel.getByLabel("Note", { exact: true }).nth(1);
  await second.fill("Check the TEDx date and photo");
  await second.press("Enter");
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [x] Rewrite the Physics intro\n- [ ] Check the TEDx date and photo\n");
  await expect(panel.locator('.notes-item[data-done="true"] .notes-text')).toHaveValue("Rewrite the Physics intro");

  // Deleted, then brought back with Undo.
  await panel.getByRole("button", { name: "Delete “Check the TEDx date and photo”" }).click();
  await expect(panel.getByLabel("Note", { exact: true })).toHaveCount(1);
  await panel.getByRole("button", { name: "Undo" }).click();
  await expect(panel.getByLabel("Note", { exact: true })).toHaveCount(2);

  // Clear ticked asks first.
  await panel.getByRole("button", { name: "Clear ticked" }).click();
  const dialog = page.locator("#confirm-dialog");
  await expect(dialog).toContainText("One ticked note goes from every device.");
  await dialog.getByRole("button", { name: "Clear them" }).click();
  await expect(panel.getByLabel("Note", { exact: true })).toHaveCount(1);
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [ ] Check the TEDx date and photo\n");

  // A note typed just before a reload is kept and saved after it; the panel stays open.
  await input.fill("Typed just before a reload");
  await input.press("Enter");
  await page.reload();
  await expect(frame(page).locator("h1")).toHaveText("Hi, I’m Tom.");
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel("Note", { exact: true })).toHaveCount(2);
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [ ] Check the TEDx date and photo\n- [ ] Typed just before a reload\n");
});

test("Notes and Ask Claude take turns in the side panel, and Notes unfolds it", async ({ page }) => {
  const { fake } = await setup();
  await openEditor(page, fake);
  const notes = page.locator("#notes-panel");
  const claude = page.locator("#claude-panel");
  await page.locator("#notes-button").click();
  await expect(notes).toBeVisible();
  await page.locator("#claude-button").click();
  await expect(claude).toBeVisible();
  await expect(notes).toBeHidden();
  await expect(page.locator("#notes-button")).toHaveAttribute("aria-pressed", "false");
  await page.locator("#notes-button").click();
  await expect(notes).toBeVisible();
  await expect(claude).toBeHidden();
  await expect(page.locator("#panel")).toBeHidden();
  await notes.getByRole("button", { name: "Hide" }).click();
  await expect(notes).toBeHidden();
  await expect(page.locator("#panel")).toBeVisible();

  // Folded away beside the page, the side panel unfolds with the notes in it.
  await page.locator("#side-toggle").click();
  await expect(page.locator("#app")).toHaveAttribute("data-side", "collapsed");
  await page.locator("#notes-button").click();
  await expect(page.locator("#app")).not.toHaveAttribute("data-side", "collapsed");
  await expect(notes).toBeVisible();
});

test("another device's notes are merged in, never overwritten", async ({ page }) => {
  const { fake, notesFake } = await setup();
  await openEditor(page, fake);
  const panel = page.locator("#notes-panel");
  await page.locator("#notes-button").click();
  const input = panel.getByLabel("New note");
  await input.fill("From the laptop");
  await input.press("Enter");
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [ ] From the laptop\n");
  await notesFake.commitAs(branch, { [path]: "# Notes\n\n- [ ] From the laptop\n- [ ] From the phone\n" });
  await panel.getByLabel("Done: From the laptop").check();
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [x] From the laptop\n- [ ] From the phone\n");
  await expect(panel.getByLabel("Note", { exact: true })).toHaveCount(2);
  await expect(panel.getByLabel("Note", { exact: true }).nth(1)).toHaveValue("From the phone");
});

test("a rewording being typed survives another device's note arriving", async ({ page }) => {
  const { fake, notesFake } = await setup();
  await openEditor(page, fake);
  const panel = page.locator("#notes-panel");
  await page.locator("#notes-button").click();
  const input = panel.getByLabel("New note");
  for (const text of ["First", "Second"]) {
    await input.fill(text);
    await input.press("Enter");
  }
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [ ] First\n- [ ] Second\n");
  // The phone adds a note first in the list; this tab ticks First, which
  // saves, finds the phone's commit and merges it in, while Second is being reworded.
  await notesFake.commitAs(branch, { [path]: "# Notes\n\n- [ ] From the phone\n- [ ] First\n- [ ] Second\n" });
  await panel.getByLabel("Done: First").check();
  const second = panel.getByLabel("Note", { exact: true }).nth(1);
  await second.click();
  await page.keyboard.press("End");
  await page.keyboard.type(", reworded");
  await expect(panel.getByLabel("Note", { exact: true })).toHaveCount(3);
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [ ] From the phone\n- [x] First\n- [ ] Second\n");
  const typing = panel.getByLabel("Note", { exact: true }).nth(2);
  await expect(typing).toHaveValue("Second, reworded");
  await expect(typing).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [ ] From the phone\n- [x] First\n- [ ] Second, reworded\n");
});

test("two tabs' unsaved notes are merged in this browser, not overwritten", async ({ page, context }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const other = await context.newPage();
  await openEditor(other, fake);
  for (const [tab, text] of [[page, "From the first tab"], [other, "From the second tab"]]) {
    await tab.locator("#notes-button").click();
    const input = tab.locator("#notes-panel").getByLabel("New note");
    await input.fill(text);
    await input.press("Enter");
  }
  await expect(page.locator("#notes-panel").getByLabel("Note", { exact: true })).toHaveCount(2);
  await other.close();
  await page.reload();
  await expect(frame(page).locator("h1")).toHaveText("Hi, I’m Tom.");
  const notes = page.locator("#notes-panel").getByLabel("Note", { exact: true });
  await expect(notes).toHaveCount(2);
  await expect(notes.nth(0)).toHaveValue("From the first tab");
  await expect(notes.nth(1)).toHaveValue("From the second tab");
});

test("a tab signed out by another tab's Sign out doesn't put the saved notes back in the browser", async ({ page, context }) => {
  const { fake, notesFake } = await setup();
  await openEditor(page, fake);
  const panel = page.locator("#notes-panel");
  await page.locator("#notes-button").click();
  await panel.getByLabel("New note").fill("Saved before signing out");
  await panel.getByLabel("New note").press("Enter");
  await expect.poll(saved(notesFake)).toBe("# Notes\n\n- [ ] Saved before signing out\n");
  await expect(panel.locator(".notes-status")).toHaveText("Saved");

  // The other tab's start-up read of the notes waits on GitHub while this one signs out.
  const other = await context.newPage();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const blobs = `https://api.github.com/repos/${notesRepo.owner}/${notesRepo.repo}/git/blobs/**`;
  await openEditor(other, fake, {
    beforeLoad: (tab) =>
      tab.route(blobs, async (route) => {
        await gate;
        await route.fallback();
      }),
  });
  const read = other.waitForResponse((response) => response.url().includes(`/repos/${notesRepo.owner}/${notesRepo.repo}/git/blobs/`));
  await other.locator("#notes-button").click();
  await expect(other.locator("#notes-panel .notes-status")).toHaveText("Loading…");

  await page.locator("#account-summary").click();
  await page.locator("#sign-out-button").click();
  await expect(page.locator("#signin-view")).toBeVisible();
  await expect(other.locator("#signin-view")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("siteEditor.notes.v1"))).toBeNull();
  release();
  await read;
  await other.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(await page.evaluate(() => localStorage.getItem("siteEditor.notes.v1"))).toBeNull();
});

test("without the App on the editor's repository, notes wait in this browser and say why", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  const panel = page.locator("#notes-panel");
  await page.locator("#notes-button").click();
  await expect(panel.locator(".notes-status")).toContainText("Install Homepage Site Editor on the editor's repository");
  const input = panel.getByLabel("New note");
  await input.fill("Kept here for now");
  await input.press("Enter");
  await page.reload();
  await expect(frame(page).locator("h1")).toHaveText("Hi, I’m Tom.");
  await expect(panel.getByLabel("Note", { exact: true })).toHaveValue("Kept here for now");
  await expect(panel.getByRole("button", { name: "Try again" })).toBeVisible();
});
