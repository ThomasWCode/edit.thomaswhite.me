import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeGitHub } from "../../dev/fake-github.js";
import { targets } from "../../src/config.js";
import { createGitHubClient, gitBlobSha } from "../../src/github-client.js";
import { BusyError, createPublishFlow, PR_TITLE, prBody, SaveConflictError, summariseChecks } from "../../src/publish-flow.js";
import { readFixture } from "../support/fixtures.mjs";

const target = targets.preview;
const SEED = ["index.html", "programming.html", "physics.html", "gallery.html", "docs/record.md"];

async function setup({ wrapFetch = (fetch) => fetch } = {}) {
  let clock = Date.UTC(2026, 8, 26, 9);
  const now = () => (clock += 1000);
  const fake = await createFakeGitHub({ files: new Map(SEED.map((path) => [path, readFixture(path)])), now });
  const client = createGitHubClient({ target, fetch: wrapFetch(fake.fetch, fake), getAccessToken: async () => "mock-token", now });
  const flow = createPublishFlow({ client, target, sleep: async () => {}, now });
  return { fake, client, flow };
}

async function change(path, from, to, loadedSha, fake, branch = "main") {
  const text = fake.fileAt(branch, path).replace(from, to);
  assert.notEqual(text, fake.fileAt(branch, path), `${from} is in ${path}`);
  return { path, text, loadedSha };
}

const countRequests = (fake, method, pattern) => fake.requests.filter((request) => request.method === method && pattern.test(request.path)).length;

async function untilSettled(flow, rounds = 10) {
  for (let round = 0; round < rounds; round += 1) {
    await flow.refreshChecks();
    if (["publishable", "attention"].includes(flow.state.phase)) return flow.state.phase;
  }
  return flow.state.phase;
}

test("load, save, publish, checks, merge: the whole happy path on a deep page", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  assert.equal(loaded.onBranch, false, "no edits branch yet: loads main");
  assert.equal(flow.state.phase, "ready");

  const edit = await change("physics.html", "Thinking about things", "Thinking about stuff", loaded.files.get("physics.html"), fake);
  const saved = await flow.save([edit], "Edit 1 file in the editor");
  assert.equal(fake.head("edits"), saved.sha, "the first save creates edits and commits to it");
  assert.equal(fake.fileAt("edits", "physics.html"), edit.text);
  assert.equal(fake.fileAt("main", "physics.html"), readFixture("physics.html"), "main is untouched");
  assert.equal(saved.files.get("physics.html"), await gitBlobSha(edit.text));
  assert.equal(flow.state.phase, "ready");
  assert.equal(flow.state.aheadBy, 1, "after a save the flow knows edits is ahead, so Publish can be offered");
  assert.deepEqual(flow.state.changedPaths, ["physics.html"]);
  assert.equal(fake.checkRuns().length, 0, "saving runs nothing on GitHub");

  await flow.publish();
  assert.equal(flow.state.phase, "checking");
  const [pull] = fake.pulls();
  assert.equal(pull.title, "Physics & Ideas: “things” → “stuff”", "a title generated from the change");
  assert.notEqual(pull.title, PR_TITLE);
  assert.equal(pull.head.ref, "edits");
  assert.match(pull.body, /\*\*Physics & Ideas\*\* \(`physics\.html`\)\n\n- “Thinking about things” → “Thinking about stuff”/);
  assert.match(pull.body, /docs\/record\.md/);
  assert.match(pull.body, /<!-- editor:title Physics & Ideas: “things” → “stuff” -->/);
  assert.equal(countRequests(fake, "POST", /dispatches$/), 0, "a deep page needs no baselines and a new PR starts CI itself");
  assert.equal(fake.checkRuns().length, 3, "one CI run: three required jobs");

  assert.equal(await untilSettled(flow), "publishable");
  assert.ok(flow.state.checks.every((check) => check.state === "passed"));
  const result = await flow.merge();
  assert.equal(result.merged, true);
  assert.equal(fake.head("edits"), fake.head("main"), "edits is moved up to the merge, not deleted");
  assert.equal(countRequests(fake, "DELETE", /./), 0);
  assert.equal(flow.state.onBranch, false, "and the tab works as if there were no edits");
  assert.equal(flow.state.aheadBy, 0, "nothing is left to publish");
  assert.deepEqual(flow.state.changedPaths, []);
  assert.equal(fake.fileAt("main", "physics.html"), edit.text);
  assert.deepEqual(fake.commit(fake.head("main")).parents.length, 2, "a merge commit, as the repository's history uses");
  assert.equal(flow.state.phase, "published");
  const deploy = await flow.refreshDeploy();
  assert.ok(deploy, "the Pages deployment of the merge is found");

  const reloaded = await flow.load();
  assert.equal(reloaded.onBranch, false);
  assert.equal(reloaded.head, fake.head("main"));
});

