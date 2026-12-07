'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const indexSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

test('1. وجود زر جدول الحصص في صفحة بيانات المعلمة وصلاحيات الوصول', () => {
  assert.match(indexSrc, /onclick="openTeacherTimetableModal\('\$\{escapeHtml\(teacherId\)\}'\)"[^>]*>🗓 جدول الحصص الأسبوعي<\/button>/);
  assert.match(indexSrc, /page\.startsWith\('teacher\/'\)/);
});

test('2. فتح صفحة جدول الحصص الأسبوعي للمعلمة والعودة لبياناتها', () => {
  assert.match(indexSrc, /function openTeacherTimetableModal\(teacherId\)/);
  assert.match(indexSrc, /location\.hash = '#\/teacher-timetable\/' \+ encodeURIComponent\(teacherId\)/);
  assert.match(indexSrc, /canViewTeachersSchedule/);
});
