import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "../../vendor/parse5.js";
import {
  ANALISA_PHRASE,
  blockText,
  buildPageModel,
  classTokens,
  elementChildren,
  LOCK_REASONS,
  PageModelError,
} from "../../src/page-model.js";
import { FRAME_CSP, linkedPaths, renderCopy, styleForFrame } from "../../src/render-copy.js";
import { loadModel, ORIGINS, PAGE_FILES, readFixture } from "../support/fixtures.mjs";

// Editable-block counts per page (tests/fixtures/site/SOURCE.md): a fixture
// refresh that changes them is a markup change worth looking at.
const EXPECTED = {
  "index.html": { blocks: 60, locked: 2, links: 20, images: 7, drafts: 0 },
  "programming.html": { blocks: 107, locked: 13, links: 24, images: 3, drafts: 20 },
  "physics.html": { blocks: 64, locked: 6, links: 5, images: 1, drafts: 15 },
  "physics/magnetic-newtons-cradle.html": { blocks: 38, locked: 1, links: 2, images: 0, drafts: 9 },
  "volunteering.html": { blocks: 53, locked: 5, links: 6, images: 5, drafts: 6 },
  "blog/index.html": { blocks: 17, locked: 1, links: 4, images: 2, drafts: 1 },
  "blog/bridging-the-gap.html": { blocks: 24, locked: 1, links: 3, images: 0, drafts: 8 },
  "blog/how-this-site-works.html": { blocks: 25, locked: 1, links: 4, images: 0, drafts: 2 },
  "sport-music-and-drama.html": { blocks: 41, locked: 1, links: 2, images: 6, drafts: 0 },
  "gallery.html": { blocks: 21, locked: 1, links: 0, images: 17, drafts: 0 },
  "tedx.html": { blocks: 52, locked: 4, links: 5, images: 3, drafts: 6 },
  "testimonials.html": { blocks: 9, locked: 2, links: 1, images: 0, drafts: 0 },
  "contact.html": { blocks: 15, locked: 1, links: 5, images: 0, drafts: 0 },
  "youtube.html": { blocks: 14, locked: 1, links: 3, images: 1, drafts: 0 },
  "cv.html": { blocks: 61, locked: 1, links: 3, images: 0, drafts: 12 },
  "sport.html": { blocks: 2, locked: 1, links: 1, images: 0, drafts: 0 },
  "music&drama.html": { blocks: 2, locked: 1, links: 1, images: 0, drafts: 0 },
  "gravatar.html": { blocks: 2, locked: 1, links: 1, images: 0, drafts: 0 },
};

const models = new Map(PAGE_FILES.map((path) => [path, loadModel(path)]));

test("every fixture parses with the expected blocks, links, images and drafts", () => {
  assert.deepEqual(Object.keys(EXPECTED).sort(), [...PAGE_FILES].sort());
  for (const [path, model] of models) {
    const counts = {
      blocks: model.blocks.length,
      locked: model.blocks.filter((block) => block.lock).length,
      links: model.links.length,
      images: model.images.length,
      drafts: model.drafts.length,
    };
    assert.deepEqual(counts, EXPECTED[path], path);
    assert.ok(model.main, `${path} has main#main-content`);
  }
});

test("main holds no comments or scripts, so keys mean the same in parse5 and the browser", () => {
  for (const [path, model] of models) {
    const walk = (node) => {
      for (const child of node.childNodes) {
        assert.notEqual(child.nodeName, "#comment", `${path} has a comment in main`);
        assert.notEqual(child.tagName, "script", `${path} has a script in main`);
        if (child.childNodes) walk(child);
      }
    };
    walk(model.main);
  }
});

test("all visible text in main is reachable, and no block sits inside another", () => {
  for (const [path, model] of models) {
    assert.deepEqual(model.unreachable, [], path);
    const blockNodes = new Set(model.blocks.map((block) => block.node));
    for (const block of model.blocks) {
      for (let node = block.node.parentNode; node && node !== model.main; node = node.parentNode) {
        assert.ok(!blockNodes.has(node), `${path}: block ${block.key} is inside another block`);
      }
    }
  }
});

