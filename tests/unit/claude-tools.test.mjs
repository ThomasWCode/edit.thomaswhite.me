import assert from "node:assert/strict";
import { test } from "node:test";
import { GITHUB_TOOL } from "../../src/claude-github.js";
import { conversationTools, createToolRunner, normalisePath, PAGE_MANIFEST, TOOLS, toolsFor, WEB_FETCH, WEB_FETCH_MAX_TOKENS, WEB_SEARCH, WEB_SEARCH_MAX_USES } from "../../src/claude-tools.js";
import { targets } from "../../src/config.js";
import { GitHubError } from "../../src/github-client.js";
import { MediaError } from "../../src/media-flow.js";
import { searchLines, SearchTimeout } from "../../src/search-lines.js";
import { fileKind } from "../../src/site-files.js";

const target = targets.preview;
// In the editor the matching runs in a Web Worker (search-runner.js); here, in-thread.
const search = async (files, query) => searchLines(files, query);

// A workspace over an in-memory map, as app.js's will be over the working copies.
function workspace(files, { images = {}, findings = [], uploads = {} } = {}) {
  const map = new Map(Object.entries(files));
  const writes = [];
  const placed = [];
  return {
    map,
    writes,
    placed,
    upload: (id) => uploads[id] ?? null,
    placeUpload: async (id, path) => {
      placed.push({ id, path });
      map.set(path, uploads[id]);
    },
    paths: () => [...map.keys(), ...Object.keys(images)],
    readText: async (path) => {
      const value = map.get(path);
      if (value instanceof Uint8Array) return new TextDecoder("utf-8", { fatal: true }).decode(value);
      return value ?? null;
    },
    writeText: async (path, text) => {
      writes.push(path);
      map.set(path, text);
    },
    readImage: async (path) => images[path],
    runChecks: async () => findings,
  };
}

const SITE = {
  "index.html": "<main>\n<p>Hello</p>\n<p>World</p>\n</main>\n",
  "cv.html": "<p>CV</p>\n",
  "CSS/site.css": "body { color: red; }\n",
  "JS/site.js": "console.log(1);\n",
  "docs/record.md": "# Record\nPhysics prize.\n",
  "docs/blog-sources/a-post.md": "Notes.\n",
  "scripts/drafts.mjs": "export {};\n",
  "AGENTS.md": "Rules.\n",
  [PAGE_MANIFEST]: "export const pages = [];\n",
};

let id = 0;
function call(name, input) {
  id += 1;
  return { type: "tool_use", id: `toolu_${id}`, name, input };
}
const edit = (input) => call("str_replace_based_edit_tool", input);