test("the pull request: your note survives saves, a generated title follows them, your own title is kept", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking about stuff", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish({ title: "", note: "Two small fixes." });
  const pull = () => fake.pulls()[0];
  assert.equal(pull().title, "Physics & Ideas: “things” → “stuff”");
  assert.ok(pull().body.startsWith("Two small fixes.\n\n<!-- editor:changes -->\n### Changes"));

  await flow.save([await change("programming.html", "My first language was Lua", "My first language was Lua, then", loaded.files.get("programming.html"), fake)], "two");
  assert.equal(pull().title, "Programming and Physics & Ideas: 2 wording changes", "a generated title follows the branch");
  assert.ok(pull().body.startsWith("Two small fixes.\n\n"), "the note stays");
  assert.match(pull().body, /\*\*Programming\*\* \(`programming\.html`\)[\s\S]*\*\*Physics & Ideas\*\*/);

  await flow.updatePullRequest({ title: "Tidy two sentences", note: "Checked on a phone." });
  assert.equal(pull().title, "Tidy two sentences");
  await flow.save([await change("index.html", "Pick whatever", "Pick anything", loaded.files.get("index.html"), fake)], "three");
  assert.equal(pull().title, "Tidy two sentences", "a title you set is never replaced");
  assert.ok(pull().body.startsWith("Checked on a phone.\n\n"));
  assert.match(pull().body, /\*\*Home\*\* \(`index\.html`\)/);

  // A pull request from before titles were generated gets one on its next save.
  const old = await setup();
  const first = await old.flow.load();
  await old.flow.save([await change("physics.html", "Thinking about things", "Thinking about stuff", first.files.get("physics.html"), old.fake)], "one");
  await old.client.createPr({ title: PR_TITLE, body: "Edits made at https://edit.thomaswhite.me.\n\nPages changed:\n\n- `physics.html`\n" });
  await old.flow.load();
  await old.flow.save([await change("index.html", "Pick whatever", "Pick anything", first.files.get("index.html"), old.fake)], "two");
  const [legacy] = old.fake.pulls();
  assert.equal(legacy.title, "Home and Physics & Ideas: 2 wording changes");
  assert.ok(legacy.body.startsWith("<!-- editor:changes -->"), "the old generated text is not kept as a note");
});

test("the pull request keeps all of your text: below the list, and a title or note changed on GitHub", async () => {
  const { fake, client, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking about stuff", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish({ note: "My note above." });
  const pull = () => fake.pulls()[0];
  const below = "Text added below the list on GitHub.\n\n- with a list";
  await client.updatePr(1, { body: `${pull().body}\n${below}\n`, title: "Title set on GitHub" });

  await flow.save([await change("index.html", "Pick whatever", "Pick anything", loaded.files.get("index.html"), fake, "edits")], "two");
  assert.ok(pull().body.startsWith("My note above.\n\n<!-- editor:changes -->"));
  assert.ok(pull().body.includes(`<!-- /editor:changes -->\n\n${below}\n\nEdits made at`), "your text below the list stays below it, above the footer");
  assert.match(pull().body, /\*\*Home\*\* \(`index\.html`\)/, "the list is refreshed");
  assert.equal(pull().title, "Title set on GitHub");

  // The dialog sends only what was changed in it: null keeps GitHub's title and note.
  await client.updatePr(1, { title: "Changed on GitHub again", body: pull().body.replace("My note above.", "A note changed on GitHub.") });
  await flow.updatePullRequest({ title: null, note: null });
  assert.equal(pull().title, "Changed on GitHub again");
  assert.ok(pull().body.startsWith("A note changed on GitHub.\n\n"));
  assert.ok(pull().body.includes(below));
  await flow.publish({ title: null, note: null });
  assert.equal(pull().title, "Changed on GitHub again", "a Publish onto the open pull request too");
  assert.ok(pull().body.startsWith("A note changed on GitHub.\n\n"));

  // What was changed in the dialog is sent, an emptied note included.
  await flow.updatePullRequest({ title: "Set in the dialog", note: "" });
  assert.equal(pull().title, "Set in the dialog");
  assert.ok(pull().body.startsWith("<!-- editor:changes -->"), "the note was emptied");
  assert.ok(pull().body.includes(below), "your text below the list stays");
});

test("a stale head is fine when only other files changed (the baseline bot's PNGs)", async () => {
  const { fake, flow } = await setup();
  const first = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking a lot", first.files.get("physics.html"), fake)], "one");
  const loadedSha = flow.state.files.get("programming.html");
  await fake.commitAs("edits", { "tests/visual/home.png": "new pixels" }, { bot: true, message: "Regenerate Win32 visual baselines" });
  const edit = await change("programming.html", "I started with Lua", "I began with Lua", loadedSha, fake, "edits");
  const saved = await flow.save([edit], "two");
  assert.equal(fake.head("edits"), saved.sha);
  assert.equal(fake.fileAt("edits", "tests/visual/home.png"), "new pixels", "the bot's commit is kept underneath");
  assert.equal(fake.commit(saved.sha).parents[0].length, 40);
});

test("a file that changed elsewhere since it was loaded is a conflict, not an overwrite", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  const sha = loaded.files.get("physics.html");
  await flow.save([await change("physics.html", "Thinking about things", "Thinking hard", sha, fake)], "one");
  const mySha = flow.state.files.get("physics.html");
  await fake.commitAs("edits", { "physics.html": fake.fileAt("edits", "physics.html").replace("Thinking hard", "Thinking elsewhere") });
  const edit = { path: "physics.html", text: "whatever", loadedSha: mySha };
  await assert.rejects(flow.save([edit], "two"), (error) => error instanceof SaveConflictError && error.conflicts.join() === "physics.html");
  assert.match(fake.fileAt("edits", "physics.html"), /Thinking elsewhere/, "the other change is not overwritten");
});

test("a file renamed or deleted elsewhere since it was loaded is a conflict that names it as gone, and is never recreated", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await fake.commitAs("main", { "physics.html": null, "physics-renamed.html": fake.fileAt("main", "physics.html") });
  const edit = { path: "physics.html", text: readFixture("physics.html").replace("Thinking about things", "Thinking hard"), loadedSha: loaded.files.get("physics.html") };
  const other = await change("index.html", "Pick whatever", "Pick anything", loaded.files.get("index.html"), fake);
  await assert.rejects(
    flow.save([edit, other], "one"),
    (error) => error instanceof SaveConflictError && error.conflicts.join() === "physics.html" && error.gone.join() === "physics.html",
  );
  assert.equal(fake.fileAt("edits", "physics.html"), null, "not recreated");
});

