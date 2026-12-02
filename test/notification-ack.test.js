'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

test('1. مسار حفظ الاطلاع الذري في الخادم لتنبيهات الهروب والإشعارات', () => {
  assert.match(serverSrc, /app\.post\('\/api\/notifications\/:school\/ack'/);
  assert.match(serverSrc, /kind === 'escapeAlert'/);
  assert.match(serverSrc, /kind === 'adminMsg'/);
  assert.match(serverSrc, /a\.clearedBy = Object\.assign\(\{\}, a\.clearedBy \|\| \{\}, \{ \[uid\]: now \}\)/);
  assert.match(serverSrc, /if \(m\.teacherId === uid && m\.teacherId !== 'ALL'\)/);
});

test('2. دمج الإشعارات وتنبيهات الهروب بشكل رتيب ومستقل لكل مستخدم في الخادم', () => {
  assert.match(serverSrc, /function mergeEscapeAlerts\(prev, incoming\)/);
  assert.match(serverSrc, /if \(key === 'escapeAlerts'\) \{ merged\[key\] = mergeEscapeAlerts\(a, b\); continue; \}/);
  assert.match(serverSrc, /out\.clearedBy = Object\.assign\(\{\}, cur\.clearedBy \|\| \{\}, a\.clearedBy \|\| \{\}\)/);
});

test('3. تحديث الواجهة عند الضغط على تم الاطلاع وإرسال الحفظ الفوري للخادم', () => {
  assert.match(indexSrc, /if\(a\.clearedBy && user\.id && \(user\.id in a\.clearedBy\)\) return false;/);
  assert.match(indexSrc, /fetch\('\/api\/notifications\/' \+ encodeURIComponent\(school\) \+ '\/ack'/);
  assert.match(indexSrc, /if\(m\.teacherId === u\.id && m\.teacherId !== 'ALL'\) m\.dismissed = true;/);
  assert.match(indexSrc, /kind:'escapeAlert'/);
  assert.match(indexSrc, /kind:'adminMsg'/);
});
