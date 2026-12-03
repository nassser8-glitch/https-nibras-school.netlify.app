'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const bcrypt = require('bcryptjs');

const ROOT = path.join(__dirname, '..');

test('Security & functional suite: password reset, email verification, and authorization', async (t) => {
  // 1) Mock db.js and nodemailer in require.cache before loading server.js
  const dbPath = require.resolve('../db.js');
  const nmPath = require.resolve('nodemailer');

  const users = new Map();
  const sessions = new Map();
  const resetTokens = new Map();
  const verifyTokens = new Map();
  const sentEmails = [];
  let schoolData = {
    GIRLS: {
      data: {
        users: [],
        students: [],
        grades: [],
        classes: [],
      },
      ts: 1,
    },
  };

  const passHashA = await bcrypt.hash('PassA1234', 4);
  const passHashB = await bcrypt.hash('PassB1234', 4);
  const passHashAdmin = await bcrypt.hash('Admin1234', 4);

  users.set('u_stu_a', {
    id: 'u_stu_a', school: 'GIRLS', name: 'ط·ط§ظ„ط¨ ط£', username: 'stua',
    email: null, email_verified: false, pending_email: null,
    password_hash: passHashA, plain_password: 'PassA1234',
    role: 'STUDENT', active: true, first_login: false, granted: true, data: {},
  });
  users.set('u_stu_b', {
    id: 'u_stu_b', school: 'GIRLS', name: 'ط·ط§ظ„ط¨ ط¨', username: 'stub',
    email: 'stub@nibras.local', email_verified: false, pending_email: null,
    password_hash: passHashB, plain_password: 'PassB1234',
    role: 'STUDENT', active: true, first_login: false, granted: true, data: {},
  });
  users.set('u_stu_c', {
    id: 'u_stu_c', school: 'GIRLS', name: 'ط·ط§ظ„ط¨ ط¬', username: 'stuc',
    email: 'stuc@gmail.com', email_verified: true, pending_email: null,
    password_hash: passHashB, plain_password: 'PassB1234',
    role: 'STUDENT', active: true, first_login: false, granted: true, data: {},
  });
  users.set('u_admin', {
    id: 'u_admin', school: 'GIRLS', name: 'ط§ظ„ظ…ط¯ظٹط±', username: 'admin',
    email: 'admin@gmail.com', email_verified: true, pending_email: null,
    password_hash: passHashAdmin, plain_password: 'Admin1234',
    role: 'ADMIN', active: true, first_login: false, granted: true, data: {},
  });

  schoolData.GIRLS.data.users = Array.from(users.values()).map(u => ({
    id: u.id, school: u.school, name: u.name, username: u.username,
    email: u.email, emailVerified: u.email_verified, role: u.role, active: u.active,
  }));
  schoolData.GIRLS.data.students = [
    { id: 'u_stu_a', fullName: 'ط·ط§ظ„ط¨ ط£', active: true },
    { id: 'u_stu_b', fullName: 'ط·ط§ظ„ط¨ ط¨', active: true },
    { id: 'u_stu_c', fullName: 'ط·ط§ظ„ط¨ ط¬', active: true },
  ];

  // Active sessions to test session invalidation on password reset
  const tokA = 'sess_a';
  const tokB = 'sess_b';
  const tokC = 'sess_c';
  const tokAdmin = 'sess_admin';
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  sessions.set(sha(tokA), { token_hash: sha(tokA), user_id: 'u_stu_a', school: 'GIRLS', expires_at: new Date(Date.now() + 86400000) });
  sessions.set(sha(tokB), { token_hash: sha(tokB), user_id: 'u_stu_b', school: 'GIRLS', expires_at: new Date(Date.now() + 86400000) });
  sessions.set(sha(tokC), { token_hash: sha(tokC), user_id: 'u_stu_c', school: 'GIRLS', expires_at: new Date(Date.now() + 86400000) });
  sessions.set(sha(tokAdmin), { token_hash: sha(tokAdmin), user_id: 'u_admin', school: 'GIRLS', expires_at: new Date(Date.now() + 86400000) });

  require.cache[nmPath] = {
    id: nmPath,
    filename: nmPath,
    loaded: true,
    exports: {
      createTransport() {
        return {
          async sendMail(opts) {
            sentEmails.push(opts);
            return { messageId: 'mock-' + sentEmails.length };
          },
        };
      },
    },
  };

  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      SCHOOLS: ['GIRLS'],
      pool: { end: async () => {} },
      initSchema: async () => {},
      getFlag: async () => false,
      setFlag: async () => {},
      userById: async (id) => users.get(id) ? { ...users.get(id) } : null,
      userByEmail: async (em) => {
        const low = String(em || '').trim().toLowerCase();
        for (const u of users.values()) if (String(u.email || '').toLowerCase() === low) return { ...u };
        return null;
      },
      countAdmins: async () => Array.from(users.values()).filter(u => u.role === 'ADMIN').length,
      insertUser: async (u) => { users.set(u.id, { ...u }); },
      setSchoolData: async (school, data, ts) => { schoolData[school] = { data, ts }; },
      getSchoolSettings: async () => ({}),
      setSchoolSettings: async () => {},
      listBackups: async () => [],
      saveBackup: async () => {},
      sweepSessions: async () => {},
      userByUsername: async (uname) => {
        const low = String(uname || '').trim().toLowerCase();
        for (const u of users.values()) if (String(u.username || '').toLowerCase() === low) return { ...u };
        return null;
      },
      usersByEmail: async (em) => {
        const low = String(em || '').trim().toLowerCase();
        return Array.from(users.values()).filter(u => String(u.email || '').toLowerCase() === low).map(u => ({ ...u }));
      },
      listUsers: async (school) => Array.from(users.values()).filter(u => u.school === school).map(u => ({ ...u })),
      listAllUsers: async () => Array.from(users.values()).map(u => ({ ...u })),
      usersForLoginStats: async (school) => Array.from(users.values()).filter(u => u.school === school).map(u => ({ ...u })),
      sessionByTokenHash: async (th) => {
        const s = sessions.get(th);
        if (!s) return null;
        const u = users.get(s.user_id);
        if (!u || !u.active) return null;
        return { ...s, name: u.name, role: u.role, active: u.active, first_login: u.first_login, data: u.data };
      },
      touchSession: async () => new Date(Date.now() + 86400000),
      deleteUserSessions: async (uid) => {
        for (const [k, v] of sessions.entries()) if (v.user_id === uid) sessions.delete(k);
      },
      updateUserPasswordHash: async (id, hash, fl) => {
        const u = users.get(id);
        if (u) { u.password_hash = hash; u.first_login = fl !== false; }
      },
      updateUserPlainPassword: async (id, pw) => {
        const u = users.get(id);
        if (u) u.plain_password = pw || null;
      },
      clearFirstLogin: async (id) => {
        const u = users.get(id);
        if (u) u.first_login = false;
      },
      getSchoolData: async (school) => schoolData[school] || null,
      mutateSchoolData: async (school, mutator) => {
        const rec = schoolData[school];
        const out = mutator(rec.data);
        if (out && out.changed) rec.ts++;
        return { written: !!(out && out.changed), value: out && out.value };
      },
      countRecentPasswordResetRequests: async (uid, windowMs) => {
        const cutoff = Date.now() - windowMs;
        let n = 0;
        let last_at = null;
        for (const t of resetTokens.values()) {
          if (t.user_id === uid && t.created_at > cutoff) {
            n++;
            if (!last_at || t.created_at > last_at) last_at = t.created_at;
          }
        }
        return { n, last_at: last_at ? new Date(last_at) : null };
      },
      createPasswordResetToken: async ({ id, userId, tokenHash, ttlMs, ip }) => {
        for (const t of resetTokens.values()) {
          if (t.user_id === userId && !t.used_at) t.used_at = Date.now();
        }
        resetTokens.set(tokenHash, {
          id, user_id: userId, token_hash: tokenHash,
          expires_at: Date.now() + ttlMs, used_at: null, created_at: Date.now(), ip,
        });
      },
      findValidPasswordResetToken: async (tokenHash) => {
        const t = resetTokens.get(tokenHash);
        if (!t || t.used_at || t.expires_at <= Date.now()) return null;
        const u = users.get(t.user_id);
        if (!u || !u.active) return null;
        return { ...t, username: u.username, name: u.name, school: u.school, role: u.role, active: u.active, email: u.email, email_verified: u.email_verified };
      },
      consumePasswordResetTokenAndUpdatePassword: async ({ tokenHash, passwordHash, plainPassword }) => {
        const t = resetTokens.get(tokenHash);
        if (!t || t.used_at || t.expires_at <= Date.now()) return null;
        const u = users.get(t.user_id);
        if (!u || !u.active) return null;
        t.used_at = Date.now();
        u.password_hash = passwordHash;
        u.plain_password = plainPassword || null;
        u.first_login = false;
        for (const [k, v] of sessions.entries()) if (v.user_id === u.id) sessions.delete(k);
        return { ...u };
      },
      countRecentEmailVerificationRequests: async (uid, windowMs) => {
        const cutoff = Date.now() - windowMs;
        let n = 0;
        let last_at = null;
        for (const t of verifyTokens.values()) {
          if (t.user_id === uid && t.created_at > cutoff) {
            n++;
            if (!last_at || t.created_at > last_at) last_at = t.created_at;
          }
        }
        return { n, last_at: last_at ? new Date(last_at) : null };
      },
      createEmailVerificationToken: async ({ id, userId, pendingEmail, tokenHash, ttlMs, ip }) => {
        for (const t of verifyTokens.values()) {
          if (t.user_id === userId && !t.used_at) t.used_at = Date.now();
        }
        const u = users.get(userId);
        if (u) u.pending_email = pendingEmail;
        verifyTokens.set(tokenHash, {
          id, user_id: userId, pending_email: pendingEmail, token_hash: tokenHash,
          expires_at: Date.now() + ttlMs, used_at: null, created_at: Date.now(), ip,
        });
      },
      deletePasswordResetToken: async (id) => {
        for (const [k, v] of resetTokens.entries()) if (v.id === id) resetTokens.delete(k);
      },
      deleteEmailVerificationToken: async (id, userId, previousPendingEmail = null) => {
        for (const [k, v] of verifyTokens.entries()) if (v.id === id) verifyTokens.delete(k);
        const u = users.get(userId);
        if (u) u.pending_email = previousPendingEmail;
      },
      consumeEmailVerificationToken: async (tokenHash) => {
        const t = verifyTokens.get(tokenHash);
        if (!t || t.used_at || t.expires_at <= Date.now()) return null;
        const u = users.get(t.user_id);
        if (!u || !u.active) return null;
        for (const other of users.values()) {
          if (other.id !== u.id && String(other.email || '').toLowerCase() === String(t.pending_email || '').toLowerCase()) {
            const err = new Error('email_in_use');
            err.code = 'email_in_use';
            throw err;
          }
        }
        t.used_at = Date.now();
        u.email = t.pending_email;
        u.email_verified = true;
        u.email_verified_at = new Date();
        u.pending_email = null;
        return { ...u };
      },
      emailExistsForOtherUser: async (email, excludeUserId) => {
        const clean = String(email || '').trim().toLowerCase();
        if (!clean) return false;
        for (const u of users.values()) {
          if (u.id !== String(excludeUserId || '') && String(u.email || '').toLowerCase() === clean) return true;
        }
        return false;
      },
      setUserEmailByAdmin: async (userId, email, verified = true) => {
        const u = users.get(userId);
        if (!u) return null;
        u.email = email ? String(email).toLowerCase().trim() : null;
        u.email_verified = !!(u.email && verified !== false);
        u.pending_email = null;
        return { ...u };
      },
    },
  };

  // Monkey-patch http.Server.prototype.listen briefly to capture the server instance
  process.env.PORT = '0';
  process.env.WEBROOT = 'public';
  process.env.MAIL_HOST = 'smtp.nibras-mail.org';
  process.env.MAIL_PORT = '587';
  process.env.MAIL_USER = 'noreply@nibras-mail.org';
  process.env.MAIL_PASS = 'testpass';
  process.env.MAIL_FROM = 'noreply@nibras-mail.org';

  let capturedApp = null;
  const origListen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (...args) {
    capturedApp = this.listeners('request')[0];
    const cb = args.find(a => typeof a === 'function');
    if (cb) setImmediate(cb);
    return this;
  };
  try {
    require('../server.js');
  } finally {
    http.Server.prototype.listen = origListen;
  }

  await new Promise((resolve) => setImmediate(resolve));

  async function dispatch(method, urlPath, body, cookieToken, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const socket = new PassThrough();
      socket.remoteAddress = extraHeaders['X-Forwarded-For'] || '127.0.0.1';
      const req = new http.IncomingMessage(socket);
      req.method = method;
      req.url = urlPath;
      req.headers = {
        host: 'nibras.test',
        'x-forwarded-proto': 'https',
      };
      for (const [k, v] of Object.entries(extraHeaders)) {
        req.headers[k.toLowerCase()] = v;
      }
      if (cookieToken) req.headers.cookie = 'nibras_session=' + cookieToken;
      let rawBody = null;
      if (body !== undefined) {
        rawBody = Buffer.from(JSON.stringify(body), 'utf8');
        req.headers['content-type'] = 'application/json';
        req.headers['content-length'] = String(rawBody.length);
      }

      const res = new http.ServerResponse(req);
      const chunks = [];
      res.write = function (chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      };
      res.end = function (chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        const hdrs = new Map();
        for (const [k, v] of Object.entries(res.getHeaders())) hdrs.set(k.toLowerCase(), String(v));
        resolve({ status: res.statusCode, headers: hdrs, json, text });
        return res;
      };
      res.on('error', reject);

      capturedApp(req, res);
      if (rawBody) req.push(rawBody);
      req.push(null);
    });
  }

  async function reqJson(method, urlPath, body, cookieToken, extraHeaders = {}) {
    return dispatch(method, urlPath, body, cookieToken, extraHeaders);
  }

  await t.test('1) ظ…ظ†ط¹ ط§ط³طھط¹ط§ط¯ط© ظƒظ„ظ…ط© ظ…ط±ظˆط± ط­ط³ط§ط¨ ط¨ط¯ظˆظ† ط¨ط±ظٹط¯ ظ…ظˆط«ظ‚ (ظˆط¹ط¯ظ… ط¹ط±ط¶ ط£ظٹ ط±ظ…ط²)', async () => {
    const r1 = await reqJson('POST', '/api/auth/forgot-password', { login: 'stua' }, null, { 'X-Forwarded-For': '10.0.0.1' });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.ok, false);
    assert.equal(r1.json.error, 'no_verified_email');
    assert.equal(r1.json.needsAdmin, true);
    assert.equal(r1.json.code, undefined);
    assert.equal(r1.json.token, undefined);

    // Also fake @nibras.local email must NOT be treated as verified
    const r2 = await reqJson('POST', '/api/auth/forgot-password', { login: 'stub' }, null, { 'X-Forwarded-For': '10.0.0.2' });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.ok, false);
    assert.equal(r2.json.error, 'no_verified_email');
    assert.equal(sentEmails.length, 0);
  });

  await t.test('2) ط¥ط±ط³ط§ظ„ ط±ط§ط¨ط· ط§ط³طھط¹ط§ط¯ط© ظ…ط´ظپظ‘ط± (Hash) ظ„ط¨ط±ظٹط¯ ظ…ظˆط«ظ‚ ظپظ‚ط·طŒ طµط§ظ„ط­ 10 ط¯ظ‚ط§ط¦ظ‚طŒ ظˆظٹظڈط³طھط®ط¯ظ… ظ…ط±ط© ظˆط§ط­ط¯ط©', async () => {
    const r = await reqJson('POST', '/api/auth/forgot-password', { login: 'stuc' }, null, { 'X-Forwarded-For': '10.0.0.3' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.code, undefined);
    assert.equal(r.json.token, undefined);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'stuc@gmail.com');

    const m = sentEmails[0].text.match(/\/reset-password\?token=([a-f0-9]{64})/i);
    assert.ok(m, 'Reset link with 64-hex token must be in email');
    const rawToken = m[1];
    const tokenHash = sha(rawToken);
    assert.ok(resetTokens.has(tokenHash), 'Token must be stored hashed in DB');
    assert.equal(resetTokens.has(rawToken), false, 'Plaintext token must NOT be stored');

    // Validate token
    const v = await reqJson('GET', '/api/auth/reset-password/validate?token=' + rawToken);
    assert.equal(v.status, 200);
    assert.equal(v.json.ok, true);
    assert.equal(v.json.username, 'stuc');

    // Mismatch password rejected
    const bad1 = await reqJson('POST', '/api/auth/reset-password', { token: rawToken, newPassword: 'NewPass123', confirmPassword: 'Different1' });
    assert.equal(bad1.status, 400);
    assert.equal(bad1.json.error, 'password_mismatch');

    // Apply reset
    const okRes = await reqJson('POST', '/api/auth/reset-password', { token: rawToken, newPassword: 'NewPass123', confirmPassword: 'NewPass123' });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.ok, true);

    // Existing session for stuc must be invalidated
    assert.equal(sessions.has(sha(tokC)), false);
    // New password hash works
    assert.equal(await bcrypt.compare('NewPass123', users.get('u_stu_c').password_hash), true);

    // Reusing same token must fail (single-use)
    const reuse = await reqJson('POST', '/api/auth/reset-password', { token: rawToken, newPassword: 'AnotherPass1', confirmPassword: 'AnotherPass1' });
    assert.equal(reuse.status, 400);
    assert.equal(reuse.json.error, 'invalid_or_expired');
  });

  await t.test('3) ط±ظپط¶ ط§ظ„ط±ط§ط¨ط· ط§ظ„ظ…ظ†طھظ‡ظٹ ط§ظ„طµظ„ط§ط­ظٹط© ظˆط¥ظٹظ‚ط§ظپ ط§ظ„ظ…ط³ط§ط± ط§ظ„ظ‚ط¯ظٹظ… recover-password', async () => {
    const expiredRaw = crypto.randomBytes(32).toString('hex');
    resetTokens.set(sha(expiredRaw), {
      id: 'prt_exp', user_id: 'u_stu_c', token_hash: sha(expiredRaw),
      expires_at: Date.now() - 1000, used_at: null, created_at: Date.now() - 700000,
    });
    const v = await reqJson('GET', '/api/auth/reset-password/validate?token=' + expiredRaw);
    assert.equal(v.status, 400);
    assert.equal(v.json.error, 'invalid_or_expired');

    const r = await reqJson('POST', '/api/auth/reset-password', { token: expiredRaw, newPassword: 'NewPass123', confirmPassword: 'NewPass123' });
    assert.equal(r.status, 400);

    const old = await reqJson('POST', '/api/auth/recover-password', { login: 'stuc', code: '123456', newPassword: 'NewPass123' });
    assert.equal(old.status, 410);
  });

  await t.test('4) ط­ظ…ط§ظٹط© ظ…ظ† طھظƒط±ط§ط± ط·ظ„ط¨ط§طھ ط§ظ„ط§ط³طھط¹ط§ط¯ط© ط¹ظ„ظ‰ ظ†ظپط³ ط§ظ„ط­ط³ط§ط¨', async () => {
    const r = await reqJson('POST', '/api/auth/forgot-password', { login: 'stuc' }, null, { 'X-Forwarded-For': '10.0.0.99' });
    assert.equal(r.status, 429);
    assert.equal(r.json.error, 'rate_limited');
  });

  await t.test('5) ط§ظ„طھط­ظ‚ظ‚ ظ…ظ† ظ…ظ„ظƒظٹط© ط§ظ„ط¨ط±ظٹط¯ ظ‚ط¨ظ„ ط§ط¹طھظ…ط§ط¯ظ‡ ظˆظ…ظ†ط¹ طھط¹ط¯ظٹظ„ ط¨ط±ظٹط¯ ط£ظˆ ظƒظ„ظ…ط© ظ…ط±ظˆط± ط­ط³ط§ط¨ ط¢ط®ط±', async () => {
    // Student A cannot target Student B via update-profile / change-password / request-email-verification / admin endpoints
    const idor1 = await reqJson('POST', '/api/auth/update-profile', { userId: 'u_stu_b', email: 'hack@gmail.com' }, tokA);
    assert.equal(idor1.status, 403);
    const idor2 = await reqJson('POST', '/api/auth/change-password', { userId: 'u_stu_b', newPassword: 'Hacked123' }, tokA);
    assert.equal(idor2.status, 403);
    const idor3 = await reqJson('POST', '/api/auth/admin/update-email', { userId: 'u_stu_b', email: 'hack@gmail.com' }, tokA);
    assert.equal(idor3.status, 403);
    const idor4 = await reqJson('GET', '/api/auth/admin/email-status', undefined, tokA);
    assert.equal(idor4.status, 403);
    const unauthAccounts = await reqJson('GET', '/api/auth/accounts');
    assert.equal(unauthAccounts.status, 401);

    // Duplicate email rejected across accounts
    const dupReq = await reqJson('POST', '/api/auth/request-email-verification', { email: 'stuc@gmail.com' }, tokA);
    assert.equal(dupReq.status, 409);
    assert.equal(dupReq.json.error, 'email_in_use');

    // Student A updates own email -> stays unverified / pending until verification link clicked
    const upd = await reqJson('POST', '/api/auth/update-profile', { email: 'stua.real@gmail.com' }, tokA);
    assert.equal(upd.status, 200);
    assert.equal(upd.json.verificationSent, true);
    assert.equal(users.get('u_stu_a').email, null);
    assert.equal(users.get('u_stu_a').pending_email, 'stua.real@gmail.com');
    assert.equal(users.get('u_stu_a').email_verified, false);

    const lastMail = sentEmails[sentEmails.length - 1];
    assert.equal(lastMail.to, 'stua.real@gmail.com');
    const vm = lastMail.text.match(/\/verify-email\?token=([a-f0-9]{64})/i);
    assert.ok(vm, 'Verification link must be emailed');

    const ver = await reqJson('POST', '/api/auth/verify-email', { token: vm[1] });
    assert.equal(ver.status, 200);
    assert.equal(ver.json.ok, true);
    assert.equal(users.get('u_stu_a').email, 'stua.real@gmail.com');
    assert.equal(users.get('u_stu_a').email_verified, true);
    assert.equal(users.get('u_stu_a').pending_email, null);
  });

  await t.test('6) ط¥ط¯ط§ط±ط© ط§ظ„ط¨ط±ظٹط¯ ط§ظ„ط¥ظ„ظƒطھط±ظˆظ†ظٹ ظ…ظ† ظ„ظˆط­ط© ط§ظ„ظ…ط¯ظٹط± (ظ…ط¹ ط§ط´طھط±ط§ط· ط§ظ„طھط­ظ‚ظ‚) ظˆط§ظ„طµظپط­ط§طھ ط§ظ„ظ…ط³طھظ‚ظ„ط©', async () => {
    const admDup = await reqJson('POST', '/api/auth/admin/update-email', { userId: 'u_stu_b', email: 'stuc@gmail.com' }, tokAdmin);
    assert.equal(admDup.status, 409);
    assert.equal(admDup.json.error, 'email_in_use');

    const admUpd = await reqJson('POST', '/api/auth/admin/update-email', { userId: 'u_stu_b', email: 'stub.real@gmail.com' }, tokAdmin);
    assert.equal(admUpd.status, 200);
    assert.equal(admUpd.json.verificationSent, true);
    assert.equal(users.get('u_stu_b').pending_email, 'stub.real@gmail.com');
    assert.equal(users.get('u_stu_b').email_verified, false);

    const admMail = sentEmails[sentEmails.length - 1];
    assert.equal(admMail.to, 'stub.real@gmail.com');
    const admVm = admMail.text.match(/\/verify-email\?token=([a-f0-9]{64})/i);
    assert.ok(admVm);
    const admVer = await reqJson('POST', '/api/auth/verify-email', { token: admVm[1] });
    assert.equal(admVer.status, 200);
    assert.equal(users.get('u_stu_b').email, 'stub.real@gmail.com');
    assert.equal(users.get('u_stu_b').email_verified, true);

    const list = await reqJson('GET', '/api/auth/admin/email-status', undefined, tokAdmin);
    assert.equal(list.status, 200);
    assert.equal(list.json.ok, true);
    assert.ok(list.json.users.length >= 4);

    // Standalone pages
    const pReset = await dispatch('GET', '/reset-password');
    assert.equal(pReset.status, 200);
    assert.match(pReset.headers.get('cache-control') || '', /no-store/);
    const pVerify = await dispatch('GET', '/verify-email');
    assert.equal(pVerify.status, 200);
    assert.match(pVerify.headers.get('cache-control') || '', /no-store/);

    // Frontend index.html no longer displays reset code on screen
    const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    assert.equal(indexHtml.includes('r.j.code'), false);
    assert.equal(indexHtml.includes('function forgotReset'), false);
  });

  await t.test('7) ط¹ط²ظ„ ط¹ط¯ط§ط¯ طھط¹ط¯ظٹظ„ ط§ظ„ط¨ط±ظٹط¯ ظ„ظƒظ„ ظ…ط³طھط®ط¯ظ… ظˆط§ط³طھط¹ط§ط¯ط© ظƒظ„ظ…ط© ط§ظ„ظ…ط±ظˆط± ط¨ط§ظ„ط¨ط±ظٹط¯ ط§ظ„ظ…ظˆط«ظ‚ ط§ظ„ط¬ط¯ظٹط¯', async () => {
    // Even if admin/other users share the same IP, stua's single email-verification request succeeds
    // Note: stua already verified stua.real@gmail.com in test 5; let's test password reset with the new email!
    const fp = await reqJson('POST', '/api/auth/forgot-password', { login: 'stua.real@gmail.com' }, null, { 'X-Forwarded-For': '10.0.0.55' });
    assert.equal(fp.status, 200);
    assert.equal(fp.json.ok, true);
    const lastMail = sentEmails[sentEmails.length - 1];
    assert.equal(lastMail.to, 'stua.real@gmail.com');
    assert.match(lastMail.text, /\/reset-password\?token=[a-f0-9]{64}/i);
  });
});

