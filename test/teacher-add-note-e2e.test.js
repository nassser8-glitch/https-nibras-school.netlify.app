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
  const start = src.indexOf(`function ${name}(`);
  if(start === -1) throw new Error(`Function ${name} not found`);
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

test('Teachers (Amal2 and another teacher) can add notes without rejection, duplicate, or data loss', () => {
  const amal = { id: 'u-amal2', username: 'Amal2', name: 'أمل الشامي', role: 'TEACHER', school: 'GIRLS', active: true };
  const teacher2 = { id: 'u-noura', username: 'Noura1', name: 'نورة القحطاني', role: 'TEACHER', school: 'GIRLS', active: true };
  const admin = { id: 'u-admin', username: 'admin', name: 'المدير', role: 'ADMIN', school: 'GIRLS', active: true };

  // Server state: includes legacy unowned notes, legacy Basma notes, and a deleted note from another teacher
  let serverNotes = [
    { id: 'n-legacy-1', studentId: 'stu-old', type: 'NEGATIVE', category: 'التأخر', points: -0.25, createdBy: 'u-basma', createdAt: '2026-09-10T08:00:00.000Z' },
    { id: 'n-other-del', studentId: 'stu-1', type: 'POSITIVE', category: 'التعاون', points: 4, createdBy: 'u-other', deleted: true, createdAt: '2026-11-01T08:00:00.000Z' },
  ];

  // Verify SECTION_RULES allows TEACHER to write notes
  const rulesMatch = SERVER_SRC.match(/notes:\s*\[([^\]]+)\]/);
  assert.ok(rulesMatch && rulesMatch[1].includes("'TEACHER'"), 'TEACHER must be allowed to write notes in SECTION_RULES');

  const mergeSection = vm.runInNewContext(
    '(function(){ ' + extractFn(SERVER_SRC, 'mergeSection') + '; return mergeSection; })()'
  );

  function runClientAddNote(teacher, stuId, cat, desc, typeStr, retryDraft){
    const mapMatch = INDEX_HTML.match(/const notePointsMap\s*=\s*\{[\s\S]*?\};/)[0];
    const posMatch = INDEX_HTML.match(/const noteCategoriesPositive\s*=\s*\[[^\]]+\];/)[0];
    const negMatch = INDEX_HTML.match(/const noteCategoriesNegative\s*=\s*\[[^\]]+\];/)[0];

    // Simulate GET /api/db/GIRLS for this teacher
    const visibleFromServer = NP.filterNotesForViewer(serverNotes, { role: teacher.role, user_id: teacher.id });
    let localDb = {
      users: [amal, teacher2, admin],
      students: [
        { id: 'stu-1', fullName: 'نور محمد', studentNo: '101', classId: 'c-1', active: true },
        { id: 'stu-2', fullName: 'شهد عمر', studentNo: '102', classId: 'c-1', active: true },
      ],
      notes: JSON.parse(JSON.stringify(visibleFromServer)),
    };
    let draft = retryDraft || null;
    const ctx = {
      loadDB: () => localDb,
      saveDB: (d) => { localDb = d; },
      currentUser: () => teacher,
      getActiveSchool: () => 'GIRLS',
      getCheckedStudentIds: () => [stuId],
      document: {
        getElementById: (id) => ({
          value: id === 'nCategory' ? cat : (id === 'nDescription' ? desc : '')
        })
      },
      noteType: typeStr,
      savingNote: false,
      uid: () => 'id_' + Math.random().toString(36).slice(2, 10),
      __draftGet: () => draft,
      __draftSet: (_k, v) => { draft = v; },
      __serverEnabled: () => true,
      __syncEnabled: () => true,
      __markNotesUnpushed: () => {},
      __refreshUnpushedBar: () => {},
      __adjustLocalPoints: () => {},
      __syncLogAdd: () => {},
      __saveGuardWatch: () => {},
      __saveGuardOutcome: () => {},
      __noteSaveBanner: () => {},
      __refreshSaveStatus: () => {},
      __syncSchedule: () => {},
      NRC_isAdminNotesRole: (u) => !!u && (u.role === 'ADMIN' || u.role === 'AGENT'),
      NRC_noteBelongsToOther: (n) => {
        const owner = n && n.createdBy != null ? String(n.createdBy).trim() : '';
        return owner ? owner !== String(teacher.id) : false;
      },
      setTimeout, Date, Math, Number, String, Array, Map, Object,
      alert: (m) => { throw new Error('Unexpected alert: ' + m); }
    };
    vm.createContext(ctx);
    vm.runInContext(mapMatch + '\n' + posMatch + '\n' + negMatch, ctx);
    vm.runInContext(extractFn(INDEX_HTML, 'notePoints'), ctx);
    vm.runInContext(extractFn(INDEX_HTML, 'addNote'), ctx);
    vm.runInContext(extractFn(INDEX_HTML, 'NRC_mergeNotes'), ctx);

    ctx.addNote();

    // Simulate __syncPush: merge server GET notes with local notes, then PUT to server
    const mergedForPut = ctx.NRC_mergeNotes(visibleFromServer, localDb.notes);
    const session = { user_id: teacher.id, role: teacher.role, school: 'GIRLS', name: teacher.name };
    const afterSectionMerge = mergeSection(serverNotes, mergedForPut);
    const afterOwners = NP.enforceNoteOwners(afterSectionMerge, session, serverNotes);
    const delRights = NP.enforceNoteDeleteRights(afterOwners, session, serverNotes);
    assert.deepStrictEqual(delRights.blocked, [], `${teacher.username} must not have notes blocked`);
    serverNotes = delRights.notes;
    return { draft, savedForTeacher: NP.filterNotesForViewer(serverNotes, session) };
  }

  // 1. Amal2 adds a positive note
  const res1 = runClientAddNote(amal, 'stu-1', 'إنجاز الواجبات', 'أداء ممتاز', 'POSITIVE', null);
  assert.strictEqual(res1.savedForTeacher.length, 1);
  assert.strictEqual(res1.savedForTeacher[0].createdBy, 'u-amal2');
  assert.strictEqual(res1.savedForTeacher[0].points, 3);

  // 2. Retry Amal2's same draft -> no duplicate note
  const res1Retry = runClientAddNote(amal, 'stu-1', 'إنجاز الواجبات', 'أداء ممتاز (تحديث)', 'POSITIVE', res1.draft);
  assert.strictEqual(res1Retry.savedForTeacher.length, 1, 'Retry with same draft batchId must not duplicate note');
  assert.strictEqual(res1Retry.savedForTeacher[0].description, 'أداء ممتاز (تحديث)');

  // 3. Another teacher (Noura1) adds a negative note
  const res2 = runClientAddNote(teacher2, 'stu-2', 'التأخر', 'تأخرت عن الحصة', 'NEGATIVE', null);
  assert.strictEqual(res2.savedForTeacher.length, 1);
  assert.strictEqual(res2.savedForTeacher[0].createdBy, 'u-noura');
  assert.strictEqual(res2.savedForTeacher[0].type, 'NEGATIVE');
  assert.ok(res2.savedForTeacher[0].points < 0);

  // 4. Verify isolation & persistence: Amal2 still has 1, Noura1 has 1, Admin sees all 3 active (legacy + 2 new)
  assert.strictEqual(NP.filterNotesForViewer(serverNotes, { role: 'TEACHER', user_id: 'u-amal2' }).length, 1);
  assert.strictEqual(NP.filterNotesForViewer(serverNotes, { role: 'TEACHER', user_id: 'u-noura' }).length, 1);
  assert.strictEqual(NP.filterNotesForViewer(serverNotes, { role: 'ADMIN', user_id: 'u-admin' }).filter(n => !n.deleted).length, 3);
});