test("searchHistory reads a file's earlier versions, newest first, until one matches", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking once", loaded.files.get("physics.html"), fake)], "one");
  await flow.save([await change("physics.html", "Thinking once", "Thinking twice", flow.state.files.get("physics.html"), fake, "edits")], "two");
  await flow.save([await change("index.html", "Pick whatever", "Pick anything", flow.state.files.get("index.html"), fake, "edits")], "three");
  const seen = [];
  const found = await flow.searchHistory("physics.html", (text) => {
    seen.push(/Thinking (\w+)/.exec(text)[1]);
    return text.includes("Thinking once") ? "once" : null;
  });
  assert.equal(found, "once");
  assert.deepEqual(seen, ["twice", "once"], "newest first, only commits that changed the file, stopping at the match");
  assert.equal(await flow.searchHistory("physics.html", () => null), null);
});

test("a branch that moves between reading and writing is retried from the new head", async () => {
  let raced = false;
  const { fake, flow } = await setup({
    wrapFetch: (fetch, fakeRef) => async (url, init) => {
      if (!raced && init.method === "PATCH" && String(url).endsWith("/git/refs/heads/edits")) {
        raced = true;
        await fakeRef.commitAs("edits", { "gallery.html": fakeRef.fileAt("edits", "gallery.html") + "<!-- elsewhere -->\n" });
      }
      return fetch(url, init);
    },
  });
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking once", loaded.files.get("physics.html"), fake)], "one");
  const edit = await change("physics.html", "Thinking once", "Thinking twice", flow.state.files.get("physics.html"), fake, "edits");
  await flow.save([edit], "two");
  assert.ok(raced);
  assert.equal(fake.fileAt("edits", "physics.html"), edit.text);
  assert.match(fake.fileAt("edits", "gallery.html"), /elsewhere/, "the racing commit survives underneath");
  assert.equal(countRequests(fake, "PATCH", /\/git\/refs\/heads\/edits$/), 3, "one fast-forward per save plus the retry");
});

test("a captured page refreshes the baselines before the pull request, and CI runs once", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("index.html", "Pick whatever sounds a bit interesting.", "Pick anything.", loaded.files.get("index.html"), fake)], "home");
  await flow.publish();
  assert.equal(countRequests(fake, "POST", /update-visual-baselines\.yml\/dispatches$/), 1);
  assert.equal(countRequests(fake, "POST", /ci\.yml\/dispatches$/), 0, "the new PR's own CI covers the bot's commit");
  const head = fake.head("edits");
  assert.equal(fake.commit(head).author.name, "github-actions[bot]");
  assert.deepEqual(flow.state.changedImages.map((image) => image.path), [
    "tests/visual/site.visual.spec.mjs-snapshots/home-desktop-visual-chromium-win32.png",
  ]);
  assert.equal(fake.checkRuns(head).length, 3, "CI ran on the bot's commit, once");
  assert.equal(fake.checkRuns().length, 3);

  // Publishing again with the PR open and nothing new neither re-runs baselines nor CI.
  await flow.publish();
  assert.equal(countRequests(fake, "POST", /dispatches$/), 1);
});

test("an open pull request gets CI on each save, and a bot push gets a ci.yml dispatch", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking one", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish();
  assert.equal(fake.checkRuns().length, 3);
  await flow.save([await change("physics.html", "Thinking one", "Thinking two", flow.state.files.get("physics.html"), fake, "edits")], "two");
  assert.equal(fake.checkRuns().length, 6, "a person's push to the PR branch starts CI");
  assert.equal(flow.state.phase, "checking");
  assert.match(fake.pulls()[0].body, /physics\.html/);

  await flow.save([await change("index.html", "Pick whatever", "Pick anything", flow.state.files.get("index.html"), fake, "edits")], "three");
  await flow.publish();
  assert.equal(countRequests(fake, "POST", /update-visual-baselines\.yml\/dispatches$/), 1);
  assert.equal(countRequests(fake, "POST", /ci\.yml\/dispatches$/), 1, "the bot's commit on an open PR needs CI dispatched");
});

test("a change to a shared stylesheet refreshes the baselines too, and a failed browser job offers new screenshots", async () => {
  const { fake, flow } = await setup();
  await flow.load();
  fake.settings.conclusions["Browser and visual tests"] = "failure";
  // Only a stylesheet changes: no captured page, but their pixels can move.
  await flow.save([{ path: "CSS/extra.css", text: "main { margin: 0; }\n", loadedSha: null }], "one");
  await flow.publish();
  assert.equal(countRequests(fake, "POST", /update-visual-baselines\.yml\/dispatches$/), 1);
  assert.equal(await untilSettled(flow), "attention");
  assert.ok(flow.state.canRefreshScreenshots);
});

