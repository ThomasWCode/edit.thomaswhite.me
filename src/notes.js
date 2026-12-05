// Tom's notes to himself: a checklist of things to do or change on the site,
// kept as a Markdown task list in `notes.md` on the `notes` branch of the
// editor's own private repository (`notes` in config.js), so every device
// sees the same list. Nothing here touches the DOM (notes-panel.js draws it).
//
// The branch holds only that file and is never merged: no workflow runs on a
// push to it, and GitHub Pages serves this repository's `main` only. Every
// change is mirrored to localStorage at once and saved shortly after, so a
// note survives a reload, a lost connection or a failed save. Another device's
// save meanwhile is merged in, item by item, never overwritten.

export const NOTES_HEADING = "# Notes";
export const NOTES_MESSAGE = "Update notes";
export const STORAGE_KEY = "siteEditor.notes.v1";
const SAVE_ATTEMPTS = 3;

// One line of text: an item never holds a line break.
export const cleanText = (text) => String(text).replace(/\s+/g, " ").trim();

const ITEM = /^\s*[-*+]\s+\[([ xX])\]\s?(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;

// The items in a notes file. A task line (`- [ ] …`, `- [x] …`) is an item;
// the file's own heading line is skipped; any other line with text (one typed
// on GitHub, say) becomes an unticked item of that text, so nothing in the
// file is lost when the editor next saves it.
export function parseNotes(text) {
  const items = [];
  let headingSeen = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (!headingSeen && line.trim() === NOTES_HEADING) {
      headingSeen = true;
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const text = cleanText(item[2]);
      if (text) items.push({ text, done: item[1] !== " " });
      continue;
    }
    const bullet = BULLET.exec(line);
    const text = cleanText(bullet ? bullet[1] : line);
    if (text) items.push({ text, done: false });
  }
  return items;
}

// The file for a list of items: LF endings and a final newline.
export function serialiseNotes(items) {
  const lines = items.map((item) => `- [${item.done ? "x" : " "}] ${cleanText(item.text)}`).filter((line) => !line.endsWith("] "));
  return lines.length ? `${NOTES_HEADING}\n\n${lines.join("\n")}\n` : `${NOTES_HEADING}\n`;
}

const sameItems = (a, b) => serialiseNotes(a) === serialiseNotes(b);

// Counts of each text in a list.
function counts(items) {
  const map = new Map();
  for (const item of items) map.set(item.text, (map.get(item.text) || 0) + 1);
  return map;
}

// Each text's tick states, in the order its occurrences come.
function doneByOccurrence(items) {
  const map = new Map();
  for (const item of items) {
    if (!map.has(item.text)) map.set(item.text, []);
    map.get(item.text).push(item.done);
  }
  return map;
}

// Merges this device's list (`mine`) into another device's (`theirs`), both
// made from `base`. Items are told apart by their text. What this device
// removed goes, what it added is put after the item it follows here (or
// first), and what it ticked or unticked is ticked or unticked there; anything
// else is as `theirs` has it. Rewording an item is a removal and an addition.
export function mergeNotes(base, mine, theirs) {
  const result = theirs.map((item) => ({ ...item }));
  const baseCounts = counts(base);
  const mineCounts = counts(mine);

  // Removed here: as many of each text as this device dropped.
  for (const [text, count] of baseCounts) {
    let removed = count - (mineCounts.get(text) || 0);
    for (let index = result.length - 1; index >= 0 && removed > 0; index -= 1) {
      if (result[index].text === text) {
        result.splice(index, 1);
        removed -= 1;
      }
    }
  }

  // Ticked or unticked here: each occurrence of a text on its own, the nth in
  // base against the nth here, applied to the nth in the result.
  const baseDone = doneByOccurrence(base);
  const mineDone = doneByOccurrence(mine);
  const resultSeen = new Map();
  for (const item of result) {
    const occurrence = resultSeen.get(item.text) || 0;
    resultSeen.set(item.text, occurrence + 1);
    const was = baseDone.get(item.text)?.[occurrence];
    const now = mineDone.get(item.text)?.[occurrence];
    if (was !== undefined && now !== undefined && was !== now) item.done = now;
  }

  // Added here: placed after the item before it here, if the result has it.
  const seen = new Map();
  for (let index = 0; index < mine.length; index += 1) {
    const item = mine[index];
    const occurrence = (seen.get(item.text) || 0) + 1;
    seen.set(item.text, occurrence);
    if (occurrence <= (baseCounts.get(item.text) || 0)) continue;
    const present = result.filter((other) => other.text === item.text).length;
    if (present >= occurrence) continue;
    let at = 0;
    for (let before = index - 1; before >= 0; before -= 1) {
      const found = result.findLastIndex((other) => other.text === mine[before].text);
      if (found !== -1) {
        at = found + 1;
        break;
      }
    }
    result.splice(at, 0, { ...item });
  }
  return result;
}