test("keys cover exactly the elements under main", () => {
  for (const [path, model] of models) {
    let count = 0;
    const walk = (node) =>
      elementChildren(node).forEach((child) => {
        count += 1;
        assert.equal(model.nodeOf.get(model.keyOf.get(child)), child);
        walk(child);
      });
    walk(model.main);
    assert.equal(model.nodeOf.size, count, path);
  }
});

test("locked: the h1, Analisa's words, the Updated line, proof-block labels, forms and buttons", () => {
  const lockedTexts = (path, reason) =>
    models.get(path).blocks.filter((block) => block.lock === reason).map((block) => blockText(models.get(path), block.key));

  for (const [path, model] of models) {
    const h1s = model.blocks.filter((block) => block.tag === "h1");
    assert.equal(h1s.length, 1, `${path} has one h1 block`);
    assert.equal(h1s[0].lock, LOCK_REASONS.h1);
  }
  for (const path of ["testimonials.html", "volunteering.html"]) {
    const [quote] = lockedTexts(path, LOCK_REASONS.analisa);
    assert.ok(quote && quote.includes(ANALISA_PHRASE), `${path} locks Analisa's quote`);
  }
  assert.deepEqual(lockedTexts("index.html", LOCK_REASONS.nowUpdated), ["Updated September 2026"]);
  assert.deepEqual(lockedTexts("programming.html", LOCK_REASONS.proofLabel).slice(0, 4), [
    "What it is",
    "What I did",
    "What was hard",
    "What I took from it",
  ]);

  const contact = models.get("contact.html");
  const form = [...contact.nodeOf].find(([, node]) => node.tagName === "form");
  assert.equal(contact.lockReasons.get(form[0]), LOCK_REASONS.form);
  assert.ok(!contact.blocks.some((block) => ["Send message", "Thanks!"].includes(blockText(contact, block.key))));

  const gallery = models.get("gallery.html");
  const buttons = [...gallery.nodeOf].filter(([, node]) => node.tagName === "button");
  assert.equal(buttons.length, 17);
  for (const [key] of buttons) assert.equal(gallery.lockReasons.get(key), LOCK_REASONS.button);
});

test("the CV and the redirect pages are read-only", () => {
  for (const path of ["cv.html", "sport.html", "music&drama.html", "gravatar.html"]) {
    assert.ok(models.get(path).readOnly, path);
  }
  for (const path of PAGE_FILES.filter((item) => !["cv.html", "sport.html", "music&drama.html", "gravatar.html"].includes(item))) {
    assert.equal(models.get(path).readOnly, null, path);
  }
});

test("drafts are classified as notes, inline slots or checks", () => {
  const programming = models.get("programming.html");
  const kinds = programming.drafts.map((draft) => draft.kind);
  assert.equal(kinds.filter((kind) => kind === "note").length, 4);
  assert.equal(kinds.filter((kind) => kind === "inline").length, 2);
  assert.equal(kinds.filter((kind) => kind === "check").length, 14);
  const inline = programming.drafts.find((draft) => draft.kind === "inline");
  assert.equal(programming.nodeOf.get(inline.blockKey).tagName, "p", "an inline draft sits inside its paragraph block");
  assert.ok(classTokens(inline.node).includes("draft-inline"));

  const post = models.get("blog/how-this-site-works.html");
  const article = post.drafts.find((draft) => draft.node.tagName === "article");
  assert.equal(article.kind, "check");
  assert.equal(article.blockKey, null, "a checked article is a marker, not a block");
});

test("links, images, the gallery triple and the Now section are found", () => {
  const gallery = models.get("gallery.html");
  for (const image of gallery.images) {
    assert.ok(image.gallery, "every gallery image is a gallery item");
    assert.equal(gallery.nodeOf.get(image.gallery.buttonKey).tagName, "button");
    assert.equal(gallery.nodeOf.get(image.gallery.captionKey).tagName, "figcaption");
  }
  const home = models.get("index.html");
  assert.equal(home.now.updated, "2026-09");
  assert.equal(blockText(home, home.now.lineKey), "Updated September 2026");
  assert.ok(home.ids.has("tech-projects") && home.ids.has("main-content") && home.ids.has("primary-navigation"));
  const cv = home.links.find((link) => link.href === "/Tom-White-CV.pdf" && link.blockKey);
  assert.ok(cv, "the About CV link is a block");
  assert.ok(home.blocks.filter((block) => block.shared).length >= 4, "the call to action is marked as shared");
});

