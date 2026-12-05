import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { systemPrompt } from "../../src/claude-prompt.js";
import { conversationTools, toolsFor } from "../../src/claude-tools.js";

// Golden copies of what Ask Claude sends: its system prompt and its tools,
// word for word. A change to either fails here with a line diff, so it is
// made on purpose: after checking the diff, run
//   UPDATE_GOLDEN=1 node --test tests/unit/claude-golden.test.mjs
// and commit the rewritten files in tests/unit/golden/ with the change.

const GOLDEN = new URL("./golden/", import.meta.url);
const UPDATE = process.env.UPDATE_GOLDEN === "1";

// A made-up site AGENTS.md, with blank lines around it to pin the trimming.
const SITE_AGENTS = "\n# Repository instructions\n\nUse British English.\nNever use the word \"delve\".\n\n";

// The lines that differ, by a longest-common-subsequence diff: "-" is the
// golden file's line, "+" the live one's, each with its line number.
function lineDiff(golden, live) {
  const a = golden.split("\n");
  const b = live.split("\n");
  const lengths = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (i < a.length && (j === b.length || lengths[i + 1][j] >= lengths[i][j + 1])) {
      out.push(`- ${String(i + 1).padStart(4)} | ${a[i]}`);
      i++;
    } else {
      out.push(`+ ${String(j + 1).padStart(4)} | ${b[j]}`);
      j++;
    }
  }
  return out.join("\n");
}

// With UPDATE_GOLDEN=1 a changed file is rewritten and named in the test's
// output, so a variable left set in a shell can't quietly turn the check off.
function matchesGolden(t, name, live) {
  const url = new URL(name, GOLDEN);
  let golden = null;
  try {
    golden = readFileSync(url, "utf8");
  } catch {
    if (!UPDATE) assert.fail(`tests/unit/golden/${name} is missing. Create it with: UPDATE_GOLDEN=1 node --test tests/unit/claude-golden.test.mjs`);
  }
  if (golden === live) return;
  if (UPDATE) {
    assert.ok(!process.env.CI, "UPDATE_GOLDEN is for a deliberate local update, never CI.");
    writeFileSync(url, live);
    t.diagnostic(`UPDATE_GOLDEN: rewrote tests/unit/golden/${name}; check its diff before committing.`);
    return;
  }
  assert.fail(
    `tests/unit/golden/${name} differs from what the editor sends ("-" golden, "+" live):\n${lineDiff(golden, live)}\n\n` +
      "If the change is intended, run UPDATE_GOLDEN=1 node --test tests/unit/claude-golden.test.mjs and commit the golden file with it.",
  );
}

test("the system prompt matches its golden copy, word for word", (t) => {
  matchesGolden(t, "claude-system-prompt.txt", `${systemPrompt({ siteAgents: SITE_AGENTS })}\n`);
});

// Web search's included: it is sent whenever Tom ticks it. This is what a
// conversation stored before conversations kept their tools is still sent,
// so it must never change: a conversation's tools can't (claude-tools.js).
test("the tool definitions, names, descriptions and input schemas included, match their golden copy", (t) => {
  matchesGolden(t, "claude-tools.json", `${JSON.stringify(toolsFor({ webSearch: true }), null, 2)}\n`);
});

// What a new conversation starts with, Web ticked: the github tool, web search and web fetch too.
test("a new conversation's tools match their golden copy", (t) => {
  matchesGolden(t, "claude-tools-new.json", `${JSON.stringify(conversationTools({ web: true }), null, 2)}\n`);
});

test("the diff names each changed line, golden then live", () => {
  assert.equal(lineDiff("a\nb\nc\n", "a\nB\nc\n"), "-    2 | b\n+    2 | B");
  assert.equal(lineDiff("a\nc\n", "a\nb\nc\n"), "+    2 | b");
  assert.equal(lineDiff("a\nb\nc\n", "a\nc\n"), "-    2 | b");
});