test("a failed browser job on a captured page offers new screenshots; a conflict asks for Claude", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  fake.settings.conclusions["Browser and visual tests"] = "failure";
  await flow.save([await change("gallery.html", "My photo gallery", "My photos", loaded.files.get("gallery.html"), fake)], "one");
  await flow.publish();
  assert.equal(await untilSettled(flow), "attention");
  assert.ok(flow.state.canRefreshScreenshots);
  assert.match(flow.state.notice, /Browser and visual tests failed/);

  fake.settings.conclusions["Browser and visual tests"] = "success";
  await flow.refreshScreenshots();
  // The bot's commit starts no workflow, the author check's included: once CI
  // is done, Run author check asks for it.
  assert.equal(fake.statuses(fake.head("edits")).length, 0);
  assert.equal(await untilSettled(flow), "checking");
  assert.equal(flow.state.authorCheckAction, "run");
  assert.match(flow.state.notice, /author-check hasn't run on this commit/);
  await flow.fixAuthorCheck();
  assert.equal(fake.comments(1).at(-1).body, "**author-check fix**\n\n- Nothing needed fixing.\n");
  assert.equal(await untilSettled(flow), "publishable");

  const second = await setup();
  const again = await second.flow.load();
  await second.flow.save([await change("physics.html", "Thinking about things", "Thinking!", again.files.get("physics.html"), second.fake)], "one");
  await second.flow.publish();
  second.fake.settings.conflicts = true;
  assert.equal(await untilSettled(second.flow), "attention");
  assert.match(second.flow.state.notice, /Claude/);
});

test("a failed author check is a check like CI's, and Fix author check comments its fix on the pull request", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  fake.settings.authorCheck = "failure";
  await flow.save([await change("physics.html", "Thinking about things", "Thinking!", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish();
  assert.equal(await untilSettled(flow), "attention");
  const author = flow.state.checks.at(-1);
  assert.deepEqual([author.name, author.state], ["author-check", "failed"]);
  assert.match(author.description, /author is/);
  assert.match(flow.state.notice, /^author-check \(1 problem\(s\): .*\) failed\. Fix author check asks its fix to repair it\.$/);
  assert.equal(flow.state.authorCheckAction, "fix");

  const before = fake.head("edits");
  const runs = fake.checkRuns().length;
  await flow.fixAuthorCheck();
  assert.deepEqual(fake.comments(1).map((comment) => comment.body)[0], "/author-check fix", "one comment, as Tom, with exactly the fix's words");
  assert.equal(fake.comments(1)[0].login, "ThomasWCode");
  assert.equal(flow.state.authorCheckAction, null, "not offered again for the head it was asked for");
  assert.notEqual(fake.head("edits"), before, "the fix rewrote the head");
  assert.equal(fake.fileAt("edits", "physics.html"), fake.fileAt(before, "physics.html"), "with the same files");
  assert.equal(fake.checkRuns().length, runs, "its push starts no CI");

  await flow.refreshChecks();
  assert.equal(flow.state.checks.at(-1).state, "passed");
  assert.equal(flow.state.canStartChecks, true, "Start checks runs CI on the rewritten head");
  await flow.startChecks();
  assert.equal(await untilSettled(flow), "publishable");

  // A save made after the fix lands on the rewritten edits.
  await flow.save([await change("physics.html", "Thinking!", "Thinking again", flow.state.files.get("physics.html"), fake, "edits")], "two");
  assert.match(fake.fileAt("edits", "physics.html"), /Thinking again/);
});

test("an author check that can't be read (no Commit statuses permission: 403, or 404 to hide it) doesn't stop the rest", async () => {
  for (const [status, message] of [[403, "Resource not accessible by integration"], [404, "Not Found"]]) {
    const { fake, flow } = await setup({
      wrapFetch: (fetch) => async (url, init = {}) =>
        /\/commits\/[0-9a-f]+\/status/.test(String(url))
          ? new Response(JSON.stringify({ message }), { status, headers: { "Content-Type": "application/json" } })
          : fetch(url, init),
    });
    const loaded = await flow.load();
    await flow.save([await change("physics.html", "Thinking about things", "Thinking!", loaded.files.get("physics.html"), fake)], "one");
    await flow.publish();
    assert.equal(await untilSettled(flow), "publishable", `${status}: GitHub's own rules still refuse a merge it fails`);
    assert.equal(flow.state.checks.at(-1).state, "unknown");
    assert.match(flow.state.notice, /couldn't be read: the GitHub App needs Commit statuses \(read\)/);
    assert.equal(flow.state.authorCheckAction, null);
  }
});

test("the merge is refused, and checks re-read, when the head moved after they passed", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking now", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish();
  assert.equal(await untilSettled(flow), "publishable");
  await fake.commitAs("edits", { "docs/record.md": fake.fileAt("edits", "docs/record.md") + "\nA new fact.\n" });
  const result = await flow.merge();
  assert.equal(result.merged, false);
  assert.equal(flow.state.phase, "checking");
  assert.equal(fake.pulls()[0].state, "open");
  assert.equal(await untilSettled(flow), "publishable");
  assert.equal((await flow.merge()).merged, true);
});

test("behind main: Update from main merges main into edits and re-runs the checks", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking more", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish();
  await fake.commitAs("main", { "docs/record.md": fake.fileAt("main", "docs/record.md") + "\nMain moved.\n" });
  await flow.refreshChecks();
  assert.equal(flow.state.behindBy, 1);
  await flow.updateFromMain();
  assert.equal(fake.commit(fake.head("edits")).parents.length, 2);
  await flow.refreshChecks();
  assert.equal(flow.state.behindBy, 0);
});

test("saved edits catch up with main when the editor loads, with nothing unsaved and no pull request", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking more", loaded.files.get("physics.html"), fake)], "one");
  await fake.commitAs("main", { "index.html": fake.fileAt("main", "index.html").replace("Pick whatever", "Pick anything") });
  await fake.commitAs("main", { "docs/record.md": `${fake.fileAt("main", "docs/record.md")}\nMain moved.\n` });

  await flow.load();
  assert.equal(flow.state.behindBy, 2, "without autoUpdate, edits is loaded as it is");

  const before = fake.head("edits");
  const pushes = fake.checkRuns().length;
  await flow.load({ autoUpdate: true });
  const merge = fake.commit(fake.head("edits"));
  assert.deepEqual(merge.parents, [before, fake.head("main")], "a merge commit of main into edits");
  assert.equal(merge.message, "Merge main into edits");
  assert.equal(flow.state.behindBy, 0);
  assert.equal(flow.state.head, fake.head("edits"));
  assert.equal(flow.state.files.get("index.html"), await gitBlobSha(fake.fileAt("main", "index.html")), "the pages load as main has them now");
  assert.match(fake.fileAt("edits", "physics.html"), /Thinking more/, "the saves are kept");
  assert.match(flow.state.notice, /Brought main's 2 newer commits into your saved edits/);
  assert.equal(fake.checkRuns().length, pushes, "nothing runs on GitHub for it");
});

test("with a pull request open, loading never merges main in: that runs the checks again", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking more", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish();
  await fake.commitAs("main", { "index.html": fake.fileAt("main", "index.html").replace("Pick whatever", "Pick anything") });
  const head = fake.head("edits");
  await flow.load({ autoUpdate: true });
  assert.equal(fake.head("edits"), head);
  assert.equal(flow.state.behindBy, 1, "Update from main is left to the person");
});

