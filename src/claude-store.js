// Ask Claude's conversation, kept in IndexedDB so a reload or a sign-in round
// trip doesn't lose it, nor what it has cost so far. sessionStorage (the
// working copies' store) is too small once images are in a conversation.
// One conversation per target repository. Where IndexedDB is unavailable
// (a private window in some browsers) it lasts as long as the tab.

const DATABASE = "siteEditor.claude";
const STORE = "conversations";

export function createConversationStore({ indexedDB = globalThis.indexedDB, target }) {
  const key = `${target.owner}/${target.repo}`;
  let memory = null;
  let opening = null;

  const open = () =>
    (opening ??= new Promise((resolve) => {
      if (!indexedDB) return resolve(null);
      try {
        const request = indexedDB.open(DATABASE, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    }));

  async function run(mode, action) {
    const database = await open();
    if (!database) return undefined;
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  return {
    async load() {
      try {
        return (await run("readonly", (store) => store.get(key))) ?? memory;
      } catch {
        return memory;
      }
    },
    // False when IndexedDB refused it (full, or unavailable): the panel says so.
    async save(conversation) {
      memory = conversation;
      try {
        await run("readwrite", (store) => store.put(conversation, key));
        return Boolean(await open());
      } catch {
        return false;
      }
    },
    async clear() {
      memory = null;
      try {
        await run("readwrite", (store) => store.delete(key));
      } catch {
        // Nothing kept to clear.
      }
    },
  };
}
