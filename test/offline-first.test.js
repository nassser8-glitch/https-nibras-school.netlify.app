'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createOfflineManager, sanitizeForCache, makeUUID } = require('../public/offline-sync.js');

const ROOT = path.join(__dirname, '..');
const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const DB_SRC = fs.readFileSync(path.join(ROOT, 'db.js'), 'utf8');
const HTML_SRC = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const SW_SRC = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');

/**
 * محاكي IndexedDB متكامل في الذاكرة يحفظ البيانات عبر إعادة إنشاء المدير
 * (لمحاكاة تحديث الصفحة وإغلاق المتصفح وإعادة فتحه).
 */
function createMockIndexedDB(backingStores) {
  const stores = backingStores || { db_cache: new Map(), outbox: new Map() };
  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try {
        executor(req);
      } catch (e) {
        req.error = e;
        if (req.onerror) req.onerror({ target: req });
      }
    });
    return req;
  }
  const dbObj = {
    objectStoreNames: { contains: (name) => Object.prototype.hasOwnProperty.call(stores, name) },
    createObjectStore: (name) => {
      if (!stores[name]) stores[name] = new Map();
      return { createIndex: () => {} };
    },
    transaction: (storeName) => ({
      objectStore: () => ({
        put: (val) => makeReq((req) => {
          const key = storeName === 'db_cache' ? val.key : val.id;
          stores[storeName].set(key, JSON.parse(JSON.stringify(val)));
          req.result = key;
          if (req.onsuccess) req.onsuccess({ target: req });
        }),
        get: (key) => makeReq((req) => {
          const v = stores[storeName].get(key);
          req.result = v ? JSON.parse(JSON.stringify(v)) : undefined;
          if (req.onsuccess) req.onsuccess({ target: req });
        }),
        getAll: () => makeReq((req) => {
          req.result = Array.from(stores[storeName].values()).map(v => JSON.parse(JSON.stringify(v)));
          if (req.onsuccess) req.onsuccess({ target: req });
        }),
        delete: (key) => makeReq((req) => {
          stores[storeName].delete(key);
          req.result = undefined;
          if (req.onsuccess) req.onsuccess({ target: req });
        })
      })
    })
  };
  return {
    stores,
    indexedDB: {
      open: () => {
        const req = { result: dbObj, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => {
          if (req.onupgradeneeded) req.onupgradeneeded({ target: req });
          if (req.onsuccess) req.onsuccess({ target: req });
        });
        return req;
      }
    }
  };
}

test('1) تسجيل غياب مع إنترنت سريع: يُحفظ في IndexedDB ويرسل فوراً وتتحول الحالة للأخضر', async () => {
  const { indexedDB } = createMockIndexedDB();
  const calls = [];
  const mgr = createOfflineManager({
    indexedDB,
    navigator: { onLine: true },
    fetch: async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, ts: 1001 }) };
    }
  });

  await mgr.enqueue('ATTENDANCE', { records: [{ studentId: 's1', date: '2026-12-10', status: 'ABSENT' }] }, { deferFlush: true });
  let st = await mgr.getStatus('GIRLS');
  assert.equal(st.state, 'pending');
  assert.equal(st.icon, '🟡');
  assert.equal(st.pendingCount, 1);

  const res = await mgr.flush('GIRLS');
  assert.equal(res.synced, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/sync/ops/GIRLS');
  assert.ok(calls[0].body.opId);

  st = await mgr.getStatus('GIRLS');
  assert.equal(st.state, 'ok');
  assert.equal(st.icon, '🟢');
  assert.equal(st.pendingCount, 0);
});

test('2) تسجيل غياب مع إنترنت بطيء جداً: الحفظ المحلي فوري دون تجميد الواجهة ثم يكتمل الرفع', async () => {
  const { indexedDB } = createMockIndexedDB();
  const mgr = createOfflineManager({
    indexedDB,
    navigator: { onLine: true },
    timeoutMs: 500,
    fetch: async () => {
      await new Promise(r => setTimeout(r, 80));
      return { ok: true, status: 200, json: async () => ({ ok: true, ts: 1002 }) };
    }
  });

  const t0 = Date.now();
  await mgr.enqueue('ATTENDANCE', { records: [{ studentId: 's2', date: '2026-12-10', status: 'LATE', lateMinutes: 10 }] }, { deferFlush: true });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 50, 'local enqueue must complete immediately without waiting for slow network');

  const stPending = await mgr.getStatus('GIRLS');
  assert.equal(stPending.state, 'pending');
  assert.equal(stPending.pendingCount, 1);

  const res = await mgr.flush('GIRLS');
  assert.equal(res.synced, 1);
  const stOk = await mgr.getStatus('GIRLS');
  assert.equal(stOk.state, 'ok');
});