test("a clash with main leaves edits as it was and names the files both changed", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("index.html", "Pick whatever", "Pick something", loaded.files.get("index.html"), fake)], "one");
  await fake.commitAs("main", { "index.html": fake.fileAt("main", "index.html").replace("Pick whatever", "Pick anything") });
  const head = fake.head("edits");
  await flow.load({ autoUpdate: true });
  assert.equal(fake.head("edits"), head, "nothing merged");
  assert.equal(flow.state.behindBy, 1);
  assert.equal(flow.state.phase, "ready", "the editor still opens");
  assert.match(flow.state.notice, /main has changed index\.html too/);
  await assert.rejects(flow.updateFromMain(), /main has changed index\.html too/, "the button says the same");
});

test("a merge that lands with its answer lost is loaded, not missed", async () => {
  let loseAnswer = false;
  const { fake, flow } = await setup({
    wrapFetch: (fetch) => async (url, init = {}) => {
      const response = await fetch(url, init);
      if (loseAnswer && init.method === "POST" && String(url).endsWith("/merges")) {
        loseAnswer = false;
        throw new TypeError("Failed to fetch");
      }
      return response;
    },
  });
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking more", loaded.files.get("physics.html"), fake)], "one");
  await fake.commitAs("main", { "index.html": fake.fileAt("main", "index.html").replace("Pick whatever", "Pick anything") });
  loseAnswer = true;
  await flow.load({ autoUpdate: true });
  assert.equal(fake.commit(fake.head("edits")).parents.length, 2, "GitHub did merge");
  assert.equal(flow.state.head, fake.head("edits"), "and the flow holds the merged head");
  assert.equal(flow.state.files.get("index.html"), await gitBlobSha(fake.fileAt("main", "index.html")));
  assert.equal(flow.state.behindBy, 0);
  assert.match(flow.state.notice, /Brought main's 1 newer commit/);
});

test("a save made to an older version of a file than the flow holds is a conflict, even when edits hasn't moved", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking more", loaded.files.get("physics.html"), fake)], "one");
  await fake.commitAs("main", { "index.html": fake.fileAt("main", "index.html").replace("Pick whatever", "Pick anything") });
  await flow.load();
  const oldIndex = flow.state.files.get("index.html");
  await flow.updateFromMain();
  // The tab's reload failed: its Home page still comes from the old blob.
  const stale = { path: "index.html", text: readFixture("index.html").replace("Pick whatever", "Pick nothing"), loadedSha: oldIndex };
  await assert.rejects(flow.save([stale], "stale"), SaveConflictError, "never an overwrite of main's change");
  assert.match(fake.fileAt("edits", "index.html"), /Pick anything/);
});

test("Update from main without a pull request merges at once, and nothing runs", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking more", loaded.files.get("physics.html"), fake)], "one");
  await fake.commitAs("main", { "index.html": fake.fileAt("main", "index.html").replace("Pick whatever", "Pick anything") });
  await flow.load();
  assert.equal(flow.state.behindBy, 1);
  const pushes = fake.checkRuns().length;
  const result = await flow.updateFromMain();
  assert.equal(result.head, fake.head("edits"));
  assert.equal(fake.commit(fake.head("edits")).parents.length, 2);
  assert.equal(flow.state.behindBy, 0);
  assert.equal(flow.state.files.get("index.html"), await gitBlobSha(fake.fileAt("main", "index.html")));
  assert.equal(fake.checkRuns().length, pushes);
  assert.equal(countRequests(fake, "PUT", /update-branch/), 0, "no pull request, so no Update branch");
});

