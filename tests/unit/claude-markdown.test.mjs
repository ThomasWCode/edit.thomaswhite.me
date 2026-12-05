import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { parseMarkdown, plainText, safeHref } from "../../src/claude-markdown.js";

const text = (value) => ({ type: "text", text: value });
const code = (value) => ({ type: "code", text: value });
const br = { type: "break" };
const em = (...children) => ({ type: "em", children });
const strong = (...children) => ({ type: "strong", children });
const del = (...children) => ({ type: "del", children });
const link = (href, children, title = null) => ({ type: "link", href, title, children });
const p = (...children) => ({ type: "paragraph", children });
const heading = (level, ...children) => ({ type: "heading", level, children });
const block = (lang, value) => ({ type: "code", lang, text: value });
const list = (items, { ordered = false, start = null, tight = true } = {}) => ({ type: "list", ordered, start, tight, items });
const item = (...children) => ({ task: null, children });
// One paragraph's inlines.
const inline = (markdown) => {
  const blocks = parseMarkdown(markdown);
  assert.equal(blocks.length, 1, markdown);
  assert.equal(blocks[0].type, "paragraph", markdown);
  return blocks[0].children;
};

test("plain text is one paragraph, and empty text nothing", () => {
  assert.deepEqual(parseMarkdown("Changed index.html."), [p(text("Changed index.html."))]);
  assert.deepEqual(parseMarkdown(""), []);
  assert.deepEqual(parseMarkdown("\n \n"), []);
});

test("blank lines part paragraphs, and a line break inside one is kept", () => {
  assert.deepEqual(parseMarkdown("One\ntwo  \nthree\\\nfour\n\nFive"), [p(text("One"), br, text("two"), br, text("three"), br, text("four")), p(text("Five"))]);
  assert.deepEqual(parseMarkdown("  Lead and trail  "), [p(text("Lead and trail"))]);
});

test("ATX and setext headings", () => {
  assert.deepEqual(parseMarkdown("# One\n## Two ##\n###### Six\n####### Seven"), [heading(1, text("One")), heading(2, text("Two")), heading(6, text("Six")), p(text("####### Seven"))]);
  assert.deepEqual(parseMarkdown("#Not\n\n# `code` and *em*"), [p(text("#Not")), heading(1, code("code"), text(" and "), em(text("em")))]);
  assert.deepEqual(parseMarkdown("Big\n===\nSmall\n---"), [heading(1, text("Big")), heading(2, text("Small"))]);
  assert.deepEqual(parseMarkdown("#\n# #"), [heading(1), heading(1)]);
});

test("thematic breaks, and --- under a paragraph is a heading instead", () => {
  assert.deepEqual(parseMarkdown("***\n- - -\n___"), [{ type: "rule" }, { type: "rule" }, { type: "rule" }]);
  assert.deepEqual(parseMarkdown("Text\n\n---"), [p(text("Text")), { type: "rule" }]);
  assert.deepEqual(parseMarkdown("--"), [p(text("--"))]);
});

test("inline code: a run of backticks closes only on a run as long", () => {
  assert.deepEqual(inline("Run `npm test` then `npm run dev`."), [text("Run "), code("npm test"), text(" then "), code("npm run dev"), text(".")]);
  assert.deepEqual(inline("Type `` ` `` here."), [text("Type "), code("`"), text(" here.")]);
  assert.deepEqual(inline("``a`b`` and `a``b`"), [code("a`b"), text(" and "), code("a``b")]);
  assert.deepEqual(inline("Use `npm"), [text("Use `npm")]);
  assert.deepEqual(inline("`a\nb` `  c  ` `  `"), [code("a b"), text(" "), code(" c "), text(" "), code("  ")]);
  assert.deepEqual(inline("`*not em* <b>`"), [code("*not em* <b>")]);
});

test("code spans never reach over a blank line, as paragraphs end there", () => {
  assert.deepEqual(parseMarkdown("`a\n\nb`"), [p(text("`a")), p(text("b`"))]);
});

