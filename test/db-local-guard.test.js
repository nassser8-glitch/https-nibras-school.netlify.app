'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

// Mock pg so no network/socket is ever opened during unit tests
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, isMain, opts) {
  if (req === 'pg') return '__fake_pg_guard__';
  return origResolve.call(this, req, parent, isMain, opts);
};
require.cache['__fake_pg_guard__'] = {
  id: '__fake_pg_guard__', filename: '__fake_pg_guard__', loaded: true,
  exports: { Pool: class { constructor(cfg) { this.cfg = cfg; } async connect() { throw new Error('Should not connect in guard test'); } } },
};

const DB_PATH = path.join(__dirname, '..', 'db.js');
function loadDbWithEnv(envOverrides) {
  const keys = ['DATABASE_URL', 'NODE_ENV', 'NIBRAS_REQUIRE_GIRLS_DB'];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  try {
    for (const k of keys) {
      if (envOverrides[k] === undefined) delete process.env[k];
      else process.env[k] = envOverrides[k];
    }
    delete require.cache[DB_PATH];
    return require(DB_PATH);
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k];
    }
  }
}

const LOCAL_URL = 'postgres://postgres:secret@127.0.0.1:5433/nibras_girls_local';
const RENDER_HOST = 'dpg-dc5j6jkipgvc73ciopa0-a';
const RENDER_URL = `postgresql://user:secret@${RENDER_HOST}:5432/nibras_girls_db`;
const RENDER_URL_NO_PORT = `postgresql://user:secret@${RENDER_HOST}/nibras_girls_db`;

test('1) قسم GIRLS فقط مع السماح بقاعدة اختبار محلية محددة', () => {
  const db = loadDbWithEnv({});
  assert.deepEqual(db.SCHOOLS, ['GIRLS']);
  assert.equal(db.REQUIRED_DB_NAME, 'nibras_girls_local');
  assert.equal(db.ALLOWED_DB_HOST, '127.0.0.1');
  assert.equal(db.ALLOWED_DB_PORT, '5433');
  assert.equal(db.PRODUCTION_DB_NAME, 'nibras_girls_db');
  assert.equal(db.PRODUCTION_DB_HOST, RENDER_HOST);
  assert.equal(db.PRODUCTION_DB_PORT, '5432');
});

test('2) السماح بقاعدة البنات المحلية المحددة فقط خارج الإنتاج', () => {
  const db = loadDbWithEnv({ DATABASE_URL: LOCAL_URL });
  const res = db.validateDatabaseUrl(LOCAL_URL);
  assert.equal(res.host, '127.0.0.1');
  assert.equal(res.port, '5433');
  assert.equal(res.name, 'nibras_girls_local');
  assert.equal(res.environment, 'local');
});

test('3) السماح بقاعدة Render الداخلية المخصصة لتطبيق البنات في الإنتاج مع :5432 أو بدون كتابة المنفذ', () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const dbWithPort = loadDbWithEnv({ DATABASE_URL: RENDER_URL, NODE_ENV: 'production' });
    const resWithPort = dbWithPort.validateDatabaseUrl(RENDER_URL);
    assert.equal(resWithPort.host, RENDER_HOST);
    assert.equal(resWithPort.port, '5432');
    assert.equal(resWithPort.name, 'nibras_girls_db');
    assert.equal(resWithPort.environment, 'production');

    const dbNoPort = loadDbWithEnv({ DATABASE_URL: RENDER_URL_NO_PORT, NODE_ENV: 'production' });
    const resNoPort = dbNoPort.validateDatabaseUrl(RENDER_URL_NO_PORT);
    assert.equal(resNoPort.host, RENDER_HOST);
    assert.equal(resNoPort.port, '5432');
    assert.equal(resNoPort.name, 'nibras_girls_db');
    assert.equal(resNoPort.environment, 'production');
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
  }
});

test('4) منع الاتصال بقواعد البنين محلياً وفي الإنتاج', () => {
  for (const name of ['nibras_boys_psay', 'nibras_boys_local', 'nibras_boys_db']) {
    const localUrl = `postgres://user:secret@127.0.0.1:5433/${name}`;
    assert.throws(() => loadDbWithEnv({ DATABASE_URL: localUrl }), /boys database.*strictly forbidden/i);

    const prodUrl = `postgresql://user:secret@${RENDER_HOST}/${name}`;
    assert.throws(() => loadDbWithEnv({ DATABASE_URL: prodUrl, NODE_ENV: 'production' }), /boys database.*strictly forbidden/i);
  }
});

test('5) رفض أي منفذ أو مضيف أو قاعدة بيانات غير معتمدة في الإنتاج', () => {
  for (const badPort of ['5433', '5431', '6432']) {
    assert.throws(
      () => loadDbWithEnv({ DATABASE_URL: `postgresql://user:secret@${RENDER_HOST}:${badPort}/nibras_girls_db`, NODE_ENV: 'production' }),
      /approved girls Render internal host/i
    );
  }
  assert.throws(
    () => loadDbWithEnv({ DATABASE_URL: 'postgresql://user:secret@ep-bitter-rice-aerhp71v-pooler.c-2.us-east-2.aws.neon.tech/neondb?sslmode=require', NODE_ENV: 'production' }),
    /approved girls Render internal host/i
  );
  assert.throws(
    () => loadDbWithEnv({ DATABASE_URL: `postgresql://user:secret@${RENDER_HOST}/nibras_prod`, NODE_ENV: 'production' }),
    /approved girls Render internal host/i
  );
  assert.throws(
    () => loadDbWithEnv({ DATABASE_URL: `postgresql://user:secret@${RENDER_HOST}:5432/postgres`, NODE_ENV: 'production' }),
    /approved girls Render internal host/i
  );
});

test('6) منع المضيف أو المنفذ أو اسم قاعدة محلية غير معتمد', () => {
  assert.throws(() => loadDbWithEnv({ DATABASE_URL: 'postgres://user:secret@localhost:5433/nibras_girls_local' }), /127\.0\.0\.1:5433/i);
  assert.throws(() => loadDbWithEnv({ DATABASE_URL: 'postgres://user:secret@127.0.0.1:5432/nibras_girls_local' }), /127\.0\.0\.1:5433/i);
  assert.throws(() => loadDbWithEnv({ DATABASE_URL: 'postgres://user:secret@127.0.0.1:5433/nibras_girls_prod' }), /nibras_girls_local/i);
});

test('7) رفض بدء initSchema إذا لم يُحدَّد DATABASE_URL', async () => {
  const db = loadDbWithEnv({});
  await assert.rejects(async () => { await db.initSchema(); }, /DATABASE_URL must be explicitly set/i);
});

test('8) رفض بدء التطبيق في الإنتاج إذا غاب DATABASE_URL', () => {
  assert.throws(() => loadDbWithEnv({ NODE_ENV: 'production' }), /DATABASE_URL is required/i);
});
