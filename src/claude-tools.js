// Ask Claude's tools, run in the browser against the editor's working copies.
// Pure: every read and write goes through a workspace (app.js gives the real
// one; the tests a fake), so the scope rules and every tool's results are
// unit-tested. Paths, text and patterns in a tool call are model output:
// checked, never trusted.
//
// The workspace:
//   paths()               every file: the repository's tree and new working files
//   readText(path)        the working copy if the file is open, else its text from
//                         GitHub (cached by SHA); null when there's no such file; a
//                         TypeError if it isn't UTF-8 (TextDecoder with fatal: true)
//   writeText(path, text) a change by Claude, recorded for Tom's review
//   readImage(path)       { mediaType, data (base64), bytes, width, height, scaled }
//                         of a site image, scaled down past the size Claude is shown
//   runChecks()           findings for the files Claude changed: [{ path, level, message }]
//   upload(id)            one of Tom's uploads ({ id, name, kind, mediaType, size,
//                         width, height, location, fileIds }), or null
//   placeUpload(id, path) a new binary working file holding the upload's bytes,
//                         recorded for Tom's review
//   imageRoom()           how many more images the conversation can hold
//                         (absent: no limit)
//   githubGet(url, { anonymous })
//                         a GET of a GitHub API path and query the github tool
//                         checked (claude-github.js): { data, next }; a
//                         GitHubError for GitHub's refusals. `anonymous` reads
//                         without Tom's token.
//   prepareMedia(items)   the site's Prepare media workflow run on items from
//                         mediaItems() once Tom agrees: { outputs: [{ path, kind,
//                         width, height, bytes, status ("placed", "unchanged" or
//                         "refused"), reason? }], url }; a MediaError for a refusal
//
// Every call gets a tool result, an error included, so Claude can recover and
// the conversation stays valid.

import { GITHUB_TOOL, GitHubToolError, githubRequest, githubResult, privateFilesShown } from "./claude-github.js";
import { placeRefusal } from "./claude-uploads.js";
import { targets } from "./config.js";
import { MediaError, mediaItems } from "./media-flow.js";
import { isPrivatePath } from "./describe.js";
import { MAX_SEARCH_LINE, SearchTimeout } from "./search-lines.js";
import { fileKind, isPublishedHtml, readOnlyReason } from "./site-files.js";

export const PAGE_MANIFEST = "tests/support/page-manifest.mjs";
const TEXT_FOLDERS = [
  { folder: "CSS/", extension: ".css" },
  { folder: "JS/", extension: ".js" },
];
const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|heic|pdf|mp4|webm|mov|mp3|wav|woff2?|ttf|otf|eot|zip)$/i;
const MAX_VIEW_CHARS = 100_000;
const MAX_LISTING = 300;
const MAX_PATTERN = 200;
const MAX_SEARCH_FILES = 400;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const SCOPE =
  "Ask Claude can change the site's pages, CSS/*.css, JS/*.js, the Record, the blog sources and tests/support/page-manifest.mjs, and create new pages. Everything else is Tom's to change in a Claude Code session.";