test("emphasis, strong and strikethrough follow CommonMark's flanking rules", () => {
  assert.deepEqual(inline("*a* _b_ **c** __d__ ~~e~~ ~f~"), [em(text("a")), text(" "), em(text("b")), text(" "), strong(text("c")), text(" "), strong(text("d")), text(" "), del(text("e")), text(" "), del(text("f"))]);
  assert.deepEqual(inline("***both***"), [em(strong(text("both")))]);
  assert.deepEqual(inline("**bold *and em* inside**"), [strong(text("bold "), em(text("and em")), text(" inside"))]);
  assert.deepEqual(inline("snake_case_word and 2 * 3 * 4"), [text("snake_case_word and 2 * 3 * 4")]);
  assert.deepEqual(inline("a*b*c"), [text("a"), em(text("b")), text("c")]);
  assert.deepEqual(inline("a * not em * b"), [text("a * not em * b")]);
  assert.deepEqual(inline("**unclosed and *em*"), [text("**unclosed and "), em(text("em"))]);
  assert.deepEqual(inline("a ~~~three~~~ ~one~~"), [text("a ~~~three~~~ ~one~~")]);
  // The rule of three.
  assert.deepEqual(inline("*foo**bar**baz*"), [em(text("foo"), strong(text("bar")), text("baz"))]);
});

test("backslash escapes and entities", () => {
  assert.deepEqual(inline("\\*not em\\* \\` \\a"), [text("*not em* ` \\a")]);
  assert.deepEqual(inline("&copy; &#65; &#x263a; &amp;lt; &unknown; &#0;"), [text("© A ☺ &lt; &unknown; �")]);
});

test("raw HTML is text, never markup", () => {
  assert.deepEqual(inline("<b>bold</b> <script>x</script>"), [text("<b>bold</b> <script>x</script>")]);
  assert.deepEqual(parseMarkdown("<div>\nhi\n</div>"), [p(text("<div>"), br, text("hi"), br, text("</div>"))]);
});

test("links: inline, with titles, angle brackets, nested parentheses and emphasis", () => {
  assert.deepEqual(inline('[site](https://thomaswhite.me "Home")'), [link("https://thomaswhite.me/", [text("site")], "Home")]);
  assert.deepEqual(inline("[a](<https://x.y/a b>) [b](https://x.y/(c)) [**c**](https://x.y)"), [
    link("https://x.y/a%20b", [text("a")]),
    text(" "),
    link("https://x.y/(c)", [text("b")]),
    text(" "),
    link("https://x.y/", [strong(text("c"))]),
  ]);
  assert.deepEqual(inline("[not a link] and [x](unclosed"), [text("[not a link] and [x](unclosed")]);
  // No link inside a link: the outer brackets are text (the address after them a bare URL).
  assert.deepEqual(inline("[a [b](https://b.c) c](/d)"), [text("[a "), link("https://b.c/", [text("b")]), text(" c](/d)")]);
});

test("only http, https and mailto addresses make links; others keep their text", () => {
  assert.deepEqual(inline("[x](javascript:alert(1)) [y](index.html) [z](mailto:a@b.c)"), [link(null, [text("x")]), text(" "), link(null, [text("y")]), text(" "), link("mailto:a@b.c", [text("z")])]);
  assert.equal(safeHref("JavaScript:alert(1)"), null);
  assert.equal(safeHref("data:text/html,x"), null);
  assert.equal(safeHref("//evil.example"), null);
  assert.equal(safeHref("www.example.com"), "https://www.example.com/");
});

test("reference links: full, collapsed and shortcut, labels matched without case", () => {
  const blocks = parseMarkdown('[One][Ref], [ref][] and [REF].\n\n[ref]: https://r.example "Title"\n[other]: <https://o.example>');
  assert.deepEqual(blocks, [p(link("https://r.example/", [text("One")], "Title"), text(", "), link("https://r.example/", [text("ref")], "Title"), text(" and "), link("https://r.example/", [text("REF")], "Title"), text("."))]);
  assert.deepEqual(parseMarkdown("[missing][nope]"), [p(text("[missing][nope]"))]);
});

