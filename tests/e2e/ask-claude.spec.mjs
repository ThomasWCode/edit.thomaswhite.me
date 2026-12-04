import { expect, test } from "@playwright/test";
import { createFakeAnthropic } from "../../dev/fake-anthropic.js";
import { createFake, frame, openEditor, readFixture } from "./support.mjs";

const WORKER = "https://site-editor-auth.thomaswhite.workers.dev";
const LINE = "<p>Pick whatever sounds a bit interesting.</p>";
const view = (path, id = "toolu_1") => ({ type: "tool_use", id, name: "str_replace_based_edit_tool", input: { command: "view", path } });

// The Worker's /claude route, answered by the scripted Anthropic in
// dev/fake-anthropic.js. Each answer arrives whole, not streamed in pieces.
async function routeClaude(page, anthropic) {
  await page.route(`${WORKER}/claude/**`, async (route) => {
    const request = route.request();
    const cors = { "Access-Control-Allow-Origin": request.headers().origin || "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "POST, OPTIONS" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const response = await anthropic.fetch(request.url(), { method: "POST", headers: request.headers(), body: request.postData() });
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
  await expect(page.locator("#save-button")).toHaveText("Save (1)");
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
  expect(first.body.tools.map((tool) => tool.name)).toEqual(["str_replace_based_edit_tool", "search_site", "run_checks", "view_image"]);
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
  expect(readFixture("index.html")).toContain(LINE);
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
