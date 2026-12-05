// Ask Claude's github tool: read-only GETs to GitHub's REST API with Tom's own
// sign-in, run in the browser like the other client tools. Pure: the tool
// runner (claude-tools.js) asks the workspace's githubGet for the data, and
// this module checks what Claude asked for, trims what GitHub answers and
// says which of the site's private files it showed. Paths and queries are
// model output: checked against a fixed list, never trusted.
//
// Only GET, only api.github.com, only the paths in ROUTES. Anything that
// writes (comments, reviews, merges) would be a new tool, and Tom's decision.

import { notes as notesRepo } from "./config.js";
import { isPrivatePath } from "./describe.js";

// The longest result Claude is sent, as for view (claude-tools.js).
export const MAX_GITHUB_CHARS = 100_000;
const MAX_QUERY_VALUE = 256;
// A review comment's diff_hunk is kept to its last lines: they end at the commented line.
const MAX_HUNK_CHARS = 600;

export const GITHUB_TOOL = {
  name: "github",
  description:
    "Read GitHub with Tom's sign-in: issues, pull requests, their comments and reviews, commits, files, releases, issue and pull request search, and a user's public activity. Read-only. Give an API path such as repos/OWNER/REPO/issues/12/comments; results are JSON, trimmed. For the site's own files use view instead: it shows Tom's unsaved edits.",
  input_schema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "An API path, one of: repos/OWNER/REPO, and under it issues, issues/N, issues/N/comments, issues/comments (every issue and pull request comment), pulls, pulls/N, pulls/N/comments (review comments on lines), pulls/N/reviews, pulls/N/files, pulls/N/commits, pulls/comments, commits, commits/REF, compare/BASE...HEAD, contents/FILE, readme, releases; search/issues (q must include is:issue or is:pr); users/USER/events/public (recent activity, comments included).",
      },
      query: {
        type: "object",
        description:
          "Query parameters: q (search), state, sort, direction, since (ISO 8601), per_page (at most 100), page, ref, creator, labels, author, path.",
        properties: {
          q: { type: "string" },
          state: { type: "string" },
          sort: { type: "string" },
          direction: { type: "string" },
          since: { type: "string" },
          per_page: { type: "integer" },
          page: { type: "integer" },
          ref: { type: "string" },
          creator: { type: "string" },
          labels: { type: "string" },
          author: { type: "string" },
          path: { type: "string" },
        },
        additionalProperties: false,
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  eager_input_streaming: true,
};

// A mistake in what Claude asked for, which it can fix.
export class GitHubToolError extends Error {}

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const NUMBER = /^[1-9][0-9]{0,9}$/;
const REF = /^[A-Za-z0-9_.\-]{1,200}$/;
// compare/BASE...HEAD; a fork's side is OWNER:BRANCH.
const COMPARE = /^([A-Za-z0-9_.:\-]{1,200})\.\.\.([A-Za-z0-9_.:\-]{1,200})$/;
const PULL_PARTS = new Set(["comments", "reviews", "files", "commits"]);
const QUERY_KEYS = new Set(["q", "state", "sort", "direction", "since", "per_page", "page", "ref", "creator", "labels", "author", "path"]);
// "issue", "pr", "pull-request": GitHub refuses a search from an App's user token without one.
const SEARCH_KIND = /(^|\s)(is|type):(issue|pr|pull-request)(\s|$)/i;

const named = (part) => NAME.test(part) && part !== "." && part !== "..";