test("Update from main waits for GitHub's merge to land, then holds the new tree", async () => {
  // GitHub merges a moment after answering 202: edits still reads as before.
  let staleReads = 0;
  let oldHead = null;
  const { fake, flow } = await setup({
    wrapFetch: (fetch, fakeRef) => async (url, init = {}) => {
      if (staleReads > 0 && String(url).endsWith("/git/ref/heads/edits")) {
        staleReads -= 1;
        return new Response(JSON.stringify({ ref: "refs/heads/edits", object: { sha: oldHead, type: "commit" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init.method === "PUT" && String(url).endsWith("/update-branch")) {
        oldHead = fakeRef.head("edits");
        staleReads = 2;
      }
      return fetch(url, init);
    },
  });
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking more", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish();
  await fake.commitAs("main", { "index.html": fake.fileAt("main", "index.html").replace("Pick whatever", "Pick anything") });
  const result = await flow.updateFromMain();
  assert.equal(staleReads, 0, "it waited through the stale reads");
  assert.equal(result.head, fake.head("edits"));
  assert.equal(flow.state.head, fake.head("edits"));
  assert.equal(flow.state.files.get("index.html"), await gitBlobSha(fake.fileAt("edits", "index.html")), "main's change is in the tree it holds");
  assert.equal(flow.state.behindBy, 0);
});

test("one GitHub action at a time; nothing to publish when edits equals main", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  const edit = await change("physics.html", "Thinking about things", "Thinking fast", loaded.files.get("physics.html"), fake);
  const first = flow.save([edit], "one");
  await assert.rejects(flow.save([edit], "again"), BusyError);
  await first;

  const empty = await setup();
  await empty.flow.load();
  await empty.fake.commitAs("main", {});
  await empty.client.createBranch("edits", empty.fake.head("main"));
  const result = await empty.flow.publish();
  assert.equal(result.published, false);
  assert.match(empty.flow.state.notice, /Nothing to publish/);
});

test("a save whose commit landed is a save, even if the follow-up reads fail", async () => {
  let failCompare = false;
  const { fake, flow } = await setup({
    wrapFetch: (fetch) => async (url, init) => {
      if (failCompare && String(url).includes("/compare/")) {
        failCompare = false;
        throw new TypeError("Failed to fetch");
      }
      return fetch(url, init);
    },
  });
  const loaded = await flow.load();
  failCompare = true;
  const edit = await change("physics.html", "Thinking about things", "Thinking, briefly", loaded.files.get("physics.html"), fake);
  const saved = await flow.save([edit], "one");
  assert.equal(fake.head("edits"), saved.sha, "the commit is there");
  assert.equal(flow.state.head, saved.sha);
  assert.match(flow.state.notice, /follow-up/);
});

test("a save retried after its response was lost does not commit the same change twice", async () => {
  let dropResponse = true;
  const { fake, flow } = await setup({
    wrapFetch: (fetch) => async (url, init) => {
      const response = await fetch(url, init);
      if (dropResponse && init.method === "PATCH" && String(url).endsWith("/git/refs/heads/edits")) {
        dropResponse = false;
        throw new TypeError("Failed to fetch"); // GitHub applied it; the answer never arrived
      }
      return response;
    },
  });
  const loaded = await flow.load();
  const edit = await change("physics.html", "Thinking about things", "Thinking, once", loaded.files.get("physics.html"), fake);
  await assert.rejects(flow.save([edit], "one"), (error) => error.code === "network");
  const head = fake.head("edits");
  const commits = fake.requests.filter((request) => request.method === "POST" && request.path === "/git/commits").length;
  const saved = await flow.save([edit], "one again");
  assert.equal(saved.sha, head, "the retry recognises the change as saved");
  assert.equal(fake.head("edits"), head);
  assert.equal(fake.requests.filter((request) => request.method === "POST" && request.path === "/git/commits").length, commits, "no second commit");
  assert.equal(flow.state.onBranch, true, "and the tab knows edits holds it, as after any save");
  assert.equal(flow.state.aheadBy, 1);
});

test("a binary file is saved as a blob by its SHA, in the same commit as the text", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  // A PNG's signature, a NUL and bytes that aren't UTF-8.
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
  const edit = await change("physics.html", "Thinking about things", "Thinking, with a picture", loaded.files.get("physics.html"), fake);
  const image = { path: "images/new/photo.png", bytes, loadedSha: null };
  const saved = await flow.save([edit, image], "a page and its picture");
  assert.deepEqual(fake.fileAt("edits", "images/new/photo.png"), bytes, "the bytes arrive unchanged");
  assert.match(fake.fileAt("edits", "physics.html"), /Thinking, with a picture/);
  assert.equal(saved.files.get("images/new/photo.png"), await gitBlobSha(bytes));
  assert.equal(flow.state.files.get("images/new/photo.png"), await gitBlobSha(bytes));
  assert.equal(countRequests(fake, "POST", /^\/git\/blobs$/), 1, "one blob, for the binary file only");
  assert.equal(countRequests(fake, "POST", /^\/git\/commits$/), 1, "one commit for both");
  // Saved again (its answer lost, say): already there, so nothing is sent.
  await flow.save([image], "again");
  assert.equal(countRequests(fake, "POST", /^\/git\/blobs$/), 1);
  assert.equal(countRequests(fake, "POST", /^\/git\/commits$/), 1);
});

test("a file already on GitHub as a blob (one Prepare media made) is saved by its SHA alone", async () => {
  const { fake, client, flow } = await setup();
  await flow.load();
  const bytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0xff, 0x57, 0x45, 0x42, 0x50]);
  const sha = await client.createBlob(Buffer.from(bytes).toString("base64"));
  const blobs = countRequests(fake, "POST", /^\/git\/blobs$/);
  const saved = await flow.save([{ path: "Images/optimized/talk-480.webp", sha, loadedSha: null }], "a derivative");
  assert.deepEqual(fake.fileAt("edits", "Images/optimized/talk-480.webp"), bytes);
  assert.equal(saved.files.get("Images/optimized/talk-480.webp"), sha);
  assert.equal(flow.state.files.get("Images/optimized/talk-480.webp"), sha);
  assert.equal(countRequests(fake, "POST", /^\/git\/blobs$/), blobs, "no blob sent again");
  assert.equal(fake.commit(fake.head("edits")).author.name, "ThomasWCode", "Tom's own commit");
});

