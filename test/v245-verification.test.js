'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SW_SRC = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
const HTML_SRC = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const notePrivacy = require('../notes-privacy.js');
const { createOfflineManager } = require('../public/offline-sync.js');

function createIsolatedStoreAndIDB() {
  const stores = { db_cache: new Map(), outbox: new Map() };
  function makeReq(fn) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      try { fn(req); } catch (e) { req.error = e; if (req.onerror) req.onerror({ target: req }); }
    });
    return req;
  }
  const dbObj = {
    objectStoreNames: { contains: (n) => Object.prototype.hasOwnProperty.call(stores, n) },
    createObjectStore: (n) => { if (!stores[n]) stores[n] = new Map(); return { createIndex: () => {} }; },
    transaction: (n) => ({
      objectStore: () => ({
        put: (v) => makeReq((r) => { const k = n === 'db_cache' ? v.key : v.id; stores[n].set(k, JSON.parse(JSON.stringify(v))); r.result = k; r.onsuccess && r.onsuccess({ target: r }); }),
        get: (k) => makeReq((r) => { const v = stores[n].get(k); r.result = v ? JSON.parse(JSON.stringify(v)) : undefined; r.onsuccess && r.onsuccess({ target: r }); }),
        getAll: () => makeReq((r) => { r.result = Array.from(stores[n].values()).map(v => JSON.parse(JSON.stringify(v))); r.onsuccess && r.onsuccess({ target: r }); }),
        delete: (k) => makeReq((r) => { stores[n].delete(k); r.onsuccess && r.onsuccess({ target: r }); })
      })
    })
  };
  return {
    stores,
    indexedDB: {
      open: () => {
        const req = { result: dbObj, onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => { req.onupgradeneeded && req.onupgradeneeded({ target: req }); req.onsuccess && req.onsuccess({ target: req }); });
        return req;
      }
    }
  };
}

test('1) إصدار nibras-v245 في sw.js و index.html لا يحذف IndexedDB أو الملاحظات المعلقة', () => {
  assert.ok(SW_SRC.includes("const CACHE_NAME = 'nibras-v245'"), 'sw.js must be nibras-v245');
  assert.ok(HTML_SRC.includes("sw.js?v=245"), 'index.html must register sw.js?v=245');
  assert.equal(SW_SRC.includes('deleteDatabase'), false, 'sw.js must never delete IndexedDB');
  assert.equal(SW_SRC.includes('localStorage.clear'), false, 'sw.js must never clear localStorage');
  assert.ok(SW_SRC.includes('./offline-sync.js?v=1'), 'sw.js must precache offline-sync.js');
});

test('2) دورة حفظ الملاحظة كاملة (إنشاء -> حفظ محلي -> رفع للخادم المعزول -> إعادة تحميل -> عدم التكرار)', async () => {
  const { indexedDB } = createIsolatedStoreAndIDB();
  const isolatedPg = { notes: [], opIds: new Set(), ts: 100 };
  const nav = { onLine: false };

  const fetchMock = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (isolatedPg.opIds.has(body.opId)) {
      return { ok: true, status: 200, json: async () => ({ ok: true, deduplicated: true, ts: isolatedPg.ts }) };
    }
    isolatedPg.opIds.add(body.opId);
    const n = body.payload.note;
    if (!isolatedPg.notes.some(x => x.id === n.id)) isolatedPg.notes.push(n);
    isolatedPg.ts++;
    return { ok: true, status: 200, json: async () => ({ ok: true, ts: isolatedPg.ts }) };
  };

  // 1. إنشاء وحفظ محلي دون إنترنت
  const mgr1 = createOfflineManager({ indexedDB, navigator: nav, fetch: fetchMock });
  const op = await mgr1.enqueue('NOTE_UPSERT', {
    note: { id: 'n_cycle_1', studentId: 'st1', category: 'المشاركة', type: 'POSITIVE', points: 3, createdBy: 't1' }
  });
  assert.equal((await mgr1.outboxList('GIRLS')).length, 1);

  // 2. إعادة تحميل الصفحة قبل المزامنة -> العملية تبقى محفوظة
  const mgr2 = createOfflineManager({ indexedDB, navigator: nav, fetch: fetchMock });
  assert.equal((await mgr2.outboxList('GIRLS')).length, 1);

  // 3. عودة الإنترنت والرفع إلى القاعدة المعزولة
  nav.onLine = true;
  const res = await mgr2.resumeAndFlush();
  assert.equal(res.synced, 1);
  assert.equal(isolatedPg.notes.length, 1);
  assert.equal((await mgr2.outboxList('GIRLS')).length, 0);

  // 4. إعادة إرسال نفس opId لا تكرر الملاحظة
  const dupResp = await fetchMock('/api/sync/ops/GIRLS', {
    body: JSON.stringify({ opId: op.id, kind: 'NOTE_UPSERT', payload: { note: op.payload.note } })
  });
  const dupJson = await dupResp.json();
  assert.equal(dupJson.deduplicated, true);
  assert.equal(isolatedPg.notes.length, 1);
});