test("autolinks and bare URLs, without the punctuation after them", () => {
  assert.deepEqual(inline("<https://a.b/c> <me@example.com>"), [link("https://a.b/c", [text("https://a.b/c")]), text(" "), link("mailto:me@example.com", [text("me@example.com")])]);
  assert.deepEqual(inline("See https://example.com/x. Or (www.example.com)!"), [text("See "), link("https://example.com/x", [text("https://example.com/x")]), text(". Or ("), link("https://www.example.com/", [text("www.example.com")]), text(")!")]);
  assert.deepEqual(inline("https://en.wikipedia.org/wiki/A_(b)"), [link("https://en.wikipedia.org/wiki/A_(b)", [text("https://en.wikipedia.org/wiki/A_(b)")])]);
  assert.deepEqual(inline("nothttps://x.y"), [text("nothttps://x.y")]);
  // No link inside a link.
  assert.deepEqual(inline("[see https://x.y](https://z.w)"), [link("https://z.w/", [text("see https://x.y")])]);
});

test("images are kept as their address and alt text", () => {
  assert.deepEqual(inline("![A *cat*](https://x.y/cat.png) ![bad](cat.png)"), [{ type: "image", href: "https://x.y/cat.png", alt: "A cat" }, text(" "), { type: "image", href: null, alt: "bad" }]);
});

test("fenced code keeps its lines, language and markup as typed", () => {
  assert.deepEqual(parseMarkdown("Run:\n```powershell\nnpm ci\n  npm test\n```\nThen `dev`."), [p(text("Run:")), block("powershell", "npm ci\n  npm test"), p(text("Then "), code("dev"), text("."))]);
  assert.deepEqual(parseMarkdown("~~~\n<p>**x**</p>\n~~~"), [block("", "<p>**x**</p>")]);
  assert.deepEqual(parseMarkdown("````\n```\n````"), [block("", "```")]);
  assert.deepEqual(parseMarkdown("  ```\n  a\n b\n  ```"), [block("", "a\nb")]);
  // One left open runs to the end, as an answer still arriving does.
  assert.deepEqual(parseMarkdown("```html\n<p>Hi"), [block("html", "<p>Hi")]);
  assert.deepEqual(parseMarkdown("```a` b```"), [p(code("a` b"))]);
});

test("indented code, but not inside a paragraph", () => {
  assert.deepEqual(parseMarkdown("    a\n\n      b\n\nText\n    more"), [block("", "a\n\n  b"), p(text("Text"), br, text("more"))]);
});

test("block quotes nest blocks, and carry a lazy line", () => {
  assert.deepEqual(parseMarkdown("> # Title\n> text\nlazy\n>\n> - item\n\nAfter"), [
    { type: "quote", children: [heading(1, text("Title")), p(text("text"), br, text("lazy")), list([item(p(text("item")))])] },
    p(text("After")),
  ]);
  assert.deepEqual(parseMarkdown("> > deep"), [{ type: "quote", children: [{ type: "quote", children: [p(text("deep"))] }] }]);
});

test("bullet and ordered lists, tight and loose", () => {
  assert.deepEqual(parseMarkdown("- a\n* b"), [list([item(p(text("a")))]), list([item(p(text("b")))])]);
  assert.deepEqual(parseMarkdown("- a\n- b\n\n- c"), [list([item(p(text("a"))), item(p(text("b"))), item(p(text("c")))], { tight: false })]);
  assert.deepEqual(parseMarkdown("3. three\n4. four"), [list([item(p(text("three"))), item(p(text("four")))], { ordered: true, start: 3 })]);
  assert.deepEqual(parseMarkdown("1) a\n2. b"), [list([item(p(text("a")))], { ordered: true, start: 1 }), list([item(p(text("b")))], { ordered: true, start: 2 })]);
  assert.deepEqual(parseMarkdown("- a\n\n  more"), [list([item(p(text("a")), p(text("more")))], { tight: false })]);
});

