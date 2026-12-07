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

test('Teachers (Amal2 and another teacher) add notes, prevent double-submit, show status, and verify DB persistence', async () => {
  const amal = { id: 'u-amal2', username: 'Amal2', name: 'أمل الشامي', role: 'TEACHER', school: 'GIRLS', active: true };
  const teacher2 = { id: 'u-noura', username: 'Noura1', name: 'نورة القحطاني', role: 'TEACHER', school: 'GIRLS', active: true };
  const admin = { id: 'u-admin', username: 'admin', name: 'المدير', role: 'ADMIN', school: 'GIRLS', active: true };

  let serverNotes = [
    { id: 'n-legacy-1', studentId: 'stu-old', type: 'NEGATIVE', category: 'التأخر', points: -0.25, createdBy: 'u-basma', createdAt: '2026-09-10T08:00:00.000Z' },
    { id: 'n-other-del', studentId: 'stu-1', type: 'POSITIVE', category: 'التعاون', points: 4, createdBy: 'u-other', deleted: true, createdAt: '2026-11-01T08:00:00.000Z' },
  ];

  const rulesMatch = SERVER_SRC.match(/notes:\s*\[([^\]]+)\]/);
  assert.ok(rulesMatch && rulesMatch[1].includes("'TEACHER'"), 'TEACHER must be allowed to write notes in SECTION_RULES');

  const mergeSection = vm.runInNewContext(
    '(function(){ ' + extractFn(SERVER_SRC, 'mergeSection') + '; return mergeSection; })()'
  );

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
    let renderCount = 0;
    let pushCalls = 0;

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
      __refreshUnpushedBar: () => {},
      __adjustLocalPoints: () => {},
      __syncLogAdd: () => {},
      __saveGuardWatch: () => {},
      __saveGuardOutcome: () => {},
      __saveGuardPanel: () => {},
      __noteSaveBanner: () => {},
      __refreshSaveStatus: () => {},
      __saveReasonText: (e) => 'سبب:' + e,
      renderApp: () => { renderCount++; },
      NRC_isAdminNotesRole: (u) => !!u && (u.role === 'ADMIN' || u.role === 'AGENT'),
      NRC_noteBelongsToOther: (n) => {
        const owner = n && n.createdBy != null ? String(n.createdBy).trim() : '';
        return owner ? owner !== String(teacher.id) : false;
      },
      __syncPush: async () => {
        pushCalls++;
        if(opts.failWith){
          return { ok: false, err: opts.failWith };
        }
        await new Promise(r => setTimeout(r, 20));
        const mergedForPut = ctx.NRC_mergeNotes(visibleFromServer, localDb.notes);
        const session = { user_id: teacher.id, role: teacher.role, school: 'GIRLS', name: teacher.name };
        const afterSectionMerge = mergeSection(serverNotes, mergedForPut);
        const afterOwners = NP.enforceNoteOwners(afterSectionMerge, session, serverNotes);
        const delRights = NP.enforceNoteDeleteRights(afterOwners, session, serverNotes);
        assert.deepStrictEqual(delRights.blocked, [], `${teacher.username} must not have notes blocked`);
        serverNotes = delRights.notes;
        return { ok: true, dropped: '' };
      },
      setTimeout, Date, Math, Number, String, Array, Map, Object, Promise,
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
    if(opts.doubleClick){
      // Second click while first save is in flight must be ignored
      p2 = ctx.addNote();
    }
    const r1 = await p1;
    if(p2) await p2;

    assert.strictEqual(btnState.disabled, false, 'Save button must be re-enabled after save completes');
    return {
      res: r1, draft, statusEl, renderCount, pushCalls,
      savedForTeacher: NP.filterNotesForViewer(serverNotes, { role: teacher.role, user_id: teacher.id })
    };
  }

  // 1. Amal2 adds a discipline note for ملاذ ناصر with rapid double-click -> only 1 note saved!
  const res1 = await runClientAddNote(amal, 'stu-1', 'الانضباط', 'انضباط متميز', 'POSITIVE', { doubleClick: true });
  assert.strictEqual(res1.res.ok, true);
  assert.strictEqual(res1.pushCalls, 1, 'Double-click must only trigger 1 server push');
  assert.strictEqual(res1.renderCount, 1, 'renderApp must run after confirmed save');
  assert.ok(res1.statusEl.textContent.includes('تم حفظ الملاحظة'), 'Inline success message must appear');
  assert.strictEqual(res1.savedForTeacher.length, 1);
  assert.strictEqual(res1.savedForTeacher[0].createdBy, 'u-amal2');

  // 2. Another teacher (Noura1) adds a negative note
  const res2 = await runClientAddNote(teacher2, 'stu-2', 'التأخر', 'تأخرت عن الحصة', 'NEGATIVE');
  assert.strictEqual(res2.res.ok, true);
  assert.strictEqual(res2.savedForTeacher.length, 1);
  assert.strictEqual(res2.savedForTeacher[0].createdBy, 'u-noura');

  // 3. Simulated server failure -> must NOT claim success, keeps draft, re-enables button
  const resFail = await runClientAddNote(amal, 'stu-1', 'المشاركة', 'مشاركة', 'POSITIVE', { failWith: '403' });
  assert.strictEqual(resFail.res.ok, false);
  assert.ok(resFail.statusEl.textContent.includes('لم يُحفظ على الخادم'), 'Failure message must appear');
  assert.ok(resFail.draft && resFail.draft.cid, 'Draft batchId must be preserved on failure');

  // 4. Verify Admin sees all 3 active notes (legacy + 2 new)
  assert.strictEqual(NP.filterNotesForViewer(serverNotes, { role: 'ADMIN', user_id: 'u-admin' }).filter(n => !n.deleted).length, 3);
});
