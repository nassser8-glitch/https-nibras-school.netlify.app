'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const dbSrc = fs.readFileSync(path.join(ROOT, 'db.js'), 'utf8');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const resetHtml = fs.readFileSync(path.join(ROOT, 'public', 'reset-password.html'), 'utf8');
const verifyHtml = fs.readFileSync(path.join(ROOT, 'public', 'verify-email.html'), 'utf8');

test('1. تخزين رموز الاستعادة والتحقق مشفرة في قاعدة البيانات ولمدة 10 دقائق واستخدام مرة واحدة', () => {
  assert.match(dbSrc, /CREATE TABLE IF NOT EXISTS password_reset_tokens/);
  assert.match(dbSrc, /CREATE TABLE IF NOT EXISTS email_verification_tokens/);
  assert.match(dbSrc, /AND used_at IS NULL\s+AND expires_at > now\(\)/);
  assert.match(serverSrc, /RESET_CODE_TTL_MS = 10 \* 60 \* 1000/);
  assert.match(serverSrc, /crypto\.createHash\('sha256'\)\.update\(rawToken\)\.digest\('hex'\)/);
});

test('2. منع كشف رمز الاستعادة على الشاشة وإحالة الحسابات غير الموثقة للإدارة', () => {
  const forgotBlock = serverSrc.slice(
    serverSrc.indexOf("app.post('/api/auth/forgot-password'"),
    serverSrc.indexOf("app.get('/api/auth/reset-password/validate'")
  );
  assert.doesNotMatch(forgotBlock, /fallback:\s*true/);
  assert.doesNotMatch(forgotBlock, /res\.json\([^)]*\bcode\b/);
  assert.match(forgotBlock, /no_verified_email/);
  assert.match(forgotBlock, /needsAdmin:\s*true/);
  assert.match(forgotBlock, /countRecentPasswordResetRequests/);
  assert.match(serverSrc, /app\.post\('\/api\/auth\/recover-password'[\s\S]{0,120}410/);
});

test('3. منع أي مستخدم من تغيير بريد أو كلمة مرور حساب آخر وإدارة البريد للمدير', () => {
  assert.match(serverSrc, /app\.post\('\/api\/auth\/update-profile'[\s\S]{0,350}String\(targetId\) !== String\(req\.session\.user_id\)\) return res\.status\(403\)/);
  assert.match(serverSrc, /app\.post\('\/api\/auth\/request-email-verification'[\s\S]{0,350}String\(targetId\) !== String\(req\.session\.user_id\)\) return res\.status\(403\)/);
  assert.match(serverSrc, /app\.post\('\/api\/auth\/admin\/update-email'/);
  assert.match(serverSrc, /app\.get\('\/api\/auth\/admin\/email-status'/);
});

test('4. توفر الصفحات المستقلة وواجهة الحساب والمدير بدون عرض رمز الاستعادة', () => {
  assert.match(resetHtml, /\/api\/auth\/reset-password\/validate/);
  assert.match(resetHtml, /\/api\/auth\/reset-password/);
  assert.match(verifyHtml, /\/api\/auth\/verify-email/);
  assert.match(indexSrc, /renderEmailStatusBadge/);
  assert.match(indexSrc, /openAdminEmailManager/);
  assert.match(indexSrc, /saveAccountEmail/);
  assert.doesNotMatch(indexSrc, /r\.j\.code/);
});
