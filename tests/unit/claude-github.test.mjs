import assert from "node:assert/strict";
import { test } from "node:test";
import { GITHUB_TOOL, GitHubToolError, githubLine, githubRequest, githubResult, MAX_GITHUB_CHARS, privateFilesShown, trimGitHub } from "../../src/claude-github.js";

const REPO = "repos/example-org/example-project";
const SITES = ["ThomasWCode/ThomasWCode.github.io-revised", "ThomasWCode/ThomasWCode.github.io"];

test("the github tool is a client tool that streams its input and reads only", () => {
  assert.equal(GITHUB_TOOL.name, "github");
  assert.equal(GITHUB_TOOL.eager_input_streaming, true);
  assert.equal(GITHUB_TOOL.input_schema.additionalProperties, false);
  assert.deepEqual(GITHUB_TOOL.input_schema.required, ["path"]);
  assert.match(GITHUB_TOOL.description, /Read-only/);
});

test("every listed path is accepted, with what it asks for", () => {
  const kinds = {
    [REPO]: "repository",
    [`${REPO}/issues`]: "issues",
    [`${REPO}/issues/12`]: "issue",
    [`${REPO}/issues/12/comments`]: "comments",
    [`${REPO}/issues/comments`]: "comments",
    [`${REPO}/pulls`]: "pulls",
    [`${REPO}/pulls/7`]: "pull",
    [`${REPO}/pulls/7/comments`]: "review comments",
    [`${REPO}/pulls/comments`]: "review comments",
    [`${REPO}/pulls/7/reviews`]: "reviews",
    [`${REPO}/pulls/7/files`]: "diff",
    [`${REPO}/pulls/7/commits`]: "commits",
    [`${REPO}/commits`]: "commits",
    [`${REPO}/commits/abc123`]: "diff",
    [`${REPO}/compare/main...edits`]: "diff",
    [`${REPO}/compare/main...fork-owner:feature`]: "diff",
    [`${REPO}/contents/docs/a file.md`]: null,
    [`${REPO}/contents`]: "contents",
    [`${REPO}/readme`]: "readme",
    [`${REPO}/releases`]: "releases",
    "users/ThomasWCode/events/public": "activity",
  };
  for (const [path, kind] of Object.entries(kinds)) {
    if (kind === null) {
      assert.throws(() => githubRequest({ path }), GitHubToolError, path);
      continue;
    }
    const request = githubRequest({ path });
    assert.equal(request.kind, kind, path);
    assert.equal(request.url, path.split("/").map(encodeURIComponent).join("/"), path);
  }
  assert.equal(githubRequest({ path: `${REPO}/contents/docs/record.md` }).file, "docs/record.md");
  assert.equal(githubRequest({ path: REPO }).repo, "example-org/example-project");
  assert.equal(githubRequest({ path: "users/someone/events/public" }).repo, null);
});