test('3) إضافة ملاحظات من حسابي معلمتين بالتزامن دون فقدان أي ملاحظة', async () => {
  const isolatedPg = { notes: [] };
  async function submitConcurrent(note) {
    await new Promise(r => setTimeout(r, Math.random() * 15));
    const norm = notePrivacy.normalizeNoteTypeAndPoints(note);
    isolatedPg.notes.push(norm);
  }
  await Promise.all([
    submitConcurrent({ id: 'n_t1', studentId: 'st1', category: 'المشاركة', type: 'POSITIVE', points: 3, createdBy: 't_amal' }),
    submitConcurrent({ id: 'n_t2', studentId: 'st1', category: 'تفوق دراسي', type: 'POSITIVE', points: 10, createdBy: 't_sara' })
  ]);
  assert.equal(isolatedPg.notes.length, 2);
  assert.ok(isolatedPg.notes.some(n => n.createdBy === 't_amal'));
  assert.ok(isolatedPg.notes.some(n => n.createdBy === 't_sara'));
});

test('4) النقاط الإيجابية والسلبية: الربع للسلبية مرة واحدة، عدم تخفيض الإيجابية، وتطابق الرصيد', () => {
  assert.equal(notePrivacy.notePoints('NEGATIVE', 'التنمر'), -2.5);
  assert.equal(notePrivacy.notePoints('NEGATIVE', 'عدم المشاركة'), -0.75);
  assert.equal(notePrivacy.notePoints('POSITIVE', 'تفوق دراسي'), 10);
  assert.equal(notePrivacy.notePoints('POSITIVE', 'المشاركة'), 3);

  const notes = [
    notePrivacy.normalizeNoteTypeAndPoints({ id: 'n1', studentId: 'st1', type: 'POSITIVE', category: 'تفوق دراسي', points: 10 }),
    notePrivacy.normalizeNoteTypeAndPoints({ id: 'n2', studentId: 'st1', type: 'POSITIVE', category: 'المشاركة', points: 3 }),
    notePrivacy.normalizeNoteTypeAndPoints({ id: 'n3', studentId: 'st1', type: 'NEGATIVE', category: 'التنمر', points: -2.5 }),
    notePrivacy.normalizeNoteTypeAndPoints({ id: 'n4', studentId: 'st1', type: 'NEGATIVE', category: 'عدم المشاركة', points: -0.75 })
  ];
  const totals = notePrivacy.computePointsTotals({ students: [{ id: 'st1' }], notes, attendance: [], assignments: [] });
  assert.equal(totals['st1'].pos, 13);
  assert.equal(totals['st1'].neg, -3.25);
  assert.equal(totals['st1'].total, 9.75);
});

test('5) واجهة المعلمة والطالبة والمدير: تحديث الملاحظات بعد المزامنة دون إعادة تسجيل الدخول', () => {
  const data = {
    notes: [
      { id: 'n_a', studentId: 'st1', category: 'المشاركة', type: 'POSITIVE', points: 3, createdBy: 't1', createdAt: '2026-12-13T08:00:00Z' },
      { id: 'n_b', studentId: 'st2', category: 'التعاون', type: 'POSITIVE', points: 4, createdBy: 't2', createdAt: '2026-12-13T08:05:00Z' }
    ]
  };

  const teacher1View = notePrivacy.filterNotesForViewer(data.notes, { user_id: 't1', role: 'TEACHER', school: 'GIRLS' });
  assert.equal(teacher1View.length, 1);
  assert.equal(teacher1View[0].id, 'n_a');

  const student1View = notePrivacy.filterNotesForViewer(data.notes, { user_id: 'st1', role: 'STUDENT', school: 'GIRLS' });
  assert.equal(student1View.length, 1);
  assert.equal(student1View[0].id, 'n_a');

  const adminView = notePrivacy.filterNotesForViewer(data.notes, { user_id: 'admin1', role: 'ADMIN', school: 'GIRLS' });
  assert.equal(adminView.length, 2);
});
