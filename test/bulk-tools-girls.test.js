'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRV = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const DB = fs.readFileSync(path.join(ROOT, 'db.js'), 'utf8');
const IDX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const STU_TOOL = fs.readFileSync(path.join(ROOT, 'public', 'bulk-students-tool.js'), 'utf8');
const TCH_TOOL = fs.readFileSync(path.join(ROOT, 'public', 'teacher-batch-tool.js'), 'utf8');

test('1) مسارات الإنشاء الجماعي للمعلمات والطالبات موجودة في server.js ومحصورة بقسم البنات', () => {
  assert.ok(SRV.includes("app.post('/api/auth/admin/bulk-create-teachers'"), 'مسار bulk-create-teachers مفقود');
  assert.ok(SRV.includes("app.post('/api/auth/admin/bulk-create-students'"), 'مسار bulk-create-students مفقود');
  assert.ok(SRV.includes("if (sessionSchool !== 'GIRLS')"), 'يجب حصر bulk-create-students بقسم GIRLS');
  assert.ok(SRV.includes("school: 'GIRLS'"), 'يجب إنشاء الطالبات في قسم GIRLS');
});

test('2) أدوات الإنشاء الجماعي في الواجهة مربوطة في index.html وتعمل بهوية البنات الوردية', () => {
  assert.ok(IDX.includes('/bulk-students-tool.js?v=bulk-girls-1'), 'ربط bulk-students-tool.js مفقود');
  assert.ok(IDX.includes('/teacher-batch-tool.js?v=teacher-batch-girls-1'), 'ربط teacher-batch-tool.js مفقود');
  assert.ok(IDX.includes('teacherBatchJsonInput'), 'زر إضافة المعلمات دفعة واحدة مفقود');
  assert.ok(STU_TOOL.includes("activeSchool() !== 'GIRLS'"), 'أداة الطالبات يجب أن تتحقق من قسم GIRLS');
  assert.ok(STU_TOOL.includes('#be185d'), 'أداة الطالبات يجب أن تستخدم الهوية الوردية');
  assert.ok(TCH_TOOL.includes('بيانات_دخول_معلمات_البنات.xlsx'), 'تصدير بيانات المعلمات يجب أن يكون باسم البنات');
});

test('3) صلاحيات إسناد المواد والمعلمات موجودة في index.html', () => {
  assert.ok(IDX.includes('function canAssignTeachers(u)'), 'دالة canAssignTeachers مفقودة');
  assert.ok(IDX.includes('function canAssignSubjects(u)'), 'دالة canAssignSubjects مفقودة');
});

test('4) حارس قاعدة البيانات nibras_girls_db والهوية الوردية وإصلاح iOS Safari محفوظة', () => {
  assert.ok(DB.includes("PRODUCTION_DB_NAME = 'nibras_girls_db'"), 'حارس قاعدة nibras_girls_db مفقود');
  assert.ok(IDX.includes('--primary:#be185d'), 'الهوية الوردية مفقودة');
  assert.ok(IDX.includes('QuotaExceededError') || fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8').includes('nibras-v222'), 'إصدار SW/iOS Safari محفوظ');
});