// Where the `occurrence`th (from 0) note of `text` is in `items` now, or -1:
// the panel names a note this way, since another device's notes merged in
// meanwhile move indexes.
export function indexOfNote(items, text, occurrence) {
  let seen = 0;
  for (let index = 0; index < items.length; index += 1) {
    if (items[index].text !== text) continue;
    if (seen === occurrence) return index;
    seen += 1;
  }
  return -1;
}

// What the panel says about where the notes stand.
export const NOTES_STATES = {
  loading: "Loading…",
  saved: "Saved",
  unsaved: "Not saved yet",
  saving: "Saving…",
};

// The notes as one device holds them, synced with GitHub through `client`
// (github-client.js for the notes repository). `storage` is localStorage (or
// a stand-in). `delayMs` is how long after the last change a save starts.
// `watchStorage(listener)` calls `listener()` when another tab writes
// STORAGE_KEY (the window's `storage` event) and returns a function that stops.
export function createNotes({ client, storage, branch, path, delayMs = 1000, setTimer = setTimeout, clearTimer = clearTimeout, watchStorage = null }) {
  const listeners = new Set();
  // `base`: the list and branch head last read from or saved to GitHub
  // (head null: no branch yet), and `at`, when; `items`: this device's list.
  let state = parseStored(readStorage()) || { items: [], base: null };
  // The list storage last held that this tab's list includes: what this tab
  // and the others last agreed on, so another tab's write is merged against it.
  // Storage is read before each write (store()), so no tab writes over a list
  // it hasn't merged in.
  let shared = state.items;
  let written = readStorage();
  let status = "loading";
  // A problem to show ({ code, message }), or null.
  let problem = null;
  let saving = false;
  let timer = null;
  let loaded = false;
  // Set at Sign out: nothing is written to storage after it, not even by a
  // response GitHub sends later.
  let stopped = false;

  function readStorage() {
    try {
      return storage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  }

  function parseStored(text) {
    try {
      const stored = JSON.parse(text || "null");
      if (!stored || !Array.isArray(stored.items)) return null;
      return { items: stored.items, base: stored.base || null };
    } catch {
      return null;
    }
  }

  function store() {
    if (stopped) return;
    catchUp();
    const text = JSON.stringify(state);
    if (text !== written) {
      try {
        storage.setItem(STORAGE_KEY, text);
        written = text;
      } catch {
        // The list still lives in memory, and saves to GitHub.
        return;
      }
    }
    shared = state.items;
  }

  // The later of two GitHub bases, by when each was read or saved (the tabs
  // share a clock); the head breaks a tie, so two tabs always pick the same one.
  function newerBase(mine, theirs) {
    if (!mine || !theirs) return mine || theirs;
    const [a, b] = [mine.at || 0, theirs.at || 0];
    return b > a || (b === a && String(theirs.head) > String(mine.head)) ? theirs : mine;
  }

  // Merges in what storage holds if another tab wrote it since this tab last
  // read or wrote: its changes since the list both last agreed on join this
  // tab's. Returns whether it did.
  function catchUp() {
    const text = readStorage();
    if (text === written) return false;
    const theirs = parseStored(text);
    if (!theirs) return false;
    written = text;
    state = { items: mergeNotes(shared, state.items, theirs.items), base: newerBase(state.base, theirs.base) };
    shared = theirs.items;
    return true;
  }

  // Another tab wrote its list. What storage holds now is read, not the
  // event's value: events can come after storage has moved on, and merging a
  // stale one would undo a change.
  function adopt() {
    if (stopped || !catchUp()) return;
    store();
    // Saved here too if GitHub lacks it, in case the other tab closes first;
    // if both save, the second finds GitHub has it already.
    if (loaded && dirty()) schedule();
    else if (loaded && !saving && timer === null && !problem) status = "saved";
    notify();
  }

  // A save `delayMs` after the last change.
  function schedule() {
    status = "unsaved";
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      save();
    }, delayMs);
  }
  const stopWatching = watchStorage ? watchStorage(adopt) : () => {};

  const dirty = () => !state.base || !sameItems(state.items, state.base.items);

  function notify() {
    for (const listener of listeners) listener();
  }

  function setStatus(next, nextProblem = null) {
    status = next;
    problem = nextProblem;
    notify();
  }

  // GitHub's list now: { head, items }.
  async function readRemote() {
    const head = await client.getRef(branch);
    if (!head) return { head: null, items: [] };
    const { files } = await client.getCommitTree(head);
    const sha = files.get(path);
    return { head, items: sha ? parseNotes(await client.getBlobText(sha)) : [] };
  }

  // Brings GitHub's list in: this device's changes since `base` are kept on top.
  function takeRemote(remote) {
    const mine = state.items;
    const base = state.base ? state.base.items : [];
    state = { items: state.base || mine.length ? mergeNotes(base, mine, remote.items) : remote.items, base: { ...remote, at: Date.now() } };
    store();
  }

  function explain(error) {
    if (error && error.code === "not_found") {
      return { code: "not_installed", message: "Install Homepage Site Editor on the editor's repository to keep notes on GitHub. They are kept in this browser until then." };
    }
    if (error && error.code === "public") return { code: "public", message: error.message };
    if (error && error.code === "network") return { code: "network", message: "No connection to GitHub: your notes are kept in this browser and saved once it answers." };
    if (error && error.code === "rate_limited") return { code: "rate_limited", message: "GitHub's rate limit: your notes are kept in this browser; try again later." };
    return { code: (error && error.code) || "error", message: `Your notes couldn't be saved: ${(error && error.message) || error}. They are kept in this browser.` };
  }

  // The notes repository must be private: the notes are Tom's own. A public
  // one is refused, and nothing is written to it.
  async function checkPrivate() {
    const repo = await client.getRepo();
    if (repo.private !== true) {
      const error = new Error("The editor's repository is public, so notes are not saved to it. They are kept in this browser until it is private again.");
      error.code = "public";
      throw error;
    }
  }

  async function load() {
    setStatus("loading");
    try {
      await checkPrivate();
      takeRemote(await readRemote());
      loaded = true;
      if (dirty()) await save();
      else setStatus("saved");
    } catch (error) {
      setStatus("unsaved", explain(error));
    }
  }

  // One commit of the list on the branch, fast-forward only. Returns the new head.
  async function commit(head, text) {
    if (head) return (await client.commitFiles({ branch, parentSha: head, files: [{ path, content: text }], message: NOTES_MESSAGE })).sha;
    // The branch's first commit has no parent, so the branch holds the notes alone.
    const tree = await client.createTree({ baseTree: undefined, files: [{ path, content: text }] });
    const sha = await client.createCommit({ message: NOTES_MESSAGE, tree, parents: [] });
    const created = await client.createBranch(branch, sha);
    if (created !== sha) {
      const error = new Error("Another device made the notes branch first.");
      error.code = "not_fast_forward";
      throw error;
    }
    return sha;
  }

  async function save() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    if (saving || !loaded) return;
    if (!dirty()) {
      setStatus("saved");
      return;
    }
    saving = true;
    setStatus("saving");
    try {
      for (let attempt = 1; ; attempt += 1) {
        if (stopped) return;
        const items = state.items.map((item) => ({ ...item }));
        try {
          await checkPrivate();
          const head = await commit(state.base.head, serialiseNotes(items));
          state = { items: state.items, base: { head, items, at: Date.now() } };
          store();
          break;
        } catch (error) {
          // Another device saved meanwhile: merge its list in and try again.
          if (error && error.code === "not_fast_forward" && attempt < SAVE_ATTEMPTS) {
            takeRemote(await readRemote());
            // GitHub has every change already (another tab saved them): no commit.
            if (!dirty()) break;
            continue;
          }
          throw error;
        }
      }
      saving = false;
      // Changed again while GitHub answered.
      if (dirty()) await save();
      else setStatus("saved");
    } catch (error) {
      saving = false;
      setStatus("unsaved", explain(error));
    }
  }

  // Every change: mirrored at once, saved `delayMs` after the last one.
  function change(items) {
    state = { ...state, items: items.map((item) => ({ text: cleanText(item.text), done: Boolean(item.done) })).filter((item) => item.text) };
    store();
    if (loaded) schedule();
    notify();
  }

  return {
    get items() {
      return state.items.map((item) => ({ ...item }));
    },
    get status() {
      return status;
    },
    get problem() {
      return problem;
    },
    get dirty() {
      return dirty();
    },
    load,
    save,
    add(text) {
      const clean = cleanText(text);
      if (clean) change([...state.items, { text: clean, done: false }]);
    },
    setDone(index, done) {
      change(state.items.map((item, at) => (at === index ? { ...item, done } : item)));
    },
    setText(index, text) {
      if (!cleanText(text)) return;
      change(state.items.map((item, at) => (at === index ? { ...item, text } : item)));
    },
    remove(index) {
      change(state.items.filter((item, at) => at !== index));
    },
    // Puts a deleted item back where it was (Undo).
    restore(index, item) {
      const items = [...state.items];
      items.splice(Math.min(index, items.length), 0, item);
      change(items);
    },
    clearDone() {
      change(state.items.filter((item) => !item.done));
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // Sign out: a list GitHub already has leaves this browser; unsaved notes
    // stay. Nothing is written after it, so a response that comes later, or
    // another tab's write, can't put the notes back.
    forgetSaved() {
      stopped = true;
      stopWatching();
      if (timer !== null) clearTimer(timer);
      timer = null;
      if (!dirty()) {
        try {
          storage.removeItem(STORAGE_KEY);
        } catch {
          // Nothing to remove.
        }
      }
    },
  };
}
