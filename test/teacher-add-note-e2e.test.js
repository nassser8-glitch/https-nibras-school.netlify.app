'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const NP = require(path.join(ROOT, 'notes-privacy.js'));
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

function extractFn(src, name){
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(src);
  if(!m) throw new Error(`Function ${name} not found`);
  const start = m.index;
  let depth = 0, inStr = false, quote = '', esc = false, bodyStart = -1;
  for(let i = start; i < src.length; i++){
    const ch = src[i];
    if(esc){ esc = false; continue; }
    if(inStr){
      if(ch === '\\'){ esc = true; continue; }
      if(ch === quote) inStr = false;
      continue;
    }
    if(ch === "'" || ch === '"' || ch === '`'){ inStr = true; quote = ch; continue; }
    if(ch === '{'){
      if(bodyStart === -1) bodyStart = i;
      depth++;
    } else if(ch === '}'){
      depth--;
      if(bodyStart !== -1 && depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${name}`);
}

test('Teachers (Amal2 and Noura1) save notes atomically via POST /api/notes/GIRLS without duplicates or hang', async () => {
  const amal = { id: 'u-amal2', username: 'Amal2', name: 'أمل الشامي', role: 'TEACHER', school: 'GIRLS', active: true };
  const teacher2 = { id: 'u-noura', username: 'Noura1', name: 'نورة القحطاني', role: 'TEACHER', school: 'GIRLS', active: true };
  const admin = { id: 'u-admin', username: 'admin', name: 'المدير', role: 'ADMIN', school: 'GIRLS', active: true };

  assert.ok(SERVER_SRC.includes("app.post('/api/notes/:school'"), 'POST /api/notes/:school route must exist in server.js');

  let serverNotes = [
    { id: 'n-legacy-1', studentId: 'stu-old', type: 'NEGATIVE', category: 'التأخر', points: -0.25, createdBy: 'u-basma', createdAt: '2026-09-10T08:00:00.000Z' },
  ];
  let serverTs = 1000;

  async function runClientAddNote(teacher, stuId, cat, desc, typeStr, opts = {}){
    const mapMatch = INDEX_HTML.match(/const notePointsMap\s*=\s*\{[\s\S]*?\};/)[0];
    const posMatch = INDEX_HTML.match(/const noteCategoriesPositive\s*=\s*\[[^\]]+\];/)[0];
    const negMatch = INDEX_HTML.match(/const noteCategoriesNegative\s*=\s*\[[^\]]+\];/)[0];

    const visibleFromServer = NP.filterNotesForViewer(serverNotes, { role: teacher.role, user_id: teacher.id });
    let localDb = {
      users: [amal, teacher2, admin],
      students: [
        { id: 'stu-1', fullName: 'ملاذ ناصر', studentNo: '101', classId: 'c-1', active: true },
        { id: 'stu-2', fullName: 'شهد عمر', studentNo: '102', classId: 'c-1', active: true },
      ],
      notes: JSON.parse(JSON.stringify(visibleFromServer)),
    };
    let draft = opts.retryDraft || null;
    const btnState = { disabled: false, textContent: 'حفظ' };
    const statusEl = { style: { color: '' }, textContent: '' };
    const formEl = { style: { display: 'block' } };
    const pushSt = { lastOkAt: 0, lastOkTs: 0 };
    let renderCount = 0;
    let postCalls = 0;

    const ctx = {
      loadDB: () => localDb,
      saveDB: (d) => { localDb = d; },
      currentUser: () => teacher,
      getActiveSchool: () => 'GIRLS',
      getCheckedStudentIds: () => [stuId],
      document: {
        getElementById: (id) => {
          if(id === 'btnSaveNote') return btnState;
          if(id === 'noteFormStatus') return statusEl;
          if(id === 'noteForm') return formEl;
          return { value: id === 'nCategory' ? cat : (id === 'nDescription' ? desc : '') };
        }
      },
      noteType: typeStr,
      savingNote: false,
      uid: () => 'id_' + Math.random().toString(36).slice(2, 10),
      __draftGet: () => draft,
      __draftSet: (_k, v) => { draft = v; },
      __draftClear: () => { draft = null; },
      __serverEnabled: () => true,
      __syncEnabled: () => true,
      __markNotesUnpushed: () => {},
      __clearUnpushed: () => {},
      __refreshUnpushedBar: () => {},
      __adjustLocalPoints: () => {},
      __syncLogAdd: () => {},
      __saveGuardWatch: () => {},
      __saveGuardOutcome: () => {},
      __saveGuardPanel: () => {},
      __noteSaveBanner: () => {},
      __refreshSaveStatus: () => {},
      __pushState: () => pushSt,
      __saveReasonText: (e) => 'سبب:' + e,
      renderApp: () => { renderCount++; },
      NRC_isAdminNotesRole: (u) => !!u && (u.role === 'ADMIN' || u.role === 'AGENT'),
      NRC_noteBelongsToOther: (n) => {
        const owner = n && n.createdBy != null ? String(n.createdBy).trim() : '';
        return owner ? owner !== String(teacher.id) : false;
      },
      fetch: async (url, init) => {
        assert.strictEqual(url, '/api/notes/GIRLS');
        postCalls++;
        if(opts.failStatus){
          return {
            ok: false,
            status: opts.failStatus,
            json: async () => ({ error: opts.failError || 'forbidden' }),
          };
        }
        await new Promise(r => setTimeout(r, 20));
        const body = JSON.parse(init.body);
        const saved = [];
        for(const raw of body.notes){
          const norm = NP.normalizeNoteTypeAndPoints(raw);
          const rec = { ...raw, type: norm.type, points: norm.points, createdBy: teacher.id, createdByRole: teacher.role };
          const idx = serverNotes.findIndex(x => x.id === rec.id || (x.batchId && x.batchId === rec.batchId && x.studentId === rec.studentId));
          if(idx >= 0) serverNotes[idx] = rec;
          else serverNotes.push(rec);
          saved.push(rec);
        }
        serverTs++;
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, ts: serverTs, notes: saved }),
        };
      },
      AbortController,
      setTimeout, clearTimeout, Date, Math, Number, String, Array, Map, Object, Promise,
      alert: (m) => { throw new Error('Unexpected alert: ' + m); }
    };
    vm.createContext(ctx);
    vm.runInContext(mapMatch + '\n' + posMatch + '\n' + negMatch, ctx);
    vm.runInContext(extractFn(INDEX_HTML, 'notePoints'), ctx);
    vm.runInContext(extractFn(INDEX_HTML, 'addNote'), ctx);
    vm.runInContext(extractFn(INDEX_HTML, 'NRC_mergeNotes'), ctx);

    const p1 = ctx.addNote();
    assert.strictEqual(btnState.disabled, true, 'Save button must be disabled during in-flight save');
    let p2 = null;
    if(opts.doubleClick) p2 = ctx.addNote();
    const r1 = await p1;
    if(p2) await p2;

    assert.strictEqual(btnState.disabled, false, 'Save button must be re-enabled after save completes');
    return {
      res: r1, draft, statusEl, formEl, renderCount, postCalls,
      savedForTeacher: NP.filterNotesForViewer(serverNotes, { role: teacher.role, user_id: teacher.id })
    };
  }

  // 1. Amal2 adds a discipline note for ملاذ ناصر with rapid double-click -> 1 POST, 1 note saved!
  const res1 = await runClientAddNote(amal, 'stu-1', 'الانضباط', 'انضباط متميز', 'POSITIVE', { doubleClick: true });
  assert.strictEqual(res1.res.ok, true);
  assert.strictEqual(res1.postCalls, 1, 'Double-click must only trigger 1 POST /api/notes/GIRLS');
  assert.strictEqual(res1.renderCount, 1);
  assert.strictEqual(res1.formEl.style.display, 'none');
  assert.ok(res1.statusEl.textContent.includes('تم حفظ الملاحظة'));
  assert.strictEqual(res1.savedForTeacher.length, 1);
  assert.strictEqual(res1.savedForTeacher[0].createdBy, 'u-amal2');

  // 2. Noura1 adds a negative note
  const res2 = await runClientAddNote(teacher2, 'stu-2', 'التأخر', 'تأخرت عن الحصة', 'NEGATIVE');
  assert.strictEqual(res2.res.ok, true);
  assert.strictEqual(res2.savedForTeacher.length, 1);
  assert.strictEqual(res2.savedForTeacher[0].createdBy, 'u-noura');

  // 3. Simulated 403 change_password_first -> explicit error + code shown, draft preserved
  const resFail = await runClientAddNote(amal, 'stu-1', 'المشاركة', 'مشاركة', 'POSITIVE', {
    failStatus: 403, failError: 'change_password_first'
  });
  assert.strictEqual(resFail.res.ok, false);
  assert.ok(resFail.statusEl.textContent.includes('403:change_password_first'));
  assert.ok(resFail.draft && resFail.draft.cid);

  // 4. Admin sees legacy + 2 new notes
  assert.strictEqual(NP.filterNotesForViewer(serverNotes, { role: 'ADMIN', user_id: 'u-admin' }).filter(n => !n.deleted).length, 3);
});