test("nested lists, code in items, and a blank line inside a nested list leaves the outer one tight", () => {
  assert.deepEqual(parseMarkdown("- a\n  - b\n\n  - c\n- d"), [list([item(p(text("a")), list([item(p(text("b"))), item(p(text("c")))], { tight: false })), item(p(text("d")))])]);
  assert.deepEqual(parseMarkdown("1. **Step**\n   ```js\n   x()\n   ```\n2. Next"), [list([item(p(strong(text("Step"))), block("js", "x()")), item(p(text("Next")))], { ordered: true, start: 1 })]);
  assert.deepEqual(parseMarkdown("- a\n    - b"), [list([item(p(text("a")), list([item(p(text("b")))]))])]);
});

test("a list interrupts a paragraph only with a bullet or 1., and a lazy line carries an item on", () => {
  assert.deepEqual(parseMarkdown("Text\n- item"), [p(text("Text")), list([item(p(text("item")))])]);
  assert.deepEqual(parseMarkdown("In 2026\n14. was"), [p(text("In 2026"), br, text("14. was"))]);
  assert.deepEqual(parseMarkdown("- a\nlazy"), [list([item(p(text("a"), br, text("lazy")))])]);
});

test("task list items", () => {
  assert.deepEqual(parseMarkdown("- [ ] todo\n- [x] done\n- [X] *also*\n- [ ]"), [
    list([
      { task: false, children: [p(text("todo"))] },
      { task: true, children: [p(text("done"))] },
      { task: true, children: [p(em(text("also")))] },
      item(p(text("[ ]"))),
    ]),
  ]);
});

test("tables, with alignment, escaped pipes and short rows", () => {
  assert.deepEqual(parseMarkdown("| A | B | C |\n|:--|:-:|--:|\n| 1 | `x\\|y` | **z** |\n| 2 |\n\nAfter"), [
    {
      type: "table",
      align: ["left", "center", "right"],
      head: [[text("A")], [text("B")], [text("C")]],
      rows: [
        [[text("1")], [code("x|y")], [strong(text("z"))]],
        [[text("2")], [], []],
      ],
    },
    p(text("After")),
  ]);
  assert.deepEqual(parseMarkdown("a | b\n--|--\n1 | 2"), [{ type: "table", align: [null, null], head: [[text("a")], [text("b")]], rows: [[[text("1")], [text("2")]]] }]);
  // A delimiter row of another width is no table.
  assert.deepEqual(parseMarkdown("| a | b |\n|---|"), [p(text("| a | b |"), br, text("|---|"))]);
});

test("a table ends at a blank line or another block", () => {
  assert.deepEqual(parseMarkdown("| a |\n|---|\n| 1 |\n# Next").map((b) => b.type), ["table", "heading"]);
});

test("tabs count to the next multiple of four", () => {
  // "-\t" puts the item's text at column 4, so a tab-indented line is in it.
  assert.deepEqual(parseMarkdown("-\tone\n\ttwo"), [list([item(p(text("one"), br, text("two")))])]);
  assert.deepEqual(parseMarkdown("\tcode"), [block("", "code")]);
});

test("plainText flattens inlines", () => {
  assert.equal(plainText(inline("**a** `b` [c](https://d.e)\nf")), "a b c f");
});

test("a long answer parses quickly enough to redo as it streams", () => {
  const answer = "## Plan\n\n1. **Read** `index.html` and [the docs](https://x.y).\n   - check *this*\n\n```js\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n".repeat(80);
  const started = performance.now();
  for (let round = 0; round < 10; round += 1) parseMarkdown(answer);
  assert.ok((performance.now() - started) / 10 < 50, "under 50 ms for a 15 kB answer");
});
