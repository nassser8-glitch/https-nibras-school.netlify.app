'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const NP = require(path.join(ROOT, 'notes-privacy.js'));
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

function extractFn(src, name){
  const start = src.indexOf(`function ${name}(`);
  if(start === -1) throw new Error(`Function ${name} not found in index.html`);
  let depth = 0, inStr = false, quote = '', esc = false, bodyStart = -1;
  for(let i = start; i < src.length; i++){
    const ch = src[i];
    if(esc){ esc = false; continue; }
    if(inStr){
      if(ch === '\\'){ esc = true; continue; }
      if(ch === quote){ inStr = false; }
      continue;
    }
    if(ch === "'" || ch === '"' || ch === '`'){ inStr = true; quote = ch; continue; }
    if(ch === '{'){
      if(bodyStart === -1) bodyStart = i;
      depth++;
    } else if(ch === '}'){
      depth--;
      if(bodyStart !== -1 && depth === 0){
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for ${name}`);
}

test('enforceNoteOwners does not attribute legacy/old/imported notes to syncing AGENT', () => {
  const agentSession = { user_id: 'u-basma', role: 'AGENT' };
  const oldIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  const freshIso = new Date().toISOString();

  const clientNotes = [
    { id: 'n-old-unowned', studentId: 's1', type: 'NEGATIVE', category: 'التأخر', createdAt: oldIso },
    { id: 'n-imported', studentId: 's2', type: 'POSITIVE', category: 'الانضباط', imported: true, createdAt: freshIso },
    { id: 'n-batch', studentId: 's3', type: 'NEGATIVE', category: 'الغياب', batchId: 'b-1', createdAt: freshIso },
    { id: 'n-documented', studentId: 's4', type: 'POSITIVE', category: 'التعاون', createdBy: 'u-teacher-1', createdAt: oldIso },
    { id: 'n-genuinely-new', studentId: 's5', type: 'POSITIVE', category: 'المشاركة', createdAt: freshIso },
  ];

  const out = NP.enforceNoteOwners(clientNotes, agentSession, []);
  const byId = Object.fromEntries(out.map(n => [n.id, n]));

  assert.strictEqual(byId['n-old-unowned'].createdBy, undefined);
  assert.strictEqual(byId['n-imported'].createdBy, undefined);
  assert.strictEqual(byId['n-batch'].createdBy, undefined);
  assert.strictEqual(byId['n-documented'].createdBy, 'u-teacher-1');
  assert.strictEqual(byId['n-genuinely-new'].createdBy, 'u-basma');
});

test('normalizeNoteTypeAndPoints & computePointsTotals enforce consistent type/points signs', () => {
  const negWithPosPts = NP.normalizeNoteTypeAndPoints({
    id: 'n1', studentId: 's1', type: 'NEGATIVE', category: 'الإزعاج داخل الفصل', points: 5
  });
  assert.strictEqual(negWithPosPts.type, 'NEGATIVE');
  assert.ok(negWithPosPts.points < 0, 'negative note must have negative points');

  const posWithNegPts = NP.normalizeNoteTypeAndPoints({
    id: 'n2', studentId: 's1', type: 'POSITIVE', category: 'الانضباط', points: -5
  });
  assert.strictEqual(posWithNegPts.type, 'POSITIVE');
  assert.ok(posWithNegPts.points > 0, 'positive note must have positive points');

  const customNegWithPosPts = NP.normalizeNoteTypeAndPoints({
    id: 'n3', studentId: 's1', type: 'NEGATIVE', category: 'أخرى', points: 3
  });
  assert.strictEqual(customNegWithPosPts.type, 'NEGATIVE');
  assert.strictEqual(customNegWithPosPts.points, -3);

  const totals = NP.computePointsTotals({
    students: [{ id: 's1' }],
    notes: [negWithPosPts, customNegWithPosPts],
    attendance: [],
    transfers: [],
    assignments: [],
  });
  assert.ok(totals.s1.total < 0, 'student total must reflect negative notes accurately');
});

test('Frontend resolveNoteStudent, normalizeNoteDisplay, and NRC_mergeNotes work properly', () => {
  const mapMatch = INDEX_HTML.match(/const notePointsMap\s*=\s*\{[\s\S]*?\};/);
  assert.ok(mapMatch, 'notePointsMap must exist in index.html');

  const dbMock = {
    students: [
      { id: 'stu-1', fullName: 'سارة أحمد', studentNo: '1001' },
      { id: 'stu-2', fullName: 'نورة خالد', studentNo: '1002' },
    ]
  };
  const ctx = {
    loadDB: () => dbMock,
    studentById: (id) => dbMock.students.find(s => s.id === id) || null,
    NRC_noteBelongsToOther: () => false,
    Date, Math, Number, String, Array, Map, Object,
  };
  vm.createContext(ctx);
  vm.runInContext(mapMatch[0], ctx);
  vm.runInContext(extractFn(INDEX_HTML, 'notePoints'), ctx);
  vm.runInContext(extractFn(INDEX_HTML, 'normalizeNoteDisplay'), ctx);
  vm.runInContext(extractFn(INDEX_HTML, 'resolveNoteStudent'), ctx);
  vm.runInContext(extractFn(INDEX_HTML, 'NRC_mergeNotes'), ctx);

  // 1. resolveNoteStudent: studentId -> studentNo -> saved studentName
  const r1 = ctx.resolveNoteStudent({ studentId: 'stu-1' });
  assert.strictEqual(r1.displayName, 'سارة أحمد');

  const r2 = ctx.resolveNoteStudent({ studentId: 'missing-id', studentNo: '1002' });
  assert.strictEqual(r2.student.id, 'stu-2');
  assert.strictEqual(r2.displayName, 'نورة خالد');

  const r3 = ctx.resolveNoteStudent({ studentId: 'deleted-id', studentName: 'مها محمد', studentNo: '9999' });
  assert.strictEqual(r3.student, null);
  assert.strictEqual(r3.displayName, 'مها محمد');

  // 2. normalizeNoteDisplay: sign consistency
  const d1 = ctx.normalizeNoteDisplay({ type: 'NEGATIVE', category: 'التأخر', points: 2 });
  assert.strictEqual(d1.type, 'NEGATIVE');
  assert.ok(d1.points < 0);

  const d2 = ctx.normalizeNoteDisplay({ type: 'POSITIVE', category: 'أخرى', points: -4 });
  assert.strictEqual(d2.type, 'POSITIVE');
  assert.strictEqual(d2.points, 4);

  // 3. NRC_mergeNotes: batchId|studentId deduplication & preserving earlier createdAt
  const base = [{
    id: 'local-1', batchId: 'batch-xyz', studentId: 'stu-1',
    createdAt: '2026-01-10T08:00:00.000Z', updatedAt: '2026-01-10T08:00:00.000Z',
    description: 'نسخة أصلية'
  }];
  const add = [{
    id: 'sync-1', batchId: 'batch-xyz', studentId: 'stu-1',
    createdAt: '2026-05-01T12:00:00.000Z', updatedAt: '2026-05-01T12:00:00.000Z',
    description: 'نسخة متزامنة'
  }];
  const merged = ctx.NRC_mergeNotes(base, add);
  assert.strictEqual(merged.length, 1, 'should not duplicate notes with same batchId|studentId');
  assert.strictEqual(merged[0].createdAt, '2026-01-10T08:00:00.000Z', 'should preserve original createdAt');
});

test('saveEditNote, renderNotes, and computeReportRows use normalized helpers', () => {
  const saveEditSrc = extractFn(INDEX_HTML, 'saveEditNote');
  assert.ok(saveEditSrc.includes('normalizeNoteDisplay'), 'saveEditNote must normalize type and points');

  const renderNotesSrc = extractFn(INDEX_HTML, 'renderNotes');
  assert.ok(renderNotesSrc.includes('resolveNoteStudent'), 'renderNotes must use resolveNoteStudent');
  assert.ok(renderNotesSrc.includes('normalizeNoteDisplay'), 'renderNotes must use normalizeNoteDisplay');

  const reportSrc = extractFn(INDEX_HTML, 'computeReportRows');
  assert.ok(reportSrc.includes('resolveNoteStudent'), 'computeReportRows must use resolveNoteStudent');
  assert.ok(reportSrc.includes('normalizeNoteDisplay'), 'computeReportRows must use normalizeNoteDisplay');
});