// What one repository path asks for: { kind, file? }, or null when it isn't on the list.
function repoRoute(rest) {
  const [first, second, third] = rest;
  if (!rest.length) return { kind: "repository" };
  if (first === "readme" && rest.length === 1) return { kind: "readme" };
  if (first === "releases" && rest.length === 1) return { kind: "releases" };
  if (first === "issues") {
    if (rest.length === 1) return { kind: "issues" };
    if (second === "comments" && rest.length === 2) return { kind: "comments" };
    if (NUMBER.test(second) && rest.length === 2) return { kind: "issue" };
    if (NUMBER.test(second) && third === "comments" && rest.length === 3) return { kind: "comments" };
    return null;
  }
  if (first === "pulls") {
    if (rest.length === 1) return { kind: "pulls" };
    if (second === "comments" && rest.length === 2) return { kind: "review comments" };
    if (NUMBER.test(second) && rest.length === 2) return { kind: "pull" };
    if (NUMBER.test(second) && PULL_PARTS.has(third) && rest.length === 3) return { kind: third === "files" ? "diff" : third === "comments" ? "review comments" : third };
    return null;
  }
  if (first === "commits") {
    if (rest.length === 1) return { kind: "commits" };
    if (REF.test(second) && second !== "." && second !== ".." && rest.length === 2) return { kind: "diff" };
    return null;
  }
  if (first === "compare" && rest.length === 2 && COMPARE.test(second)) return { kind: "diff" };
  if (first === "contents") {
    const parts = rest.slice(1);
    if (parts.some((part) => !part || part === "." || part === ".." || /[\s\0]/.test(part))) return null;
    return { kind: "contents", file: parts.join("/") };
  }
  return null;
}

