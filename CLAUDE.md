# CLAUDE.md

`edit.thomaswhite.me` is a private, single-user editor for Tom's website: a static page on GitHub Pages (`index.html`, `src/`, `vendor/`), the Cloudflare Worker `site-editor-auth` for GitHub sign-in and the AI suggestions (`worker/index.mjs`), and a GitHub App. It edits the site's pages in place and commits them with Tom's own GitHub token.

Every Claude session in this repository reads this file: the reviewer GitHub Actions runs on a pull request, and Claude Code working here. The rules for any change are in [`AGENTS.md`](AGENTS.md): read it first. The last section here is for the reviewer alone.

## Where things are said

- `AGENTS.md`: the layout, the rules and how a change is verified.
- `docs/how-it-works.md`: how each part works now, naming its code. A change in behaviour updates it in the same pull request.
- `docs/setup.md`: everything outside the code (the GitHub App, Cloudflare, the secrets, the live checks).
- `docs/plan.md`: the decisions taken with Tom and where the build departs from them. `docs/ask-claude-plan.md`: the plan for Ask Claude, built in stages. `docs/ask-claude-github-plan.md`: the plan for its GitHub tool and web fetch. `docs/mobile-plan.md`: the plan for the editor on a phone, built in stages.

## What matters most here

- **The minimal-diff guarantee.** A typed change changes only the bytes it has to, and every commit is re-parsed and verified (`AGENTS.md`, "Rules").
- **Unsaved edits are never lost**: they survive a reload, a sign-in round trip, a failed save and a file changing on GitHub (kept aside, never overwritten).
- **Security.** The strict CSP in `index.html`; nothing sets HTML from data; secrets (the App's client secret, the Claude key) never reach the browser, a log or the repository; the Worker's routes accept only the editor's exact origins and Tom's account.
- **Private files.** The text of `docs/` files of the site (the Record, the blog sources) never reaches `/describe`.
- **Tests and docs move with the code.** Pure modules stay free of DOM access so the unit tests cover them.

## Reviewing a pull request in GitHub Actions

This section is for the reviewer that `.github/workflows/claude.yml` runs on an `@claude` comment; other sessions can leave it aside.

- **What the PR is.** A branch into `main` with a title saying what it does and a description saying what and why; monthly Dependabot updates come grouped. Check that it does what it says, and nothing it doesn't.
- **Only its own changes.** Review this PR's own diff: `gh pr diff <n>`, or `git diff <base>...HEAD` with the base `gh pr view <n> --json baseRefName` names.
- **Whole files.** Read every changed file in full, with the code that calls what changed, not only the diff's hunks.
- **Found, not in this PR.** Something wrong that the PR doesn't touch goes under its own heading: such finds are fixed in a PR of their own.
- **What you can do here.** Read the repository and its history; `gh pr view`, `gh pr diff`, `gh pr checks`, `git diff`, `git log`, `git blame`. You don't run npm: CI's "Lint, unit and browser tests" check runs `npm audit`, the lint, the unit tests, the Chromium browser suite and the Worker's build on every push to a PR. Read its result (`gh pr checks <n>`) rather than guess.
- **What you don't do.** Push, approve, request changes or merge: Tom does those. Run anything that calls Claude's API or deploys the Worker.
- **How you report.** Findings ranked, the most serious first, each **Major** (a bug, unsaved work lost, a security or privacy hole, a build or test broken) or **Minor**: the file and line, what's wrong, a concrete case where it goes wrong, and a fix. Each line-specific finding is an inline comment of its own, as each is answered and resolved on its own; then one summary comment listing them all, what you read, and what you didn't check. Say how sure you are of a finding you aren't certain of, and what would settle it. Leave alone style the code already uses throughout.
