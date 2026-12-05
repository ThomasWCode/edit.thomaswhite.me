import assert from "node:assert/strict";
import { test } from "node:test";
import { codeSpans } from "../../src/code-spans.js";

const text = (value) => ({ type: "text", text: value });
const code = (value) => ({ type: "code", text: value });
const block = (value) => ({ type: "block", text: value });

test("text without backticks is one piece, and empty text none", () => {
  assert.deepEqual(codeSpans("Changed index.html."), [text("Changed index.html.")]);
  assert.deepEqual(codeSpans(""), []);
});

test("backticks mark inline code", () => {
  assert.deepEqual(codeSpans("Run `npm test` then `npm run dev`."), [text("Run "), code("npm test"), text(" then "), code("npm run dev"), text(".")]);
  assert.deepEqual(codeSpans("`CODE`"), [code("CODE")]);
});

test("a run of backticks closes only on a run as long, so a span can hold a backtick", () => {
  assert.deepEqual(codeSpans("Type `` ` `` here."), [text("Type "), code("`"), text(" here.")]);
  assert.deepEqual(codeSpans("``a`b``"), [code("a`b")]);
  assert.deepEqual(codeSpans("The span `a``b` ends late"), [text("The span "), code("a``b"), text(" ends late")]);
});

test("a backtick nothing closes is shown as typed, as while an answer arrives", () => {
  assert.deepEqual(codeSpans("Use `npm"), [text("Use `npm")]);
  assert.deepEqual(codeSpans("It`s `ok` now"), [text("It"), code("s "), text("ok` now")]);
  assert.deepEqual(codeSpans("Use ``npm`"), [text("Use ``npm`")]);
});

test("a span takes line breaks as spaces but never reaches over a blank line", () => {
  assert.deepEqual(codeSpans("`a\nb`"), [code("a b")]);
  assert.deepEqual(codeSpans("`a\n\nb`"), [text("`a\n\nb`")]);
  // As in Markdown, where the paragraph "b` and `c`" holds the span.
  assert.deepEqual(codeSpans("`a\n \nb` and `c`"), [text("`a\n \nb"), code("and"), text("c`")]);
});

test("one space each side is dropped, unless the span is all spaces", () => {
  assert.deepEqual(codeSpans("`  a  `"), [code(" a ")]);
  assert.deepEqual(codeSpans("` a`"), [code(" a")]);
  assert.deepEqual(codeSpans("`  `"), [code("  ")]);
});

test("fenced blocks keep their lines, and the line breaks around them go", () => {
  assert.deepEqual(codeSpans("Run:\n```powershell\nnpm ci\nnpm test\n```\nThen `npm run dev`."), [text("Run:"), block("npm ci\nnpm test"), text("Then "), code("npm run dev"), text(".")]);
  assert.deepEqual(codeSpans("```\n<p>`x`</p>\n```"), [block("<p>`x`</p>")]);
  assert.deepEqual(codeSpans("   ```js\na\n   ```  "), [block("a")]);
});

test("a fence closes only on a fence as long, and one left open runs to the end", () => {
  assert.deepEqual(codeSpans("````\n```\n````\nafter"), [block("```"), text("after")]);
  assert.deepEqual(codeSpans("Here:\n```html\n<p>Hi"), [text("Here:"), block("<p>Hi")]);
  assert.deepEqual(codeSpans("```"), [block("")]);
});

test("a fence's line can't hold a backtick after it, or be indented four spaces", () => {
  assert.deepEqual(codeSpans("```a` b```"), [code("a` b")]);
  assert.deepEqual(codeSpans("    ```\nx"), [text("    ```\nx")]);
});