test("the render copy strips scripts, adds the frame CSP, base and stylesheet, and keeps main's shape", () => {
  for (const [path, model] of models) {
    const copy = renderCopy(model, ORIGINS);
    assert.doesNotMatch(copy, /<script/i, path);
    assert.doesNotMatch(copy, /<noscript/i, path);
    const httpEquiv = [...copy.matchAll(/http-equiv="([^"]*)"/g)].map((match) => match[1]);
    assert.deepEqual(httpEquiv, ["Content-Security-Policy"], `${path} keeps only the frame CSP`);
    assert.ok(copy.includes(`content="${FRAME_CSP}"`));
    const csp = copy.indexOf("Content-Security-Policy");
    const base = copy.indexOf('<base href="https://new.thomaswhite.me/">');
    const frameCss = copy.indexOf('href="http://127.0.0.1:4174/frame.css"');
    const siteCss = copy.indexOf('href="https://new.thomaswhite.me/CSS/general.css"');
    assert.ok(csp > 0 && csp < base && base < siteCss && siteCss < frameCss, `${path}: CSP, base, site CSS, frame CSS in order`);

    const reparsed = buildPageModel(copy, { path });
    const shape = (m) => {
      const walk = (node) => `${node.tagName}(${elementChildren(node).map(walk).join("")})`;
      return walk(m.main);
    };
    assert.equal(shape(reparsed), shape(model), `${path}: the copy has the same elements under main`);
    for (const [key, node] of reparsed.nodeOf) {
      const keyAttribute = node.attrs.find((item) => item.name === "data-edit-key");
      assert.equal(keyAttribute && keyAttribute.value, key, `${path}: ${key} is labelled with its own key`);
    }
  }
});

test("nothing outside main is keyed, and only editable blocks and images get tabindex", () => {
  const model = models.get("index.html");
  const document = parse(renderCopy(model, ORIGINS));
  const outside = [];
  const walk = (node, insideMain) => {
    for (const child of node.childNodes || []) {
      if (typeof child.tagName !== "string") continue;
      const isMain = child.tagName === "main";
      const keyed = child.attrs.some((item) => item.name === "data-edit-key");
      if (keyed && !insideMain) outside.push(child.tagName);
      if (child.attrs.some((item) => item.name === "tabindex")) {
        const role = child.attrs.find((item) => item.name === "data-edit-role");
        assert.ok(role && /\b(block|image|gallery)\b/.test(role.value), `tabindex only on blocks and images, not <${child.tagName}>`);
      }
      walk(child, insideMain || isMain);
    }
  };
  walk(document, false);
  assert.deepEqual(outside, []);

  const readOnly = renderCopy(models.get("cv.html"), ORIGINS);
  assert.doesNotMatch(readOnly, /data-edit-role|tabindex="0"/, "a read-only page gets keys but no roles");
});

test("the render copy points each address of a file not yet on the site at its blob: URL, and the rest on the site at the site", () => {
  const source = [
    "<!doctype html><html><head><title>T</title><script src=\"/Images/new.jpg\"></script></head><body><main>",
    '<img src="/Images/new.jpg" alt="a">',
    '<img src="Images/new.jpg" srcset="/Images/new.jpg 2x, /Images/old.jpg 3x" alt="b">',
    '<img src="https://new.thomaswhite.me/Images/new%20one.jpg" alt="c">',
    '<video poster="/Images/new.jpg" src="https://example.com/Images/new.jpg"></video>',
    '<img src="/Images/old.jpg" alt="d">',
    "</main></body></html>",
  ].join("");
  const model = buildPageModel(source, { path: "index.html" });
  const localFiles = new Map([
    ["Images/new.jpg", "blob:http://127.0.0.1:4174/1"],
    ["Images/new one.jpg", "blob:http://127.0.0.1:4174/2"],
  ]);
  const copy = parse(renderCopy(model, { ...ORIGINS, localFiles }));
  const attributes = [];
  const walk = (node) => {
    for (const child of node.childNodes || []) {
      if (typeof child.tagName !== "string") continue;
      if (["img", "video"].includes(child.tagName)) {
        attributes.push(Object.fromEntries(child.attrs.filter((item) => ["src", "srcset", "poster"].includes(item.name)).map((item) => [item.name, item.value])));
      }
      walk(child);
    }
  };
  walk(copy);
  assert.deepEqual(attributes, [
    { src: "blob:http://127.0.0.1:4174/1" },
    { src: "blob:http://127.0.0.1:4174/1", srcset: "blob:http://127.0.0.1:4174/1 2x, https://new.thomaswhite.me/Images/old.jpg 3x" },
    { src: "blob:http://127.0.0.1:4174/2" },
    { poster: "blob:http://127.0.0.1:4174/1", src: "https://example.com/Images/new.jpg" },
    { src: "https://new.thomaswhite.me/Images/old.jpg" },
  ]);
  // Without local files, nothing changes.
  assert.equal(renderCopy(model, ORIGINS), renderCopy(model, { ...ORIGINS, localFiles: new Map() }));
});

