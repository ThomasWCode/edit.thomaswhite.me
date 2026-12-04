// Prepare media: images and videos made by the site's own workflow
// (.github/workflows/prepare-media.yml and scripts/prepare-media.mjs in the
// site repository), never in the browser, so they match the site's AGENTS.md.
//
// One request: a commit on the scratch branch `editor-media`, made with Tom's
// token, holding main's files plus the sources and media-request.json; a
// dispatch of the workflow there with that commit; the run followed by its
// name ("Prepare media for <commit>"); then media-result.json read from the
// commit the workflow adds ("Prepare media for <commit>" too), which lists each
// file made with its blob SHA. The editor puts those blobs into Tom's Save,
// so no bot commit reaches `edits` or `main`. `editor-media` only ever moves
// forward, so every blob an unsaved file names stays reachable.
//
// The request and result shapes are a contract with the site repository:
// change both together. Pure apart from the client it is given; covered by
// tests/unit/media-flow.test.mjs.

export const REQUEST_FILE = "media-request.json";
export const RESULT_FILE = "media-result.json";
export const RUN_PREFIX = "Prepare media for ";
export const MEDIA_POLL_MS = 15_000;
export const MEDIA_TIMEOUT_MS = 30 * 60_000;

// The workflow's own limits (parseRequest() in scripts/prepare-media.mjs).
export const MAX_ITEMS = 8;
export const MAX_WIDTHS = 8;
export const MIN_WIDTH = 16;
export const MAX_WIDTH = 4096;
const NAME = "[a-z0-9]+(?:-[a-z0-9]+)*";
const IMAGE_SOURCE = new RegExp(`^Images/(${NAME})\\.(?:jpe?g|png|gif|webp)$`);
const VIDEO_SOURCE = new RegExp(`^Images/(${NAME})\\.(?:mp4|mov|webm|m4v)$`);
const OUTPUT = /^Images\/optimized\/[a-z0-9]+(?:-[a-z0-9]+)*\.(?:webp|mp4)$/;
const SHA = /^[0-9a-f]{40}$/;

// A refusal Claude can act on (its request was wrong, or the workflow said why).
export class MediaError extends Error {}

const isWidth = (value) => Number.isInteger(value) && value >= MIN_WIDTH && value <= MAX_WIDTH;

// Claude's items checked as the workflow will check them, so a refusal costs
// no run: [{ source, widths, poster_at?, max_width? }] → the request's items.
export function mediaItems(items) {
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) throw new MediaError(`items must list 1 to ${MAX_ITEMS} files.`);
  const bases = new Map();
  const parsed = items.map((item, index) => {
    const label = `items[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new MediaError(`${label} must be an object.`);
    const { source, widths } = item;
    if (typeof source !== "string") throw new MediaError(`${label}.source must be a path.`);
    const image = source.match(IMAGE_SOURCE);
    const video = source.match(VIDEO_SOURCE);
    if (!image && !video) {
      throw new MediaError(
        `${label}.source must be an image (JPEG, PNG, GIF, WebP) or a video (MP4, MOV, WebM, M4V) directly in Images/, its name lowercase words joined by hyphens: ${source} isn't.`,
      );
    }
    if (!Array.isArray(widths) || !widths.length || widths.length > MAX_WIDTHS || !widths.every(isWidth)) {
      throw new MediaError(`${label}.widths must list 1 to ${MAX_WIDTHS} whole numbers from ${MIN_WIDTH} to ${MAX_WIDTH}.`);
    }
    const base = (image || video)[1];
    if (bases.has(base)) throw new MediaError(`${source} and ${bases.get(base)} share the name ${base}: their files would collide.`);
    bases.set(base, source);
    const out = { kind: image ? "image" : "video", source, widths: [...new Set(widths)].sort((a, b) => a - b) };
    if (video) {
      if (item.poster_at !== undefined) {
        if (typeof item.poster_at !== "number" || !Number.isFinite(item.poster_at) || item.poster_at < 0) throw new MediaError(`${label}.poster_at must be seconds, 0 or more.`);
        out.posterAt = item.poster_at;
      }
      if (item.max_width !== undefined) {
        if (!isWidth(item.max_width)) throw new MediaError(`${label}.max_width must be a whole number from ${MIN_WIDTH} to ${MAX_WIDTH}.`);
        out.maxWidth = item.max_width;
      }
    } else if (item.poster_at !== undefined || item.max_width !== undefined) {
      throw new MediaError(`${label}: poster_at and max_width are for videos only.`);
    }
    return out;
  });
  // A video's posters are named <base>-poster-<width>.webp.
  for (const [base, source] of bases) {
    if (bases.has(`${base}-poster`) && VIDEO_SOURCE.test(source)) {
      throw new MediaError(`${source}'s posters would be named like ${bases.get(`${base}-poster`)}'s files: rename one of them.`);
    }
  }
  return parsed;
}