test("a pull request merged or closed on GitHub itself is noticed", async () => {
  const { fake, flow } = await setup();
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking elsewhere", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish();
  await fake.mergeOnGitHub(1);
  await flow.refreshChecks();
  assert.equal(flow.state.phase, "published");
  assert.equal(flow.state.pr, null);
  assert.equal(flow.state.mergedSha, fake.head("main"));
  assert.match(flow.state.notice, /merged on GitHub/);

  // GitHub keeps the merged branch; the next load moves it up to main and reads main.
  assert.ok(fake.head("edits"));
  await fake.commitAs("main", { "docs/record.md": `${fake.fileAt("main", "docs/record.md")}\nPushed from a Claude session.\n` });
  const reloaded = await flow.load();
  assert.equal(fake.head("edits"), fake.head("main"));
  assert.equal(countRequests(fake, "DELETE", /./), 0);
  assert.equal(reloaded.onBranch, false);
  assert.equal(reloaded.head, fake.head("main"));

  // Closed without merging: the saves stay on edits for the next publish.
  const closed = await setup();
  const before = await closed.flow.load();
  await closed.flow.save([await change("physics.html", "Thinking about things", "Thinking again", before.files.get("physics.html"), closed.fake)], "one");
  await closed.flow.publish();
  await closed.fake.closeOnGitHub(1);
  await closed.flow.refreshChecks();
  assert.equal(closed.flow.state.phase, "ready");
  assert.equal(closed.flow.state.pr, null);
  assert.match(closed.flow.state.notice, /closed on GitHub without merging/);
  const kept = await closed.flow.load();
  assert.equal(kept.onBranch, true);
  assert.equal(closed.flow.state.aheadBy, 1);
  assert.equal((await closed.flow.publish()).pr.number, 2, "publishing again opens a new pull request");
});

test("Publish follows the baseline run it dispatched, not an earlier one, even before GitHub lists it", async () => {
  const { fake, client, flow } = await setup();
  const loaded = await flow.load();
  const first = await flow.save([await change("index.html", "Pick whatever", "Pick anything", loaded.files.get("index.html"), fake)], "one");
  // An earlier baseline run on edits, finished moments ago, then a person's save on top.
  await client.dispatchWorkflow(target.baselineWorkflow, target.branch);
  while ((await client.listWorkflowRuns(target.baselineWorkflow, { branch: target.branch }))[0].status !== "completed");
  await flow.save([await change("index.html", "Pick anything", "Pick something", first.files.get("index.html"), fake, "edits")], "two");

  fake.settings.dispatchLag = 2;
  await flow.publish();
  const runs = fake.workflowRuns().filter((run) => run.name === "Update visual baselines");
  assert.equal(runs.length, 2);
  assert.equal(flow.state.baselineRun.url, runs.at(-1).html_url, "the run this Publish dispatched");
  assert.ok(flow.state.changedImages.length > 0, "and its regenerated PNGs");
  assert.equal(fake.pulls()[0].head.sha, fake.head("edits"), "the pull request opened on the new baseline commit");
});

test("the merge keeps edits when another tab saved on top of the merged head", async () => {
  let raceAfterMerge = false;
  const { fake, flow } = await setup({
    wrapFetch: (fetch, fakeRef) => async (url, init) => {
      const response = await fetch(url, init);
      if (raceAfterMerge && init.method === "PUT" && String(url).endsWith("/merge")) {
        raceAfterMerge = false;
        await fakeRef.commitAs("edits", { "docs/record.md": `${fakeRef.fileAt("edits", "docs/record.md")}\nSaved in another tab.\n` });
      }
      return response;
    },
  });
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking twice", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish();
  assert.equal(await untilSettled(flow), "publishable");
  const newer = () => fake.head("edits");
  raceAfterMerge = true;
  const result = await flow.merge();
  assert.equal(result.merged, true);
  assert.equal(result.newerSaves, true);
  assert.ok(newer(), "edits is kept");
  assert.match(fake.fileAt("edits", "docs/record.md"), /Saved in another tab/);
  assert.equal(fake.requests.filter((request) => request.method === "DELETE").length, 0);
  assert.match(flow.state.notice, /newer saves/);
});