export const TOOLS = [
  { type: "text_editor_20250728", name: "str_replace_based_edit_tool" },
  {
    name: "search_site",
    description:
      "Search every text file of the site (its pages, CSS, JavaScript, docs and the rest), Tom's unsaved edits included. Returns up to 100 matching lines as path:line: text.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Text to find, or a JavaScript regular expression when regex is true. At most 200 characters." },
        regex: { type: "boolean", description: "Treat pattern as a regular expression. Default false." },
        ignore_case: { type: "boolean", description: "Match regardless of case. Default false." },
        path: { type: "string", description: "Only search this folder or file, such as CSS/ or blog/. Default: the whole site." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
  {
    name: "run_checks",
    description:
      "Run the editor's checks (the site's content rules: banned words, Liquid, links, local references and more) over the files you changed, and list what they find. Run it before you finish.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
    eager_input_streaming: true,
  },
  {
    name: "view_image",
    description: "Look at one of the site's images (PNG, JPEG, GIF or WebP, at most 5 MB), or again at an image Tom uploaded. Give path or upload.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "The image's path, such as Images/gallery/stage.webp." },
        upload: { type: "string", description: "An upload's id from Tom's message, such as u1." },
      },
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
  {
    name: "place_upload",
    description:
      "Put one of Tom's uploads into the site as a new file, byte for byte (an image's original, not the copy you see): images and videos under Images/, a PDF at the top level. It waits for Tom's review like your other changes. It can't replace an existing file.",
    input_schema: {
      type: "object",
      properties: {
        upload: { type: "string", description: "The upload's id from Tom's message, such as u1." },
        path: {
          type: "string",
          description: "The new file's path, such as Images/talk-2026.jpg: an image or video directly in Images/, named in lowercase words joined by hyphens; a PDF at the top level (letters, digits, '.', '_' and '-').",
        },
      },
      required: ["upload", "path"],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
  {
    name: "prepare_media",
    description:
      "Make the site's web copies of images and videos in Images/ (placed with place_upload, or already on GitHub) with the site's own Prepare media workflow on GitHub: WebP copies of an image at the widths you give, never wider than the original, and for a video an H.264 copy without sound plus WebP posters at those widths. Tom is asked first; it then takes a minute or two. The copies go in Images/optimized/ as new files waiting for his review: use the paths, widths and heights it returns in srcset, width and height.",
    input_schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "1 to 8 files.",
          items: {
            type: "object",
            properties: {
              source: { type: "string", description: "The original's path, directly in Images/, such as Images/talk-2026.jpg." },
              widths: { type: "array", items: { type: "integer" }, description: "1 to 8 widths in pixels, from 16 to 4096: an image's copies, or a video's posters." },
              poster_at: { type: "number", description: "Videos only: the second the poster is taken at (0 if left out)." },
              max_width: { type: "integer", description: "Videos only: the widest the video copy may be (its own width if left out)." },
            },
            required: ["source", "widths"],
            additionalProperties: false,
          },
        },
      },
      required: ["items"],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
];

// Anthropic's web search, a server tool: the API runs the searches itself, so
// runTool never sees one. Sent only while Tom has Web search ticked (toolsFor).
// Direct calls, not dynamic filtering's code execution, so a search is just a
// server_tool_use block and its web_search_tool_result (claude-loop.js).
// max_uses holds for one whole request, every round of tools included.
export const WEB_SEARCH_MAX_USES = 10;
export const WEB_SEARCH = { type: "web_search_20260318", name: "web_search", max_uses: WEB_SEARCH_MAX_USES, allowed_callers: ["direct"] };

// Anthropic's web fetch, a server tool sent with web search under the Web box:
// it reads a page whose URL is already in the conversation (Tom's message, a
// tool's result, a search or an earlier fetch), never one Claude makes up, so
// no domain list (Tom, 5 December 2026) and no limit on how many (decision 7).
// max_content_tokens keeps one long page from filling the conversation, about
// as much as view shows.
export const WEB_FETCH_MAX_TOKENS = 30_000;
export const WEB_FETCH = {
  type: "web_fetch_20260318",
  name: "web_fetch",
  allowed_callers: ["direct"],
  citations: { enabled: true },
  max_content_tokens: WEB_FETCH_MAX_TOKENS,
};

// The tools must stay the same for a whole conversation: Claude's thinking
// blocks are bound to the tools they were made with, and the API refuses
// (400) a request whose tools differ. So a conversation keeps the tools it
// started with (claude-panel.js stores them), and these lists only ever start
// new ones.

// What a conversation stored before it kept its tools was sent, and still is:
// TOOLS, with web search when Tom ticked it. Neither may change.
export function toolsFor({ webSearch = false } = {}) {
  return webSearch ? [...TOOLS, WEB_SEARCH] : TOOLS;
}

// A new conversation's tools: the github tool always, web search and fetch
// when Tom ticked Web.
export function conversationTools({ web = false } = {}) {
  return [...TOOLS, GITHUB_TOOL, ...(web ? [WEB_SEARCH, WEB_FETCH] : [])];
}

// An error Claude caused and can fix; anything else is the editor's failure.
class ToolError extends Error {}

// GitHub's refusal of a github call (a GitHubError from github-client.js), as
// a tool error Claude can act on. A lost sign-in is the editor's failure.
function githubRefusal(error, request) {
  if (error?.code === "unauthorized" || !(typeof error?.status === "number")) return error;
  if (error.code === "not_found") {
    return new ToolError(`GitHub found nothing at ${request.path}: it doesn't exist, or it's in a private repository the editor's GitHub App can't see.`);
  }
  if (error.code === "rate_limited") {
    const minutes = Number.isFinite(error.retryAfter) ? Math.max(1, Math.ceil(error.retryAfter / 60)) : null;
    return new ToolError(`GitHub's rate limit is used up${minutes ? `: it resets in about ${minutes} minute${minutes === 1 ? "" : "s"}` : ""}. Tell Tom rather than trying again now.`);
  }
  if (error.code === "network") return new ToolError("No connection to GitHub: try once more, or tell Tom.");
  return new ToolError(`GitHub refused ${request.path} (${error.status}): ${String(error.message).slice(0, 300)}`);
}

export function toLf(text) {
  return text.replace(/\r\n?/g, "\n");
}

// "/index.html", "./index.html" and "index.html" are the same file; nothing
// may leave the site. "" is the site's top folder.
export function normalisePath(raw) {
  if (typeof raw !== "string") throw new ToolError("path must be a string.");
  let path = raw.trim();
  while (path.startsWith("./")) path = path.slice(2);
  path = path.replace(/^\/+/, "").replace(/\/+$/, "");
  if (path === "" || path === ".") return "";
  if (/[\\\0%]/.test(path) || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new ToolError(`"${raw.slice(0, 200)}" isn't a path inside the site.`);
  }
  return path;
}

// Whether Claude may write `path`: { private, newPage } or a ToolError.
export function writeScope(target, path, exists) {
  if (target.lockedFiles.includes(path)) throw new ToolError(`${path} is read-only. ${readOnlyReason(target, path)}`);
  if (fileKind(target, path) === "markdown") return { private: true, newPage: false };
  if (path === PAGE_MANIFEST) return { private: false, newPage: false };
  if (TEXT_FOLDERS.some(({ folder, extension }) => path.startsWith(folder) && path.endsWith(extension))) {
    return { private: false, newPage: false };
  }
  if (isPublishedHtml(path)) return { private: false, newPage: !exists };
  throw new ToolError(`${path} is outside what Ask Claude may change. ${SCOPE}`);
}

// A new path that differs from an existing file or folder only by case
// ("css/site.css" beside "CSS/") would be a second file on GitHub.
function caseClash(paths, path) {
  const wanted = path.toLowerCase().split("/");
  for (const existing of paths) {
    const parts = existing.split("/");
    for (let depth = 1; depth <= Math.min(parts.length, wanted.length); depth += 1) {
      const have = parts.slice(0, depth).join("/");
      if (have.toLowerCase() === wanted.slice(0, depth).join("/") && have !== path.split("/").slice(0, depth).join("/")) {
        return have;
      }
    }
  }
  return null;
}

function numbered(lines, first) {
  return lines.map((line, index) => `${String(first + index).padStart(6)}\t${line}`).join("\n");
}

// The lines around an edit, so Claude sees the result without viewing again.
function around(text, startLine, endLine) {
  const lines = text.split("\n");
  const from = Math.max(1, startLine - 3);
  const to = Math.min(lines.length, endLine + 3);
  return numbered(lines.slice(from - 1, to), from);
}

function lineOf(text, offset) {
  let line = 1;
  for (let index = text.indexOf("\n"); index !== -1 && index < offset; index = text.indexOf("\n", index + 1)) line += 1;
  return line;
}

function occurrences(text, needle) {
  const found = [];
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + 1)) found.push(index);
  return found;
}

