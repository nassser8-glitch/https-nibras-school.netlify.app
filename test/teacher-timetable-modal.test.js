'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const indexSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

test('1. وجود زر جدول الحصص في صفحة بيانات المعلمة وصلاحيات الوصول', () => {
  assert.match(indexSrc, /onclick="openTeacherTimetableModal\('\$\{escapeHtml\(teacherId\)\}'\)"[^>]*>👁 جدول الحصص<\/button>/);
  assert.match(indexSrc, /page\.startsWith\('teacher\/'\) && \(user\.role === 'ADMIN' \|\| user\.role === 'AGENT' \|\| user\.role === 'ADMINISTRATIVE' \|\| user\.role === 'SCHOOL_AGENT'\)/);
});

test('2. قراءة الجدول الفعلي للمعلمة وتفاصيل الحصص والأوقات وتمييز اليوم الحالي', () => {
  assert.match(indexSrc, /function openTeacherTimetableModal\(teacherId\)/);
  assert.match(indexSrc, /const tt = \(d\.timetable \|\| \{\}\)\[teacherId\] \|\| \{\};/);
  assert.match(indexSrc, /lessonMinToHm\(pTimeObj\.start\)/);
  assert.match(indexSrc, /lessonMinToHm\(pTimeObj\.end\)/);
  assert.match(indexSrc, /لا يوجد جدول حصص مسجل لهذه المعلمة/);
  assert.match(indexSrc, /function showTeacherLessonDetail\(btn\)/);
  assert.match(indexSrc, /onclick="showTeacherLessonDetail\(this\)"/);
});