test("github never reads the editor's own repository, which holds Tom's notes", () => {
  for (const path of [
    "repos/ThomasWCode/edit.thomaswhite.me",
    "repos/ThomasWCode/edit.thomaswhite.me/contents/notes.md",
    "repos/thomaswcode/EDIT.thomaswhite.me/commits/notes",
    "https://api.github.com/repos/ThomasWCode/edit.thomaswhite.me/pulls",
  ]) {
    assert.throws(() => githubRequest({ path, query: { ref: "notes" } }), /editor's own repository/, path);
  }
  assert.equal(githubRequest({ path: "repos/ThomasWCode/edit.thomaswhite.me-other/readme" }).kind, "readme");
});

test("a leading slash or the API's own address is taken off; anything else off the list is refused", () => {
  assert.equal(githubRequest({ path: `/${REPO}/pulls/7/` }).url, `${REPO}/pulls/7`);
  assert.equal(githubRequest({ path: `https://api.github.com/${REPO}/pulls/7` }).url, `${REPO}/pulls/7`);
  const refused = [
    "",
    "   ",
    "https://github.com/example-org/example-project/pull/7",
    "https://example.org/api",
    `${REPO}/../other/thing`,
    `${REPO}/issues/7/../../pulls`,
    `${REPO}/contents/../secret`,
    `${REPO}/contents/a/./b`,
    `${REPO}/issues/0`,
    `${REPO}/issues/abc`,
    `${REPO}/issues/7/events`,
    `${REPO}/pulls/7/merge`,
    `${REPO}/git/refs`,
    `${REPO}/actions/runs`,
    `${REPO}/collaborators`,
    `${REPO}/issues?state=all`,
    `${REPO}/issues%2F7`,
    `${REPO}/issues#7`,
    "repos/..//x/issues",
    "repos/example-org",
    "user",
    "user/repos",
    "search/code",
    "users/someone/events",
    "users/someone/events/private",
    "orgs/example-org/repos",
  ];
  for (const path of refused) assert.throws(() => githubRequest({ path }), GitHubToolError, path);
  assert.throws(() => githubRequest({}), GitHubToolError);
  assert.throws(() => githubRequest({ path: 7 }), GitHubToolError);
});

test("query parameters are checked and encoded; a search needs is:issue or is:pr", () => {
  const request = githubRequest({ path: `${REPO}/issues/comments`, query: { sort: "created", direction: "desc", per_page: 100, page: 2, since: "2026-12-01T00:00:00Z" } });
  assert.equal(request.url, `${REPO}/issues/comments?sort=created&direction=desc&per_page=100&page=2&since=2026-12-01T00%3A00%3A00Z`);
  assert.equal(githubRequest({ path: `${REPO}/issues`, query: { state: null } }).url, `${REPO}/issues`);
  assert.throws(() => githubRequest({ path: `${REPO}/issues`, query: { per_page: 101 } }), /per_page must be a whole number from 1 to 100/);
  assert.throws(() => githubRequest({ path: `${REPO}/issues`, query: { page: 0 } }), /page must be/);
  assert.throws(() => githubRequest({ path: `${REPO}/issues`, query: { page: 1.5 } }), /page must be/);
  assert.throws(() => githubRequest({ path: `${REPO}/issues`, query: { access_token: "x" } }), /access_token isn't a query parameter/);
  assert.throws(() => githubRequest({ path: `${REPO}/issues`, query: { state: { open: true } } }), /state must be text/);
  assert.throws(() => githubRequest({ path: `${REPO}/issues`, query: { labels: "x".repeat(257) } }), /over 256 characters/);
  assert.throws(() => githubRequest({ path: `${REPO}/issues`, query: [] }), /query must be an object/);
  assert.throws(() => githubRequest({ path: "search/issues" }), /needs q/);
  assert.throws(() => githubRequest({ path: "search/issues", query: { q: "repo:example-org/example-project commenter:someone" } }), /is:issue or is:pr/);
  const search = githubRequest({ path: "search/issues", query: { q: "repo:example-org/example-project is:pr commenter:someone" } });
  assert.equal(search.kind, "search");
  assert.equal(search.url, "search/issues?q=repo%3Aexample-org%2Fexample-project+is%3Apr+commenter%3Asomeone");
  assert.equal(githubRequest({ path: "search/issues", query: { q: "type:issue author:someone" } }).kind, "search");
});

test("GitHub's JSON is trimmed to what Claude needs", () => {
  const comment = {
    id: 1,
    node_id: "IC_x",
    url: "https://api.github.com/x",
    html_url: "https://github.com/x",
    issue_url: "https://api.github.com/issue",
    user: { login: "someone", id: 5, avatar_url: "https://a", type: "User", site_admin: false },
    body: "Looks good.",
    reactions: { url: "https://api.github.com/r", total_count: 2, "+1": 2 },
    performed_via_github_app: null,
    author_association: "CONTRIBUTOR",
    labels: [{ id: 1, name: "bug", color: "red" }],
    assignees: [],
    milestone: null,
    diff_hunk: `@@ -1 +1 @@\n${"x".repeat(1000)}`,
  };
  const trimmed = trimGitHub(comment);
  assert.deepEqual(Object.keys(trimmed).sort(), ["body", "diff_hunk", "html_url", "id", "labels", "reactions", "user"]);
  assert.equal(trimmed.user, "someone");
  assert.equal(trimmed.reactions, 2);
  assert.deepEqual(trimmed.labels, ["bug"]);
  assert.equal(trimmed.diff_hunk.length, 601);
  assert.ok(trimmed.diff_hunk.startsWith("…"));
  assert.equal(trimGitHub({ reactions: { total_count: 0 } }).reactions, undefined);
  // A pull request's head and base hold whole repositories: their full names stay.
  const pull = { head: { ref: "feature", sha: "abc", repo: { full_name: "fork-owner/example-project", owner: { login: "fork-owner", id: 2 } } } };
  assert.deepEqual(trimGitHub(pull), { head: { ref: "feature", sha: "abc", repo: "fork-owner/example-project" } });
  // The repository asked for keeps its fields; one it holds (a fork's parent) is its full name (Codex, PR #38).
  const repository = { full_name: "example-org/example-project", owner: { login: "example-org", id: 3 }, description: "A project", default_branch: "main", archived: false, parent: { full_name: "upstream/example-project", owner: { login: "upstream", id: 4 } } };
  assert.deepEqual(trimGitHub(repository), { full_name: "example-org/example-project", owner: "example-org", description: "A project", default_branch: "main", archived: false, parent: "upstream/example-project" });
  // An event's actor is an account too.
  assert.deepEqual(trimGitHub([{ actor: { login: "someone", display_login: "someone" }, type: "IssueCommentEvent" }]), [{ actor: "someone", type: "IssueCommentEvent" }]);
});

test("a file's contents are decoded to text; a binary file is named, not sent", () => {
  const text = "# Héllo\nWorld\n";
  const base64 = Buffer.from(text, "utf8").toString("base64").replace(/(.{20})/g, "$1\n");
  assert.deepEqual(trimGitHub({ type: "file", path: "README.md", encoding: "base64", content: base64, download_url: "https://raw" }), { type: "file", path: "README.md", content: text });
  const binary = Buffer.from([0xff, 0xfe, 0x00, 0x81]).toString("base64");
  assert.equal(trimGitHub({ type: "file", encoding: "base64", content: binary }).content, "(a binary file, 4 bytes: not shown)");
  assert.equal(trimGitHub({ type: "file", encoding: "base64", content: "!!!" }).content, "(content GitHub sent couldn't be read)");
});

test("a result names its request and the next page; a long list is cut to whole items", () => {
  const request = githubRequest({ path: `${REPO}/issues/comments`, query: { page: 2 } });
  assert.equal(githubResult(request, [{ id: 1 }]), `GET ${REPO}/issues/comments?page=2\n[{"id":1}]`);
  assert.equal(githubResult(request, [{ id: 1 }], { next: true }).split("\n").at(-1), "More on the next page: query.page 3.");
  assert.match(githubResult(request, [], { anonymous: true }), /read without Tom's sign-in, as a public repository/);
  const big = Array.from({ length: 50 }, (_, index) => ({ id: index, body: "x".repeat(5000) }));
  const cut = githubResult(request, big).split("\n");
  const items = JSON.parse(cut[1]);
  assert.ok(items.length < 50 && items.length > 10);
  assert.ok(cut[1].length <= MAX_GITHUB_CHARS);
  assert.equal(cut[2], `Only the first ${items.length} of the 50 items fit: ask for a smaller per_page.`);
  // A search's items are cut the same way.
  const search = githubRequest({ path: "search/issues", query: { q: "is:pr x" } });
  const found = JSON.parse(githubResult(search, { total_count: 50, items: big }).split("\n")[1]);
  assert.equal(found.total_count, 50);
  assert.ok(found.items.length < 50);
  // One item too long by itself (a large diff's patch) is still sent, its long text cut, not dropped.
  const files = githubRequest({ path: `${REPO}/pulls/7/files` });
  const huge = [{ filename: "big.js", status: "modified", patch: "y".repeat(MAX_GITHUB_CHARS * 2) }, { filename: "small.js", patch: "z" }];
  const lines = githubResult(files, huge).split("\n");
  const sent = JSON.parse(lines[1]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].filename, "big.js");
  assert.equal(sent[0].status, "modified");
  assert.ok(sent[0].patch.endsWith("… (cut)"));
  assert.ok(lines[1].length <= MAX_GITHUB_CHARS);
  assert.equal(lines[2], 'Only the first of the 2 items fit, with its long text cut ("… (cut)"): read the others with per_page 1 and the next pages.');
  // Anything else has its long text cut, and stays JSON.
  const one = githubResult(githubRequest({ path: `${REPO}/readme` }), { name: "README.md", content: "x".repeat(MAX_GITHUB_CHARS + 10) }).split("\n");
  assert.ok(one[1].length <= MAX_GITHUB_CHARS);
  assert.equal(JSON.parse(one[1]).name, "README.md");
  assert.equal(one[2], 'Long text in it was cut to fit ("… (cut)").');
  // Past that, at the limit.
  const many = Object.fromEntries(Array.from({ length: 30_000 }, (_, index) => [`k${index}`, index]));
  const raw = githubResult(githubRequest({ path: `${REPO}/readme` }), many).split("\n");
  assert.equal(raw[1].length, MAX_GITHUB_CHARS + 1);
  assert.equal(raw[2], "Cut at 100,000 characters.");
});

test("the site's private files shown by GitHub are named, in either site repository only", () => {
  const contents = (repo, file) => githubRequest({ path: `repos/${repo}/contents/${file}` });
  const file = (path) => ({ type: "file", path, encoding: "base64", content: "IyBSZWNvcmQK" });
  assert.deepEqual(privateFilesShown(contents(SITES[0], "docs/record.md"), file("docs/record.md"), SITES), ["docs/record.md"]);
  assert.deepEqual(privateFilesShown(contents("thomaswcode/thomaswcode.github.io", "docs/blog-sources/a.md"), file("docs/blog-sources/a.md"), SITES), ["docs/blog-sources/a.md"]);
  assert.deepEqual(privateFilesShown(contents(SITES[0], "docs"), [{ type: "file", path: "docs/record.md", size: 9 }], SITES), [], "a folder's listing shows no text");
  assert.deepEqual(privateFilesShown(contents(SITES[0], "index.html"), file("index.html"), SITES), []);
  assert.deepEqual(privateFilesShown(contents("example-org/example-project", "docs/record.md"), file("docs/record.md"), SITES), []);
  // A diff shows a file's text in its patch; one without a patch (too large, binary) shows none.
  const diff = githubRequest({ path: `repos/${SITES[1]}/compare/main...edits` });
  const files = [{ filename: "docs/record.md", patch: "@@ -1 +1 @@\n-a\n+b" }, { filename: "index.html", patch: "@@" }, { filename: "docs/blog-sources/b.md" }];
  assert.deepEqual(privateFilesShown(diff, { files }, SITES), ["docs/record.md"]);
  assert.deepEqual(privateFilesShown(githubRequest({ path: `repos/${SITES[0]}/pulls/3/files` }), files, SITES), ["docs/record.md"]);
  assert.deepEqual(privateFilesShown(githubRequest({ path: `repos/${SITES[0]}/issues/3` }), { body: "docs/record.md" }, SITES), []);
  // A file renamed out of docs/ shows its old text in the patch (Codex, PR #38).
  const renamed = [{ filename: "record.md", previous_filename: "docs/record.md", status: "renamed", patch: "@@ -1 +1 @@\n-a\n+b" }];
  assert.deepEqual(privateFilesShown(githubRequest({ path: `repos/${SITES[0]}/commits/abc` }), { files: renamed }, SITES), ["docs/record.md"]);
  assert.deepEqual(privateFilesShown(githubRequest({ path: `repos/${SITES[0]}/commits/abc` }), { files: [{ ...renamed[0], patch: undefined }] }, SITES), []);
  // A review comment carries the lines it was made on (Codex, PR #38).
  const comments = [{ path: "docs/blog-sources/a.md", diff_hunk: "@@ -1 +1 @@\n+private line", body: "Typo." }, { path: "index.html", diff_hunk: "@@" }];
  assert.deepEqual(privateFilesShown(githubRequest({ path: `repos/${SITES[0]}/pulls/3/comments` }), comments, SITES), ["docs/blog-sources/a.md"]);
  assert.deepEqual(privateFilesShown(githubRequest({ path: `repos/${SITES[0]}/pulls/comments` }), comments, SITES), ["docs/blog-sources/a.md"]);
  // Tom's activity: only the events in a site repository count.
  const event = (repo) => ({ type: "PullRequestReviewCommentEvent", repo: { name: repo }, payload: { comment: comments[0] } });
  const activity = githubRequest({ path: "users/ThomasWCode/events/public" });
  assert.deepEqual(privateFilesShown(activity, [event("example-org/example-project")], SITES), []);
  assert.deepEqual(privateFilesShown(activity, [event("example-org/example-project"), event(SITES[1])], SITES), ["docs/blog-sources/a.md"]);
});

test("a github call reads as one line", () => {
  assert.equal(githubLine({ path: `https://api.github.com/${REPO}/pulls/7` }), `Read GitHub: ${REPO}/pulls/7`);
  assert.equal(githubLine({}), "Read GitHub: (no path)");
  assert.equal(githubLine({ path: "search/issues", query: { q: "y".repeat(80) } }), `Read GitHub: search/issues for “${"y".repeat(59)}…”`);
});