// Claude's input → { url (path and query, no leading slash), path, repo
// ("OWNER/REPO" or null), kind, file? }, or a GitHubToolError.
export function githubRequest(input) {
  if (typeof input?.path !== "string" || !input.path.trim()) throw new GitHubToolError("path must be an API path, such as repos/OWNER/REPO/issues/12/comments.");
  let path = input.path.trim().replace(/^https:\/\/api\.github\.com(?=\/)/i, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (/^[a-z]+:/i.test(path)) throw new GitHubToolError("Only GitHub's API, api.github.com, can be read: give the path after it.");
  if (/[?#%\\\s\0]/.test(path)) throw new GitHubToolError("Give the path without a query, '%', '#', '\\' or spaces: put parameters in query.");
  const parts = path.split("/");
  let route = null;
  let repo = null;
  if (parts[0] === "repos" && parts.length >= 3 && named(parts[1]) && named(parts[2])) {
    repo = `${parts[1]}/${parts[2]}`;
    route = repoRoute(parts.slice(3));
  } else if (parts.length === 2 && parts[0] === "search" && parts[1] === "issues") {
    route = { kind: "search" };
  } else if (parts.length === 4 && parts[0] === "users" && named(parts[1]) && parts[2] === "events" && parts[3] === "public") {
    route = { kind: "activity" };
  }
  if (!route) throw new GitHubToolError(`${path.slice(0, 200)} isn't one of the paths this tool reads. ${GITHUB_TOOL.input_schema.properties.path.description}`);
  // The editor's own repository holds Tom's notes (notes.js). The App is
  // installed there for them alone, so Claude reads it no more than before.
  if (repo && repo.toLowerCase() === `${notesRepo.owner}/${notesRepo.repo}`.toLowerCase()) {
    throw new GitHubToolError(`${repo} is the editor's own repository, which holds Tom's notes: this tool doesn't read it.`);
  }
  path = parts.join("/");

  const query = input.query ?? {};
  if (typeof query !== "object" || Array.isArray(query)) throw new GitHubToolError("query must be an object.");
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (!QUERY_KEYS.has(key)) throw new GitHubToolError(`${key} isn't a query parameter this tool sends. Use: ${[...QUERY_KEYS].join(", ")}.`);
    if (value === undefined || value === null) continue;
    if (key === "per_page" || key === "page") {
      const number = Number(value);
      const top = key === "per_page" ? 100 : 1000;
      if (!Number.isInteger(number) || number < 1 || number > top) throw new GitHubToolError(`${key} must be a whole number from 1 to ${top}.`);
      params.set(key, String(number));
      continue;
    }
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") throw new GitHubToolError(`${key} must be text.`);
    const text = String(value);
    if (text.length > MAX_QUERY_VALUE) throw new GitHubToolError(`${key} is over ${MAX_QUERY_VALUE} characters.`);
    params.set(key, text);
  }
  if (route.kind === "search") {
    const q = params.get("q");
    if (!q) throw new GitHubToolError("A search needs q, such as repo:OWNER/REPO is:pr commenter:USER.");
    if (!SEARCH_KIND.test(q)) throw new GitHubToolError("GitHub refuses this search without is:issue or is:pr in q: add one.");
  }
  const search = params.toString();
  const url = parts.map(encodeURIComponent).join("/") + (search ? `?${search}` : "");
  return { url, path, repo, ...route };
}

const DROPPED = new Set(["node_id", "gravatar_id", "avatar_url", "performed_via_github_app", "_links", "url", "permissions", "author_association", "site_admin", "user_view_type"]);
const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// A user, an owner or an author; an event's actor.
const isAccount = (value) => isPlain(value) && typeof value.login === "string" && ("id" in value || "display_login" in value);
// A repository in full, as in a pull request's head and base.
const isRepository = (value) => isPlain(value) && typeof value.full_name === "string" && isPlain(value.owner);

// GitHub's JSON with what Claude doesn't need taken out: accounts become their
// login, repositories held in another object their full name (the one asked
// for keeps its fields), labels their names, API links go (the html_url stays),
// nulls and empty lists go, a reaction summary becomes its count.
export function trimGitHub(value, key = "") {
  if (Array.isArray(value)) {
    if (key === "labels") return value.map((label) => (isPlain(label) && typeof label.name === "string" ? label.name : trimGitHub(label)));
    return value.map((item) => trimGitHub(item, key));
  }
  if (!isPlain(value)) {
    if (key === "diff_hunk" && typeof value === "string" && value.length > MAX_HUNK_CHARS) return `…${value.slice(-MAX_HUNK_CHARS)}`;
    return value;
  }
  if (isAccount(value)) return value.login;
  if (key && isRepository(value)) return value.full_name;
  if (key === "reactions" && typeof value.total_count === "number") return value.total_count || undefined;
  const out = {};
  for (const [name, item] of Object.entries(value)) {
    if (DROPPED.has(name) || (name.endsWith("_url") && name !== "html_url")) continue;
    if (name === "content" && value.encoding === "base64" && typeof item === "string") {
      out.content = decodeContent(item);
      continue;
    }
    if (name === "encoding" && value.encoding === "base64") continue;
    const trimmed = trimGitHub(item, name);
    if (trimmed === null || trimmed === undefined || (Array.isArray(trimmed) && !trimmed.length)) continue;
    out[name] = trimmed;
  }
  return out;
}

// A file's base64 content as text, or a note for bytes that aren't UTF-8.
function decodeContent(base64) {
  let bytes;
  try {
    const binary = atob(base64.replace(/\s+/g, ""));
    bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return "(content GitHub sent couldn't be read)";
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return `(a binary file, ${bytes.length} bytes: not shown)`;
  }
}

// A string over `cap` characters cut to it, anywhere in `value`.
function capStrings(value, cap) {
  if (typeof value === "string") return value.length > cap ? `${value.slice(0, cap)}… (cut)` : value;
  if (Array.isArray(value)) return value.map((item) => capStrings(item, cap));
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, capStrings(item, cap)]));
  return value;
}

// `value` with its long strings cut, shorter each time, until its JSON fits in
// `room` characters; null if even short strings don't fit.
function shrink(value, room) {
  for (let cap = 20_000; cap >= 50; cap = Math.floor(cap / 2)) {
    const cut = capStrings(value, cap);
    if (JSON.stringify(cut).length <= room) return cut;
  }
  return null;
}

