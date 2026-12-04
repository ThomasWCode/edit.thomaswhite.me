// The bytes Ask Claude works with, kept in IndexedDB (sessionStorage holds
// text only, and too little): Tom's uploads to a conversation, and the binary
// working files place_upload makes, until they are saved, rejected or
// discarded. Its own database, so the conversation's (claude-store.js) never
// needs an upgrade. Keys are per target repository. Where IndexedDB is
// unavailable, both last as long as the tab.
//
// uploads: { id, name, kind, mediaType, size, width, height, duration,
//   location, blob (the original), sent, frames, fileIds }
// working: { path, blob, mediaType, size, width, height, location }

const DATABASE = "siteEditor.files";
const STORES = ["uploads", "working"];

export function createFileStore({ indexedDB = globalThis.indexedDB, target }) {
  const prefix = `${target.owner}/${target.repo}:`;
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

  // Every key of this target in a store, without the prefix.
  async function keys(name) {
    try {
      const all = await run(name, "readonly", (store) => store.getAllKeys());
      if (all) return all.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
    } catch {
      // Fall back to what this tab holds.
    }
    return [...memory[name].keys()];
  }

  function part(name) {
    return {
      async get(key) {
        try {
          const found = await run(name, "readonly", (store) => store.get(prefix + key));
          if (found !== undefined) return found;
        } catch {
          // Fall back to what this tab holds.
        }
        return memory[name].get(key) ?? null;
      },
      // False when IndexedDB refused it (full, or unavailable): kept for the tab only.
      async put(key, value) {
        memory[name].set(key, value);
        try {
          await run(name, "readwrite", (store) => store.put(value, prefix + key));
          return Boolean(await open());
        } catch {
          return false;
        }
      },
      async remove(key) {
        memory[name].delete(key);
        try {
          await run(name, "readwrite", (store) => store.delete(prefix + key));
        } catch {
          // Nothing kept to remove.
        }
      },
      keys: () => keys(name),
    };
  }

  const store = { uploads: part("uploads"), working: part("working") };
  // Sign out: everything of this target goes.
  store.clear = async () => {
    for (const name of STORES) {
      for (const key of await keys(name)) await store[name].remove(key);
      memory[name].clear();
    }
  };
  return store;
}
