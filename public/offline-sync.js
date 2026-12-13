'use strict';
/**
 * نبراس (قسم البنات) — نظام العمل دون إنترنت (Offline-First)
 * IndexedDB + طابور العمليات (Outbox) + مزامنة تلقائية ومنع التكرار (UUID Idempotency)
 */
(function (globalScope) {
  const DB_NAME = 'nibras_girls_offline_v1';
  const DB_VERSION = 1;
  const STORE_CACHE = 'db_cache';
  const STORE_OUTBOX = 'outbox';
  const ALLOWED_SCHOOL = 'GIRLS';
  const MAX_RETRY_ATTEMPTS = 6;
  const DEFAULT_TIMEOUT_MS = 12000;

  const SENSITIVE_KEYS = new Set([
    'password', 'passwordHash', 'password_hash', 'plainPassword', 'plain_password',
    'sessionToken', 'tokenHash', 'token_hash', 'resetToken', 'verificationToken'
  ]);

  function sanitizeForCache(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(sanitizeForCache);
    const out = {};
    for (const k of Object.keys(value)) {
      if (SENSITIVE_KEYS.has(k)) continue;
      out[k] = sanitizeForCache(value[k]);
    }
    return out;
  }

  function makeUUID() {
    try {
      if (globalScope.crypto && typeof globalScope.crypto.randomUUID === 'function') {
        return globalScope.crypto.randomUUID();
      }
    } catch (_) {}
    return 'op-' + 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : ((r & 0x3) | 0x8);
      return v.toString(16);
    });
  }

  function createOfflineManager(deps) {
    const d = deps || {};
    const getIDB = () => d.indexedDB || globalScope.indexedDB;
    const getFetch = () => d.fetch || globalScope.fetch;
    const getNav = () => d.navigator || globalScope.navigator;
    const timeoutMs = Number(d.timeoutMs || DEFAULT_TIMEOUT_MS);

    let dbPromise = null;
    let flushing = false;
    let flushTimer = null;
    let authPaused = false;
    const listeners = new Set();

    // ذاكرة احتياطية سريعة في حال غياب indexedDB أو أثناء فتحه
    const memOutbox = new Map();

    function isOnline() {
      const nav = getNav();
      if (!nav || typeof nav.onLine !== 'boolean') return true;
      return nav.onLine;
    }

    function openDB() {
      const idb = getIDB();
      if (!idb) return Promise.resolve(null);
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve) => {
        try {
          const req = idb.open(DB_NAME, DB_VERSION);
          req.onupgradeneeded = function (ev) {
            const db = ev.target.result;
            if (!db.objectStoreNames.contains(STORE_CACHE)) {
              db.createObjectStore(STORE_CACHE, { keyPath: 'key' });
            }
            if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
              const store = db.createObjectStore(STORE_OUTBOX, { keyPath: 'id' });
              store.createIndex('by_school_created', ['school', 'createdAt'], { unique: false });
            }
          };
          req.onsuccess = function (ev) {
            resolve(ev.target.result);
          };
          req.onerror = function () {
            resolve(null);
          };
        } catch (_) {
          resolve(null);
        }
      });
      return dbPromise;
    }

    function txReq(req) {
      return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('idb_error'));
      });
    }

    async function cacheSet(key, data) {
      const clean = sanitizeForCache(data);
      const db = await openDB();
      if (!db) return false;
      try {
        const tx = db.transaction(STORE_CACHE, 'readwrite');
        await txReq(tx.objectStore(STORE_CACHE).put({
          key: String(key),
          data: clean,
          updatedAt: Date.now()
        }));
        return true;
      } catch (_) {
        return false;
      }
    }

    async function cacheGet(key) {
      const db = await openDB();
      if (!db) return null;
      try {
        const tx = db.transaction(STORE_CACHE, 'readonly');
        const rec = await txReq(tx.objectStore(STORE_CACHE).get(String(key)));
        return rec ? rec.data : null;
      } catch (_) {
        return null;
      }
    }

    async function outboxPut(item) {
      memOutbox.set(item.id, item);
      const db = await openDB();
      if (!db) return item;
      try {
        const tx = db.transaction(STORE_OUTBOX, 'readwrite');
        await txReq(tx.objectStore(STORE_OUTBOX).put(item));
      } catch (_) {}
      return item;
    }

    async function outboxDelete(id) {
      memOutbox.delete(id);
      const db = await openDB();
      if (!db) return;
      try {
        const tx = db.transaction(STORE_OUTBOX, 'readwrite');
        await txReq(tx.objectStore(STORE_OUTBOX).delete(id));
      } catch (_) {}
    }

    async function outboxList(school) {
      const targetSchool = String(school || ALLOWED_SCHOOL).toUpperCase();
      if (targetSchool !== ALLOWED_SCHOOL) return [];
      const db = await openDB();
      let rows = [];
      if (db) {
        try {
          const tx = db.transaction(STORE_OUTBOX, 'readonly');
          const all = await txReq(tx.objectStore(STORE_OUTBOX).getAll());
          rows = Array.isArray(all) ? all.filter(x => x && x.school === targetSchool) : [];
          // مزامنة الذاكرة مع IndexedDB
          for (const r of rows) {
            if (!memOutbox.has(r.id)) memOutbox.set(r.id, r);
          }
        } catch (_) {
          rows = Array.from(memOutbox.values()).filter(x => x && x.school === targetSchool);
        }
      } else {
        rows = Array.from(memOutbox.values()).filter(x => x && x.school === targetSchool);
      }
      rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      return rows;
    }

    async function getStatus(school) {
      const targetSchool = String(school || ALLOWED_SCHOOL).toUpperCase();
      const rows = await outboxList(targetSchool);
      const pendingCount = rows.length;
      const failedCount = rows.filter(r => r.status === 'failed').length;
      const online = isOnline();

      if (failedCount > 0 || authPaused) {
        return {
          state: 'error',
          icon: '🔴',
          label: authPaused
            ? 'انتهت الجلسة — أعيدي تسجيل الدخول (محفوظ محلياً: ' + pendingCount + ')'
            : 'تعذر الإرسال — توجد عمليات معلقة (' + pendingCount + ')',
          pendingCount,
          failedCount,
          online,
          syncing: flushing
        };
      }
      if (pendingCount > 0) {
        return {
          state: 'pending',
          icon: '🟡',
          label: online
            ? 'محفوظ محلياً — بانتظار المزامنة (' + pendingCount + ')'
            : 'غير متصل — محفوظ محلياً (' + pendingCount + ')',
          pendingCount,
          failedCount: 0,
          online,
          syncing: flushing
        };
      }
      if (!online) {
        return {
          state: 'pending',
          icon: '🟡',
          label: 'غير متصل — وضع العمل المحلي',
          pendingCount: 0,
          failedCount: 0,
          online: false,
          syncing: false
        };
      }
      return {
        state: 'ok',
        icon: '🟢',
        label: 'متصل ومتزامن',
        pendingCount: 0,
        failedCount: 0,
        online: true,
        syncing: flushing
      };
    }

    async function notifyStatus() {
      const st = await getStatus(ALLOWED_SCHOOL);
      for (const fn of listeners) {
        try { fn(st); } catch (_) {}
      }
      return st;
    }

    function onStatusChange(fn) {
      if (typeof fn === 'function') listeners.add(fn);
      return () => listeners.delete(fn);
    }

    function scheduleFlush(delayMs) {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (!isOnline() || authPaused) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flush(ALLOWED_SCHOOL).catch(() => {});
      }, typeof delayMs === 'number' ? delayMs : 250);
    }

    async function enqueue(kind, payload, opts) {
      const o = opts || {};
      const school = String(o.school || ALLOWED_SCHOOL).toUpperCase();
      if (school !== ALLOWED_SCHOOL) {
        throw new Error('Cross-school sync blocked: only GIRLS is permitted');
      }
      const item = {
        id: o.id || makeUUID(),
        school,
        kind: String(kind || 'DB_PUT').toUpperCase(),
        endpoint: o.endpoint || ('/api/sync/ops/' + school),
        payload: sanitizeForCache(payload || {}),
        createdAt: Date.now(),
        status: 'pending',
        attempts: 0,
        lastError: ''
      };
      await outboxPut(item);
      await notifyStatus();
      if (isOnline() && !o.deferFlush) {
        scheduleFlush(50);
      }
      return item;
    }

    async function sendItem(item) {
      const fetchFn = getFetch();
      if (typeof fetchFn !== 'function') throw new Error('fetch_unavailable');
      const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const tid = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, timeoutMs) : null;
      try {
        const body = item.kind === 'DB_PUT'
          ? Object.assign({}, item.payload, { opId: item.id })
          : { opId: item.id, kind: item.kind, payload: item.payload };
        const method = item.kind === 'DB_PUT' ? 'PUT' : 'POST';
        const resp = await fetchFn(item.endpoint, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctrl ? ctrl.signal : undefined
        });
        if (resp.status === 401) {
          authPaused = true;
          return { ok: false, auth: true, status: 401, err: 'unauthorized' };
        }
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
          let errMsg = 'http_' + resp.status;
          try {
            const j = await resp.json();
            if (j && j.error) errMsg = String(j.error);
          } catch (_) {}
          return { ok: false, fatal: true, status: resp.status, err: errMsg };
        }
        if (!resp.ok) {
          return { ok: false, retryable: true, status: resp.status, err: 'http_' + resp.status };
        }
        let data = {};
        try { data = await resp.json(); } catch (_) {}
        if (data && data.ok === false) {
          return { ok: false, retryable: true, err: data.error || 'server_rejected' };
        }
        return { ok: true, data };
      } catch (e) {
        const msg = (e && e.name === 'AbortError') ? 'timeout' : ((e && e.message) || 'network_error');
        return { ok: false, retryable: true, err: msg };
      } finally {
        if (tid) clearTimeout(tid);
      }
    }

    async function flush(school) {
      const targetSchool = String(school || ALLOWED_SCHOOL).toUpperCase();
      if (targetSchool !== ALLOWED_SCHOOL) return { ok: false, skipped: true };
      if (flushing || !isOnline() || authPaused) {
        await notifyStatus();
        return { ok: false, skipped: true };
      }
      flushing = true;
      await notifyStatus();
      let synced = 0;
      let failed = 0;
      try {
        const rows = await outboxList(targetSchool);
        for (const item of rows) {
          if (!isOnline() || authPaused) break;
          if (item.status === 'failed' && item.attempts >= MAX_RETRY_ATTEMPTS) {
            failed++;
            continue;
          }
          const res = await sendItem(item);
          if (res.ok) {
            await outboxDelete(item.id);
            synced++;
          } else if (res.auth) {
            item.lastError = '401';
            await outboxPut(item);
            failed++;
            break;
          } else if (res.fatal) {
            item.attempts = MAX_RETRY_ATTEMPTS;
            item.status = 'failed';
            item.lastError = res.err || 'rejected';
            await outboxPut(item);
            failed++;
          } else {
            item.attempts = (item.attempts || 0) + 1;
            item.lastError = res.err || 'network';
            if (item.attempts >= MAX_RETRY_ATTEMPTS) {
              item.status = 'failed';
              failed++;
            } else {
              item.status = 'pending';
            }
            await outboxPut(item);
            if (!isOnline()) break;
            const backoff = Math.min(30000, 1500 * Math.pow(2, item.attempts - 1));
            scheduleFlush(backoff);
            break;
          }
        }
        return { ok: failed === 0, synced, failed };
      } finally {
        flushing = false;
        await notifyStatus();
      }
    }

    async function resumeAndFlush() {
      authPaused = false;
      const rows = await outboxList(ALLOWED_SCHOOL);
      for (const item of rows) {
        if (item.status === 'failed') {
          item.status = 'pending';
          item.attempts = 0;
          await outboxPut(item);
        }
      }
      return flush(ALLOWED_SCHOOL);
    }

    return {
      DB_NAME,
      ALLOWED_SCHOOL,
      makeUUID,
      sanitizeForCache,
      isOnline,
      openDB,
      cacheSet,
      cacheGet,
      enqueue,
      outboxList,
      outboxDelete,
      getStatus,
      onStatusChange,
      notifyStatus,
      scheduleFlush,
      flush,
      resumeAndFlush
    };
  }

  const instance = createOfflineManager();
  if (typeof globalScope.addEventListener === 'function') {
    globalScope.addEventListener('online', function () {
      instance.resumeAndFlush().catch(function () {});
    });
    globalScope.addEventListener('offline', function () {
      instance.notifyStatus().catch(function () {});
    });
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && instance.isOnline()) {
        instance.flush(ALLOWED_SCHOOL).catch(function () {});
      }
    });
  }

  globalScope.NibrasOffline = instance;
  globalScope.createNibrasOfflineManager = createOfflineManager;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createOfflineManager, sanitizeForCache, makeUUID };
  }
})(typeof window !== 'undefined' ? window : globalThis);
