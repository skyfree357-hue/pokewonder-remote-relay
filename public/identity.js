'use strict';

(() => {
  const DB_NAME = 'pwhd-mobile-identity-v1';
  const STORE = 'secure';

  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function access(mode, action) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const store = tx.objectStore(STORE);
        const request = action(store);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  }

  async function keyPair() {
    let pair = await access('readonly', store => store.get('mobile-key'));
    if (pair?.privateKey && pair?.publicKey) return pair;
    pair = await PWHDRemoteProtocol.generateSigningKey();
    await access('readwrite', store => store.put(pair, 'mobile-key'));
    return pair;
  }

  function getBinding(publicId) { return access('readonly', store => store.get(`binding:${publicId}`)); }
  function setBinding(publicId, value) { return access('readwrite', store => store.put(value, `binding:${publicId}`)); }
  function removeBinding(publicId) { return access('readwrite', store => store.delete(`binding:${publicId}`)); }

  globalThis.PWHDMobileIdentity = Object.freeze({ keyPair, getBinding, setBinding, removeBinding });
})();
