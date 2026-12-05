import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeGitHub } from "../../dev/fake-github.js";
import { notes as notesRepo } from "../../src/config.js";
import { createGitHubClient } from "../../src/github-client.js";
import { createNotes, mergeNotes, NOTES_MESSAGE, parseNotes, serialiseNotes } from "../../src/notes.js";

const { branch, path } = notesRepo;
const items = (...lines) => lines.map((line) => ({ text: line.replace(/^x /, ""), done: line.startsWith("x ") }));

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    data,
  };
}

// A notes list over the fake GitHub, with timers that never fire: tests save
// when they choose to.
async function setup({ fake = null, storage = memoryStorage(), isPrivate = true } = {}) {
  fake ??= await createFakeGitHub({ owner: notesRepo.owner, repo: notesRepo.repo, files: new Map([["README.md", "# Editor\n"]]), isPrivate });
  const client = createGitHubClient({ target: notesRepo, fetch: fake.fetch, getAccessToken: async () => "mock-token" });
  const timers = [];
  const notes = createNotes({ client, storage, branch, path, setTimer: (fn) => timers.push(fn), clearTimer: () => {} });
  return { fake, notes, storage, timers };
}

test("a notes file is a Markdown task list, LF with a final newline, read back as written", () => {
  const list = items("Rewrite the Physics intro", "x Fix the gallery caption", "Ask about the TEDx photo");
  const text = serialiseNotes(list);
  assert.equal(text, "# Notes\n\n- [ ] Rewrite the Physics intro\n- [x] Fix the gallery caption\n- [ ] Ask about the TEDx photo\n");
  assert.deepEqual(parseNotes(text), list);
  assert.equal(serialiseNotes([]), "# Notes\n");
  assert.deepEqual(parseNotes("# Notes\n"), []);
  // An item is one line: line breaks and runs of spaces become one space, and an empty one goes.
  assert.equal(serialiseNotes([{ text: "  two\nlines  ", done: false }, { text: "   ", done: true }]), "# Notes\n\n- [ ] two lines\n");
  // Text that looks like Markdown stays the item's text.
  const odd = items("[x] not ticked", "# not a heading", "- [ ] nested");
  assert.deepEqual(parseNotes(serialiseNotes(odd)), odd);
});

test("lines typed on GitHub that aren't task items become items, so nothing is lost", () => {
  assert.deepEqual(parseNotes("# Notes\r\n\r\n* [X] Done on a phone\r\nA plain line\n- a bullet\n\n## A heading\n# Notes\n"), [
    { text: "Done on a phone", done: true },
    { text: "A plain line", done: false },
    { text: "a bullet", done: false },
    { text: "## A heading", done: false },
    { text: "# Notes", done: false },
  ]);
});

test("merging keeps both devices' notes: removals, additions in place, ticks", () => {
  const base = items("a", "b", "c");
  // This device removed b, ticked c, added d after a; the other added e and ticked a.
  assert.deepEqual(mergeNotes(base, items("a", "d", "x c"), items("x a", "b", "c", "e")), items("x a", "d", "x c", "e"));
  // A rewording is a removal and an addition, in the same place.
  assert.deepEqual(mergeNotes(base, items("a", "B!", "c"), items("a", "b", "c", "e")), items("a", "B!", "c", "e"));
  // Both added the same note: it is there once.
  assert.deepEqual(mergeNotes(base, items("a", "b", "c", "same"), items("a", "b", "c", "same")), items("a", "b", "c", "same"));
  // A note the other device removed stays removed, even one this device ticked.
  assert.deepEqual(mergeNotes(base, items("a", "x b", "c"), items("a", "c")), items("a", "c"));
  // An addition first, and one whose neighbours went.
  assert.deepEqual(mergeNotes(base, items("new", "a", "b", "c"), items("c")), items("new", "c"));
  // Repeated texts are counted.
  assert.deepEqual(mergeNotes(items("t", "t"), items("t"), items("t", "t", "u")), items("t", "u"));
  assert.deepEqual(mergeNotes(items("t"), items("t", "t"), items("t")), items("t", "t"));
  // Nothing in common yet: this device's notes join GitHub's.
  assert.deepEqual(mergeNotes([], items("mine"), items("theirs")), items("mine", "theirs"));
});

