/** Tiny IndexedDB key-value store. Can hold CryptoKey objects (non-extractable keys stay in the browser). */
function open(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(dbName, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function idbKv(dbName: string) {
  const run = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> => {
    const db = await open(dbName);
    return new Promise<T>((resolve, reject) => {
      const t = db.transaction('kv', mode);
      const req = fn(t.objectStore('kv'));
      t.oncomplete = () => { resolve(req.result as T); db.close(); };
      t.onerror = () => { reject(t.error); db.close(); };
    });
  };
  return {
    get: <T>(key: string) => run<T | undefined>('readonly', (s) => s.get(key)),
    set: (key: string, value: unknown) => run<void>('readwrite', (s) => s.put(value, key)),
    del: (key: string) => run<void>('readwrite', (s) => s.delete(key)),
  };
}
