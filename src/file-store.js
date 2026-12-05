// The bytes Ask Claude works with, kept in IndexedDB (sessionStorage holds
// text only, and too little): Tom's uploads to a conversation, and the binary
// working files place_upload makes, until they are saved, rejected or
// discarded. Its own database, so the conversation's (claude-store.js) never
// needs an upgrade. Where IndexedDB is unavailable, both last as long as the tab.
//
// uploads, per target repository (as the conversation is): { blob }, the
//   original, by upload id.
// working, per target and per tab (as the working copies in sessionStorage
//   are): { blob, mediaType, size, width, height, location, at } by path.
//   sweep() drops this tab's files no working copy names any more, and any
//   tab's older than a month (a tab closed with them unsaved). A duplicated
//   tab (editor.js's claimTab) starts with a copy of the files of the tab it
//   came from, under its own id, as its working copies start as theirs.
//
// A record keeps its blob as a Blob where IndexedDB takes one (Chromium,
// Firefox). WebKit can refuse a Blob in a record ("Error preparing Blob/File
// data to be stored", as Safari's private browsing long did, and Playwright's
// WebKit does), so a refused record is put again with its bytes as an
// ArrayBuffer (`bytes`, `bytesType`), and read back as a Blob.

const DATABASE = "siteEditor.files";
const STORES = ["uploads", "working"];
const ABANDONED_MS = 30 * 24 * 60 * 60 * 1000;

// A record with its blob as bytes, or null when it has no blob.
async function asBytes(record) {
  if (!(record.blob instanceof Blob)) return null;
  const { blob, ...rest } = record;
  return { ...rest, bytes: await blob.arrayBuffer(), bytesType: blob.type };
}

// A stored record as the editor uses it: its blob a Blob, however it was kept.
function asRecord(found) {
  if (!found || !(found.bytes instanceof ArrayBuffer)) return found;
  const { bytes, bytesType, ...rest } = found;
  return { ...rest, blob: new Blob([bytes], { type: bytesType }) };
}

// tab: this tab's id, or a promise of { id, copyOf } (copyOf: the tab whose
// files to start with).
export function createFileStore({ indexedDB = globalThis.indexedDB, target, tab, now = () => Date.now() }) {
  const repo = `${target.owner}/${target.repo}:`;
  const memory = { uploads: new Map(), working: new Map() };
  let opening = null;

  const open = () =>
    (opening ??= new Promise((resolve) => {
      if (!indexedDB) return resolve(null);
      try {
        const request = indexedDB.open(DATABASE, 1);
        request.onupgradeneeded = () => {
          for (const name of STORES) if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
        };
        request.onsuccess = () => {
          const database = request.result;
          // Another tab upgrading closes this one's connection, not blocks it.
          database.onversionchange = () => {
            database.close();
            opening = null;
          };
          resolve(database);
        };
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    }));

  async function run(name, mode, action) {
    const database = await open();
    if (!database) return undefined;
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(name, mode);
      const request = action(transaction.objectStore(name));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  // A duplicated tab's copy of the files it came with; nothing else of this
  // store is used until it is made.
  const claimed = Promise.resolve(typeof tab === "string" ? { id: tab } : tab).then(async ({ id, copyOf }) => {
    const prefix = `${repo}${id}:`;
    if (copyOf) {
      const from = `${repo}${copyOf}:`;
      try {
        await run("working", "readwrite", (store) => {
          const request = store.openCursor();
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            if (String(cursor.key).startsWith(from)) store.put(cursor.value, prefix + String(cursor.key).slice(from.length));
            cursor.continue();
          };
          return request;
        });
      } catch {
        // The files show as not kept, and can be discarded.
      }
    }
    return { uploads: repo, working: prefix };
  });

  function part(name) {
    return {
      async get(key) {
        const prefix = (await claimed)[name];
        try {
          const found = await run(name, "readonly", (store) => store.get(prefix + key));
          if (found !== undefined) return asRecord(found);
        } catch {
          // Fall back to what this tab holds.
        }
        return memory[name].get(key) ?? null;
      },
      // False when IndexedDB refused it (full, or unavailable): kept for the tab only.
      async put(key, value) {
        const prefix = (await claimed)[name];
        const record = { ...value, at: now() };
        memory[name].set(key, record);
        try {
          await run(name, "readwrite", (store) => store.put(record, prefix + key));
          return Boolean(await open());
        } catch {
          // A Blob refused (see the top of this file): its bytes instead.
          try {
            const bytes = await asBytes(record);
            if (!bytes) return false;
            await run(name, "readwrite", (store) => store.put(bytes, prefix + key));
            return Boolean(await open());
          } catch {
            return false;
          }
        }
      },
      async remove(key) {
        const prefix = (await claimed)[name];
        memory[name].delete(key);
        try {
          await run(name, "readwrite", (store) => store.delete(prefix + key));
        } catch {
          // Nothing kept to remove.
        }
      },
      // Every key of this part, without its prefix.
      async keys() {
        const prefix = (await claimed)[name];
        try {
          const all = await run(name, "readonly", (store) => store.getAllKeys());
          if (all) return all.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
        } catch {
          // Fall back to what this tab holds.
        }
        return [...memory[name].keys()];
      },
    };
  }

  const uploads = part("uploads");
  const working = part("working");

  return {
    uploads,
    working,
    // Sign out: the conversation's uploads go; placed files stay, as the
    // unsaved edits that name them do.
    async clearUploads() {
      for (const key of await uploads.keys()) await uploads.remove(key);
    },
    // Placed files nothing will save: see the top of this file.
    async sweep(keep) {
      const prefixes = await claimed;
      for (const path of await working.keys()) if (!keep.has(path)) await working.remove(path);
      try {
        await run("working", "readwrite", (store) => {
          const request = store.openCursor();
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            if (String(cursor.key).startsWith(repo) && !String(cursor.key).startsWith(prefixes.working) && now() - (cursor.value?.at ?? 0) > ABANDONED_MS) cursor.delete();
            cursor.continue();
          };
          return request;
        });
      } catch {
        // Tried again at the next start.
      }
    },
  };
}