test("the render copy makes the site's own addresses absolute, as Firefox's preloader ignores the frame's <base>, and leaves every other", () => {
  const source = [
    '<!doctype html><html><head><title>T</title><link rel="stylesheet" href="/CSS/general.css"><link rel="icon" href="favicon.png">',
    '<link rel="canonical" href="https://thomaswhite.me/"></head><body><main>',
    '<img src="Images/a.jpg" srcset="/Images/a-480.webp 480w,\n  /Images/a-960.webp 960w" alt="a">',
    '<img src="data:image/png;base64,AAAA" srcset="data:image/png;base64,AAAA 1x, /Images/b.png 2x" alt="b">',
    '<img srcset="/Images/g,h.webp 1x,/Images/i.webp 2x,, /Images/j.webp, /Images/k.webp" alt="g">',
    '<img src="//cdn.example.com/c.png" alt="c"><img src="#d" alt="d"><img src="" alt="e">',
    '<video poster="/Images/f.jpg"><source src="/Images/f.mp4" type="video/mp4"></video>',
    '<a href="/programming/">links are left alone</a>',
    "</main></body></html>",
  ].join("");
  const model = buildPageModel(source, { path: "index.html" });
  const copy = parse(renderCopy(model, ORIGINS));
  const attributes = [];
  const walk = (node) => {
    for (const child of node.childNodes || []) {
      if (typeof child.tagName !== "string") continue;
      const named = child.attrs.filter((item) => ["src", "srcset", "poster", "href"].includes(item.name) && !(item.name === "href" && item.value.endsWith("/frame.css")));
      if (named.length) attributes.push([child.tagName, Object.fromEntries(named.map((item) => [item.name, item.value]))]);
      walk(child);
    }
  };
  walk(copy);
  assert.deepEqual(attributes, [
    ["base", { href: "https://new.thomaswhite.me/" }],
    ["link", { href: "https://new.thomaswhite.me/CSS/general.css" }],
    ["link", { href: "https://new.thomaswhite.me/favicon.png" }],
    ["link", { href: "https://thomaswhite.me/" }],
    ["img", { src: "https://new.thomaswhite.me/Images/a.jpg", srcset: "https://new.thomaswhite.me/Images/a-480.webp 480w,\n  https://new.thomaswhite.me/Images/a-960.webp 960w" }],
    // A srcset is split as the standard splits it: an address may hold a comma.
    ["img", { src: "data:image/png;base64,AAAA", srcset: "data:image/png;base64,AAAA 1x, https://new.thomaswhite.me/Images/b.png 2x" }],
    [
      "img",
      { srcset: "https://new.thomaswhite.me/Images/g,h.webp 1x,https://new.thomaswhite.me/Images/i.webp 2x,, https://new.thomaswhite.me/Images/j.webp, https://new.thomaswhite.me/Images/k.webp" },
    ],
    ["img", { src: "//cdn.example.com/c.png" }],
    ["img", { src: "#d" }],
    ["img", { src: "" }],
    ["video", { poster: "https://new.thomaswhite.me/Images/f.jpg" }],
    ["source", { src: "https://new.thomaswhite.me/Images/f.mp4" }],
    ["a", { href: "/programming/" }],
  ]);
});