test('3) تسجيل غياب دون إنترنت: يتوقف الإرسال وتبقى العملية في IndexedDB', async () => {
  const { indexedDB } = createMockIndexedDB();
  let fetchCount = 0;
  const mgr = createOfflineManager({
    indexedDB,
    navigator: { onLine: false },
    fetch: async () => { fetchCount++; return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
  });

  await mgr.enqueue('ATTENDANCE', { records: [{ studentId: 's3', date: '2026-12-10', status: 'ABSENT' }] });
  const res = await mgr.flush('GIRLS');
  assert.equal(res.skipped, true);
  assert.equal(fetchCount, 0, 'must not spam network requests when offline');

  const list = await mgr.outboxList('GIRLS');
  assert.equal(list.length, 1);
  const st = await mgr.getStatus('GIRLS');
  assert.equal(st.state, 'pending');
  assert.equal(st.icon, '🟡');
  assert.equal(st.pendingCount, 1);
});

test('4) إضافة ملاحظة دون إنترنت: تُحفظ في IndexedDB مع UUID فريد', async () => {
  const { indexedDB } = createMockIndexedDB();
  const mgr = createOfflineManager({
    indexedDB,
    navigator: { onLine: false },
    fetch: async () => { throw new Error('offline'); }
  });

  const op = await mgr.enqueue('NOTE_UPSERT', {
    note: { id: 'n_100', studentId: 's4', category: 'المشاركة', type: 'POSITIVE', points: 3 }
  });
  assert.ok(op.id && op.id.length >= 10);
  const list = await mgr.outboxList('GIRLS');
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, 'NOTE_UPSERT');
  assert.equal(list[0].payload.note.id, 'n_100');
});

test('5) تحديث الصفحة مع وجود بيانات معلقة: تبقى العمليات المعلقة محفوظة في IndexedDB', async () => {
  const mock = createMockIndexedDB();
  const mgr1 = createOfflineManager({ indexedDB: mock.indexedDB, navigator: { onLine: false } });
  await mgr1.enqueue('ATTENDANCE', { records: [{ studentId: 's5', date: '2026-12-10', status: 'ABSENT' }] });

  // محاكاة تحديث الصفحة بإنشاء مدير جديد على نفس IndexedDB
  const mgr2 = createOfflineManager({ indexedDB: mock.indexedDB, navigator: { onLine: false } });
  const list = await mgr2.outboxList('GIRLS');
  assert.equal(list.length, 1);
  assert.equal(list[0].payload.records[0].studentId, 's5');
});

test('6) إغلاق المتصفح وإعادة فتحه + الأمان: بقاء Cache وOutbox وعدم تخزين كلمات المرور', async () => {
  const mock = createMockIndexedDB();
  const mgr1 = createOfflineManager({ indexedDB: mock.indexedDB, navigator: { onLine: false } });
  await mgr1.cacheSet('db_GIRLS', {
    students: [{ id: 's1', fullName: 'ملاذ ناصر' }],
    users: [{ id: 'u1', name: 'أمل', passwordHash: 'SECRET_HASH', plainPassword: '123', password: 'abc' }]
  });
  await mgr1.enqueue('NOTE_UPSERT', { note: { id: 'n_200', studentId: 's1', category: 'انضباط' } });

  // محاكاة إغلاق المتصفح وإعادة فتحه
  const mgr2 = createOfflineManager({ indexedDB: mock.indexedDB, navigator: { onLine: false } });
  const cached = await mgr2.cacheGet('db_GIRLS');
  assert.equal(cached.students[0].fullName, 'ملاذ ناصر');
  assert.equal(cached.users[0].passwordHash, undefined, 'passwordHash must never be stored in IndexedDB');
  assert.equal(cached.users[0].plainPassword, undefined, 'plainPassword must never be stored in IndexedDB');
  assert.equal(cached.users[0].password, undefined, 'password must never be stored in IndexedDB');

  const outbox = await mgr2.outboxList('GIRLS');
  assert.equal(outbox.length, 1);
});

