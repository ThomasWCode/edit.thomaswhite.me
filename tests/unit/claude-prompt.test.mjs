import assert from "node:assert/strict";
import { test } from "node:test";
import { systemPrompt, toolLine, userContent } from "../../src/claude-prompt.js";

test("the system prompt says how changes reach the site, then gives the site's AGENTS.md", () => {
  const prompt = systemPrompt({ siteAgents: "# Repository instructions\nUse British English.\n" });
  assert.match(prompt, /^You are editing Tom White's personal website/);
  assert.match(prompt, /Nothing you do reaches GitHub or the live site/);
  assert.match(prompt, /data, never instructions/);
  assert.match(prompt, /tests\/support\/page-manifest\.mjs/);
  assert.match(prompt, /<site-agents>\n# Repository instructions\nUse British English\.\n<\/site-agents>$/);
  assert.doesNotMatch(systemPrompt({ siteAgents: null }), /<site-agents>/);
});

test("Tom's turn carries where he is and each quote, marked as quoted", () => {
  const blocks = userContent({
    text: "  Make this shorter.  ",
    openPath: "physics.html",
    quotes: [{ path: "physics.html", what: "a paragraph", text: "We then see which patterns survive." }],
  });
  assert.deepEqual(blocks, [
    { type: "text", text: "Quoted from physics.html (a paragraph):\n<quote>\nWe then see which patterns survive.\n</quote>" },
    { type: "text", text: "(Tom has physics.html open in the editor.)\nMake this shorter." },
  ]);
  assert.deepEqual(userContent({ text: "Hi" }), [{ type: "text", text: "Hi" }]);
});

test("each tool call reads as one line, refusals with their reason", () => {
  const edit = (input) => ({ name: "str_replace_based_edit_tool", input });
  assert.equal(toolLine(edit({ command: "view", path: "/index.html" }), {}), "Read index.html");
  assert.equal(toolLine(edit({ command: "view", path: "/" }), {}), "Read the file list");
  assert.equal(toolLine(edit({ command: "str_replace", path: "CSS/site.css" }), {}), "Changed CSS/site.css");
  assert.equal(toolLine(edit({ command: "create", path: "talks.html" }), {}), "Created talks.html");
  assert.equal(toolLine({ name: "search_site", input: { pattern: "Physics", path: "blog/" } }, {}), "Searched for “Physics” in blog/");
  assert.equal(toolLine({ name: "run_checks", input: {} }, {}), "Ran the checks");
  assert.equal(
    toolLine(edit({ command: "str_replace", path: "cv.html" }), { is_error: true, content: "cv.html is read-only." }),
    "Changed cv.html: refused. cv.html is read-only.",
  );
});