test("the render copy points a stylesheet the editor holds at its blob: URL, and keeps the others on the site", () => {
  const source = [
    '<!doctype html><html><head><title>T</title><link rel="stylesheet" href="/CSS/general.css"><link rel="stylesheet" href="CSS/index.css?v=2">',
    '<link rel="stylesheet" href="/CSS/new.css"></head><body><main><p>Words</p></main></body></html>',
  ].join("");
  const model = buildPageModel(source, { path: "index.html" });
  const localFiles = new Map([
    ["CSS/index.css", "blob:http://127.0.0.1:4174/1"],
    ["CSS/new.css", "blob:http://127.0.0.1:4174/2"],
  ]);
  const copy = renderCopy(model, { ...ORIGINS, localFiles });
  const links = [...copy.matchAll(/<link rel="stylesheet" href="([^"]*)"/g)].map((match) => match[1]);
  assert.deepEqual(links, [
    "https://new.thomaswhite.me/CSS/general.css",
    "blob:http://127.0.0.1:4174/1",
    "blob:http://127.0.0.1:4174/2",
    // frame.css stays last, so the edit states win.
    "http://127.0.0.1:4174/frame.css",
  ]);
});

test("a page's linked paths are its <link>s' addresses on the site, as the frame resolves them", () => {
  const source = [
    '<!doctype html><html><head><title>T</title><link rel="stylesheet" href="/CSS/general.css"><link rel="stylesheet" href="CSS/blog.css?v=2">',
    '<link rel="icon" href="favicon.png"><link rel="canonical" href="https://thomaswhite.me/"><link rel="stylesheet" href="https://example.com/x.css">',
    '<noscript><link rel="stylesheet" href="/CSS/noscript.css"></noscript></head><body><main><p>Words</p></main></body></html>',
  ].join("");
  const model = buildPageModel(source, { path: "blog/index.html" });
  // The frame's <base> is the site's root, so a relative address resolves from it; a <noscript> is removed.
  assert.deepEqual([...linkedPaths(model, ORIGINS.assetsOrigin)], ["CSS/general.css", "CSS/blog.css", "favicon.png"]);
});

test("a stylesheet shown from a blob: URL has its addresses made absolute as the site's file resolves them", () => {
  const css = [
    "@font-face {",
    '  font-family: "Inter";',
    '  src: url("/Fonts/Inter-Variable.woff2") format("woff2");',
    "}",
    "@import 'print.css' print;",
    "@IMPORT url(../shared/base.css);",
    "@import /* a comment */ \"spaced.css\";",
    ".card { background: URL( ../Images/card texture.svg ); }",
    ".card { background-image: url( 'card (1).png' ), url(b.svg); }",
    ".hero { background-image: image-set(\"hero.webp\" 1x, url(hero-2x.webp) 2x); }",
    ".old { background-image: -webkit-image-set('old.png' 1x); }",
    ".cdn { background: url(//cdn.example.com/x.png); }",
  ].join("\n");
  assert.equal(
    styleForFrame(css, "CSS/general.css", ORIGINS.assetsOrigin),
    [
      "@font-face {",
      '  font-family: "Inter";',
      '  src: url("https://new.thomaswhite.me/Fonts/Inter-Variable.woff2") format("woff2");',
      "}",
      '@import "https://new.thomaswhite.me/CSS/print.css" print;',
      '@IMPORT url("https://new.thomaswhite.me/shared/base.css");',
      '@import /* a comment */ "https://new.thomaswhite.me/CSS/spaced.css";',
      // A space inside an unquoted url() makes it a bad url, left alone.
      ".card { background: URL( ../Images/card texture.svg ); }",
      '.card { background-image: url( "https://new.thomaswhite.me/CSS/card%20(1).png" ), url("https://new.thomaswhite.me/CSS/b.svg"); }',
      '.hero { background-image: image-set("https://new.thomaswhite.me/CSS/hero.webp" 1x, url("https://new.thomaswhite.me/CSS/hero-2x.webp") 2x); }',
      '.old { background-image: -webkit-image-set("https://new.thomaswhite.me/CSS/old.png" 1x); }',
      // A blob: URL has no host either, so a protocol-relative address is given one.
      '.cdn { background: url("https://cdn.example.com/x.png"); }',
    ].join("\n"),
  );
});