test("an edits holding nothing main lacks is moved up, never deleted, and the tab works exactly as with no edits", async () => {
  const shape = (flow) => {
    const { head, onBranch, pr, phase, aheadBy, behindBy, changedPaths, notice } = flow.state;
    return { head, onBranch, pr, phase, aheadBy, behindBy, changedPaths, notice, files: [...flow.state.files] };
  };
  const views = {};
  for (const kind of ["no edits", "edits at main", "edits behind main"]) {
    const { fake, client, flow } = await setup();
    const moveMain = () => fake.commitAs("main", { "docs/record.md": `${fake.fileAt("main", "docs/record.md")}\nA fact from a Claude session.\n` });
    if (kind === "edits at main") await moveMain();
    if (kind !== "no edits") await client.createBranch("edits", fake.head("main"));
    if (kind !== "edits at main") await moveMain();
    const loaded = await flow.load({ autoUpdate: true });
    assert.equal(loaded.onBranch, false, kind);
    views[kind] = shape(flow);
    if (kind !== "no edits") assert.equal(fake.head("edits"), fake.head("main"), `${kind}: moved up to main`);
    if (kind === "edits at main") assert.equal(countRequests(fake, "PATCH", /\/git\/refs\//), 0, "already there: nothing written");

    // A save starts from main's head, as on a new edits, and moves edits up to it.
    const main = fake.head("main");
    const saved = await flow.save([await change("physics.html", "Thinking about things", "Thinking more", loaded.files.get("physics.html"), fake)], "one");
    assert.deepEqual(fake.commit(saved.sha).parents, [main], `${kind}: the save's parent is main's head`);
    assert.equal(fake.head("edits"), saved.sha);
    assert.equal(flow.state.onBranch, true);
    assert.deepEqual([flow.state.aheadBy, flow.state.behindBy], [1, 0]);
    assert.equal(countRequests(fake, "DELETE", /./), 0, `${kind}: nothing deleted`);
  }
  for (const [kind, view] of Object.entries(views)) {
    assert.deepEqual({ ...view, head: null }, { ...views["no edits"], head: null }, `${kind} loads as no edits does`);
  }
});

test("a fast-forward refused for any other reason loses nothing, and the tab still works as with no edits", async () => {
  // GitHub refuses the ref update once (a permission, say), or its answer is lost after it landed.
  for (const failure of ["refused", "answer lost"]) {
    let fail = false;
    const { fake, client, flow } = await setup({
      wrapFetch: (fetch) => async (url, init = {}) => {
        if (fail && init.method === "PATCH" && String(url).endsWith("/git/refs/heads/edits")) {
          fail = false;
          if (failure === "refused") {
            return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403, headers: { "Content-Type": "application/json" } });
          }
          await fetch(url, init);
          throw new TypeError("Failed to fetch");
        }
        return fetch(url, init);
      },
    });
    await client.createBranch("edits", fake.head("main"));
    const behind = fake.head("edits");
    await fake.commitAs("main", { "index.html": fake.fileAt("main", "index.html").replace("Pick whatever", "Pick anything") });
    fail = true;
    const loaded = await flow.load({ autoUpdate: true });
    assert.equal(fail, false, `${failure}: the fast-forward was tried`);
    assert.equal(fake.head("edits"), failure === "refused" ? behind : fake.head("main"), `${failure}: edits as GitHub left it`);
    assert.equal(loaded.onBranch, false);
    assert.equal(loaded.head, fake.head("main"), "the tab loads main");
    assert.equal(flow.state.files.get("index.html"), await gitBlobSha(fake.fileAt("main", "index.html")));

    // Saving a page main changed is no conflict: the save starts from main's head.
    const saved = await flow.save([await change("index.html", "Pick anything", "Pick something", loaded.files.get("index.html"), fake)], "one");
    assert.equal(fake.head("edits"), saved.sha, "edits moved up from where it was to the save");
    assert.deepEqual(fake.commit(saved.sha).parents, [fake.head("main")]);
    assert.equal(countRequests(fake, "DELETE", /./), 0);
  }
});

test("a merge whose fast-forward of edits is refused for another reason still merges, and keeps edits for the next load", async () => {
  let refuse = false;
  const { fake, flow } = await setup({
    wrapFetch: (fetch) => async (url, init = {}) => {
      if (refuse && init.method === "PATCH" && String(url).endsWith("/git/refs/heads/edits")) {
        refuse = false;
        return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403, headers: { "Content-Type": "application/json" } });
      }
      return fetch(url, init);
    },
  });
  const loaded = await flow.load();
  await flow.save([await change("physics.html", "Thinking about things", "Thinking twice", loaded.files.get("physics.html"), fake)], "one");
  await flow.publish();
  assert.equal(await untilSettled(flow), "publishable");
  const merged = fake.head("edits");
  refuse = true;
  const result = await flow.merge();
  assert.equal(result.merged, true);
  assert.equal(result.newerSaves, false, "a refusal that isn't a newer save says so");
  assert.equal(fake.head("edits"), merged, "edits is as it was");
  assert.equal(flow.state.onBranch, false);
  assert.match(flow.state.notice, /^Merged\. /);
  await flow.load();
  assert.equal(fake.head("edits"), fake.head("main"), "the next load moves it up");
  assert.equal(countRequests(fake, "DELETE", /./), 0);
});

test("summariseChecks takes each check's latest run and ignores others", () => {
  const runs = [
    { id: 1, name: "Static contracts and lint", status: "completed", conclusion: "failure" },
    { id: 4, name: "Static contracts and lint", status: "completed", conclusion: "success" },
    { id: 2, name: "Browser and visual tests", status: "in_progress", conclusion: null },
  ];
  const summary = summariseChecks(runs, target.requiredChecks);
  assert.deepEqual(summary.checks.map((check) => check.state), ["passed", "running", "waiting"]);
  assert.equal(summary.passed, false);
  assert.equal(summary.started, true);

  const statuses = [{ context: "author-check", state: "failure", description: "1 problem(s)", target_url: "https://example.test/run" }, { context: "other", state: "success" }];
  const withStatus = summariseChecks([], target.requiredChecks, statuses, ["author-check"]);
  assert.deepEqual(withStatus.checks.at(-1), { name: "author-check", status: true, state: "failed", conclusion: "failure", description: "1 problem(s)", url: "https://example.test/run" });
  assert.equal(withStatus.started, false, "a status alone isn't the checks starting");
  assert.equal(summariseChecks([], [], [{ context: "author-check", state: "pending" }], ["author-check"]).checks[0].state, "running");
  assert.equal(summariseChecks([], [], [], ["author-check"]).checks[0].state, "waiting");
  assert.equal(summariseChecks([], [], null, ["author-check"]).passed, true, "unreadable is left to GitHub");
  assert.match(prBody(["index.html", "docs/record.md"]), /Pages changed:\n\n- `index\.html`\n\nOther files:\n\n- `docs\/record\.md`/);
});