test("paths are normalised and nothing may leave the site", () => {
  assert.equal(normalisePath("/index.html"), "index.html");
  assert.equal(normalisePath("./CSS/site.css"), "CSS/site.css");
  assert.equal(normalisePath("blog/"), "blog");
  assert.equal(normalisePath("/"), "");
  for (const bad of ["../secret", "CSS/../../x", "a//b", "C:\\x", "%2e%2e/x", "a/./b"]) {
    assert.throws(() => normalisePath(bad), /isn't a path inside the site/, bad);
  }
});

test("view numbers a file's lines, with or without a leading slash, and honours view_range", async () => {
  const run = createToolRunner({ workspace: workspace(SITE), target, search });
  const whole = await run(edit({ command: "view", path: "/index.html" }));
  assert.equal(whole.result.is_error, undefined);
  assert.equal(whole.result.content, "index.html:\n     1\t<main>\n     2\t<p>Hello</p>\n     3\t<p>World</p>\n     4\t</main>");
  const part = await run(edit({ command: "view", path: "index.html", view_range: [2, -1] }));
  assert.match(part.result.content, /^index\.html:\n {5}2\t<p>Hello<\/p>\n {5}3\t<p>World<\/p>\n {5}4\t<\/main>$/);
  const outside = await run(edit({ command: "view", path: "index.html", view_range: [3, 9] }));
  assert.equal(outside.result.is_error, true);
});

test("view of a folder lists two levels; of the site, its top", async () => {
  const run = createToolRunner({ workspace: workspace(SITE), target, search });
  const docs = await run(edit({ command: "view", path: "docs" }));
  assert.match(docs.result.content, /docs\/blog-sources\/\ndocs\/blog-sources\/a-post\.md\ndocs\/record\.md/);
  const top = await run(edit({ command: "view", path: "/" }));
  assert.match(top.result.content, /^Files and folders up to two levels inside the site:/);
  assert.match(top.result.content, /\nCSS\/site\.css\n/);
});

test("reading a private file is reported, so Tom is told", async () => {
  const run = createToolRunner({ workspace: workspace(SITE), target, search });
  const { effects } = await run(edit({ command: "view", path: "docs/record.md" }));
  assert.deepEqual(effects.privateRead, ["docs/record.md"]);
  const found = await run(call("search_site", { pattern: "prize" }));
  assert.deepEqual(found.effects.privateRead, ["docs/record.md"]);
});

test("str_replace changes exactly the matched span and leaves every other byte alone", async () => {
  // A file with CRLF line endings and no final newline: none of that is normalised.
  const files = { ...SITE, "physics.html": "<p>see this</p>\r\n<p>and that</p>" };
  const space = workspace(files);
  const run = createToolRunner({ workspace: space, target, search });
  const { result, effects } = await run(edit({ command: "str_replace", path: "physics.html", old_str: "see this", new_str: "watch this" }));
  assert.equal(result.is_error, undefined);
  assert.equal(space.map.get("physics.html"), "<p>watch this</p>\r\n<p>and that</p>");
  assert.deepEqual(effects.changed, ["physics.html"]);
  assert.match(result.content, /^Edited physics\.html\. Lines 1–1/);
});

test("str_replace refuses no match and several matches, naming the lines", async () => {
  const run = createToolRunner({ workspace: workspace(SITE), target, search });
  const none = await run(edit({ command: "str_replace", path: "index.html", old_str: "Goodbye", new_str: "x" }));
  assert.equal(none.result.is_error, true);
  assert.match(none.result.content, /isn't in index\.html/);
  const many = await run(edit({ command: "str_replace", path: "index.html", old_str: "<p>", new_str: "<p class=\"x\">" }));
  assert.equal(many.result.is_error, true);
  assert.match(many.result.content, /2 times \(lines 2, 3\)/);
});

test("insert puts whole lines after the given line, 0 meaning the top", async () => {
  const space = workspace({ ...SITE, "a.html": "one\ntwo" });
  const run = createToolRunner({ workspace: space, target, search });
  await run(edit({ command: "insert", path: "a.html", insert_line: 0, insert_text: "zero" }));
  assert.equal(space.map.get("a.html"), "zero\none\ntwo");
  await run(edit({ command: "insert", path: "a.html", insert_line: 3, insert_text: "three\n" }));
  assert.equal(space.map.get("a.html"), "zero\none\ntwo\nthree\n");
  const bad = await run(edit({ command: "insert", path: "a.html", insert_line: 9, insert_text: "x" }));
  assert.equal(bad.result.is_error, true);
  assert.match(bad.result.content, /from 0 \(before the first line\) to 4/);
});

test("create makes new pages and CSS with LF and a final newline, and never overwrites", async () => {
  const space = workspace(SITE);
  const run = createToolRunner({ workspace: space, target, search });
  const page = await run(edit({ command: "create", path: "/talks.html", file_text: "---\r\nlayout: x\r\n---\r\n<p>Talks</p>" }));
  assert.equal(page.result.is_error, undefined);
  assert.equal(space.map.get("talks.html"), "---\nlayout: x\n---\n<p>Talks</p>\n");
  assert.match(page.result.content, /tests\/support\/page-manifest\.mjs/);
  const again = await run(edit({ command: "create", path: "index.html", file_text: "x" }));
  assert.equal(again.result.is_error, true);
  assert.match(again.result.content, /already exists/);
  const clash = await run(edit({ command: "create", path: "css/new.css", file_text: "x" }));
  assert.match(clash.result.content, /differs only in case from CSS/);
});

test("writes stay inside the scope: pages, CSS, JS, the Record, blog sources and the page manifest", async () => {
  const space = workspace(SITE);
  const run = createToolRunner({ workspace: space, target, search });
  const allowed = [
    ["CSS/site.css", "red", "blue"],
    ["JS/site.js", "1", "2"],
    [PAGE_MANIFEST, "[]", "[\"talks.html\"]"],
    ["docs/blog-sources/a-post.md", "Notes.", "More notes."],
  ];
  for (const [path, oldText, newText] of allowed) {
    const { result } = await run(edit({ command: "str_replace", path, old_str: oldText, new_str: newText }));
    assert.equal(result.is_error, undefined, path);
  }
  const refused = [
    ["cv.html", "CV", /read-only/],
    ["scripts/drafts.mjs", "export", /outside what Ask Claude may change/],
    ["AGENTS.md", "Rules", /outside what Ask Claude may change/],
  ];
  for (const [path, oldText, reason] of refused) {
    const { result } = await run(edit({ command: "str_replace", path, old_str: oldText, new_str: "x" }));
    assert.equal(result.is_error, true, path);
    assert.match(result.content, reason, path);
  }
  for (const path of [".github/workflows/x.yml", "package.json", "CNAME", "_config.yml", "tests/e2e/x.mjs", "Images/x.svg", "CSS/x.js"]) {
    const { result } = await run(edit({ command: "create", path, file_text: "x" }));
    assert.equal(result.is_error, true, path);
  }
  assert.deepEqual(space.writes, allowed.map(([path]) => path));
});

test("each file opens as a page, Markdown or plain text", () => {
  assert.equal(fileKind(target, "index.html"), "page");
  assert.equal(fileKind(target, "blog/a-post.html"), "page");
  assert.equal(fileKind(target, "docs/record.md"), "markdown");
  assert.equal(fileKind(target, "docs/blog-sources/a-post.md"), "markdown");
  assert.equal(fileKind(target, "docs/blog-sources/README.md"), "text");
  assert.equal(fileKind(target, "CSS/site.css"), "text");
  assert.equal(fileKind(target, PAGE_MANIFEST), "text");
});

test("a change to a private file is flagged for its own alert and review", async () => {
  const run = createToolRunner({ workspace: workspace(SITE), target, search });
  const { effects } = await run(edit({ command: "str_replace", path: "docs/record.md", old_str: "Physics prize.", new_str: "Physics prize, 2025." }));
  assert.deepEqual(effects.privateChanged, ["docs/record.md"]);
});

test("search_site finds plain text or a pattern, within a folder, with caps and refusals", async () => {
  const run = createToolRunner({ workspace: workspace(SITE), target, search });
  const plain = await run(call("search_site", { pattern: "<p>", path: "/" }));
  assert.equal(plain.result.content, "cv.html:1: <p>CV</p>\nindex.html:2: <p>Hello</p>\nindex.html:3: <p>World</p>");
  const scoped = await run(call("search_site", { pattern: "color:\\s+\\w+", regex: true, path: "CSS/" }));
  assert.equal(scoped.result.content, "CSS/site.css:1: body { color: red; }");
  const nocase = await run(call("search_site", { pattern: "WORLD", ignore_case: true }));
  assert.equal(nocase.result.content, "index.html:3: <p>World</p>");
  const invalid = await run(call("search_site", { pattern: "(", regex: true }));
  assert.equal(invalid.result.is_error, true);
  const long = await run(call("search_site", { pattern: "x".repeat(201) }));
  assert.equal(long.result.is_error, true);
});

test("search_site needs a search to run in, and a search over its budget is an error Claude can act on", async () => {
  assert.throws(() => createToolRunner({ workspace: workspace(SITE), target }), /needs a search function/);
  const slow = createToolRunner({ workspace: workspace(SITE), target, search: async () => { throw new SearchTimeout(2000); } });
  const { result } = await slow(call("search_site", { pattern: "(.+)+NO_MATCH", regex: true }));
  assert.equal(result.is_error, true);
  assert.match(result.content, /took over 2 seconds.*use plain text or a simpler expression/);
  // Plain text can't backtrack, so it isn't blamed on the pattern.
  const plain = await slow(call("search_site", { pattern: "NO_MATCH" }));
  assert.equal(plain.result.is_error, true);
  assert.match(plain.result.content, /took over 2 seconds and was stopped\. Give a path to search fewer files\.$/);
  // The matching itself: long lines skipped, and which files matched.
  const outcome = searchLines([{ path: "a.css", text: `x\n${"y".repeat(5001)}\nxx` }, { path: "b.css", text: "z" }], { pattern: "x", regex: false, ignoreCase: false });
  assert.deepEqual(outcome, { hits: ["a.css:1: x", "a.css:3: xx"], total: 2, skippedLines: 1, foundPaths: ["a.css"] });
});

test("run_checks lists the findings for Claude's changes", async () => {
  const findings = [{ path: "index.html", level: "error", message: "“leverage” is a banned word." }];
  const run = createToolRunner({ workspace: workspace(SITE, { findings }), target, search });
  const { result } = await run(call("run_checks", {}));
  assert.equal(result.content, "- error: index.html: “leverage” is a banned word.");
  const clean = await createToolRunner({ workspace: workspace(SITE), target, search })(call("run_checks", {}));
  assert.equal(clean.result.content, "No problems found in the files you changed.");
});

test("view_image returns the image as an image block; text tools point to it", async () => {
  const images = { "Images/a.webp": { mediaType: "image/webp", data: "UklGRg==", bytes: 2048 } };
  const run = createToolRunner({ workspace: workspace(SITE, { images }), target, search });
  const { result } = await run(call("view_image", { path: "/Images/a.webp" }));
  assert.deepEqual(result.content, [
    { type: "text", text: "Images/a.webp (2 KB)" },
    { type: "image", source: { type: "base64", media_type: "image/webp", data: "UklGRg==" } },
  ]);
  const asText = await run(edit({ command: "view", path: "Images/a.webp" }));
  assert.match(asText.result.content, /use view_image/);
});

test("view_image says when it scaled an image down, and refuses once the conversation holds all the images it may", async () => {
  const images = { "Images/wide.png": { mediaType: "image/png", data: "iVBORw==", bytes: 4096, width: 2576, height: 26, scaled: true } };
  const base = workspace(SITE, { images, uploads: UPLOADS });
  const scaled = await createToolRunner({ workspace: base, target, search })(call("view_image", { path: "Images/wide.png" }));
  assert.equal(scaled.result.content[0].text, "Images/wide.png (4 KB, shown scaled down to 2576×26)");

  const full = createToolRunner({ workspace: { ...base, imageRoom: () => 0 }, target, search });
  for (const input of [{ path: "Images/wide.png" }, { upload: "u1" }]) {
    const { result } = await full(call("view_image", input));
    assert.equal(result.is_error, true);
    assert.match(result.content, /as many images as a request may/);
  }
  const room = await createToolRunner({ workspace: { ...base, imageRoom: () => 1 }, target, search })(call("view_image", { upload: "u1" }));
  assert.equal(room.result.is_error, undefined);
});

const UPLOADS = {
  u1: { id: "u1", name: "talk.jpg", kind: "image", mediaType: "image/jpeg", size: 3_250_000, width: 4032, height: 3024, location: true, fileIds: ["file_1"] },
  u2: { id: "u2", name: "clip.mp4", kind: "video", mediaType: "video/mp4", size: 2048, width: 1920, height: 1080, fileIds: [] },
};

test("view_image shows an upload again by its file, and needs a path or an upload, not both", async () => {
  const run = createToolRunner({ workspace: workspace(SITE, { uploads: UPLOADS }), target, search });
  assert.deepEqual((await run(call("view_image", { upload: "u1" }))).result.content, [
    { type: "text", text: "Upload u1: talk.jpg" },
    { type: "image", source: { type: "file", file_id: "file_1" } },
  ]);
  for (const [input, message] of [
    [{ upload: "u2" }, /is a video, not an image/],
    [{ upload: "u9" }, /There is no upload u9/],
    [{}, /either path or upload/],
    [{ path: "Images/a.webp", upload: "u1" }, /either path or upload/],
  ]) {
    const { result } = await run(call("view_image", input));
    assert.equal(result.is_error, true);
    assert.match(result.content, message);
  }
});

test("place_upload makes a new file from an upload, where the site keeps that kind, never over an existing one", async () => {
  const space = workspace({ ...SITE, "Images/old.jpg": "" }, { uploads: UPLOADS });
  const run = createToolRunner({ workspace: space, target, search });
  const placed = await run(call("place_upload", { upload: "u1", path: "/Images/talk-2026.jpg" }));
  assert.equal(placed.result.content, "Placed upload u1 at Images/talk-2026.jpg (4032×3024, 3174 KB). It holds GPS location data: Tom is warned in review.");
  assert.deepEqual(placed.effects.changed, ["Images/talk-2026.jpg"]);
  // Without a location, Claude is told the editor looked: it can't itself.
  const plain = {
    u5: { ...UPLOADS.u1, id: "u5", location: false },
    u6: { id: "u6", name: "clip.webm", kind: "video", mediaType: "video/webm", size: 2048, location: null, fileIds: [] },
    u7: { id: "u7", name: "long.mp4", kind: "video", mediaType: "video/mp4", size: 4096, location: null, fileIds: [] },
  };
  const quiet = createToolRunner({ workspace: workspace(SITE, { uploads: plain }), target, search });
  assert.match((await quiet(call("place_upload", { upload: "u5", path: "Images/plain.jpg" }))).result.content, /KB\)\. The editor found no GPS location data in it\.$/);
  // A WebM isn't read for one, so nothing is said.
  assert.match((await quiet(call("place_upload", { upload: "u6", path: "Images/clip.webm" }))).result.content, /KB\)\.$/);
  // An MP4 the editor couldn't read for one (its moov box too large, say) is
  // never called clean.
  assert.match((await quiet(call("place_upload", { upload: "u7", path: "Images/long.mp4" }))).result.content, /KB\)\. The editor couldn't read it for GPS location data: Tom should check it before it goes live\.$/);
  assert.deepEqual(space.placed, [{ id: "u1", path: "Images/talk-2026.jpg" }]);
  for (const [input, message] of [
    [{ upload: "u1", path: "Images/old.jpg" }, /already exists/],
    [{ upload: "u1", path: "images/new.jpg" }, /differs only in case from Images/],
    [{ upload: "u1", path: "Images/talk.png" }, /must end in \.jpg or \.jpeg/],
    [{ upload: "u1", path: "CSS/talk.jpg" }, /under Images\//],
    [{ upload: "u9", path: "Images/x.jpg" }, /There is no upload u9/],
    [{ upload: "u1" }, /path must be a non-empty string/],
  ]) {
    const { result } = await run(call("place_upload", input));
    assert.equal(result.is_error, true, JSON.stringify(input));
    assert.match(result.content, message);
  }
  assert.equal(space.placed.length, 1, "nothing else was placed");
});

test("prepare_media checks the items, asks the editor, and lists what was made: new files for review, unchanged ones, refused ones", async () => {
  const asked = [];
  const outputs = [
    { path: "Images/optimized/talk-480.webp", kind: "image", width: 480, height: 360, bytes: 20_480, status: "placed" },
    { path: "Images/optimized/talk-960.webp", kind: "image", width: 960, height: 720, bytes: 512, status: "unchanged" },
    { path: "Images/optimized/clip-1280.mp4", kind: "video", width: 1280, height: 720, bytes: 2_097_152, status: "refused", reason: "Its other bytes aren't saved yet." },
  ];
  const space = {
    ...workspace({ ...SITE, "Images/talk.jpg": "", "Images/clip.mp4": "" }),
    prepareMedia: async (items) => {
      asked.push(items);
      return { outputs, url: "https://github.com/ThomasWCode/site/actions/runs/1" };
    },
  };
  const run = createToolRunner({ workspace: space, target, search });
  const made = await run(call("prepare_media", { items: [{ source: "Images/talk.jpg", widths: [960, 480] }, { source: "Images/clip.mp4", widths: [480], poster_at: 1.5 }] }));
  assert.equal(made.result.is_error, undefined);
  assert.deepEqual(asked, [
    [
      { kind: "image", source: "Images/talk.jpg", widths: [480, 960] },
      { kind: "video", source: "Images/clip.mp4", widths: [480], posterAt: 1.5 },
    ],
  ]);
  assert.equal(
    made.result.content,
    [
      "Prepare media made 3 files:",
      "Images/optimized/talk-480.webp (image, 480×360, 20 KB): new, waiting for Tom's review.",
      "Images/optimized/talk-960.webp (image, 960×720, 1 KB): already there with these bytes, so unchanged.",
      "Images/optimized/clip-1280.mp4 (video, 1280×720, 2048 KB): not added. Its other bytes aren't saved yet.",
    ].join("\n"),
  );
  assert.deepEqual(made.effects.changed, ["Images/optimized/talk-480.webp"]);

  // A wrong request costs no run; Tom's no and the workflow's refusals reach
  // Claude as an error it can act on; the editor failing says so.
  for (const [input, message] of [
    [{ items: [] }, /1 to 8 files/],
    [{ items: [{ source: "Images/Talk.JPG", widths: [480] }] }, /directly in Images\//],
    [{ items: [{ source: "Images/talk.jpg", widths: [480], poster_at: 2 }] }, /for videos only/],
    [{ items: [{ source: "Images/missing.jpg", widths: [480] }] }, /There is no file Images\/missing\.jpg: place the upload there/],
  ]) {
    const { result } = await run(call("prepare_media", input));
    assert.equal(result.is_error, true, JSON.stringify(input));
    assert.match(result.content, message);
  }
  assert.equal(asked.length, 1, "no refused request reached the editor");
  for (const [error, message] of [
    [new MediaError("Tom declined: nothing was sent to GitHub."), /^Tom declined: nothing was sent to GitHub\.$/],
    [new Error("GitHub didn't answer."), /^The editor couldn't run this: GitHub didn't answer\.$/],
  ]) {
    const failing = createToolRunner({
      workspace: {
        ...space,
        prepareMedia: async () => {
          throw error;
        },
      },
      target,
      search,
    });
    const { result, effects } = await failing(call("prepare_media", { items: [{ source: "Images/talk.jpg", widths: [480] }] }));
    assert.equal(result.is_error, true);
    assert.match(result.content, message);
    assert.deepEqual(effects.changed, []);
  }
});

test("every call gets a result: bad input, unknown commands and tools, non-UTF-8 files and editor failures", async () => {
  const files = { ...SITE, "odd.html": new Uint8Array([0xff, 0xfe, 0x00]) };
  const space = workspace(files);
  const run = createToolRunner({ workspace: space, target, search });
  const cases = [
    [edit({ command: "undo_edit", path: "index.html" }), /isn't available here/],
    [edit({ command: "toString", path: "index.html" }), /isn't available here/],
    [edit("not an object"), /must be an object/],
    [edit({ command: "view", path: 7 }), /path must be a string/],
    [edit({ command: "view", path: "missing.html" }), /There is no file missing\.html/],
    [edit({ command: "view", path: "odd.html" }), /isn't UTF-8 text/],
    [call("make_coffee", {}), /no tool called make_coffee/],
  ];
  for (const [block, message] of cases) {
    const { result } = await run(block);
    assert.equal(result.tool_use_id, block.id);
    assert.equal(result.is_error, true);
    assert.match(result.content, message);
  }
  space.writeText = async () => {
    throw new Error("storage full");
  };
  const failed = await run(edit({ command: "str_replace", path: "index.html", old_str: "Hello", new_str: "Hi" }));
  assert.equal(failed.result.is_error, true);
  assert.match(failed.result.content, /couldn't run this: storage full/);
});

test("the custom tools stream their input and say what they do", () => {
  assert.deepEqual(TOOLS.map((tool) => tool.name), ["str_replace_based_edit_tool", "search_site", "run_checks", "view_image", "place_upload", "prepare_media"]);
  for (const tool of TOOLS.slice(1)) {
    assert.equal(tool.eager_input_streaming, true, tool.name);
    assert.ok(tool.description.length > 20, tool.name);
    assert.equal(tool.input_schema.additionalProperties, false, tool.name);
  }
});

test("web search is sent only when Tom ticks it: Anthropic's server tool, called directly, a capped number of times", () => {
  assert.equal(toolsFor(), TOOLS);
  assert.equal(toolsFor({ webSearch: false }), TOOLS);
  const tools = toolsFor({ webSearch: true });
  assert.deepEqual(tools.slice(0, -1), TOOLS);
  assert.deepEqual(tools.at(-1), { type: "web_search_20260318", name: "web_search", max_uses: WEB_SEARCH_MAX_USES, allowed_callers: ["direct"] });
  assert.equal(WEB_SEARCH_MAX_USES, 10);
  // A server tool takes no eager_input_streaming, and TOOLS itself is left as it was.
  assert.equal("eager_input_streaming" in WEB_SEARCH, false);
  assert.ok(!TOOLS.includes(WEB_SEARCH));
});

test("a new conversation gets the github tool always, and web search with web fetch when Tom ticks Web", () => {
  const plain = conversationTools();
  assert.deepEqual(plain, [...TOOLS, GITHUB_TOOL]);
  assert.deepEqual(conversationTools({ web: false }), plain);
  const web = conversationTools({ web: true });
  assert.deepEqual(web, [...TOOLS, GITHUB_TOOL, WEB_SEARCH, WEB_FETCH]);
  assert.deepEqual(WEB_FETCH, {
    type: "web_fetch_20260318",
    name: "web_fetch",
    allowed_callers: ["direct"],
    citations: { enabled: true },
    max_content_tokens: WEB_FETCH_MAX_TOKENS,
  });
  // No domain list and no cap on fetches (Tom, 5 December 2026).
  for (const key of ["allowed_domains", "blocked_domains", "max_uses"]) assert.equal(key in WEB_FETCH, false, key);
  // A conversation stored before the tools were kept is still sent exactly what it was.
  assert.ok(!TOOLS.includes(GITHUB_TOOL));
  assert.deepEqual(toolsFor({ webSearch: true }), [...TOOLS, WEB_SEARCH]);
});

// A workspace whose GitHub answers from `pages` by path and query; `refuse`
// says which reads GitHub refuses to Tom's token, and how.
function githubSpace(pages, { refuse = () => null } = {}) {
  const space = workspace(SITE);
  space.reads = [];
  space.githubGet = async (url, { anonymous = false } = {}) => {
    space.reads.push({ url, anonymous });
    const refusal = anonymous ? null : refuse(url);
    if (refusal) throw refusal;
    if (!Object.hasOwn(pages, url)) throw new GitHubError({ status: 404, code: "not_found", message: "Not Found" });
    return { data: pages[url], next: false };
  };
  return space;
}

test("the github tool reads with Tom's sign-in and sends the trimmed JSON", async () => {
  const pages = { "repos/example-org/example-project/issues/7/comments": [{ id: 1, user: { login: "someone", id: 5 }, body: "Hi.", node_id: "x" }] };
  const space = githubSpace(pages);
  const runTool = createToolRunner({ workspace: space, target, search });
  const { result, effects } = await runTool(call("github", { path: "repos/example-org/example-project/issues/7/comments" }));
  assert.equal(result.is_error, undefined);
  assert.equal(result.content, 'GET repos/example-org/example-project/issues/7/comments\n[{"id":1,"user":"someone","body":"Hi."}]');
  assert.deepEqual(space.reads, [{ url: "repos/example-org/example-project/issues/7/comments", anonymous: false }]);
  assert.deepEqual(effects.privateRead, []);
});

test("a public repository GitHub doesn't show Tom's token is read without it, and so on after that", async () => {
  const path = "repos/example-org/example-project/pulls/7";
  const space = githubSpace({ [path]: { number: 7 }, [`${path}/reviews`]: [] }, { refuse: () => new GitHubError({ status: 404, code: "not_found", message: "Not Found" }) });
  const runTool = createToolRunner({ workspace: space, target, search });
  const first = await runTool(call("github", { path }));
  assert.match(first.result.content, /read without Tom's sign-in, as a public repository/);
  const second = await runTool(call("github", { path: `${path}/reviews` }));
  assert.equal(second.result.is_error, undefined);
  assert.deepEqual(space.reads, [
    { url: path, anonymous: false },
    { url: path, anonymous: true },
    { url: `${path}/reviews`, anonymous: true },
  ]);
});

test("a plain 403 is read without the token that once, and the next read tries the token again (Claude's review, PR #38)", async () => {
  const path = "repos/example-org/example-project/issues/7";
  const forbidden = new GitHubError({ status: 403, code: "http_error", message: "Resource not accessible by integration" });
  const space = githubSpace({ [path]: { number: 7 }, "repos/example-org/example-project/pulls/7": { number: 7 } }, { refuse: (url) => (url === path ? forbidden : null) });
  const runTool = createToolRunner({ workspace: space, target, search });
  const first = await runTool(call("github", { path }));
  assert.match(first.result.content, /read without Tom's sign-in, as a public repository/);
  const second = await runTool(call("github", { path: "repos/example-org/example-project/pulls/7" }));
  assert.doesNotMatch(second.result.content, /without Tom's sign-in/);
  assert.deepEqual(space.reads, [
    { url: path, anonymous: false },
    { url: path, anonymous: true },
    { url: "repos/example-org/example-project/pulls/7", anonymous: false },
  ]);
});

test("GitHub's refusals become errors Claude can act on; a lost sign-in is the editor's failure", async () => {
  const run = async (refusal, path = "repos/example-org/example-project/issues/7") => {
    const space = githubSpace({}, { refuse: () => refusal });
    return (await createToolRunner({ workspace: space, target, search })(call("github", { path }))).result;
  };
  const missing = await run(new GitHubError({ status: 404, code: "not_found", message: "Not Found" }));
  assert.equal(missing.is_error, true);
  assert.equal(missing.content, "GitHub found nothing at repos/example-org/example-project/issues/7: it doesn't exist, or it's in a private repository the editor's GitHub App can't see.");
  const limited = await run(new GitHubError({ status: 403, code: "rate_limited", message: "API rate limit exceeded", retryAfter: 125 }));
  assert.equal(limited.content, "GitHub's rate limit is used up: it resets in about 3 minutes. Tell Tom rather than trying again now.");
  const invalid = await run(new GitHubError({ status: 422, code: "unprocessable", message: "Validation Failed" }));
  assert.equal(invalid.content, "GitHub refused repos/example-org/example-project/issues/7 (422): Validation Failed");
  const offline = await run(new GitHubError({ status: 0, code: "network", message: "No connection to GitHub." }));
  assert.equal(offline.content, "No connection to GitHub: try once more, or tell Tom.");
  const signedOut = await run(new GitHubError({ status: 401, code: "unauthorized", message: "Bad credentials" }));
  assert.match(signedOut.content, /^The editor couldn't run this: Bad credentials/);
  const refused = (await createToolRunner({ workspace: githubSpace({}), target, search })(call("github", { path: "repos/example-org/example-project/git/refs" }))).result;
  assert.equal(refused.is_error, true);
  assert.match(refused.content, /isn't one of the paths this tool reads/);
});

test("a private file of the site read through GitHub is flagged, as through view", async () => {
  const path = `repos/${target.owner}/${target.repo}/contents/docs/record.md`;
  const space = githubSpace({ [path]: { type: "file", path: "docs/record.md", encoding: "base64", content: Buffer.from("# Record\n").toString("base64") } });
  const { result, effects } = await createToolRunner({ workspace: space, target, search })(call("github", { path }));
  assert.match(result.content, /# Record/);
  assert.deepEqual(effects.privateRead, ["docs/record.md"]);
});