test("the first note makes the notes branch with notes.md alone; later saves fast-forward it", async () => {
  const { fake, notes, timers } = await setup();
  await notes.load();
  assert.equal(notes.status, "saved");
  assert.equal(fake.head(branch), null, "nothing is written before a note exists");
  notes.add("Rewrite the Physics intro");
  assert.equal(notes.status, "unsaved");
  assert.equal(timers.length, 1);
  await notes.save();
  assert.equal(notes.status, "saved");
  const first = fake.head(branch);
  assert.deepEqual(fake.commit(first).parents, [], "the branch starts on its own, not from main");
  assert.equal(fake.commit(first).message, NOTES_MESSAGE);
  assert.equal(fake.fileAt(branch, path), "# Notes\n\n- [ ] Rewrite the Physics intro\n");
  assert.equal(fake.fileAt(branch, "README.md"), null);

  notes.setDone(0, true);
  notes.add("Check the TEDx date");
  await notes.save();
  const second = fake.head(branch);
  assert.deepEqual(fake.commit(second).parents, [first]);
  assert.equal(fake.fileAt(branch, path), "# Notes\n\n- [x] Rewrite the Physics intro\n- [ ] Check the TEDx date\n");
  assert.equal(fake.head("main") !== second, true, "main is never touched");
});

test("another device's save meanwhile is merged in, never overwritten", async () => {
  const { fake, notes } = await setup();
  await notes.load();
  notes.add("one");
  await notes.save();
  await fake.commitAs(branch, { [path]: "# Notes\n\n- [ ] one\n- [ ] from the phone\n" });
  notes.setDone(0, true);
  notes.add("from the laptop");
  await notes.save();
  assert.equal(notes.status, "saved");
  assert.equal(fake.fileAt(branch, path), "# Notes\n\n- [x] one\n- [ ] from the laptop\n- [ ] from the phone\n");
  assert.deepEqual(notes.items, items("x one", "from the laptop", "from the phone"));
});

test("a reload brings in the other device's notes, and keeps this one's unsaved ones", async () => {
  const storage = memoryStorage();
  const first = await setup({ storage });
  await first.notes.load();
  first.notes.add("saved");
  await first.notes.save();
  first.notes.add("typed, then the tab closed");
  await first.fake.commitAs(branch, { [path]: "# Notes\n\n- [ ] saved\n- [ ] from the phone\n" });

  const again = await setup({ fake: first.fake, storage });
  assert.deepEqual(again.notes.items, items("saved", "typed, then the tab closed"), "shown from this browser at once");
  await again.notes.load();
  assert.equal(again.notes.status, "saved");
  assert.equal(first.fake.fileAt(branch, path), "# Notes\n\n- [ ] saved\n- [ ] typed, then the tab closed\n- [ ] from the phone\n");
});

test("notes are never written to a public repository, and are kept in the browser", async () => {
  const storage = memoryStorage();
  const { fake, notes } = await setup({ storage, isPrivate: false });
  notes.add("private thought");
  await notes.load();
  assert.equal(notes.status, "unsaved");
  assert.equal(notes.problem.code, "public");
  assert.equal(fake.head(branch), null);
  assert.match(storage.getItem("siteEditor.notes.v1"), /private thought/);

  // Made public after loading: the save refuses too.
  fake.settings.isPrivate = true;
  await notes.load();
  assert.equal(notes.status, "saved");
  fake.settings.isPrivate = false;
  notes.add("another");
  await notes.save();
  assert.equal(notes.problem.code, "public");
  assert.equal(fake.fileAt(branch, path), "# Notes\n\n- [ ] private thought\n");
});

test("without the App on the editor's repository, notes wait in the browser", async () => {
  // A fake for another repository: the notes repository answers 404, as GitHub does when the App isn't installed there.
  const fake = await createFakeGitHub({ files: new Map([["index.html", "x\n"]]) });
  const storage = memoryStorage();
  const { notes } = await setup({ fake, storage });
  notes.add("kept");
  await notes.load();
  assert.equal(notes.problem.code, "not_installed");
  assert.match(notes.problem.message, /Install Homepage Site Editor/);
  assert.deepEqual(notes.items, items("kept"));
  // Sign out keeps unsaved notes, and forgets saved ones.
  notes.forgetSaved();
  assert.match(storage.getItem("siteEditor.notes.v1"), /kept/);
});

test("sign out forgets notes GitHub already has", async () => {
  const storage = memoryStorage();
  const { notes } = await setup({ storage });
  await notes.load();
  notes.add("saved");
  await notes.save();
  notes.forgetSaved();
  assert.equal(storage.getItem("siteEditor.notes.v1"), null);
});

test("delete, undo and clearing ticked notes", async () => {
  const { notes } = await setup();
  await notes.load();
  notes.add("a");
  notes.add("b");
  notes.add("c");
  notes.remove(1);
  assert.deepEqual(notes.items, items("a", "c"));
  notes.restore(1, { text: "b", done: false });
  assert.deepEqual(notes.items, items("a", "b", "c"));
  notes.setText(2, "  c, reworded ");
  notes.setText(0, "   ");
  notes.setDone(0, true);
  notes.setDone(2, true);
  notes.clearDone();
  assert.deepEqual(notes.items, items("b"));
});