// media-result.json, checked: its outputs, or the workflow's error as a MediaError.
export function parseResult(text, commit) {
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error(`The workflow's ${RESULT_FILE} isn't valid JSON.`);
  }
  if (!result || typeof result !== "object") throw new Error(`The workflow's ${RESULT_FILE} isn't an object.`);
  if (result.commit !== commit) throw new Error(`The workflow's ${RESULT_FILE} is for another request.`);
  if (typeof result.error === "string") throw new MediaError(`Prepare media couldn't make the files: ${result.error}`);
  if (!Array.isArray(result.outputs)) throw new Error(`The workflow's ${RESULT_FILE} lists no files.`);
  return result.outputs.map((output) => {
    const valid =
      output &&
      typeof output.path === "string" &&
      OUTPUT.test(output.path) &&
      typeof output.sha === "string" &&
      SHA.test(output.sha) &&
      ["image", "poster", "video"].includes(output.kind) &&
      [output.width, output.height, output.bytes].every((value) => Number.isInteger(value) && value > 0);
    if (!valid) throw new Error(`The workflow's ${RESULT_FILE} lists a file the editor can't use.`);
    const { path, sha, kind, width, height, bytes } = output;
    return { path, sha, kind, width, height, bytes, mediaType: path.endsWith(".mp4") ? "video/mp4" : "image/webp" };
  });
}

const abortError = () => new DOMException("Stopped.", "AbortError");

// `client`: github-client.js. `sleep(ms, signal)` and `now()` are given so the
// tests can run the clock.
export function createMediaFlow({ client, target, sleep, now, pollMs = MEDIA_POLL_MS, timeoutMs = MEDIA_TIMEOUT_MS }) {
  const branch = target.mediaBranch;
  const workflow = target.mediaWorkflow;

  // The request commit, appended to editor-media (made from main when the
  // branch is missing). A race with another tab is tried again on its head.
  async function commitRequest({ id, sources, items }) {
    const baseHead = await client.getRef(target.base);
    const { tree: { sha: baseTree } } = await client.getCommit(baseHead);
    const request = { id, items: items.map(({ kind, source, widths, posterAt, maxWidth }) => ({ kind, source, widths, ...(posterAt !== undefined ? { posterAt } : {}), ...(maxWidth !== undefined ? { maxWidth } : {}) })) };
    const tree = await client.createTree({
      baseTree,
      files: [...sources.map(({ path, sha }) => ({ path, sha })), { path: REQUEST_FILE, content: `${JSON.stringify(request, null, 2)}\n` }],
    });
    for (let attempt = 1; ; attempt += 1) {
      const head = await client.getRef(branch);
      const commit = await client.createCommit({ message: `Media request ${id}`, tree, parents: [head ?? baseHead] });
      try {
        if (head) await client.updateRef(branch, commit);
        else if ((await client.createBranch(branch, commit)) !== commit) throw Object.assign(new Error("editor-media was made meanwhile."), { code: "not_fast_forward" });
        return commit;
      } catch (error) {
        if (error?.code === "not_fast_forward" && attempt < 3) continue;
        throw error;
      }
    }
  }

  async function followRun(commit, { onStatus, signal }) {
    const name = `${RUN_PREFIX}${commit}`;
    const started = now();
    let run = null;
    while (now() - started < timeoutMs) {
      await sleep(run ? pollMs : 5_000, signal);
      if (signal?.aborted) throw abortError();
      const runs = await client.listWorkflowRuns(workflow, { branch });
      run = runs.find((item) => item.display_title === name) || null;
      if (run) onStatus({ status: run.status, url: run.html_url });
      if (run && run.status === "completed") return run;
    }
    throw new MediaError(`Prepare media took longer than ${Math.round(timeoutMs / 60_000)} minutes${run ? ` (${run.html_url})` : ""}: nothing was added. Ask Tom to check the run on GitHub.`);
  }

  // The result, read from the workflow's own commit for this request (found by
  // its message), even when the run failed: the error for Claude is there.
  async function readResult(commit, run) {
    const message = `${RUN_PREFIX}${commit}`;
    const commits = await client.listCommits({ sha: branch, path: RESULT_FILE, perPage: 30 });
    const made = commits.find((item) => item.commit.message.trim() === message);
    if (!made) {
      if (run.conclusion === "cancelled") throw new MediaError("GitHub cancelled the Prepare media run (a newer one was queued behind it): ask again.");
      throw new MediaError(`Prepare media failed before it could say why (${run.html_url}). Ask Tom to check the run on GitHub.`);
    }
    const entries = await client.getTreeEntries(made.commit.tree.sha);
    const file = entries.find((entry) => entry.path === RESULT_FILE);
    if (!file) throw new Error(`The workflow's commit has no ${RESULT_FILE}.`);
    return parseResult(await client.getBlobText(file.sha), commit);
  }

  // sources: [{ path, sha }] (blobs already on GitHub); items from mediaItems().
  // onStatus({ phase, status?, url? }) reports progress. Returns
  // { outputs, commit, url }.
  async function request({ sources, items, onStatus = () => {}, signal = null }) {
    if (!branch || !workflow) throw new Error("Prepare media isn't set up for this repository.");
    const id = globalThis.crypto.randomUUID();
    onStatus({ phase: "committing" });
    const commit = await commitRequest({ id, sources, items });
    if (signal?.aborted) throw abortError();
    await client.dispatchWorkflow(workflow, branch, { commit });
    onStatus({ phase: "running" });
    const run = await followRun(commit, { onStatus: (state) => onStatus({ phase: "running", ...state }), signal });
    const outputs = await readResult(commit, run);
    return { outputs, commit, url: run.html_url };
  }

  return { request };
}
