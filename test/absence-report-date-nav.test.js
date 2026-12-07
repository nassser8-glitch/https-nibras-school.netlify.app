'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const indexSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

test('1. ارتباط تقرير الغياب والتأخر بالتاريخ المحدد في شريط التنقل عند الرجوع والتقدم', () => {
  assert.match(indexSrc, /reportState\.from = iso; reportState\.to = iso;\s*reportState\.rows = \(typeof computeReportRows === 'function'/);
  assert.match(indexSrc, /if\(\(reportState\.type === 'absence' \|\| reportState\.type === 'late'\) && reportState\.rows === null && reportState\.from/);
});

test('2. قراءة قوائم الغياب والحضور وتأخر المعلمين للتاريخ المحدد __navDate بدل فرض تاريخ اليوم', () => {
  assert.match(indexSrc, /function showTodayAttendance\(\)\{[\s\S]{0,220}canNavigateDate\(\) \? __navDate : todayStr\(\)/);
  assert.match(indexSrc, /function showAttendanceList\(status\)\{[\s\S]{0,220}canNavigateDate\(\) \? __navDate : todayStr\(\)/);
  assert.match(indexSrc, /function showTeacherAbsenceList\(\)\{[\s\S]{0,160}canNavigateDate\(\) \? __navDate : localDateKey\(new Date\(\)\)/);
  assert.match(indexSrc, /function showTeacherLateList\(\)\{[\s\S]{0,160}canNavigateDate\(\) \? __navDate : localDateKey\(new Date\(\)\)/);
});