test("a stylesheet shown from a blob: URL points an address of a file not yet on the site at that file's blob: URL", () => {
  const localFiles = new Map([
    ["Images/optimized/hero-960.webp", "blob:https://edit.example/1"],
    ["Images/new photo.jpg", "blob:https://edit.example/2"],
  ]);
  const css = [
    '.hero { background: url("/Images/optimized/hero-960.webp") center / cover; }',
    ".hero { background-image: image-set('../Images/optimized/hero-960.webp' 1x, url(../Images/new%20photo.jpg) 2x); }",
    ".old { background-image: url(../Images/old.jpg); }",
  ].join("\n");
  assert.equal(
    styleForFrame(css, "CSS/index.css", ORIGINS.assetsOrigin, localFiles),
    [
      '.hero { background: url("blob:https://edit.example/1") center / cover; }',
      '.hero { background-image: image-set("blob:https://edit.example/1" 1x, url("blob:https://edit.example/2") 2x); }',
      // A file the site has is loaded from it.
      '.old { background-image: url("https://new.thomaswhite.me/Images/old.jpg"); }',
    ].join("\n"),
  );
});

test("a stylesheet shown from a blob: URL keeps every other string, comment and address as written", () => {
  const css = [
    "/* url(comment.png) @import 'commented.css'; */",
    '.a::before { content: "url(not-an-address.png)"; }',
    ".b::before { content: '@import \"quoted.css\"'; }",
    '.c { font-family: "image-set"; }',
    ".d { mask: url(#mask); background: url(data:image/png;base64,AAAA), url('https://example.com/x.png'); }",
    ".e { background: url(a\\(b.png), url(\"c\\\"d.png\"); }",
    ".f { background: myurl(f.png); }",
    ".g\\(h { color: red; }",
    ".i { background: url(); content: '' }",
    '.j { background: url("unclosed.png',
    "}",
    "/* an unclosed comment",
  ].join("\n");
  assert.equal(styleForFrame(css, "CSS/general.css", ORIGINS.assetsOrigin), css);
});

test("the render copy keys an element whose unquoted value ends in /, which is the value's, not a self-closing slash", () => {
  const source = '---\npermalink: /\n---\n<!doctype html><html><head><title>T</title></head><body><main id="main-content"><img src=/Images/a.jpg/><img alt="b" src="/Images/b.jpg"/></main></body></html>';
  const copy = renderCopy(buildPageModel(source, { path: "index.html" }), ORIGINS);
  assert.ok(copy.includes('<img src="https://new.thomaswhite.me/Images/a.jpg/" data-edit-key="0"'), copy);
  assert.ok(copy.includes('<img alt="b" src="https://new.thomaswhite.me/Images/b.jpg" data-edit-key="1"'), copy);
});

test("front matter is blanked in place, so offsets are file offsets", () => {
  const source = readFixture("index.html");
  const model = loadModel("index.html");
  assert.equal(model.html.length, source.length);
  assert.equal(model.permalink, "/");
  // "---", "permalink: /", "---" become 3, 12 and 3 spaces.
  assert.ok(model.html.startsWith(`${" ".repeat(3)}\n${" ".repeat(12)}\n${" ".repeat(3)}\n\n<!doctype html>`));
  const h1 = model.blocks.find((block) => block.tag === "h1").node;
  const { startOffset, endOffset } = h1.sourceCodeLocation;
  assert.equal(source.slice(startOffset, endOffset), "<h1>Hi, I’m Tom.</h1>");
  assert.ok(source.endsWith("</html>\n"), "the fixture ends with one newline");
});

test("a page without front matter or main is read-only; CRLF is refused", () => {
  const noFrontMatter = buildPageModel('<!doctype html><main id="main-content"><p>Hi</p></main>\n');
  assert.match(noFrontMatter.readOnly, /front matter/);
  const noMain = buildPageModel("---\npermalink: /x/\n---\n<!doctype html><p>Hi</p>\n");
  assert.match(noMain.readOnly, /main/);
  assert.throws(() => buildPageModel("---\r\npermalink: /\r\n---\r\n<p>x</p>\r\n", { path: "x.html" }), PageModelError);
  const implied = buildPageModel('---\npermalink: /x/\n---\n<!doctype html><main id="main-content"><p>One<p>Two</main>\n');
  assert.match(implied.readOnly, /no end tag/);
});
