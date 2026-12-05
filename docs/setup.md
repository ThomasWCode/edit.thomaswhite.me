# Setting up and looking after the editor

Everything the owner does outside the code, in order, with what has been done. How it works is in [`how-it-works.md`](how-it-works.md).

## Done (25–26 September 2026)

| Step | Where | Result |
| --- | --- | --- |
| Cloudflare account and workers.dev subdomain | dash.cloudflare.com → Workers & Pages | Subdomain `thomaswhite`, so the Worker lives at `https://site-editor-auth.thomaswhite.workers.dev`. |
| GitHub App "Homepage Site Editor" | github.com → Settings → Developer settings → GitHub Apps | App ID 5079588, client ID `Iv23lixP9BDtnDivY3vr`. Values below. |
| DNS | Spaceship | `CNAME edit → thomaswcode.github.io`. |
| GitHub Pages for this repository | Repository → Settings → Pages | Source `main`, root, legacy build; custom domain `edit.thomaswhite.me`; HTTPS enforced; certificate approved; domain verified (the apex `thomaswhite.me` is verified on the account). |
| App installation | github.com/settings/installations | On `ThomasWCode/ThomasWCode.github.io-revised` only until 5 December 2026, when Tom added `ThomasWCode/ThomasWCode.github.io` for the switch to the main site (the row "Switch to the main site" below). |
| `npx wrangler login` | Tom's terminal | Logged in to "Thomasawhite321@gmail.com's Account". |
| Worker deploy | `npx wrangler deploy` (session) | `https://site-editor-auth.thomaswhite.workers.dev`. |
| Client secret | `GITHUB_HOMEPAGE_CLIENT_SECRET` user environment variable, piped to `wrangler secret put GITHUB_CLIENT_SECRET` (session) | Health check says "Client secret: set"; a test exchange with a bogus code returns `bad_verification_code`, so GitHub accepts the client ID and secret. |
| Live checks 1 to 4 | The editor, with Tom signed in (26 September) | Signed in and authorised the App. "see" → "watch" on Physics & Ideas and Programming, saved as two one-line commits (no workflow ran), published as ThomasWCode/ThomasWCode.github.io-revised#34. The baseline workflow regenerated the Programming screenshot first, and one CI run went green. Merged with a merge commit, `edits` deleted, live on new.thomaswhite.me. |
| Live check 8 | The editor, in Tom's session (26 September) | **Suggest with AI** answered from Groq end to end; the test edit was undone, so nothing was saved or pushed. |
| Claude key, and Suggest with AI on Claude | `CLAUDE_HOMEPAGE_API_KEY` user environment variable, piped to `wrangler secret put` (session, 4 December) | Health check says "AI suggestions: on (claude-sonnet-5-5)"; one real suggestion through the deployed Worker answered in 2.4 seconds. `GROQ_API_KEY` deleted from the Worker the same day, with Tom's go-ahead. |
| Ask Claude live checks | The editor, in Tom's session (4 December) | An image placed and sent through Prepare media (29 seconds on GitHub; its copies reviewed, then rejected), a phone video's GPS flagged in review and rejected, and a paste from Word and Excel taken as text. Nothing was saved. Results and the fixes they led to: [`ask-claude-plan.md`](ask-claude-plan.md), "Status". |
| Ask Claude's `github` tool | The editor, in Tom's session (5 December) | "What did I comment on Namesake's pull request #903?" answered from four `github` reads (the pull request, its comments, review comments and reviews), each with Tom's token: none came back marked as read without it, so the App's user token reads a public repository the App isn't installed on. Tom's four comments, checked against GitHub, were all found. |
| Commit statuses permission | GitHub App settings, then the installation (Tom, 5 December) | Commit statuses read-only granted, so Publish reads the `author-check` status on a private site repository too (`how-it-works.md`, "Save and Publish"). Until a private repository's status is read, nothing in the editor has shown it; if the row ever says "unknown", the grant didn't reach the installation. |
| Switch to the main site | The editor, with Tom signed in (5 December) | After the content-strategy merge (site #27) and editor #42, Tom added one word to Contact, saved and published. The editor made the main repository's `edits` branch (it had none), opened site #28, waited for its three checks and the author check, merged it with a merge commit and left `edits` level with `main`; "Publish the live site" then deployed, and the word was on thomaswhite.me with no draft on the page. So the installation covers the main repository, with the permissions the Publish path needs. |

### The GitHub App's settings

These are the values from the plan. A private App's settings can't be read through the API, so the live checks below are what confirm them: a missing permission shows up as GitHub answering "Resource not accessible by integration".

- Name: Homepage Site Editor (shown only on GitHub's authorisation screen).
- Homepage URL: `https://edit.thomaswhite.me`.
- Callback URLs: `https://site-editor-auth.thomaswhite.workers.dev/callback` and `http://127.0.0.1:8787/callback` (for `npm run worker:dev`).
- Expire user authorization tokens: on. Request user authorization (OAuth) during installation: off. Enable Device Flow: off. Webhook: inactive.
- Repository permissions: Actions read and write (dispatching the baseline and test workflows), Checks read-only, Commit statuses read-only (the `author-check` status), Contents read and write, Metadata read-only, Pull requests read and write (also the `/author-check fix` comment), Workflows read and write (moving `edits` up to `main` when `main` has changed a workflow file; `how-it-works.md`, "Security review"). Nothing else; not Pages. Workflows was added after the data-safety audit of 27 September, and granted that day. Commit statuses was added on 5 December, when Publish began showing the author check, and granted that day.
- Where can this GitHub App be installed: only on this account.

## Still to do

### Two settings from the data-safety audit: done

`docs/audits/2026-09-27-merge-safety.md`, findings 4 and 11. Tom changed both on 27 September:

- **Merge commits only, in both site repositories** (Settings → General → Pull Requests): squash and rebase merging are off, read back from the API. After either, `edits` would still hold commits `main` lacks, and bringing `main` in could undo a later revert on `main`, so they stay off. The editor itself always merges with a merge commit.
- **The Workflows permission**, read and write, which the editor needs to move `edits` up to `main` over a change to a workflow file. The editor's next load merged `main` into the preview repository's `edits` (`18cfe58`), over the two workflow files it lacked.

### Live checks (with the session)

Checks 1 to 4 (sign-in, Save, Publish and Merge, the screenshot path) and 8 (Suggest with AI) are done; see the table above. Tom asked on 27 September for 5, 6, 7 and 9 to be taken as passed, so they are closed, and Sign out keeps its current default (6).

5. **Closed.** Sign in from your phone and make an edit there; try a paste.
6. **Closed.** **Sign out**, then the session checks whether the old refresh token still works at the Worker's `/refresh`. If it does, Sign out should default to "everywhere" (a one-line change in `src/editor.js`).
7. **Closed.** Optionally, sign in with a different GitHub account: it should see "This editor is private".

Added with drafts:

9. **Closed.** Try **Drafts** on a change you want anyway (a test change would sit on `edits` with your unpublished edits). Turn the toggle on and change a word: a dashed new version appears after the live text, which dims. Save, and the commit on `edits` adds the new version beside the live one. new.thomaswhite.me shows drafts, so once published there the new version stands in for the live one; thomaswhite.me will leave it out after the content-strategy merge. **Publish new version** in the panel, then Save, turns it into the plain edit.

Added with the data-safety fixes (27 September, `docs/audits/2026-09-27-merge-safety.md`). They were tested only against the fake GitHub, so 11 to 15 are still to do:

10. On a machine with Firefox and WebKit (`npx playwright install firefox webkit`), run `npm run test:e2e:all`. The fixes change how a block and the Markdown box are finished, and the Publish dialog. **Done** on 27 September, on Windows 11: 93 of 93, the 31 journeys in each of Chromium, Firefox and WebKit.
11. Once the Workflows permission is granted and the fixes are merged, open the editor with nothing unsaved. The preview repository's `edits` (8 saves, behind `main` since 26 September) should get `main` merged in, which finding 11 left unverified. After the next Publish, `edits` should still exist, at the merge commit, and the editor should show nothing to publish. **First half done** on 27 September: the editor's first load after the fixes merged `main` into `edits` (`18cfe58`, 17:05 UTC). The second half waits for the next Publish.
12. Merge one of the editor's pull requests on GitHub itself, with a merge commit. The next load should move `edits` up to `main` and show nothing to publish.
13. With Drafts on, save a new version of a paragraph, then have a Claude session change another word of the live paragraph on `edits`. **Publish new version** should refuse, and show the paragraph as it was (looked up in the file's history on GitHub), as it is now, and the new version. Carry the change over, press **Record the live version**, then publish it.
14. On GitHub, add a line below the list in an open pull request's description, and change its title. Both should survive the next Save, and **Update title and description** with nothing changed in the dialog.
15. Have a Claude session rename a blog source that has unsaved edits in the editor. After **Reload those files**, the edits should be under **No longer on GitHub**, and no Save should recreate the file.

### Notes (added 5 December 2026)

Tom's notes are kept in `notes.md` on a `notes` branch of this repository (`how-it-works.md`, "Notes"), which the App can reach only once it is installed here.

1. **Tom:** github.com/settings/installations → Homepage Site Editor → Configure → Repository access → add `ThomasWCode/edit.thomaswhite.me` → Save. The installation's permissions (Contents read and write) then cover it. Until then the Notes panel says the App isn't installed and keeps the notes in that browser.
2. **Live check:** open **Notes**, add a note, and check `notes.md` appears on the `notes` branch with no workflow run; then open the editor on the phone and see the note there. Tick it on the phone, and see it ticked on the computer after a reload.

The branch is never merged into `main` and must not be, and this repository must stay private: the editor refuses to save notes to it while GitHub calls it public, but notes already on the branch would be readable by anyone. Ask Claude's `github` tool doesn't read this repository, so installing the App here doesn't widen what Claude can read beyond issue and pull request search results.

### Tidy-up: set aside

Tom decided on 27 September to leave both tidy-ups the setup suggested: the App's unused private key (with its copy in `C:\Users\thoma\.secrets`) and the `GITHUB_HOMEPAGE_CLIENT_SECRET` user environment variable stay as they are. Sessions need not raise them again.

## Looking after it

### Rotating the client secret

1. App settings → Client secrets → Generate a new client secret; copy it to the password manager.
2. In this repository: `npx wrangler secret put GITHUB_CLIENT_SECRET` and paste it at the prompt (this redeploys the Worker by itself).
3. Check `https://site-editor-auth.thomaswhite.workers.dev/` says "Client secret: set", sign in once, then delete the old secret on GitHub.

### AI suggestions (Claude)

**Suggest with AI** in the Save and Publish dialogs uses Claude Sonnet 5.5 with Tom's Anthropic key, held by the Worker as the secret `CLAUDE_HOMEPAGE_API_KEY` (Ask Claude uses the same key). How it works and what is sent: [`how-it-works.md`](how-it-works.md), "AI suggestions". Groq was used until 4 December 2026. Its key, `GROQ_API_KEY`, was deleted from the Worker the same day, once a real suggestion had worked on the deployed Claude version (see the table above).

- **Set or rotate the key:** in this repository, `npx wrangler secret put CLAUDE_HOMEPAGE_API_KEY` and paste the key at the prompt (this redeploys the Worker). A session pipes it from Tom's `CLAUDE_HOMEPAGE_API_KEY` user environment variable without printing it. Then `https://site-editor-auth.thomaswhite.workers.dev/` should say "AI suggestions: on (claude-sonnet-5-5)". After a rotation, delete the old key in the Anthropic Console.
- **Change the model:** `DESCRIBE_MODEL` in `wrangler.toml` (any current Claude model with structured outputs), then `npx wrangler deploy`.
- **Turn it off:** `npx wrangler secret delete CLAUDE_HOMEPAGE_API_KEY`. The button then says the Worker has no Claude key, and the generated messages carry on as before. That also turns off Ask Claude.
- The user environment variable is only a copy: keep it for `npm run worker:dev` and for rotating.

### Cutting off a device

GitHub → Settings → Applications → Authorized GitHub Apps → Homepage Site Editor → Revoke signs out every device at once. From a device that still has the editor open, Account → **Sign out everywhere** does the same.

### Changing the Worker

`npm run worker:dev` runs it at `http://127.0.0.1:8787` (put `GITHUB_CLIENT_SECRET=…`, and `CLAUDE_HOMEPAGE_API_KEY=…` for the AI suggestions and Ask Claude, in the git-ignored `.dev.vars` first) and `http://127.0.0.1:4174/?worker=local` signs in through it. `npx wrangler deploy` publishes it; there is one deploy per change and no staging copy (`preview_urls = false`, because versioned hostnames would not match the App's callback URL). `npx wrangler tail` streams its logs during a sign-in.

### Working on the editor locally

- `npm ci`, then `npx playwright install chromium` (add `firefox webkit` for `npm run test:e2e:all`).
- `npm run dev` serves the editor at `http://127.0.0.1:4174/`. Sign-in there uses the deployed Worker, which accepts that origin. `http://127.0.0.1:4174/?mock=1` needs no sign-in: an in-memory GitHub seeded from the test fixtures, with a panel to simulate the bot, another device, main moving on, failing checks, conflicts and an expired token. Nothing leaves the browser.
- `npm test` runs lint, the unit tests and the Chromium browser suite. CI runs the same on every pull request (about three Linux minutes).

### Switching to the main site

**Done on 5 December 2026**; the preview repository is archived since. What was done is in [`how-it-works.md`](how-it-works.md), "Switching targets", and in the row "Switch to the main site" above. The plan, as written before:

Before the content-strategy merge (the site repository's `docs/implementation-notes.md` §6), publish or discard everything pending in the editor, so the preview repository's `edits` holds nothing `main` lacks (the branch itself stays: the editor never deletes it). Then run §6 steps 2 to 7 in one go: in between, changes made in the editor are no longer read, and the Claude session running the merge says so at step 2. Drafts may stay in the pages: they merge like any other markup. Just before merging, set the main repository's Settings → Pages → Source to **GitHub Actions** (§6 step 4). Its "Publish the live site" workflow then builds thomaswhite.me with drafts left out; with the old source, drafts would show there. After the merge: install the App on `ThomasWCode/ThomasWCode.github.io`, set `active` to `"main"` in `src/config.js`, publish that change through a pull request, then make a one-word test edit through the editor. Details in [`how-it-works.md`](how-it-works.md), "Switching targets".

At the merge, also add the Claude routine in §6 step 5 (Tom decided on 27 September that it starts then, not before). It is a scheduled Claude agent on the main repository that reads each batch of new commits, the editor's included, and reports:

- anything to add or question;
- anything inconsistent;
- anything added only to the site that also belongs in `docs/record.md` or the CV.

### If Pages stops publishing

This repository is private, and GitHub Pages from a private repository needs GitHub Pro (from the Student Developer Pack). If Pro lapses, both this editor and thomaswhite.me stop publishing; making this repository public would restore the editor (it holds no secrets).
