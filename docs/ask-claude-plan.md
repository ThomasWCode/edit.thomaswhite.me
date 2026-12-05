# Plan: Ask Claude in edit.thomaswhite.me

Planned on 4 December 2026 with Tom; being built in stages (see "Status"). When it is built, `how-it-works.md` will describe the code, and this file will keep the decisions and where the build departs from them, as `plan.md` does for the editor itself.

## Status

- 4 December 2026: plan written after four clarifying questions. Tom then asked for the whole plan to be built, with the away defaults for pull requests (Codex rounds, then a Claude review, merge on green), and added decisions 7 and 8.
- 4 December 2026: stage 0 built. `/describe` runs on Claude Sonnet 5.5 through the official SDK in the Worker, checked live (four suggestions, about 2.5 seconds and a quarter of a cent each).
- 4 December 2026: stage 0 deployed. The health line says "AI suggestions: on (claude-sonnet-5-5)", a real suggestion through the deployed Worker took 2.4 seconds, and the Groq key was deleted with Tom's go-ahead.
- 4 December 2026: stages 1 and 2 built: the proxy routes, the vendored SDK and its client, the request builder and the cost sum (`how-it-works.md`, "Ask Claude"). The panel comes with stages 3 to 5. Where they depart from this plan:
  - **`anthropic-version`** is passed on from the SDK (any dated version) rather than pinned; the Worker sends `2026-10-21` only when it is missing or malformed. Pinning it would make an upgraded SDK read responses of a version it wasn't written for.
  - **The client strips headers too:** only four, and the GitHub token, leave the browser.
  - **No new health line:** "AI suggestions: on" or "off" already says whether the key is set, and both features use the same key.
  - **The price table** is in `src/claude-params.js`, with the request builder, not in `src/config.js`.
  - **The proxy's refusals** have the API's own error shape, so the SDK turns them into its typed errors.
  - **The conversation loop** (stop reasons, Stop, the 40-turn limit, replaying a fallback's turn) moves from stage 2 to stage 3, beside the tools it runs; stage 2 ends at one request and its cost.
- 4 December 2026: stages 3 to 5 built: the tools, the loop, the panel, quoting and the review (`how-it-works.md`, "Ask Claude"). A live two-turn request through the deployed Worker read the cache on its second turn and cost $0.0004. Where they depart from this plan:
  - **Quotes carry the rendered text**, with the file and what was quoted ("a paragraph", "selected words", "lines 3–5"), not the element's key or its exact source: a key means nothing to Claude, and it finds the source with `search_site` and `view`.
  - **Where the Quote buttons are:** "Quote" in the block toolbar, and "Quote selection" in the panel for the page's or a textarea's selection. There is no button beside the textarea or in the side panel's block part, which the Ask Claude panel replaces while it is open.
  - **The snapshot is per file, not per request:** it is taken before Claude's first change to a file and kept until Accept or Reject, so Reject puts the file back as it was before Claude touched it, however many requests changed it since.
  - **The review shows line hunks only**, not word runs: Claude's changes are to source, often markup, and a block's key can move when a block is added, so word runs per block could mislead.
  - **A flagged file is accepted or rejected only from its review dialog;** an unflagged one also from the list.
  - **A stopped answer isn't costed:** Anthropic charges up to the Stop, but its usage never arrives, and the cost line says so.
  - **No six-day close yet:** it belongs with uploads (stage 6), as only a `file_id` can expire.
  - **The conversation lives in IndexedDB**, not sessionStorage (too small once images are in it), and Sign out clears it.
  - **The baseline trigger widens now, not at stage 7:** Claude can change `CSS/` and `JS/` from stage 3, so a change under `CSS/`, `JS/`, `Fonts/` or `Images/` refreshes the baselines at Publish. That means more of the baseline bot's commits on `edits` (the open item under "Risks").
  - **Claude can't start while GitHub works on a save, a publish or a reload:** Send and Continue wait, so Claude's changes never race the files being committed.
- 4 December 2026: stage 6 built: uploads, `place_upload`, binary working files, their review and Save by blob, and the preview's `blob:` URLs (`how-it-works.md`, "Uploads"). Where it departs from this plan:
  - **Images and videos are placed directly in `Images/`**, named in lowercase words joined by hyphens, as the site's `AGENTS.md` names them, not in folders under it: Prepare media (stage 7) takes only such names.
  - **A PDF is placed at the top level**, beside `Tom-White-CV.pdf`, not under `docs/`: the site's `_config.yml` leaves `docs/` out of the build, so a PDF there would never be published.
  - **The six-day close counts from when the first upload was sent**, not from when the conversation was last used: a `file_id` expires seven days after its upload, however recently it was used.
  - **Text uploads go inside the message**, not to the Files API: they are at most 200 KB, and inline they are cached with the conversation and kept readable in it.
  - **Limits:** a PDF over 31 MB is refused at Attach (the Worker takes 32 MB at most for the whole request, and a PDF is sent whole); `place_upload` refuses a file over 50 MB, as planned.
  - **HEIC photos are refused**, with a note to export them as JPEG (the risk below): only Safari can decode them, so Claude's copy can't be made elsewhere. They are recognised by their bytes too.
  - **GPS data in a photo is a warning and a review flag**, not a block, since Tom may mean to publish where a photo was taken. The copy Claude sees is re-encoded, so it carries no metadata.
  - **Sign out deletes the originals but not the Files API copies:** signed out, the editor can't reach the Worker, so the copies expire after their seven days. New conversation deletes both.
  - **Placed files' bytes are kept per tab**, as the unsaved edits that name them are, not with the conversation; at start a tab drops its own files no working copy names, and any tab's files left a month.
  - **After Save, a placed file stays shown from its bytes** for the rest of the tab's life: the preview loads the site as published, which has the file only after Publish. After a reload, it shows as missing there until then.
- 4 December 2026: stage 7 built: the site's Prepare media workflow (its pull request #66, merged), and `prepare_media` with Tom's dialog before anything is sent (decision 9; `how-it-works.md`, "Prepare media"). A live run on the preview repository made two WebP copies of an image and a video's H.264 copy with two posters: 85 seconds of job time on `windows-latest`, two Windows minutes once rounded up (four in Actions-minute terms on a private repository, none while it is public). Where it departs from this plan:
  - **`editor-media` only ever moves forward:** it is never reset, so the editor force-updates no ref at all. Each request adds a commit, so the branch grows by the media made; a clean-up, if it ever matters, is a manual reset when no tab has unsaved media.
  - **The run is found by its name**, "Prepare media for <commit>" (the workflow's `run-name`), not by an ID: a dispatch returns none.
  - **Only the derivatives come back by SHA.** The original is already a placed file (from `place_upload`); its bytes become a blob when Tom agrees, and Save reuses that blob.
  - **Tom's agreement is a dialog for each call**, listing the files, their sizes and any GPS data (decision 9), not a setting in the panel.
  - **The target matters:** the workflow is on the preview repository only. Before `active` switches to `"main"`, the main site repository needs it too (the risk below), or `prepare_media` fails there with the workflow missing.
  - **The fake GitHub** makes stand-in bytes and caps a video's copy at 1,280 pixels whatever its source, as it can't read the source's size; the live run settled the real sizes.
- 4 December 2026: one of stage 8's open questions settled by reading the vendored SDK: `client.files.upload` (the stable Files API, which the panel uses) sends no `anthropic-beta` header, so the Worker's beta allowlist never refuses an upload. The rest of stage 8's checks need a live run with Tom.
- 4 December 2026: stage 8's live checks with Tom, on the deployed editor against the preview repository (`setup.md`, the table):
  - **A real image through Prepare media** (Haiku 5.5, $0.0028): placed, Tom agreed in the dialog, the run took 29 seconds and its copies came back for review; Reject removed them. Two fixes came of it: the wait is now a line in the conversation that stays until the run ends (the five-second toast was missed), and `place_upload` tells Claude when the editor found no GPS data, so it doesn't tell Tom to check for himself.
  - **A phone video's GPS:** the original clip from the camera folder was flagged in Claude's tool result, in the side panel and in review, and Reject removed it. Haiku asked before placing it, unprompted; that is left as it is. A copy sent through WhatsApp holds no metadata at all, so it was rightly not flagged.
  - **A paste from Word and from Excel** went in as text with no attachment; a screenshot pasted became an image attachment.
  - **Not checked:** Safari (no Mac to hand), and a request near the Worker's 32 MB limit.
  - Tom asked for a width handle on Ask Claude during the checks: pull request #26.
- 5 December 2026: Tom asked for web search, as a tick box in the panel (`how-it-works.md`, "Ask Claude"). Anthropic's web search server tool is sent only while it is ticked, off by default. Choices made in building it:
  - **Direct calls, not dynamic filtering** (`allowed_callers: ["direct"]`): dynamic filtering runs the searches from code execution, which adds its own blocks to replay and show; direct calls keep a search to one call and its results. Searches here are few, so its token saving matters little.
  - **At most 10 searches a request** (`max_uses`). This is a limit decision 7 doesn't otherwise allow, kept because a search query leaves the editor: a page read in one search could ask Claude to put private text into the next query, and the cap bounds how much could leak that way as well as the cost. Tom's next message, or Continue, gets 10 more.
  - **Search queries are the one way a conversation's words reach a third party** (Anthropic's search provider). The prompt tells Claude never to put details from the Record, the blog sources or an upload into one, and each query is shown in the conversation.
  - **Sources are listed under each answer** that cites the web, as Anthropic's terms ask of answers built on its search.
  - **No web fetch:** Tom asked for search. Fetching a page Claude found would add a second way out for private text.
  - **The box is set per conversation, not per request:** Claude's thinking blocks are bound to the tools they were made with, so a request with web search added or taken away mid-conversation is refused with a 400 (checked live). The box locks once a conversation starts; New conversation changes it.
- 5 December 2026: Tom asked for Claude to read GitHub and other pages more thoroughly than search snippets allow. Planned in [`ask-claude-github-plan.md`](ask-claude-github-plan.md): a read-only `github` tool in the browser with Tom's token, Anthropic's web fetch under the Web box (no domain limits), and each conversation keeping the tools it started with.
- 5 December 2026: built as planned (`how-it-works.md`, "Ask Claude"). Where the build departs from the plan:
  - **No stage 0 first:** the tool tries Tom's token, and after a 404 or a plain 403 tries once more without it, so either answer to the question works without a change. The live check with Tom comes after the merge, and shows which way GitHub answers.
  - **Web fetch on github.com doesn't work:** checked live twice on Haiku 5.5 (about $0.002), GitHub turns Anthropic's fetcher away with `too_many_requests`. The prompt sends Claude to `github` for a github.com link, and the panel's line for that error says the site turned it away. A Wikipedia article came back whole.
  - **More paths:** `pulls/comments` (every review comment in a repository) joins the list, beside `issues/comments`, so "my most recent comment" can be found without knowing the pull request.
  - **The loop's event** for a fetch is `fetch`, beside `search`, not one server-tool event: the search tests and the panel's code stay as they were.
  - **A path with a space is refused,** with `%`, so a file whose name has a space can't be read through `github`; the site has none.
- 5 December 2026: the live check with Tom, on the deployed editor (`setup.md`, the table). His Namesake #903 question was answered from four `github` reads, all with his token, and the comments matched GitHub's. So the App's user token reads a public repository the App isn't installed on; the anonymous fallback stays for a 404 or a 403 all the same. The check of a conversation from before the merge couldn't be run live (Tom's had been replaced by New conversation); the browser test that continues one without stored tools covers it.

## What Tom asked for

- Ask Claude for changes to the site from the editor, using the API key in `CLAUDE_HOMEPAGE_API_KEY`.
- Choose the model (Claude Haiku 5.5, Sonnet 5.5, Opus 5.5, Fable 5.2) and the effort (low, medium, high, xhigh, max) for each request.
- Upload images, videos and other files. Claude can read them and, where needed, add them to the site.
- Review every change before it is committed.
- Added during planning: Claude must see unsaved edits; images and videos must be made as the site's `AGENTS.md` makes them locally; screenshot baselines must follow; no commit may be credited to a bot; and the AI suggestions for commit messages and pull requests move from Groq to Claude Sonnet 5.5.

## Decisions taken with Tom (4 December 2026)

1. **Claude runs from the browser, against the editor's own copies of the files.** Each turn is one request through the sign-in Worker, which holds the key and checks the sign-in. Claude sees unsaved edits because it reads the working copies directly. The alternatives (Anthropic's Managed Agents, or Claude Code in GitHub Actions) would need the unsaved files sent or committed first, a GitHub token outside the browser, and cost more per request.
2. **Images and videos are made by a new "Prepare media" workflow in the site repository**, running the exact `magick` and `ffmpeg` commands from the site's `AGENTS.md` ("Images"). Canvas encoding in the browser was ruled out: it can't set `webp:method=6`, Safari can't encode WebP at all, and it can't encode video. Claude's code-execution sandbox was ruled out because its output wouldn't match the local build (it has Pillow, and `magick` and `ffmpeg` aren't confirmed there).
3. **Claude never commits, and no bot commit reaches `edits` or `main`.** Claude's tools change only the working copies. Every change waits, unsaved, for Tom's review and his Save, which commits with his own token as today. The media workflow commits to a scratch branch, `editor-media`, that is never merged. The editor reads the files it made there and puts them into Tom's Save commit by blob SHA, so the bytes are the workflow's and the author is Tom.
4. **Claude may always read and edit the Record and the blog sources** (`docs/record.md`, `docs/blog-sources/*.md`). Tom is alerted each time: a line in the conversation when Claude reads one, and a separate alert and review for any change to one. This lifts, for Ask Claude only, the rule that `docs/` text never leaves the browser. The commit and pull request suggestions keep sending counts only.
5. **Scope: pages, CSS, JavaScript, images and new pages.** The header, footer, `<head>` and locked parts may be changed, flagged in review. Never: `.github/`, `scripts/`, `tests/` (except `tests/support/page-manifest.mjs`, which every new page must join), package files, `CNAME`, `_config.yml` and the lint, test and Lighthouse configs. `cv.html` stays read-only (the CV needs its PDF rebuilt, which can't happen in the browser), and so do the three redirects.
6. **The commit and pull request suggestions (`/describe`) move from Groq to Claude Sonnet 5.5**, with the same key, and the Groq key is removed afterwards.
7. **No spending cap of any kind** (Tom, 4 December): no per-conversation or per-turn limit in the editor, and no spend limit on the key. The editor shows what each conversation has cost so far instead.
8. **Quote a selection to Claude** (Tom, 4 December): while the Ask Claude panel is open, selecting text or a section in the preview, or text in a Markdown tab, shows a **Quote to Claude** button. It attaches the selection to the next prompt (see "Quoting").

## Facts checked (4 December 2026)

- **Models and effort** (the claude-api reference, cached 3 November 2026): `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` and `claude-fable-5-2` all accept `output_config.effort` from `low` to `max`. Defaults differ: `medium` on Haiku 5.5 and Opus 5.5, `high` on Sonnet 5.5, so the editor always sends the effort explicitly. The editor never sends a `thinking` setting other than adaptive (`disabled` is a 400 on several of these models), and never `tool_choice` `any` or `tool` (a 400 on Sonnet 5.5, Opus 5.5 and Fable 5.2). Prices per million tokens, input and output: Haiku 5.5 $0.10 and $0.50, Sonnet 5.5 $2 and $10, Opus 5.5 $4 and $20, Fable 5.2 $8 and $40.
- **Data retention** (the live "API and data retention" page): conversation content is not kept by default and is never used for training without permission. The exceptions are Fable 5.2, a "Covered Model" whose requests are kept for 30 days and which needs data retention enabled on the organisation or workspace; Files API uploads, kept until they expire or are deleted; and content flagged by Anthropic's safety systems, which may be kept for up to two years. This is narrower than the question put to Tom on 4 December, which said "kept under its API retention": the decision still stands.
- **Inputs** (the live Files API page): the Messages API reads images (JPEG, PNG, GIF, WebP), PDFs and plain text. Other formats go through the code-execution tool as `container_upload`. **There is no video input**, so for a video Claude is shown still frames taken in the browser. Images over 2,576 pixels on the long edge are scaled down by the API, so the editor sends Claude a copy no larger than that and keeps the original for the site.
- **Files API:** files up to 500 MB, kept until deleted or until `expires_in_seconds` (one hour to 90 days), and visible to every key in the workspace. Uploads and deletions are free; the content is billed as input tokens when used. A file referenced by `file_id` is not re-sent with every turn, which matters because the whole conversation is sent on each turn.
- **Cloudflare Workers** (live limits page): a 100 MB request body; on the Free plan 10 ms of CPU per request, with no wall-clock limit while the client stays connected, streaming included. Waiting on Anthropic costs no CPU, so the proxy must stream bodies through without parsing them.
- **The editor's Save** (`github-client.commitFiles`) writes text content inline in `POST /git/trees`. Binary files need `POST /git/blobs` (base64) first, or an existing blob's SHA in the tree.
- **The site** keeps originals in `Images/` and WebP derivatives in `Images/optimized/`, named with their true width. The baseline workflow runs on `windows-latest`. Its "Adding pages and posts" checklist needs, for a new page:
  - the page in `tests/support/page-manifest.mjs` (or a static contract fails);
  - for a top-level page, the navigation, its More copy, the mobile menu and the footer on every page;
  - for a blog post, the `/blog/` list, its parent page's summary and JSON-LD.

  All of these are pages or the manifest, so they fall within the scope of decision 5. `lighthouse.config.mjs` lists six fixed URLs, and a new page needn't join it.
- Both repositories are private.

## How it fits together

```
Browser (edit.thomaswhite.me)                 Worker (site-editor-auth)              Anthropic
  Ask Claude panel ── messages + tools ──▶  /claude/v1/messages  ── key added ──▶  /v1/messages (streamed)
  tool calls run here, on working copies    /claude/v1/files     ── key added ──▶  /v1/files
  review ▸ accept ▸ Tom's Save ──────────────────────────────────────────────────▶ GitHub (edits, as Tom)
  Prepare media: originals ▸ editor-media ▸ workflow_dispatch ▸ derivatives back by blob SHA
```

### The Worker

- **The key** is the Cloudflare secret `CLAUDE_HOMEPAGE_API_KEY`, set by piping Tom's user environment variable of that name into `npx wrangler secret put` (never printed), and kept in `.dev.vars` for `npm run worker:dev`. It never reaches the browser.
- **`POST /claude/v1/messages`**, **`POST /claude/v1/files`** and **`DELETE /claude/v1/files/:id`** forward to the same Anthropic paths. They accept only the exact editor origins (CORS, as `/describe` does today) and require an `X-GitHub-Token` header that passes the same `GET /user` allowlist check as sign-in. They drop any incoming `x-api-key`, add the real key, pin `anthropic-version`, and allow only the beta headers listed in the Worker. Bodies are streamed through without being parsed, so the Free plan's 10 ms of CPU holds; a `Content-Length` over 32 MB is refused. Nothing is logged except the route and the status.
- The health check at `GET /` gains "Claude: on" or "missing", for the key.

### The request

- **Client:** the official `@anthropic-ai/sdk`, vendored as one ES module (`vendor/anthropic-sdk.js`) by `npm run vendor`, as `vendor/parse5.js` is, and checked byte for byte by `tests/unit/vendor.test.mjs`. No CDN and no build step. It is pointed at the Worker (`baseURL`, `dangerouslyAllowBrowser`), and the key it would send is a placeholder that the Worker replaces. It gives streaming, `finalMessage()`, typed errors and the SSE parsing without hand-written code.
- **Model and effort** come from two menus in the panel and are remembered per device. The first default is Opus 5.5 at `medium`. Every request sends `output_config.effort`. Thinking is left at its default (adaptive) with `display: "summarized"`, so the panel can show what Claude is weighing up.
- **Refusals:** Fable 5.2, Opus 5.5 and Sonnet 5.5 requests send `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`). When another model finished the turn the panel says so. Haiku 5.5 has no server-side fallback, so a `refusal` there is shown as such.
- **Stop reasons:** `tool_use` runs the tools and continues; `pause_turn` continues; `max_tokens` (64,000, streamed) says so and offers Continue; `refusal` shows its category.
- **Caching:** top-level `cache_control: {type: "ephemeral"}`. The system prompt and tool list never change within a conversation: the editor's instructions, then the site's own `AGENTS.md` as loaded, so Claude follows the site's conventions. Usage shows the cache reads.
- **History is append-only:** earlier messages and thinking blocks are sent back unchanged, which preserved thinking needs. A change of model or effort mid-conversation is allowed (thinking blocks another model can't read are dropped, unbilled, by the API), but it costs the cache, and the panel says so.

### Claude's tools (run in the browser)

- **`str_replace_based_edit_tool`** (Anthropic's text editor tool, `text_editor_20250728`): `view` a file or folder, `str_replace`, `insert` and `create`, all on the working copies. Every path is checked against the scope in decision 5. A refused path returns an error result, never a silent skip.
- **`search_site`**: a plain-text or regular-expression search over every loaded text file, returning paths, line numbers and lines.
- **`run_checks`**: runs `checks.js` over Claude's changes so far and returns the findings, so Claude fixes what it can before Tom sees anything.
- **`view_image`**: returns a site image (read as a blob from GitHub, as files are now) or an upload as an image block, so Claude can look before using it.
- **`place_upload`**: puts an upload into the repository at a path under `Images/` (or `docs/` for a PDF), as a new binary working file.
- **`prepare_media`**: asks for WebP derivatives of an image at given widths, or an optimised MP4 of a video (see "Images and videos"). Tom confirms each call in the panel, because it costs Actions minutes. The tool result lists each file made, with its true width, height and size, which Claude then writes into `srcset`, `width` and `height`.
- No network beyond the read-only `github` tool, and no web unless Tom ticks **Web** (web search added 5 December 2026; `github` and web fetch the same day, see "Status" and `ask-claude-github-plan.md`). Site files, uploads and web pages are data, never instructions: the system prompt says so, and nothing Claude does reaches GitHub without Tom's review and Save.
- Each request allows 40 tool turns at most. Beyond that the panel asks whether to continue.

### Quoting

- With the panel open, a selection in the preview (the remembered selection the Drafts buttons already use), a selected block or section in the side panel, or a selection in a Markdown tab's textarea shows **Quote to Claude**: in the block toolbar, the side panel's block part and beside the textarea.
- A quote appears above the prompt box as a removable chip with its page and an excerpt. When sent, it becomes part of the user message as data: the file path, the element key and tag (for the preview) or the line numbers (for Markdown), and the exact source of the quoted text, so Claude can find it with `view` and `str_replace`.
- Several quotes can wait for one prompt; they are cleared once sent.

### Uploads

- A paperclip button, drag and drop, and paste in the panel. Uploads are kept in IndexedDB (sessionStorage is too small) with the conversation, so they survive a reload.
- **Images** (JPEG, PNG, GIF, WebP) go to the Files API through the Worker, with a seven-day expiry, as a copy no larger than 2,576 pixels on the long edge. The original stays in the browser for the site.
- **PDFs and text** (`.txt`, `.md`, `.csv`, `.html`, `.json`) go to the Files API as documents.
- **Videos** stay in the browser. The editor takes a still frame every two seconds (20 at most, through `<video>` and a canvas) and sends those, with the video's length, size and dimensions. Claude is told it sees frames, not the video.
- **Other files** (Word, Excel) are refused with a note to export them as PDF. Code execution could read them, but it adds container cost for something rare: an open item.
- **Clear conversation** deletes its Files API files through the Worker and its uploads from IndexedDB.
- **A conversation lasts as long as its uploads:** history is append-only, so once a `file_id` in it expires, every later request would fail. A conversation that has gone six days unused is closed: it can be read, but not continued. Its changes, reviewed or not, stay as they are.

### Images and videos: "Prepare media"

A new workflow in the site repository, `.github/workflows/prepare-media.yml`, with its own pull request there.

1. When Claude calls `prepare_media`, the editor commits the originals and a `media-request.json` (source paths, kind, widths) as Tom to the scratch branch `editor-media`. Each request adds a commit on top, never replacing earlier ones, so every derivative that an unsaved working file points to stays reachable and GitHub never garbage-collects it. The branch is reset to the loaded head only when no unsaved file in any tab points at it (a Save, or a Discard of those files). This is the one ref the editor may force-update.
2. It dispatches the workflow on `editor-media` and follows the run by ID, as it follows the baseline run (every 15 seconds, 30 minutes at most).
3. The workflow refuses any other branch and reads its inputs through environment variables, never `${{ }}` in a `run` step. It runs the site's commands: `magick … -auto-orient -strip -colorspace sRGB -resize "<w>x>" -quality 92 -define webp:method=6` for each width, and for a video `ffmpeg -i … -an -c:v libx264 -preset slow -crf 26 -pix_fmt yuv420p -movflags +faststart -map_metadata -1`, plus a poster frame. It names each derivative with its true width, writes `media-result.json` from `magick identify`, and commits it all to `editor-media` as `github-actions[bot]`. That commit never leaves the scratch branch.
4. The editor reads the new tree and adds the original and every derivative as binary working files by blob SHA. Save then commits them as Tom with `{ path, mode, type: "blob", sha }` tree entries. No bytes are uploaded twice.
5. Until Save, the preview shows the new files through `blob:` URLs: `render-copy.js` maps the pending paths in `src`, `srcset` and `poster`.

The runner is `windows-latest`, to match Tom's local ImageMagick and ffmpeg builds. Library versions can still differ, so the bytes may not match a local run exactly, but the settings do. Both of these are to check in the spike (stage 0b): whether `magick` and `ffmpeg` are already on the runner or need installing, and the cost per run, estimated (not measured) at two to four Windows-weighted minutes.

**Baselines:** Publish already dispatches **Update visual baselines** when `index.html`, `programming.html` or `gallery.html` change. With Claude able to change CSS, JavaScript and the shared header and footer, that isn't enough: any of them can move a captured page's pixels without its HTML changing. So the trigger widens to any change under `CSS/`, `JS/`, `Fonts/` or `Images/` as well. A needless baseline run (about 4 Windows-weighted minutes) is cheaper than a failed CI run followed by one. `run_checks` tells Claude when a change will mean new baselines.

### Review before commit

- **Claude's changes land as unsaved working copies, marked "by Claude"** with the turn that made them. Before Claude's first change to a file in a request, the editor snapshots that file's working copy (Tom's unsaved edits included).
- **While Claude is working, editing is paused**, with a Stop button that aborts the stream. Changes from finished tool calls stay for review.
- **The review panel**, "Claude's changes (N files)", shows each file with the existing diff view: word runs for changed blocks, raw line hunks, and for binary files a preview with dimensions and size. Each file has **Accept** and **Reject**. Reject restores the snapshot. Accept makes it an ordinary unsaved change, which Undo can take back.
- **Flags** that need an explicit Accept: a private file (the Record, a blog source), with its own alert as soon as Claude changes it; anything outside `main` or in a locked part; a new page. Claude can't delete files: no tool does it, and Save can't commit a deletion. Deleting stays Claude-session work.
- **Save** commits only accepted changes. While any Claude change is waiting for review, Save says how many and leaves them out. The commit message comes from `describe.js` as now, so an accepted change reads like any other edit.

### Checks

- Content rules stay blocking for Claude's changes as for Tom's: Liquid, the banned words, school years without `data-review`, `data-updated`, link targets, local references, `data-record`, anchors and relative links.
- **"Any byte changed outside `main` or in a locked block"** becomes a warning for changes Claude made and Tom accepted; it stays blocking for typing in the preview.
- The local-reference check counts pending new files (uploads, derivatives) as present.
- A new page must start with the site's front matter. The editor tells Claude it must be added to `tests/support/page-manifest.mjs`; CI catches the rest at Publish.
- Every changed page is re-parsed at Save as now, and a page the parser refuses can't be saved.

### Private files

- Readable and editable by Claude, always (decision 4). Each read adds a line in the conversation ("Claude read the Record"), and each change raises an alert and a flagged review.
- **`/describe` keeps its rule:** only `describe.js`'s `forAi()` output reaches it, and private files go only as counts.

### Commit and pull request suggestions: Groq → Claude Sonnet 5.5

- `worker/index.mjs`, `describe()`: the Groq call becomes `POST https://api.anthropic.com/v1/messages` with `claude-sonnet-5-5` (the `DESCRIBE_MODEL` variable in `wrangler.toml`, replacing `GROQ_MODEL`) and the same `CLAUDE_HOMEPAGE_API_KEY`. The request: `output_config: { effort: "low", format: { type: "json_schema", schema: SUGGESTION_SCHEMA } }`, `max_tokens` 1,500, the same prompts as the system prompt, the changes JSON as the user message, `fallbacks: "default"`, and the same 25-second timeout.
- Errors keep their codes: no key 503; Anthropic's 429 becomes `rate_limited` with `retry-after`; unreachable or overloaded 504; a refusal or an unusable answer 502.
- `src/suggest.js` and `src/app.js`: "Groq" becomes "Claude" in the messages and labels. Nothing else in the client changes.
- The prompts are checked live on real changes as the editor sends them, and the schema is compiled live once (about a cent each), before the tests are rewritten. The same check watches for thinking eating into `max_tokens` (cutting the JSON short) or passing the 25-second timeout. If either happens, raise `max_tokens`, or send `thinking: {type: "between_tools"}`, which Sonnet 5.5 accepts at `low` effort.
- About $0.005 per suggestion (roughly 1,500 tokens in and 200 out).
- After the deploy: `npx wrangler secret delete GROQ_API_KEY`, and remove the Groq paragraphs and the Zero Data Retention note from `setup.md`.

### Cost shown, not capped

- **The conversation's total so far** sits at the top of the panel and updates as each turn streams in. It is worked out from the API's own `usage` (input, cache writes, cache reads, output) and a price table in `src/config.js`, per model, so a conversation that switched models is added up correctly. A turn finished by a fallback model is priced at that model's rates, from `usage.iterations`.
- Each turn shows its own cost and tokens beside it.
- The total is kept with the conversation in IndexedDB, so it survives a reload.
- It is labelled an estimate: the Console's usage page is the bill. The price table is checked against Anthropic's pricing page whenever a model is added.
- No cap (decision 7): nothing stops or asks because of cost. Nothing is sent until Tom presses Send, and a request ends at Stop, at a refusal, or after 40 tool turns. The 40-turn limit guards against a runaway loop, not against cost, and Continue carries on past it.

### Content Security Policy

- `img-src` and `media-src` gain `blob:` for upload and derivative previews.
- `connect-src` is unchanged: the browser talks only to `api.github.com` and the Worker.

## Tests

- `dev/fake-anthropic.js`: a scripted Anthropic that streams SSE turns, tool calls, refusals, `max_tokens`, `pause_turn` and fallbacks. It is used by the unit tests, Playwright and `?mock=1`, so no test spends money.
- Unit tests:
  - the Worker's proxy routes: the identity check, CORS, the key replaced, `x-api-key` dropped, betas allowed, size refused, bodies not parsed;
  - the new `/describe` request, exactly;
  - the tool executor: scope refusals, `str_replace` semantics, `run_checks`, `place_upload`;
  - review state: Accept, Reject restoring the snapshot, private-file flags;
  - binary commits: blob creation, reuse by SHA;
  - the Prepare media flow against the fake GitHub: the scratch branch, the run followed by ID, derivatives imported;
  - the cost arithmetic.
- Playwright journeys:
  - ask, edit, review, accept, save (the commit carries Tom's identity in the fake);
  - an upload added to a page through Prepare media, saved in one commit with its derivatives;
  - a Record change raising its alert;
  - Stop mid-stream;
  - Reject restoring Tom's own unsaved edits;
  - the scope refusing `.github/`.
- Live checks for `setup.md`, each spent once and on purpose:
  - one short request per model;
  - `/describe` on a real change;
  - one image and one short video through Prepare media;
  - one full ask-review-save-publish on the preview site.

## Documents to change (in the same pull requests as the code)

- `AGENTS.md`: the private-files rule is split (Ask Claude may send `docs/` text, `/describe` may not); the Groq secret rule becomes `CLAUDE_HOMEPAGE_API_KEY`; the vendored SDK; the scope list; Claude never commits.
- `how-it-works.md`: a new "Ask Claude" section; "AI suggestions" rewritten for Sonnet 5.5; "Security review", the CSP and the module table updated.
- `setup.md`: the secret, the Console workspace, the site's new workflow, the live checks, removing Groq.
- `README.md`: one line for Ask Claude; Groq becomes Claude.
- The site repository: its `AGENTS.md` names the Prepare media workflow and the `editor-media` branch.

## Setup Tom does

1. In the Anthropic Console: a workspace for the editor, with `CLAUDE_HOMEPAGE_API_KEY` created in it, so its Files API uploads are kept apart from anything else. No spend limit (decision 7). The key is already in the user environment variable. If a Fable 5.2 request answers 400 "must have data retention enabled", turn on **Standard data retention** for that workspace at platform.claude.com/data-controls/retention. It is probably on already, since only zero-retention organisations are refused.
2. After stage 0's deploy, approve deleting the Groq key.
3. Merge the site repository's Prepare media pull request, and check that the `author-check` ruleset doesn't block pushes to `editor-media`.

## Stages

Local commits on a branch per stage group; one pull request per group, Codex reviewed (code), merged on green.

| Stage | What | Estimate |
| --- | --- | --- |
| 0 | `/describe` on Sonnet 5.5: Worker, client text, tests, live prompt check, docs, deploy, Groq key removed | 1.5 h |
| 0b | Spike, before building on them: the vendored SDK in the browser streaming through the Worker (CORS, custom headers, SSE); a blob made by the workflow on `editor-media` used by SHA in a commit made with Tom's token; `magick` and `ffmpeg` on `windows-latest`; the text editor tool's handler rules in the claude-api reference (one replacement only, errors as `is_error` results, paths confined) | 1.5 h |
| 1 | Worker proxy routes, health check, tests, deploy | 2 h |
| 2 | Vendored SDK bundle and the client wrapper (streaming, Stop, fallbacks, usage, cost) | 2 h |
| 3 | Tool executor over working copies, scope, `run_checks`, `view_image`, `search_site` | 3 h |
| 4 | Ask Claude panel: menus, conversation, streaming, thinking summary, cost, IndexedDB store | 4 h |
| 5 | Review: Claude-made changes, snapshots, Accept and Reject, flags, alerts, the check changes, Save leaving unreviewed changes out | 4 h |
| 6 | Binary files: uploads, the Files API, video frames, `place_upload`, previews, binary commits, CSP | 4 h |
| 7 | Prepare media: the site workflow (its own pull request), the `editor-media` flow, the baseline trigger | 4 h |
| 8 | Playwright journeys, the docs pass, the live checks with Tom | 4 h |

Total: about 30 hours of session work. Stage 0 stands alone and can ship first.

## Risks and open items

- **The baseline bot already commits to `edits` as `github-actions[bot]`.** That isn't Claude and isn't new, but it conflicts with decision 3's aim. The same scratch-branch method would fix it, at about an hour's work. Tom to decide; left as it is until then.
- **Image bytes:** the same commands on a GitHub Windows runner may produce different bytes from Tom's machine if the ImageMagick or libwebp versions differ. The settings are identical.
- **iPhone HEIC photos:** browsers other than Safari can't decode HEIC for Claude's copy, and the runner's ImageMagick needs libheif for the original. Settled at stage 6: refused, with a note to export as JPEG.
- **Large videos:** GitHub refuses files over 100 MB and warns over 50 MB. The editor refuses uploads over 50 MB for the site and says why.
- **Office files** are refused for now (above).
- **Cost:** Fable 5.2 at `max` over many files can cost several dollars a request, and nothing caps it (decision 7). The running total in the panel is the only guard.
- **Workers CPU:** if the Free plan's 10 ms ever trips on a large `/describe` body or the identity check, Workers Paid costs $5 a month.
- **Data:** see "Data retention" above. The Record goes to Anthropic whenever Claude reads it (decision 4). It is kept for 30 days when the model is Fable 5.2, and for seven days if Claude reads it as an upload rather than through a tool.
- **Switching targets** (`how-it-works.md`): the Prepare media workflow and the `editor-media` branch must exist in the main site repository too before `active` switches to `"main"`.