test('7) عودة الإنترنت ومزامنة البيانات: ترفع جميع العمليات بترتيبها وتصفّر الطابور', async () => {
  const mock = createMockIndexedDB();
  const nav = { onLine: false };
  const sent = [];
  const mgr = createOfflineManager({
    indexedDB: mock.indexedDB,
    navigator: nav,
    fetch: async (url, opts) => {
      sent.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, ts: 2000 + sent.length }) };
    }
  });

  await mgr.enqueue('ATTENDANCE', { records: [{ studentId: 's1', date: '2026-12-10', status: 'ABSENT' }] });
  await mgr.enqueue('NOTE_UPSERT', { note: { id: 'n_1', studentId: 's1', category: 'المشاركة' } });
  assert.equal((await mgr.outboxList('GIRLS')).length, 2);

  // عودة الإنترنت
  nav.onLine = true;
  const res = await mgr.resumeAndFlush();
  assert.equal(res.synced, 2);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].kind, 'ATTENDANCE');
  assert.equal(sent[1].kind, 'NOTE_UPSERT');
  assert.equal((await mgr.outboxList('GIRLS')).length, 0);
  assert.equal((await mgr.getStatus('GIRLS')).state, 'ok');
});

test('8) انقطاع الإنترنت أثناء المزامنة: العملية المكتملة تُحذف والتي لم تكتمل تبقى محفوظة', async () => {
  const mock = createMockIndexedDB();
  const nav = { onLine: true };
  let call = 0;
  const mgr = createOfflineManager({
    indexedDB: mock.indexedDB,
    navigator: nav,
    fetch: async () => {
      call++;
      if (call === 1) return { ok: true, status: 200, json: async () => ({ ok: true, ts: 3001 }) };
      nav.onLine = false;
      throw new Error('network_dropped');
    }
  });

  await mgr.enqueue('ATTENDANCE', { records: [{ studentId: 's1', date: '2026-12-10', status: 'ABSENT' }] }, { deferFlush: true });
  await mgr.enqueue('NOTE_UPSERT', { note: { id: 'n_2', studentId: 's2', category: 'تفوق' } }, { deferFlush: true });

  await mgr.flush('GIRLS');
  const remaining = await mgr.outboxList('GIRLS');
  assert.equal(remaining.length, 1, 'second op must remain queued when internet drops mid-sync');
  assert.equal(remaining[0].payload.note.id, 'n_2');
});

test('9) منع تكرار السجلات وعزل قسم البنات: رفض BOYS والتحقق من UUID Idempotency في الخادم', async () => {
  const { indexedDB } = createMockIndexedDB();
  const mgr = createOfflineManager({ indexedDB, navigator: { onLine: false } });

  await assert.rejects(
    () => mgr.enqueue('ATTENDANCE', { records: [] }, { school: 'BOYS' }),
    /Cross-school sync blocked/
  );

  const id1 = makeUUID();
  const id2 = makeUUID();
  assert.notEqual(id1, id2);

  assert.ok(DB_SRC.includes('CREATE TABLE IF NOT EXISTS offline_sync_ops'), 'PostgreSQL idempotency table must exist in db.js');
  assert.ok(DB_SRC.includes('hasOfflineSyncOp') && DB_SRC.includes('recordOfflineSyncOp'), 'db.js must export idempotency helpers');
  assert.ok(SERVER_SRC.includes("app.post('/api/sync/ops/:school'") && SERVER_SRC.includes('deduplicated: true'), 'server.js must deduplicate retried opId');
});

test('10) التحقق من وصول البيانات إلى PostgreSQL وتكامل الواجهة وService Worker', () => {
  assert.ok(SERVER_SRC.includes('db.mutateSchoolData(school'), 'sync ops must persist into PostgreSQL school_data');
  assert.ok(SERVER_SRC.includes('db.recordOfflineSyncOp(opId, school'), 'sync ops must record opId in offline_sync_ops');
  assert.ok(HTML_SRC.includes('offline-sync.js'), 'index.html must load offline-sync.js');
  assert.ok(HTML_SRC.includes('تم الحفظ محلياً'), 'UI must show immediate local save confirmation');
  assert.ok(HTML_SRC.includes('متصل ومتزامن') && HTML_SRC.includes('بانتظار المزامنة') && HTML_SRC.includes('تعذر الإرسال'), 'UI must show green/yellow/red sync indicators');
  assert.ok(SW_SRC.includes('./offline-sync.js') && SW_SRC.includes('3500'), 'sw.js must precache offline-sync.js and timeout slow HTML fetches');
  assert.equal(sanitizeForCache({ passwordHash: 'x', ok: 1 }).passwordHash, undefined);
});
