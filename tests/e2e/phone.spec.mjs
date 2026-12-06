// The editor on a phone, and on the narrower screens between a phone and a
// desktop (docs/mobile-plan.md): nothing is cut off out of reach.
import { expect, test } from "@playwright/test";
import { createFakeAnthropic } from "../../dev/fake-anthropic.js";
import { createFake, frame, openEditor } from "./support.mjs";

const WORKER = "https://site-editor-auth.thomaswhite.workers.dev";
const LINE = "<p>Pick whatever sounds a bit interesting.</p>";
const PHONE = { width: 360, height: 780 };
const UNDER = { width: 1000, height: 800 };

async function routeClaude(page, anthropic) {
  await page.route(`${WORKER}/claude/**`, async (route) => {
    const request = route.request();
    const cors = { "Access-Control-Allow-Origin": request.headers().origin || "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const response = await anthropic.fetch(request.url(), { method: request.method(), headers: request.headers(), body: request.postDataBuffer() ?? undefined });
    return route.fulfill({ status: response.status, headers: { ...Object.fromEntries(response.headers), ...cors }, body: await response.text() });
  });
}

// A Claude that changes one line of the homepage, so a change waits for review.
const changingClaude = () =>
  createFakeAnthropic({
    turns: [
      {
        content: [{ type: "tool_use", id: "toolu_1", name: "str_replace_based_edit_tool", input: { command: "str_replace", path: "index.html", old_str: LINE, new_str: "<p>Pick whatever sounds interesting.</p>" } }],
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

for (const [name, viewport] of [
  ["on a phone", PHONE],
  ["under the page on a narrower screen", UNDER],
]) {
  test.describe(name, () => {
    test.use({ viewport, hasTouch: true });

    test("every control of Ask Claude can be reached, with a change waiting for review and with the settings open", async ({ page }) => {
      const fake = await createFake();
      const anthropic = changingClaude();
      await openEditor(page, fake, { beforeLoad: (page) => routeClaude(page, anthropic) });
      const panel = page.locator("#claude-panel");
      await page.locator("#claude-button").click();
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
      await expect(frame(page).locator("p", { hasText: "Pick whatever sounds interesting." })).toBeVisible();
    });
  });
}

test("beside the page, Ask Claude's settings always show and there is no line to fold them", async ({ page }) => {
  const fake = await createFake();
  await openEditor(page, fake);
  await page.locator("#claude-button").click();
  const panel = page.locator("#claude-panel");
  await expect(panel.locator(".claude-settings-line")).toBeHidden();
  await expect(panel.getByLabel("Model")).toBeVisible();
  await expect(panel.locator(".claude-total")).toBeVisible();
});
