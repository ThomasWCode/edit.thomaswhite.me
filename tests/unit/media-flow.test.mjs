import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeGitHub } from "../../dev/fake-github.js";
import { targets } from "../../src/config.js";
import { bytesToBase64, createGitHubClient } from "../../src/github-client.js";
import { createMediaFlow, MediaError, mediaItems, parseResult } from "../../src/media-flow.js";
import { readFixture } from "../support/fixtures.mjs";

const target = targets.preview;
const COMMIT = "a".repeat(40);

async function setup() {
  let clock = Date.UTC(2026, 11, 4, 9);
  const now = () => (clock += 1000);
  const fake = await createFakeGitHub({ files: new Map([["index.html", readFixture("index.html")]]), now });
  const client = createGitHubClient({ target, fetch: fake.fetch, getAccessToken: async () => "mock-token", now });
  const media = createMediaFlow({ client, target, sleep: async () => {}, now });
  // A placed photo's bytes, made into a blob as Prepare media does first.
  const sha = await client.createBlob(bytesToBase64(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3)));
  return { fake, client, media, sources: [{ path: "Images/talk.jpg", sha }] };
}

test("Claude's items are checked as the site's workflow checks them, before anything is sent", () => {
  assert.deepEqual(mediaItems([{ source: "Images/talk.jpg", widths: [960, 480, 960] }, { source: "Images/clip.mp4", widths: [480], poster_at: 1.5, max_width: 1280 }]), [
    { kind: "image", source: "Images/talk.jpg", widths: [480, 960] },
    { kind: "video", source: "Images/clip.mp4", widths: [480], posterAt: 1.5, maxWidth: 1280 },
  ]);
  const refused = (items, pattern) => assert.throws(() => mediaItems(items), (error) => error instanceof MediaError && pattern.test(error.message));
  refused([], /1 to 8 files/);
  refused([{ source: "Images/events/talk.jpg", widths: [480] }], /directly in Images\//);
  refused([{ source: "Images/Talk.jpg", widths: [480] }], /lowercase words joined by hyphens/);
  refused([{ source: "Images/talk.svg", widths: [480] }], /isn't/);
  refused([{ source: "Images/talk.jpg", widths: [8] }], /whole numbers from 16 to 4096/);
  refused([{ source: "Images/talk.jpg", widths: [480], poster_at: 1 }], /videos only/);
  refused([{ source: "Images/clip.mp4", widths: [480], max_width: 99999 }], /max_width/);
  refused([{ source: "Images/talk.jpg", widths: [480] }, { source: "Images/talk.png", widths: [480] }], /share the name talk/);
  refused([{ source: "Images/clip.mp4", widths: [480] }, { source: "Images/clip-poster.jpg", widths: [480] }], /posters would be named like/);
});

test("a result is read only for its own request, and the workflow's error reaches Claude", () => {
  const output = { path: "Images/optimized/talk-480.webp", kind: "image", width: 480, height: 360, bytes: 100, sha: "b".repeat(40) };
  assert.deepEqual(parseResult(JSON.stringify({ commit: COMMIT, outputs: [output] }), COMMIT), [{ ...output, mediaType: "image/webp" }]);
  assert.throws(() => parseResult(JSON.stringify({ commit: "c".repeat(40), outputs: [] }), COMMIT), /another request/);
  assert.throws(() => parseResult(JSON.stringify({ commit: COMMIT, error: "Item 1: x.jpg isn't in the request's commit." }), COMMIT), (error) => error instanceof MediaError && /couldn't make the files: Item 1/.test(error.message));
  // Only derivatives, by a real SHA: nothing else can be slipped into a Save.
  for (const bad of [{ path: "index.html" }, { path: "Images/optimized/../CNAME.webp" }, { sha: "not-a-sha" }, { width: 0 }]) {
    assert.throws(() => parseResult(JSON.stringify({ commit: COMMIT, outputs: [{ ...output, ...bad }] }), COMMIT), /a file the editor can't use/);
  }
});

test("a request commits main's files, the source and the request to editor-media as Tom, and returns the workflow's files by SHA", async () => {
  const { fake, media, sources } = await setup();
  const mainHead = fake.head("main");
  const phases = [];
  const { outputs, commit } = await media.request({ sources, items: mediaItems([{ source: "Images/talk.jpg", widths: [480, 960] }]), onStatus: (state) => phases.push(state.phase) });
  assert.deepEqual(phases.slice(0, 2), ["committing", "running"]);
  assert.deepEqual(outputs.map((output) => output.path), ["Images/optimized/talk-480.webp", "Images/optimized/talk-960.webp"]);
  // Each SHA is the blob the bot's commit holds at that path.
  for (const output of outputs) assert.equal(fake.blobShaAt("editor-media", output.path), output.sha);
  // The request commit: on main, with the source by its SHA and the request;
  // main and edits untouched.
  const request = fake.commit(commit);
  assert.deepEqual(request.parents, [mainHead]);
  assert.equal(request.author.name, "ThomasWCode");
  assert.equal(fake.blobShaAt(commit, "Images/talk.jpg"), sources[0].sha);
  assert.equal(fake.fileAt(commit, "index.html"), readFixture("index.html"));
  assert.deepEqual(JSON.parse(fake.fileAt(commit, "media-request.json")).items, [{ kind: "image", source: "Images/talk.jpg", widths: [480, 960] }]);
  assert.equal(fake.head("main"), mainHead);
  assert.equal(fake.head("edits"), null);
  // The dispatch named the commit; the bot's commit sits on top of it.
  const dispatch = fake.requests.find((item) => item.method === "POST" && item.path.endsWith("/dispatches"));
  assert.deepEqual(dispatch.body, { ref: "editor-media", inputs: { commit } });
  assert.deepEqual(fake.commit(fake.head("editor-media")).parents, [commit]);
});

test("each request goes on top of editor-media, so earlier files stay reachable", async () => {
  const { fake, media, sources } = await setup();
  const first = await media.request({ sources, items: mediaItems([{ source: "Images/talk.jpg", widths: [480] }]) });
  const afterFirst = fake.head("editor-media");
  const second = await media.request({ sources, items: mediaItems([{ source: "Images/talk.jpg", widths: [960] }]) });
  assert.deepEqual(fake.commit(second.commit).parents, [afterFirst]);
  assert.ok(fake.ancestors(fake.head("editor-media")).has(first.commit));
});

test("a run that fails, is cancelled or says why gives Claude an answer it can act on", async () => {
  const items = mediaItems([{ source: "Images/talk.jpg", widths: [480] }]);
  {
    const { fake, media, sources } = await setup();
    fake.settings.mediaError = "Images/talk.jpg has no frame at 9 seconds.";
    await assert.rejects(media.request({ sources, items }), (error) => error instanceof MediaError && /couldn't make the files: Images\/talk\.jpg has no frame/.test(error.message));
  }
  {
    const { fake, media, sources } = await setup();
    fake.settings.mediaConclusion = "cancelled";
    await assert.rejects(media.request({ sources, items }), (error) => error instanceof MediaError && /cancelled/.test(error.message));
  }
  {
    const { fake, media, sources } = await setup();
    fake.settings.mediaConclusion = "failure";
    await assert.rejects(media.request({ sources, items }), (error) => error instanceof MediaError && /failed before it could say why \(https:/.test(error.message));
  }
});

test("Stop ends the wait for the run", async () => {
  const { fake, client, sources } = await setup();
  const controller = new AbortController();
  // The run is never listed, so only Stop ends the wait.
  fake.settings.dispatchLag = 1000;
  let polls = 0;
  const sleep = async () => {
    polls += 1;
    if (polls === 3) controller.abort();
  };
  const media = createMediaFlow({ client, target, sleep, now: () => 0 });
  await assert.rejects(media.request({ sources, items: mediaItems([{ source: "Images/talk.jpg", widths: [480] }]), signal: controller.signal }), { name: "AbortError" });
  assert.equal(polls, 3);
});