// The tool result's text: the request, the JSON, and how to get more. A list
// too long to send is cut to its first whole items, or to its first item with
// its long text cut when that alone is too long (a large diff's patch); anything
// else has its long text cut, and only past that is it cut at the limit.
export function githubResult(request, data, { next = false, anonymous = false } = {}) {
  const trimmed = trimGitHub(data);
  const page = Number(new URLSearchParams(request.url.split("?")[1] || "").get("page") || 1);
  const head = `GET ${request.url}${anonymous ? " (read without Tom's sign-in, as a public repository)" : ""}`;
  const notes = [];
  if (next) notes.push(`More on the next page: query.page ${page + 1}.`);
  let body = JSON.stringify(trimmed);
  if (body.length > MAX_GITHUB_CHARS) {
    const list = Array.isArray(trimmed) ? trimmed : Array.isArray(trimmed?.items) ? trimmed.items : null;
    if (list) {
      const kept = [];
      // Room for the list's brackets, and a search's other fields.
      let size = Array.isArray(trimmed) ? 2 : JSON.stringify({ ...trimmed, items: [] }).length;
      for (const item of list) {
        const text = JSON.stringify(item);
        if (size + text.length + 1 > MAX_GITHUB_CHARS) break;
        kept.push(item);
        size += text.length + 1;
      }
      const first = kept.length ? null : shrink(list[0], MAX_GITHUB_CHARS - size);
      if (first) kept.push(first);
      body = JSON.stringify(Array.isArray(trimmed) ? kept : { ...trimmed, items: kept });
      notes.push(
        first
          ? `Only the first of the ${list.length} items fit, with its long text cut ("… (cut)"): read the others with per_page 1 and the next pages.`
          : `Only the first ${kept.length} of the ${list.length} items fit: ask for a smaller per_page.`,
      );
    } else {
      const cut = shrink(trimmed, MAX_GITHUB_CHARS);
      if (cut) {
        body = JSON.stringify(cut);
        notes.push(`Long text in it was cut to fit ("… (cut)").`);
      } else {
        body = `${body.slice(0, MAX_GITHUB_CHARS)}…`;
        notes.push(`Cut at ${MAX_GITHUB_CHARS.toLocaleString("en-GB")} characters.`);
      }
    }
  }
  return [head, body, ...notes].join("\n");
}

// Fields that carry a file's own text: its contents, a diff's patch, the
// lines a review comment was made on.
const FILE_TEXT = ["content", "patch", "diff_hunk"];

// Fields that name a file: a path, a diff's file, and the path a renamed file
// had before.
const FILE_NAMES = ["path", "filename", "previous_filename"];

// The site's private files (the Record, the blog sources) a result showed, in
// either site repository: any object naming one (`path`, `filename`, or
// `previous_filename` for a file renamed out of docs/) that carries its text,
// such as a file's contents, a diff's patch or a review comment's diff_hunk.
// In Tom's activity, only the events in a site repository.
export function privateFilesShown(request, data, siteRepos) {
  const isSite = (repo) => typeof repo === "string" && siteRepos.some((site) => site.toLowerCase() === repo.toLowerCase());
  const found = new Set();
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!isPlain(value)) return;
    if (FILE_TEXT.some((key) => typeof value[key] === "string" && value[key])) {
      for (const key of FILE_NAMES) if (typeof value[key] === "string" && isPrivatePath(value[key])) found.add(value[key]);
    }
    Object.values(value).forEach(walk);
  };
  if (request.kind === "activity") {
    for (const event of Array.isArray(data) ? data : []) if (isSite(event?.repo?.name)) walk(event);
  } else if (isSite(request.repo)) walk(data);
  return [...found];
}

// A github call as a line for the conversation.
export function githubLine(input) {
  const path = typeof input?.path === "string" ? input.path.trim().replace(/^https:\/\/api\.github\.com/i, "").replace(/^\/+/, "") : "";
  const q = typeof input?.query?.q === "string" ? ` for “${input.query.q.length > 60 ? `${input.query.q.slice(0, 59)}…` : input.query.q}”` : "";
  return `Read GitHub: ${path.length > 100 ? `${path.slice(0, 99)}…` : path || "(no path)"}${q}`;
}