function requireString(input, name, { allowEmpty = false } = {}) {
  const value = input[name];
  if (typeof value !== "string" || (!allowEmpty && value === "")) throw new ToolError(`${name} must be a${allowEmpty ? "" : " non-empty"} string.`);
  return value;
}

// search(files, query): search-lines.js's searchLines, run where it can be
// stopped (search-runner.js's searchInWorker in the editor). Required, so a
// runaway regular expression never runs on the main thread.
export function createToolRunner({ workspace, target, search }) {
  if (typeof search !== "function") throw new TypeError("createToolRunner needs a search function.");
  const has = (path) => workspace.paths().includes(path);
  // Both site repositories hold the Record and the blog sources, whichever is the target.
  const siteRepos = [...new Set([...Object.values(targets), target].filter((site) => site?.owner && site?.repo).map(({ owner, repo }) => `${owner}/${repo}`))];

  async function readExisting(path, effects) {
    if (BINARY.test(path)) {
      throw new ToolError(IMAGE_TYPES[extensionOf(path)] ? `${path} is an image: use view_image to look at it.` : `${path} isn't a text file.`);
    }
    if (!has(path)) throw new ToolError(`There is no file ${path}.`);
    let text;
    try {
      text = await workspace.readText(path);
    } catch (error) {
      // TextDecoder({ fatal: true }) throws a TypeError for bytes that aren't UTF-8.
      if (error instanceof TypeError) throw new ToolError(`${path} isn't UTF-8 text.`);
      throw error;
    }
    if (text === null) throw new ToolError(`There is no file ${path}.`);
    if (isPrivatePath(path)) effects.privateRead.add(path);
    return text;
  }

  async function write(path, text, scope, effects) {
    await workspace.writeText(path, text);
    effects.changed.add(path);
    if (scope.private) effects.privateChanged.add(path);
  }

  function listing(path) {
    const prefix = path ? `${path}/` : "";
    const entries = new Set();
    for (const file of workspace.paths()) {
      if (!file.startsWith(prefix)) continue;
      const parts = file.slice(prefix.length).split("/");
      entries.add(parts.length === 1 ? parts[0] : `${parts[0]}/`);
      if (parts.length === 2) entries.add(`${parts[0]}/${parts[1]}`);
      else if (parts.length > 2) entries.add(`${parts[0]}/${parts[1]}/`);
    }
    const sorted = [...entries].sort();
    const shown = sorted.slice(0, MAX_LISTING).map((entry) => `${prefix}${entry}`);
    const more = sorted.length > MAX_LISTING ? `\n… and ${sorted.length - MAX_LISTING} more: view a folder inside it.` : "";
    return `Files and folders up to two levels inside ${path || "the site"}:\n${shown.join("\n")}${more}`;
  }

  async function view(input, effects) {
    const path = normalisePath(input.path);
    const isFolder = workspace.paths().some((file) => file.startsWith(path ? `${path}/` : ""));
    if (!has(path) && isFolder) return listing(path);
    const lines = (await readExisting(path, effects)).split("\n");
    if (lines.at(-1) === "") lines.pop();
    let first = 1;
    let last = lines.length;
    if (input.view_range !== undefined) {
      const range = input.view_range;
      if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger)) {
        throw new ToolError("view_range must be two whole numbers: [first line, last line], with -1 for the end.");
      }
      [first, last] = [range[0], range[1] === -1 ? lines.length : range[1]];
      if (first < 1 || first > Math.max(lines.length, 1) || last < first || last > lines.length) {
        throw new ToolError(`view_range [${range.join(", ")}] is outside ${path}, which has ${lines.length} lines.`);
      }
    }
    let shown = lines.slice(first - 1, last);
    let note = "";
    let size = 0;
    for (let index = 0; index < shown.length; index += 1) {
      size += shown[index].length + 8;
      if (size > MAX_VIEW_CHARS) {
        note = `\n… cut at line ${first + index - 1} of ${lines.length}: use view_range to read on from line ${first + index}.`;
        shown = shown.slice(0, index);
        break;
      }
    }
    return `${path}:\n${numbered(shown, first)}${note}`;
  }

  async function strReplace(input, effects) {
    const path = normalisePath(input.path);
    if (!path) throw new ToolError("path must name a file.");
    const scope = writeScope(target, path, has(path));
    const oldText = toLf(requireString(input, "old_str"));
    const newText = toLf(input.new_str === undefined ? "" : requireString(input, "new_str", { allowEmpty: true }));
    const text = await readExisting(path, effects);
    const found = occurrences(text, oldText);
    if (!found.length) throw new ToolError(`old_str isn't in ${path}. It must match exactly, spaces and line breaks included: view the file first.`);
    if (found.length > 1) {
      const lines = found.map((offset) => lineOf(text, offset)).join(", ");
      throw new ToolError(`old_str is in ${path} ${found.length} times (lines ${lines}). Include more of the text around it, so it matches once.`);
    }
    const updated = text.slice(0, found[0]) + newText + text.slice(found[0] + oldText.length);
    await write(path, updated, scope, effects);
    const start = lineOf(updated, found[0]);
    const end = start + newText.split("\n").length - 1;
    return `Edited ${path}. Lines ${start}–${end} and around them now read:\n${around(updated, start, end)}`;
  }

  async function insert(input, effects) {
    const path = normalisePath(input.path);
    if (!path) throw new ToolError("path must name a file.");
    const scope = writeScope(target, path, has(path));
    let insertText = toLf(requireString(input, "insert_text"));
    const text = await readExisting(path, effects);
    const lines = text.split("\n");
    const count = lines.at(-1) === "" ? lines.length - 1 : lines.length;
    const after = input.insert_line;
    if (!Number.isInteger(after) || after < 0 || after > count) {
      throw new ToolError(`insert_line must be a whole number from 0 (before the first line) to ${count} (after the last) for ${path}.`);
    }
    if (!insertText.endsWith("\n")) insertText += "\n";
    let offset = 0;
    for (let line = 0; line < after; line += 1) offset = text.indexOf("\n", offset) + 1 || text.length;
    // After a last line with no line break, start a new line first.
    const prefix = offset === text.length && text !== "" && !text.endsWith("\n") ? "\n" : "";
    const updated = text.slice(0, offset) + prefix + insertText + text.slice(offset);
    await write(path, updated, scope, effects);
    const end = after + insertText.split("\n").length - 1;
    return `Inserted into ${path} after line ${after}. Lines ${after + 1}–${end} and around them now read:\n${around(updated, after + 1, end)}`;
  }

  async function create(input, effects) {
    const path = normalisePath(input.path);
    if (!path) throw new ToolError("path must name a file.");
    if (has(path)) throw new ToolError(`${path} already exists. Change it with str_replace or insert, so only what changes is rewritten.`);
    const clash = caseClash(workspace.paths(), path);
    if (clash) throw new ToolError(`${path} differs only in case from ${clash}, which exists. Use the existing name.`);
    const scope = writeScope(target, path, false);
    let text = toLf(requireString(input, "file_text", { allowEmpty: true }));
    if (!text.endsWith("\n")) text += "\n";
    await write(path, text, scope, effects);
    const lines = text.split("\n").length - 1;
    const page = scope.newPage
      ? ` A new page must start with the site's front matter, and must be added to ${PAGE_MANIFEST} or the site's CI fails.`
      : "";
    return `Created ${path} (${lines} line${lines === 1 ? "" : "s"}).${page}`;
  }

  async function searchSite(input, effects) {
    const pattern = requireString(input, "pattern");
    if (pattern.length > MAX_PATTERN) throw new ToolError(`pattern is ${pattern.length} characters; at most ${MAX_PATTERN}.`);
    for (const flag of ["regex", "ignore_case"]) {
      if (input[flag] !== undefined && typeof input[flag] !== "boolean") throw new ToolError(`${flag} must be true or false.`);
    }
    const within = input.path === undefined ? "" : normalisePath(input.path);
    if (input.regex) {
      try {
        new RegExp(pattern, input.ignore_case ? "i" : "");
      } catch (error) {
        throw new ToolError(`pattern isn't a valid regular expression: ${error.message}`);
      }
    }
    const files = workspace
      .paths()
      .filter((path) => !BINARY.test(path) && (!within || path === within || path.startsWith(`${within}/`)))
      .sort();
    // The texts are read here, unsaved working copies included; the matching
    // runs in search(), off the main thread (search-runner.js).
    const texts = [];
    let unreadable = 0;
    for (const path of files.slice(0, MAX_SEARCH_FILES)) {
      let text;
      try {
        text = await workspace.readText(path);
      } catch {
        unreadable += 1;
        continue;
      }
      if (text !== null) texts.push({ path, text });
    }
    let outcome;
    try {
      outcome = await search(texts, { pattern, regex: Boolean(input.regex), ignoreCase: Boolean(input.ignore_case) });
    } catch (error) {
      // Only a regular expression can backtrack; plain text is slow only over
      // many files.
      if (error instanceof SearchTimeout) {
        throw new ToolError(
          input.regex
            ? `${error.message} The pattern backtracks too much: use plain text or a simpler expression.`
            : `${error.message} Give a path to search fewer files.`,
        );
      }
      throw error;
    }
    const { hits, total, skippedLines, foundPaths } = outcome;
    for (const path of foundPaths) if (isPrivatePath(path)) effects.privateRead.add(path);
    const notes = [];
    if (total > hits.length) notes.push(`${total - hits.length} more matches not shown: narrow the pattern or the path.`);
    if (files.length > MAX_SEARCH_FILES) notes.push(`Only the first ${MAX_SEARCH_FILES} of ${files.length} files were searched: give a path.`);
    if (skippedLines) notes.push(`${skippedLines} lines over ${MAX_SEARCH_LINE} characters (minified files) were skipped.`);
    if (unreadable) notes.push(`${unreadable} files weren't UTF-8 text and were skipped.`);
    const found = hits.length ? hits.join("\n") : "No matches.";
    return [found, ...notes].join("\n");
  }

  async function runChecks() {
    const findings = await workspace.runChecks();
    if (!findings.length) return "No problems found in the files you changed.";
    return findings.map(({ path, level, message }) => `- ${level}: ${path}: ${message}`).join("\n");
  }

  async function viewImage(input) {
    if ((input.path === undefined) === (input.upload === undefined)) throw new ToolError("Give either path or upload.");
    if (workspace.imageRoom && workspace.imageRoom() < 1) {
      throw new ToolError("This conversation holds as many images as a request may: describe what you need from it, or Tom can start a new conversation.");
    }
    if (input.upload !== undefined) {
      const upload = workspace.upload(requireString(input, "upload"));
      if (!upload) throw new ToolError(`There is no upload ${input.upload}.`);
      if (upload.kind !== "image") throw new ToolError(`Upload ${upload.id} is a ${upload.kind}, not an image: you saw it in Tom's message.`);
      return [
        { type: "text", text: `Upload ${upload.id}: ${upload.name}` },
        { type: "image", source: { type: "file", file_id: upload.fileIds[0] } },
      ];
    }
    const path = normalisePath(requireString(input, "path"));
    const mediaType = IMAGE_TYPES[extensionOf(path)];
    if (!mediaType) throw new ToolError(`${path} isn't a PNG, JPEG, GIF or WebP image.`);
    if (!has(path)) throw new ToolError(`There is no file ${path}.`);
    const image = await workspace.readImage(path);
    if (image.bytes > MAX_IMAGE_BYTES) throw new ToolError(`${path} is over 5 MB; look at one of its smaller versions instead.`);
    return [
      { type: "text", text: `${path} (${Math.round(image.bytes / 1024)} KB${image.scaled ? `, shown scaled down to ${image.width}×${image.height}` : ""})` },
      { type: "image", source: { type: "base64", media_type: image.mediaType ?? mediaType, data: image.data } },
    ];
  }

  async function placeUpload(input, effects) {
    const upload = workspace.upload(requireString(input, "upload"));
    if (!upload) throw new ToolError(`There is no upload ${input.upload}.`);
    const path = normalisePath(requireString(input, "path"));
    if (!path) throw new ToolError("path must name a file.");
    if (has(path)) throw new ToolError(`${path} already exists: choose a new name. Replacing a file is Tom's to do.`);
    const clash = caseClash(workspace.paths(), path);
    if (clash) throw new ToolError(`${path} differs only in case from ${clash}, which exists. Use the existing name.`);
    const refusal = placeRefusal(path, upload);
    if (refusal) throw new ToolError(refusal);
    await workspace.placeUpload(upload.id, path);
    effects.changed.add(path);
    const size = upload.width && upload.height ? `${upload.width}×${upload.height}, ` : "";
    // Said either way for a file the editor reads for one (a photo, an MP4 or
    // MOV video): Claude can't read the metadata itself, as its copy has none.
    // A location of null is a video the editor couldn't read for one.
    const read = upload.kind === "image" || upload.mediaType === "video/mp4" || upload.mediaType === "video/quicktime";
    const location = upload.location
      ? " It holds GPS location data: Tom is warned in review."
      : !read
        ? ""
        : upload.location === false
          ? " The editor found no GPS location data in it."
          : " The editor couldn't read it for GPS location data: Tom should check it before it goes live.";
    return `Placed upload ${upload.id} at ${path} (${size}${Math.round(upload.size / 1024)} KB).${location}`;
  }

  async function prepareMedia(input, effects) {
    let items;
    let prepared;
    try {
      items = mediaItems(input.items);
      for (const { source } of items) if (!has(source)) throw new MediaError(`There is no file ${source}: place the upload there with place_upload first.`);
      prepared = await workspace.prepareMedia(items);
    } catch (error) {
      if (error instanceof MediaError) throw new ToolError(error.message);
      throw error;
    }
    const lines = prepared.outputs.map(({ path, kind, width, height, bytes, status, reason }) => {
      if (status === "placed") effects.changed.add(path);
      const what = `${path} (${kind}, ${width}×${height}, ${Math.max(1, Math.round(bytes / 1024))} KB)`;
      if (status === "placed") return `${what}: new, waiting for Tom's review.`;
      if (status === "unchanged") return `${what}: already there with these bytes, so unchanged.`;
      return `${what}: not added. ${reason}`;
    });
    return [`Prepare media made ${prepared.outputs.length} ${prepared.outputs.length === 1 ? "file" : "files"}:`, ...lines].join("\n");
  }

  // Repositories GitHub said weren't there for Tom's token (a 404) but showed
  // without it: an App's user token may not reach a public repository the App
  // isn't installed on. A plain 403 is one endpoint the App has no permission
  // for, so it's read without the token that once, and not remembered.
  const readAnonymously = new Set();

  async function github(input, effects) {
    let request;
    try {
      request = githubRequest(input);
    } catch (error) {
      if (error instanceof GitHubToolError) throw new ToolError(error.message);
      throw error;
    }
    if (typeof workspace.githubGet !== "function") throw new ToolError("The editor can't reach GitHub here.");
    const scope = request.repo?.toLowerCase() ?? request.kind;
    let anonymous = readAnonymously.has(scope);
    let answer;
    try {
      answer = await workspace.githubGet(request.url, { anonymous });
    } catch (error) {
      // A 404 or a plain 403 to Tom's token: try once more as anyone would.
      if (!anonymous && (error?.code === "not_found" || (error?.status === 403 && error.code !== "rate_limited"))) {
        try {
          answer = await workspace.githubGet(request.url, { anonymous: true });
          anonymous = true;
          if (error.code === "not_found") readAnonymously.add(scope);
        } catch (again) {
          throw githubRefusal(again.code === "not_found" ? error : again, request);
        }
      } else throw githubRefusal(error, request);
    }
    for (const path of privateFilesShown(request, answer.data, siteRepos)) effects.privateRead.add(path);
    return githubResult(request, answer.data, { next: answer.next, anonymous });
  }

  async function dispatch(block, effects) {
    const input = block.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ToolError("The tool's input must be an object.");
    if (block.name === "str_replace_based_edit_tool") {
      const commands = { view, str_replace: strReplace, insert, create };
      const command = commands[input.command];
      if (!command || !Object.hasOwn(commands, input.command)) {
        throw new ToolError(`The command ${JSON.stringify(input.command)} isn't available here: use view, str_replace, insert or create.`);
      }
      return command(input, effects);
    }
    if (block.name === "search_site") return searchSite(input, effects);
    if (block.name === "run_checks") return runChecks();
    if (block.name === "view_image") return viewImage(input);
    if (block.name === "place_upload") return placeUpload(input, effects);
    if (block.name === "prepare_media") return prepareMedia(input, effects);
    if (block.name === "github") return github(input, effects);
    throw new ToolError(`There is no tool called ${block.name}.`);
  }

  // One tool call → { result: a tool_result block, effects }. `effects` says
  // what to tell Tom: the private files read and changed, and every file changed.
  return async function runTool(block) {
    const effects = { changed: new Set(), privateRead: new Set(), privateChanged: new Set() };
    let content;
    let isError = false;
    try {
      content = await dispatch(block, effects);
    } catch (error) {
      isError = true;
      content = error instanceof ToolError ? error.message : `The editor couldn't run this: ${error?.message ?? error}`;
    }
    const result = { type: "tool_result", tool_use_id: block.id, content, ...(isError ? { is_error: true } : {}) };
    return {
      result,
      effects: { changed: [...effects.changed], privateRead: [...effects.privateRead], privateChanged: [...effects.privateChanged] },
    };
  };
}

function extensionOf(path) {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot).toLowerCase();
}
