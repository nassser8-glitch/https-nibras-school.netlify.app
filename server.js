'use strict';
// ============================================================
// نبراس — خادم آمن (Express + PostgreSQL + جلسات حقيقية)
// الاستبدال الكامل لخادم JSON + SYNC_KEY القديم
// ============================================================
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const nodemailer = require('nodemailer');
const db = require('./db');
// خصوصية الملاحظات + حساب أرصدة النقاط على الخادم (مصدر الحقيقة بعد إخفاء النصوص)
const notePrivacy = require('./notes-privacy');
const transferPrivacy = require('./transfers-privacy');
// صلاحية واتساب لمسار الموافقة الفردية (منطق خالص بلا وصول لقاعدة البيانات)
const wa = require('./whatsapp');
const schoolAnn = require('./school-announcements');
const weeklyPlans = require('./weekly-plans');
const phonePolicy = require('./phone-policy');
const usernamePolicy = require('./username-policy');

// قراءة متغير: من Environment أولاً، ثم من ملف سري في /etc/secrets (بديل Render)
function envOrSecret(name, fallback) {
  if (process.env[name]) return process.env[name];
  const p = '/etc/secrets/' + name;
  try {
    if (fs.existsSync(p)) {
      const v = fs.readFileSync(p, 'utf8').trim();
      if (v) return v;
    }
  } catch (_) { /* تجاهل */ }
  return fallback;
}

function staticHasIndex(dir) {
  try { return fs.existsSync(dir) && fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'index.html')); } catch (_) { return false; }
}
// التفضيل القطعي: public/ (النسخة المطوَّرة النشطة) يتقدَّم دائماً على public-build/
// (القديمة المشفّرة) مهما ضُبطت WEBROOT على public-build في إعدادات الاستضافة.
// لن يُقدَّم public-build إلا في غياب public/index.html تماماً.
function pickRoot() {
  const wanted = [
    path.join(__dirname, 'public'),
    path.resolve(process.cwd(), 'public'),
    path.join(__dirname, 'public-build'),
    path.resolve(process.cwd(), 'public-build'),
  ];
  const fromEnv = process.env.WEBROOT ? path.resolve(__dirname, process.env.WEBROOT) : null;
  if (fromEnv && staticHasIndex(fromEnv) && !/public-build/i.test(fromEnv)) wanted.unshift(fromEnv);
  for (const cand of wanted) {
    if (staticHasIndex(cand)) { console.log('[static] ROOT ->', cand); return cand; }
  }
  return path.join(__dirname, 'public');
}
let ROOT = pickRoot();
console.log('[static] WEBROOT=' + (process.env.WEBROOT || '') + ' ROOT=' + ROOT + ' hasIndex=' + staticHasIndex(ROOT));
console.log('[static] WEBROOT=' + (process.env.WEBROOT || '') + ' ROOT=' + ROOT + ' hasIndex=' + staticHasIndex(ROOT));
const PORT = Number(process.env.PORT) || 8090;
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS) || 24 * 60 * 60 * 1000; // 24 ساعة
const SESSION_COOKIE = 'nibras_session';
const MAX_BODY_MB = Number(process.env.MAX_BODY_MB) || 20;
const BCRYPT_ROUNDS = 10;

// حسابات مفعّلة قسرياً: لا يُسمح لأي نسخة قديمة من أي جهازٍ بإعادة تعطيلها
// (على سبيل المثال: المعلم المفوّض يدوياً من المدير — الحماية ضمن حساب واحد)
const FORCE_ACTIVE = new Set([
  'id_81dc0acd1fde3501', // عبد الواسع هارون (abdulwase) — مفعّل يدوياً من المدير
]);

// بريد استعادة الرقم السري (SMTP) — يأتي من متغيرات البيئة (لا يُحفظ في الكود)
const MAIL_HOST = envOrSecret('MAIL_HOST', '');
const MAIL_PORT = Number(envOrSecret('MAIL_PORT', '587'));
const MAIL_SECURE = Number(MAIL_PORT) === 465;
const MAIL_USER = envOrSecret('MAIL_USER', '');
const MAIL_PASS = envOrSecret('MAIL_PASS', '');
const MAIL_FROM = envOrSecret('MAIL_FROM', '') || MAIL_USER;
const MAIL_API_KEY = envOrSecret('MAIL_API_KEY', '');
let mailTransporter = null;
function getMailer() {
  if (!MAIL_HOST || !MAIL_USER || !MAIL_PASS) return null;
  if (!mailTransporter) {
    mailTransporter = nodemailer.createTransport({
      host: MAIL_HOST, port: MAIL_PORT, secure: MAIL_SECURE,
      auth: { user: MAIL_USER, pass: MAIL_PASS },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
      connectionOptions: { family: 4 },
    });
  }
  return mailTransporter;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const FAKE_EMAIL_DOMAINS_RE = /@(nibras|school|local|example|test)(\.|$)/i;
function isRealEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return EMAIL_RE.test(e) && !FAKE_EMAIL_DOMAINS_RE.test(e);
}
function buildPublicBaseUrl(req) {
  const configured = envOrSecret('PUBLIC_BASE_URL', '').trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(configured)) return configured;
  const protoHeader = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim().toLowerCase();
  const proto = (protoHeader === 'http' || protoHeader === 'https') ? protoHeader : 'https';
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  if (!host || /[\r\n\s@]/.test(host)) return '';
  return proto + '://' + host;
}
function escapeMailHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function hasMailConfigured() {
  const apiKey = envOrSecret('MAIL_API_KEY', '') || (MAIL_PASS && String(MAIL_PASS).indexOf('xkeysib-') === 0 ? MAIL_PASS : '');
  return !!(apiKey || getMailer());
}
// إرسال بريد إلكتروني عبر Brevo REST API أو خادم SMTP الموثوق (Nodemailer)
async function sendTransactionalEmailDetailed({ to, subject, text, html }) {
  const toEmail = String(to || '').trim().toLowerCase();
  if (!isRealEmail(toEmail)) {
    console.warn('[mail] رفض الإرسال — بريد المستلم غير صالح أو وهمي:', toEmail || '(فارغ)');
    return { ok: false, errorCode: 'invalid_recipient' };
  }
  const fromEmail = String(MAIL_FROM || MAIL_USER || '').trim();
  const apiKey = envOrSecret('MAIL_API_KEY', '') || (MAIL_PASS && String(MAIL_PASS).indexOf('xkeysib-') === 0 ? MAIL_PASS : '');
  const transporter = getMailer();
  if (!apiKey && !transporter) {
    console.error('[mail] لا يوجد مزود بريد مهيأ (اضبط MAIL_API_KEY أو MAIL_HOST + MAIL_USER + MAIL_PASS)');
    return { ok: false, errorCode: 'not_configured' };
  }
  if (!fromEmail || !isRealEmail(fromEmail)) {
    console.error('[mail] عنوان المرسل غير صالح أو غير معتمد:', fromEmail || '(فارغ)', '| يجب ضبط MAIL_FROM ببريد حقيقي وموثّق لدى مزود البريد');
    return { ok: false, errorCode: 'invalid_sender' };
  }
  if (apiKey) {
    try {
      const payload = {
        sender: { email: fromEmail, name: 'نظام نبراس' },
        to: [{ email: toEmail }],
        subject,
        textContent: text,
        htmlContent: html,
      };
      const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      if (resp.status === 201 || resp.status === 200) return { ok: true, provider: 'brevo' };
      const detail = await resp.text().catch(() => '');
      console.error('[mail] فشل الإرسال عبر Brevo API:', resp.status, detail.slice(0, 400), '| from=', fromEmail, '| to=', toEmail);
      if (!transporter) return { ok: false, errorCode: 'brevo_rejected' };
    } catch (e) {
      console.error('[mail] خطأ شبكة في Brevo API:', e.message, '| from=', fromEmail, '| to=', toEmail);
      if (!transporter) return { ok: false, errorCode: 'brevo_error' };
    }
  }
  if (transporter) {
    try {
      await transporter.sendMail({
        from: `"نظام نبراس" <${fromEmail}>`,
        to: toEmail,
        subject,
        text,
        html,
      });
      return { ok: true, provider: 'smtp' };
    } catch (e) {
      console.error('[mail] فشل الإرسال عبر SMTP:', e.code || '', e.responseCode || '', e.message, '| host=', MAIL_HOST, '| port=', MAIL_PORT, '| from=', fromEmail, '| to=', toEmail);
      return { ok: false, errorCode: 'smtp_error' };
    }
  }
  return { ok: false, errorCode: 'mail_unavailable' };
}
async function sendTransactionalEmail(opts) {
  const r = await sendTransactionalEmailDetailed(opts);
  return !!r.ok;
}
async function sendResetLinkEmail(toEmail, resetUrl, userName, expiresInMin) {
  const safeName = escapeMailHtml(userName || 'المستخدم');
  const safeUrl = escapeMailHtml(resetUrl);
  const text = `نظام نبراس\n\nمرحباً ${userName || ''}،\nتلقينا طلباً لاستعادة كلمة المرور لحسابك.\nاستخدم الرابط التالي لتعيين كلمة مرور جديدة (صالح لمدة ${expiresInMin} دقائق ويُستخدم مرة واحدة فقط):\n${resetUrl}\n\nإذا لم تطلب استعادة كلمة المرور، يمكنك تجاهل هذه الرسالة بأمان.`;
  const html = `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;max-width:540px;margin:auto;border:1px solid #e2e8f0;border-radius:12px;padding:24px;color:#1f2937;background:#ffffff">`
    + `<h2 style="color:#db2777;margin:0 0 12px">نظام نبراس — استعادة كلمة المرور</h2>`
    + `<p style="margin:0 0 10px">مرحباً <b>${safeName}</b>،</p>`
    + `<p style="margin:0 0 16px">تلقينا طلباً لإعادة تعيين كلمة المرور الخاصة بحسابك. اضغط على الزر أدناه لتعيين كلمة مرور جديدة:</p>`
    + `<div style="text-align:center;margin:22px 0"><a href="${safeUrl}" style="display:inline-block;background:#db2777;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 26px;border-radius:8px;font-size:15px">إعادة تعيين كلمة المرور</a></div>`
    + `<p style="font-size:13px;color:#475569;margin:0 0 8px">هذا الرابط صالح لمدة <b>${expiresInMin} دقائق</b> ويُستخدم <b>مرة واحدة فقط</b>.</p>`
    + `<p style="font-size:12px;color:#64748b;word-break:break-all;direction:ltr;text-align:left;background:#f8fafc;padding:10px;border-radius:6px">${safeUrl}</p>`
    + `<p style="color:#64748b;font-size:12.5px;margin:14px 0 0">إذا لم تطلب هذا الإجراء، يرجى تجاهل هذه الرسالة ولن يتغير أي شيء في حسابك.</p>`
    + `</div>`;
  return sendTransactionalEmail({ to: toEmail, subject: 'نبراس — رابط استعادة كلمة المرور', text, html });
}
async function sendVerificationLinkEmail(toEmail, verifyUrl, userName, expiresInMin) {
  const safeName = escapeMailHtml(userName || 'المستخدم');
  const safeUrl = escapeMailHtml(verifyUrl);
  const text = `نظام نبراس\n\nمرحباً ${userName || ''}،\nلتأكيد ملكية بريدك الإلكتروني وربطه بحسابك في نظام نبراس، افتح الرابط التالي (صالح لمدة ${expiresInMin} دقيقة):\n${verifyUrl}\n\nإذا لم تطلب ربط هذا البريد، تجاهل هذه الرسالة.`;
  const html = `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;max-width:540px;margin:auto;border:1px solid #e2e8f0;border-radius:12px;padding:24px;color:#1f2937;background:#ffffff">`
    + `<h2 style="color:#db2777;margin:0 0 12px">نظام نبراس — التحقق من البريد الإلكتروني</h2>`
    + `<p style="margin:0 0 10px">مرحباً <b>${safeName}</b>،</p>`
    + `<p style="margin:0 0 16px">يرجى تأكيد ملكيتك لهذا البريد الإلكتروني لاعتماده في استعادة كلمة المرور:</p>`
    + `<div style="text-align:center;margin:22px 0"><a href="${safeUrl}" style="display:inline-block;background:#db2777;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 26px;border-radius:8px;font-size:15px">تأكيد البريد الإلكتروني</a></div>`
    + `<p style="font-size:13px;color:#475569;margin:0 0 8px">هذا الرابط صالح لمدة <b>${expiresInMin} دقيقة</b> ويُستخدم مرة واحدة.</p>`
    + `<p style="font-size:12px;color:#64748b;word-break:break-all;direction:ltr;text-align:left;background:#f8fafc;padding:10px;border-radius:6px">${safeUrl}</p>`
    + `<p style="color:#64748b;font-size:12.5px;margin:14px 0 0">إذا لم تطلب ربط هذا البريد بحسابك، تجاهل هذه الرسالة.</p>`
    + `</div>`;
  return sendTransactionalEmail({ to: toEmail, subject: 'نبراس — تأكيد البريد الإلكتروني', text, html });
}
async function sendResetEmail(toEmail, code, expiresInMin) {
  return sendResetLinkEmail(toEmail, buildPublicBaseUrl({ headers: {}, protocol: 'https', get: () => '' }) || '', code, expiresInMin);
}

/* إرسال بريد مع مرفق (ملف Excel ببيانات الدخول) عبر Brevo REST API */
async function sendMailAttachment(toEmail, subject, html, filename, base64Content) {
  const apiKey = envOrSecret('MAIL_API_KEY', '') || (MAIL_PASS && String(MAIL_PASS).indexOf('xkeysib-') === 0 ? MAIL_PASS : '');
  if (!apiKey || !base64Content) return false;
  try {
    const mime = String(filename).toLowerCase().endsWith('.xlsx')
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : 'application/octet-stream';
    const payload = {
      sender: { email: MAIL_FROM, name: 'نظام نبراس' },
      to: [{ email: toEmail }],
      subject,
      textContent: 'نظام نبراس\n\nالمرفق يحتوي بيانات دخول المعلمين (أسماء المستخدمين وكلمات المرور المؤقتة).\nأبلغ كل معلم باسم المستخدم وكلمة المرور، وسيُطلب منه تغييرها عند أول دخول.',
      htmlContent: '<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;max-width:520px;margin:auto;border:1px solid #e2e8f0;border-radius:12px;padding:24px;color:#1f2937">'
        + '<h2 style="color:#0f766e;margin:0 0 8px">نظام نبراس</h2>'
        + '<p>المرفق يحتوي <b>بيانات دخول المعلمين</b> (أسماء المستخدمين وكلمات المرور المؤقتة).</p>'
        + '<p>أبلغ كل معلم باسم المستخدم وكلمة المرور الخاصين به، وسيُطلب منه تغيير كلمة المرور وتعيين بريده الحقيقي عند أول دخول.</p>'
        + '<p style="color:#64748b;font-size:13px">لا تُرَد هذه الرسالة — إن لم تطلبها، تجاهلها وأبلغ مسؤول النظام.</p>'
        + '</div>',
      attachment: [{ name: String(filename).slice(0, 120), content: base64Content, type: mime }],
    };
    const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    if (resp.status === 201 || resp.status === 200) return true;
    const detail = await resp.text().catch(() => '');
    console.error('[mail] فشل إرسال البريد مع المرفق:', resp.status, detail, '| to=', toEmail);
    return false;
  } catch (e) {
    console.error('[mail] فشل إرسال البريد مع المرفق:', e.message, '| to=', toEmail);
    return false;
  }
}

const PASSWORD_MIN = 8;
const PASSWORD_RE = /^(?=.*[A-Za-z])[A-Za-z0-9@#$%^&*!._\-+=]{8,}$/;

// أدوار كتابة الأقسام (تطابق صلاحيات الواجهة — تُفرض على الخادم)
const SECTION_RULES = {
  users:       ['ADMIN', 'AGENT'],
  grades:      ['ADMIN', 'AGENT', 'COUNSELOR'],
  classes:     ['ADMIN', 'AGENT', 'COUNSELOR'],
  students:    ['ADMIN', 'AGENT', 'COUNSELOR'],
  attendance:  ['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER', 'ADMINISTRATIVE', 'SCHOOL_AGENT'],
  notes:       ['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER', 'ADMINISTRATIVE', 'SCHOOL_AGENT'],
  transfers:   ['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER', 'ADMINISTRATIVE'],
  activities:  ['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER', 'ADMINISTRATIVE'],
  timetable:   ['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER'],
  videos:      ['ADMIN', 'AGENT'],
  assignments: ['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER', 'STUDENT'],
  maintenance: ['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER', 'ADMINISTRATIVE'],
  // رسائل «الوكيل/المدير/الموجه → المعلم» وتنبيهاته (هروب/تحويل)، ورسالة اليوم، واقتراحاتها:
  // كانت في localStorage لكل جهاز فلا تصل المعلمين — أصبحت أقساماً تُزامن مع كل الأجهزة.
  adminMsgs:     ['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER', 'ADMINISTRATIVE'],
  announcements: ['ADMIN'],
  suggestions:   ['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER', 'ADMINISTRATIVE'],
  starOfWeek:    ['ADMIN', 'AGENT', 'COUNSELOR'],
  starOfWeekHistory: ['ADMIN', 'AGENT', 'COUNSELOR'],
};
const SECTION_KEYS = ['users','grades','classes','students','attendance','notes','transfers','activities','timetable','videos','assignments','maintenance','adminMsgs','announcements','suggestions'];
// إسناد إداري مثبّت: مسؤولو الأقسام يُسندون لجميع فصول قسمهم ويبقون مثبتين في كل حفظ
// (نسخة جهاز قديمة أو حفظ مدير بجهاز قديم كان يمسح الإسناد — هنا يُعاد فرضه قبل التخزين).
const ALWAYS_TEACHER_IDS = {
  GIRLS: ['id_61e90132bc11ff7b'],                                            // تهاني «تهاني أحمد» — إدارية بنات
};
// حسابات مُصرَّح لها بإضافة/تعديل أرقام جوال أولياء الأمور وحدها، مع أن دورها
// (إدارية) لا يملك قسم الطلاب. الصلاحية بالمعرّف فقط (تهاني — إدارية بنات)،
// وتُطبَّق بدمج يمسّ حقلي الرقم (والتأخر) دون بقية بيانات الطالبة — فلا تُفقد بيانات.
const GUARDIAN_PHONE_EDITOR_IDS = ['id_61e90132bc11ff7b'];
function isGuardianPhoneEditor(userId) {
  return GUARDIAN_PHONE_EDITOR_IDS.indexOf(userId) !== -1;
}
// حساب المساعدة الإدارية (ADMINISTRATIVE) المصرَّح لها بإضافة الطالبات في قسم البنات فقط:
// تهاني أحمد (tahani / tahani@nibras.school / id_61e90132bc11ff7b)
const GIRLS_ADMIN_STUDENT_MANAGERS = [
  { id: 'id_61e90132bc11ff7b', username: 'tahani', email: 'tahani@nibras.school' },
];
const GIRLS_ADMIN_STUDENT_MANAGER_IDS = ['id_61e90132bc11ff7b'];
const GIRLS_ADMIN_STUDENT_MANAGER_USERNAMES = ['tahani'];
const GIRLS_ADMIN_STUDENT_MANAGER_EMAILS = ['tahani@nibras.school'];
function isGirlsAdminStudentManager(u) {
  if (!u || u.role !== 'ADMINISTRATIVE') return false;
  if (String(u.school || '').toUpperCase() !== 'GIRLS') return false;
  const uid = String(u.user_id || u.id || '').trim();
  const uname = String(u.username || '').trim().toLowerCase();
  const email = String(u.email || '').trim().toLowerCase();
  if (!uid && !uname) return false;
  return GIRLS_ADMIN_STUDENT_MANAGERS.some(m => {
    if (uid && uid !== m.id) return false;
    if (uname && uname !== m.username) return false;
    if (email && email !== m.email) return false;
    return (uid === m.id || uname === m.username);
  });
}
// تصحيح أخطاء إملائية مثبّتة في أسماء العائلة (أُبلغ عنها إدارياً). تُطبَّق على اسم
// المستخدم في كل قراءة وكتابة لقسم users، فيصحّح الخادم نفسه بلا حاجة لتعديل يدوي
// من أي جهاز — وأي نسخة قديمة تحمل الاسم الخطأ تُصحَّح فور مرورها. المطابقة بالبديل
// الحرفي للقب الخطأ (لقب نادر، فالتصحيح آمن وغير عرضي).
const NAME_CORRECTIONS = [
  { from: 'جرياري', to: 'حرباوي' },   // شيماء — لقب العائلة
  { from: 'فتجي',   to: 'فتحي' },     // نهلة  — لقب العائلة
];
function fixPersonName(name){
  if (typeof name !== 'string' || !name) return name;
  let out = name;
  for (const c of NAME_CORRECTIONS) { if (out.indexOf(c.from) !== -1) out = out.split(c.from).join(c.to); }
  return out;
}
function fixUsersNames(users){
  if (!Array.isArray(users)) return false;
  let changed = false;
  for (const u of users) {
    if (u && typeof u.name === 'string') {
      const nn = fixPersonName(u.name);
      if (nn !== u.name) { u.name = nn; changed = true; }
    }
  }
  return changed;
}
// حقول سرية لا تُخزن/تُعاد أبدًا
const STRIP_FIELDS = ['password','password_hash','secret','initialSecret','resetCode','resetExpires','token_hash'];

const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
app.use(express.json({ limit: MAX_BODY_MB + 'mb' }));

/* ================= أمان HTTP ================= */
function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://api.open-meteo.com; frame-src 'self' https://*.sharepoint.com https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com");
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
}
app.use(securityHeaders);

// فرض HTTPS اختياري (خلف بروكسي وسيط يُنهي TLS)
if (process.env.FORCE_HTTPS === '1') {
  app.use((req, res, next) => {
    if (!req.secure && req.url !== '/api/health') {
      res.redirect('https://' + req.headers.host + req.url);
      return;
    }
    next();
  });
}

/* ================= وضع الصيانة ================= */
// واضح ومباشر: غيّر هذا المتغير إلى false عند الانتهاء.
const isMaintenanceMode = false;
const MAINT_CACHE_MS = 5000;
const MAINT_BYPASS_COOKIE = 'nibras_maint_bypass';
const MAINT_BYPASS_TTL = 6 * 60 * 60 * 1000; // 6 ساعات
let bypassCache = { key: null, at: 0 };
async function maintenanceBypassKey() {
  const now = Date.now();
  if (now - bypassCache.at < MAINT_CACHE_MS) return bypassCache.key;
  try {
    const v = await db.getFlag('maint_bypass');
    const key = (v === true || v === 'true') ? null : (v != null ? String(v) : '');
    bypassCache = { key: key || null, at: now };
    return bypassCache.key;
  } catch (_) { return null; }
}
app.use((req, res, next) => {
  if (!isMaintenanceMode) return next();
  if (req.path === '/maintenance.html' || req.path === '/api/health') return next();
  // العبور المشرف: مفتاح سري أو كوكي ترخيص سارية
  const given = req.query.maint || readCookies(req)[MAINT_BYPASS_COOKIE] || req.headers['x-maint-bypass'];
  return maintenanceBypassKey().then(key => {
    if (key && given && String(given).trim() === key) {
      res.setHeader('Set-Cookie', MAINT_BYPASS_COOKIE + '=' + encodeURIComponent(key) + '; Path=/; HttpOnly; ' + (req.secure ? 'Secure; ' : '') + 'Max-Age=' + Math.floor(MAINT_BYPASS_TTL / 1000));
      return next();
    }
    res.status(530).sendFile(path.join(__dirname, 'maintenance.html'));
  }).catch(() => {
    res.status(530).sendFile(path.join(__dirname, 'maintenance.html'));
  });
});

/* ================= الحد من المعدل ================= */
const rateBuckets = new Map();
function clientIpOf(req) {
  const fwd = String((req && req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  return fwd || (req && req.ip) || 'unknown';
}
function rateLimit(routeKey, limit, windowMs, req) {
  const k = routeKey + '|' + clientIpOf(req);
  const now = Date.now();
  let b = rateBuckets.get(k);
  if (!b || b.start + windowMs < now) { b = { start: now, count: 0 }; rateBuckets.set(k, b); }
  b.count++;
  return b.count > limit;
}
function rateLimitUser(routeKey, limit, windowMs, req) {
  const actor = (req && req.session && req.session.user_id)
    ? ('u:' + req.session.user_id)
    : clientIpOf(req);
  const k = routeKey + '|' + actor;
  const now = Date.now();
  let b = rateBuckets.get(k);
  if (!b || b.start + windowMs < now) { b = { start: now, count: 0 }; rateBuckets.set(k, b); }
  b.count++;
  return b.count > limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets) if (b.start + 60 * 60 * 1000 < now) rateBuckets.delete(k);
}, 60 * 1000).unref();

/* حد محاولات الدخول: يُحتسب فقط فشل المصادقة (لا يُقفل المستخدمين الشرعيين بتكرار الدخول الناجح) */
const loginFails = new Map();
function loginFailBucket(req) {
  const ip = req.ip || 'unknown';
  const k = 'login|' + ip;
  const now = Date.now();
  let b = loginFails.get(k);
  if (!b || b.start + 15 * 60 * 1000 < now) { b = { start: now, count: 0 }; loginFails.set(k, b); }
  return b;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of loginFails) if (b.start + 60 * 60 * 1000 < now) loginFails.delete(k);
}, 60 * 1000).unref();

/* ================= الجلسة ================= */
function readCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  raw.split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) { try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (e) {} }
  });
  return out;
}
function cookieOpts(req, maxAgeMs) {
  return [
    SESSION_COOKIE + '=' + encodeURIComponent(req._sessionToken),
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    req.secure ? 'Secure' : null,
    'Max-Age=' + Math.floor((maxAgeMs || SESSION_TTL_MS) / 1000),
  ].filter(Boolean).join('; ');
}

function authUser(req) {
  const token = readCookies(req)[SESSION_COOKIE];
  if (!token) { req._authReason = 'no_cookie'; return Promise.resolve(null); }
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  return db.sessionByTokenHash(hash).then(row => {
    if (!row) { req._authReason = 'no_session_row'; return null; }
    req._sessionToken = token;
    req._tokenHash = hash;
    return row;
  });
}
function fail(res) { return e => { console.error('[500]', e); res.status(500).json({ error: 'server' }); }; }

// ===== تجديد زاحف للجلسة =====
// المشكلة: TTL ثابتة (24 ساعة)، فالموظفة التي تعمل طول اليوم تُطرد في منتصف يومها.
// النتيجة في الواجهة: الصفحة تبقى ظاهرة من sessionStorage بينما كل طلب خادم يرتدّ 401 —
// وهذا ما كان يظهر «تعذّر عرض نجمة الأسبوع» بلا تفسير. الآن نُمدّد الجلسة النشطة
// (نفس المخاطرة TTL، بلا تغيير سلوك الدخول والخروج) ونعيد ضبط كوكي المتصفح.
// خريطة in-memory لتحديد المعدل: لا استعلام لكل طلب.
const SESSION_RENEW_MIN_GAP_MS = 30 * 60 * 1000;
const __renewedAt = new Map();
function renewSessionIfNeeded(req, res, s) {
  if (!req._tokenHash) return;
  const now = Date.now();
  const key = req._tokenHash;
  const last = __renewedAt.get(key) || 0;
  if (now - last < SESSION_RENEW_MIN_GAP_MS) return;
  const remaining = new Date(s.expires_at || 0).getTime() - now;
  if (!(remaining < SESSION_TTL_MS / 2)) return;   // ما زالت جديدة: لا تدخّل
  __renewedAt.set(key, now);
  if (__renewedAt.size > 5000) { const cutoff = now - SESSION_RENEW_MIN_GAP_MS; for (const [k, t] of __renewedAt) if (t < cutoff) __renewedAt.delete(k); }
  db.touchSession(key, SESSION_TTL_MS)
    .then(exp => {
      if (!exp) return;
      s.expires_at = exp;
      try { res.setHeader('Set-Cookie', cookieOpts(req)); } catch (_) { /* رد أُرسل */ }
      console.log('[auth] session renewed', key.slice(0, 8));
    })
    .catch(e => console.warn('[auth] renew failed', e.message));
}
function requireAuth(req, res, next) {
  authUser(req).then(s => {
    // path داخل الرد: عميل واحد يخلط عدّة مسارات، و«غير مصرّح» بلا مسار ولا سبب
    // لا يمكن تشخيصه. المسار فقط (بلا استعلام) ولا شيء من الكوكي/الرمز.
    if (!s) return res.status(401).json({ error: 'unauthorized', reason: req._authReason || 'unauthorized', path: req.path });
    req.session = s;
    renewSessionIfNeeded(req, res, s);
    next();
  }).catch(fail(res));
}
function sendUser(u, sessionRow, viewerRole) {
  const user = { id: u.id, school: u.school, name: fixPersonName(u.name), username: u.username, email: u.email, emailVerified: !!u.email_verified, pendingEmail: u.pending_email || null, role: u.role, active: u.active, firstLogin: u.first_login, granted: u.granted !== false, ...(u.data || {}) };
  if (viewerRole === 'ADMIN' && u.plain_password) user.plain_password = u.plain_password;
  STRIP_FIELDS.forEach(f => delete user[f]);
  if (sessionRow) user.session = { created: sessionRow.created_at, expires: sessionRow.expires_at };
  return user;
}

// ===== مزامنة بيانات المستخدم في نسخة القسم (school_data.users) مع أي تغيير حسابي =====
// حتى لا تتعارض الجداول (users) مع نسخة البيانات التي تعرضها الواجهة
// ملاحظة حرجة: تُنفَّذ كلها عبر db.mutateSchoolData (BEGIN + SELECT..FOR UPDATE).
// السبب: القراءة في db.getSchoolData ثم إعادة كتابة الصف كاملاً بـ db.setSchoolData
// كانتا تفتحان نافذة سباق: أي حفظ أحدث يجري بينهما يُكتب فوقه بلقطة قديمة —
// وهو ما كان يُمحّي دفعات الطلاب (172 -> 162) من school_data عند كل تسجيل دخول/تفعيل.
// التعديل الآن على الصف المقفول، وts رتيب، فلا تُمحى بيانات أقدم... بل الأحدث.
async function updateSchoolUser(school, userId, fields) {
  const r = await db.mutateSchoolData(school, (d) => {
    if (!d || !Array.isArray(d.users)) return { changed: false, value: false };
    const u = d.users.find(x => x.id === userId);
    if (!u) return { changed: false, value: false };
    Object.assign(u, fields);
    STRIP_FIELDS.forEach(f => delete u[f]);
    return { changed: true, value: true };
  });
  if (!r.written && r.reason === 'stale') console.warn('[updateSchoolUser] رفض كتابة قديمة', school, userId);
  return r.written;
}
// تفعيل نسخ القسم (school_data.users) المطابقة بالمعرّف أو باسم المستخدم — يعالج المعرّف
// اليتيم الناتج عن تطبيع التكرار، حيث يبقى في الواجهة معرّف لا وجود له في جدول الحسابات.
async function markSchoolUsersActivated(school, userId, username) {
  const r = await db.mutateSchoolData(school, (d) => {
    if (!d || !Array.isArray(d.users)) return { changed: false, value: 0 };
    const uid = String(userId || '');
    const uname = String(username || '').trim().toLowerCase();
    let n = 0;
    for (const u of d.users) {
      if (!u) continue;
      const idMatch = uid && String(u.id) === uid;
      const nameMatch = uname && String(u.username || '').trim().toLowerCase() === uname;
      if (idMatch || nameMatch) {
        u.firstLogin = false;
        u.granted = true;
        delete u.password;
        n++;
      }
    }
    return { changed: n > 0, value: n };
  });
  return r.value == null ? 0 : r.value;
}
// تطبيق «مفعّلة» جماعياً انطلاقاً من قائمة المعلمات الظاهرة في واجهة المدير (نسخة القسم هي الأساس).
// لكل معلمة: يُحلّ حسابُ دخلها من هوية سجلها (المعرّف ← اسم المستخدم ← البريد) ويُمحى first_login
// وتُمنح وتُحذف جلساتها. الحسابات المتبقية من معلمات حُذفت من القائمة تُعطَّل (لا تُحذف) حتى لا تدخل بقاياها.
async function activateAllTeachersFromList(school) {
  const rec = await db.getSchoolData(school);
  const list = (rec && rec.data && Array.isArray(rec.data.users)) ? rec.data.users : [];
  const teachers = list.filter(u => u && u.role === 'TEACHER' && u.active !== false);
  const protectIds = new Set();
  const protectNames = new Set();
  const clearedIds = [];
  const report = [];
  let accountsCleared = 0;
  let unlinked = 0;
  for (const bu of teachers) {
    const bId = bu.id != null ? String(bu.id) : '';
    const bName = String(bu.username || '').trim().toLowerCase();
    const bEmail = String(bu.email || '').trim().toLowerCase();
    if (bName) protectNames.add(bName);
    if (bEmail) protectNames.add(bEmail);
    let target = null;
    if (bId) target = await db.userById(bId);
    if (!target && bName) target = await db.userByUsername(bName);
    if (!target && bEmail) { const es = await db.usersByEmail(bEmail); if (es.length) target = es[0]; }
    if (target) {
      protectIds.add(target.id);
      await db.grantUserAccess(target.id);
      await db.clearFirstLogin(target.id);
      await db.deleteUserSessions(target.id);
      clearedIds.push(target.id);
      accountsCleared++;
    } else {
      unlinked++;
    }
    report.push({ name: bu.name, username: bName, email: bEmail, accountLinked: !!target });
  }
  // تعطيل حسابات المعلمات غير الظاهرة في القائمة (المُحذوفة من الواجهة) — لا حذف صريح، يُحفظ بها أثرُها
  const allRows = await db.listUsers(school);
  let staleDeactivated = 0;
  for (const r0 of allRows) {
    if (!r0 || r0.role !== 'TEACHER' || r0.active !== true) continue;
    if (protectIds.has(r0.id)) continue;
    const n = String(r0.username || '').trim().toLowerCase();
    const e = String(r0.email || '').trim().toLowerCase();
    if ((n && protectNames.has(n)) || (e && protectNames.has(e))) continue; // نسخة مكرّرة من معلمة حيّة
    await db.setUserActive(r0.id, false);
    await db.deleteUserSessions(r0.id);
    staleDeactivated++;
  }
  // مسح «بانتظار أول دخول» من سجل القسم نفسه فلا تظهر القائمة اللفظَ
  const r = await db.mutateSchoolData(school, (d) => {
    if (!d || !Array.isArray(d.users)) return { changed: false, value: 0 };
    let n = 0;
    for (const u of d.users) {
      if (!u || u.role !== 'TEACHER' || u.active === false) continue;
      const wasPending = !!u.firstLogin;
      u.firstLogin = false;
      u.granted = true;
      if (wasPending) n++;
    }
    return { changed: n > 0, value: n };
  });
  // تحقق بعد التنفيذ: كم حساباً في جدول الحسابات ما زال first_login=true لمَن وُجّهنا له؟
  let stillPendingAccounts = 0;
  if (clearedIds.length) {
    try {
      const vq = await db.pool.query(
        'SELECT count(*)::int AS n FROM users WHERE id = ANY($1) AND first_login = true', [clearedIds]);
      stillPendingAccounts = vq.rows[0] ? vq.rows[0].n : 0;
    } catch (e) { console.warn('[activateAll] فشل تحقق first_login', e.message); }
  }
  return { teacherCount: teachers.length, accountsCleared, unlinked, listUpdated: r.value || 0,
    staleDeactivated, stillPendingAccounts, report };
}
async function appendSchoolUser(school, userObj) {
  const r = await db.mutateSchoolData(school, (d) => {
    if (!Array.isArray(d.users)) d.users = [];
    const clean = Object.assign({}, userObj);
    STRIP_FIELDS.forEach(f => delete clean[f]);
    const i = d.users.findIndex(x => x.id === clean.id);
    if (i >= 0) d.users[i] = clean; else d.users.push(clean);
    return { changed: true, value: true };
  });
  if (!r.written && r.reason === 'stale') console.warn('[appendSchoolUser] رفض كتابة قديمة', school);
  return r.written;
}

/* ================= /api/auth ================= */
app.post('/api/auth/login', (req, res) => {
  (async () => {
    const fails = loginFailBucket(req);
    if (fails.count >= 10) return res.status(429).json({ error: 'rate_limited' });
    const login = String(req.body && (req.body.login || req.body.email) || '').trim().toLowerCase();
    const password = String(req.body && req.body.password || '');
    if (!login || !password) return res.status(400).json({ error: 'missing' });
    // الدخول يكون باسم المستخدم (username)، مع بقاء دعم البريد الإلكتروني كبديل (يحتوي @)
    let candidates;
    if (login.includes('@')) candidates = await db.usersByEmail(login);
    else if (typeof db.usersByUsername === 'function') candidates = await db.usersByUsername(login);
    else { const single = await db.userByUsername(login); candidates = single ? [single] : []; }
    let u = null;
    for (const c of candidates) {
      if (!c.active) continue;
      const ok = await bcrypt.compare(password, c.password_hash);
      if (ok) { u = c; break; }
    }
    if (!u) { fails.count++; return res.status(401).json({ error: 'invalid' }); }
    // القيد الصارم: الدخول مسموح فقط للحسابات المُصدَّرة بيانات دخولها أو المضافة يدويًا من المدير
    if (u.role !== 'ADMIN' && u.granted !== true) {
      fails.count++;
      return res.status(403).json({ error: 'not_granted' });
    }
    fails.count = 0;

    // إنهاء الدخول برحلة واحدة: حذف الجلسات القديمة + إنشاء الجلسة + إحصاءات الدخول
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const nowMs = Date.now();
    const lastLoginIso = new Date(nowMs).toISOString();
    const hist = Array.isArray(u.data.loginHistory) ? u.data.loginHistory.slice(-299) : [];
    hist.push(lastLoginIso);
    const loginCount = (u.data.loginCount || 0) + 1;
    const row = await db.finalizeLogin(
      u.id, u.school, tokenHash, SESSION_TTL_MS, req.ip, (req.headers['user-agent'] || '').slice(0, 250),
      Object.assign({}, u.data, { lastLogin: lastLoginIso, loginCount, loginHistory: hist }),
      loginCount, lastLoginIso, hist);

    req._sessionToken = token;
    // finalizeLogin يحفظ first_login=false في users ونسخة school_data ذرياً.
    u.first_login = false;
    res.setHeader('Set-Cookie', cookieOpts(req));
    res.json({ ok: true, user: sendUser(u, row || { created_at: lastLoginIso, expires_at: new Date(nowMs + SESSION_TTL_MS).toISOString() }, u.role) });
  })().catch(fail(res));
});

/* ============ الدخول السريع أُلغي ============ */

app.post('/api/auth/logout', requireAuth, (req, res) => {
  db.deleteSession(req._tokenHash).catch(() => {});
  res.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'strict' });
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  authUser(req).then(async s => {
    if (!s) return res.status(401).json({ error: 'unauthorized' });
    const u = await db.userById(s.user_id);
    if (!u || !u.active) { await db.deleteSession(s.token_hash).catch(() => {}); return res.status(401).json({ error: 'unauthorized' }); }
    res.json({ ok: true, user: sendUser(u, s, u.role) });
  }).catch(fail(res));
});

// نقطة التواجد (من فتح التطبيق الآن): يرسلها العميل كل دقيقة فتحدَّث lastSeenAt في
// مصدر الحقيقة ونسخة القسم — حتى يرى المدير «المتواجدون الآن» ببيانات حقيقية من كل
// الأجهزة (كانت تُكتب محلياً فقط فتُهمَل عند رفع غير المدير وتبقى البطاقة صفراً).
// وقت الخادم الموحّد: يستخدمه العداد الذكي لحصص المعلمات لحساب الفارق مع ساعة الجهاز.
app.get('/api/auth/time', requireAuth, (req, res) => {
  res.json({ ok: true, now: Date.now() });
});

app.post('/api/auth/presence', requireAuth, (req, res) => {
  (async () => {
    if (rateLimit('presence', 120, 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const school = req.session.school;
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    const iso = Date.now();
    await db.touchUserPresence(school, req.session.user_id, new Date(iso).toISOString());
    res.json({ ok: true });
  })().catch(fail(res));
});

// قائمة المتواجدين الآن (من فتحت التطبيق خلال آخر 3 دقائق) — للمدير/الوكيل/الإداري:
// تُقرأ من نسخة القسم اللحظية (لا من localStorage الجهاز) فيرى المدير حضور كل الأجهزة.
app.get('/api/auth/presence', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.query.school || req.session.school || '').toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (req.session.role !== 'ADMIN' && req.session.role !== 'AGENT')
      return res.status(403).json({ error: 'forbidden' });
    const rec = await db.getSchoolData(school);
    const users = (rec && rec.data && Array.isArray(rec.data.users)) ? rec.data.users : [];
    const out = users
      .filter(u => u && !u.deleted)
      .map(u => ({ id: u.id, name: u.name || u.id, role: u.role, active: u.active !== false, lastSeenAt: u.lastSeenAt || '' }));
    res.json({ ok: true, school, now: Date.now(), users: out });
  })().catch(fail(res));
});

function supervisionToday() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
  const dayOfWeek = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[values.weekday] || 0;
  return { date: `${values.year}-${values.month}-${values.day}`, dayOfWeek };
}

app.get('/api/supervision/today', requireAuth, (req, res) => {
  (async () => {
    const role = req.session.role;
    if (!db.canViewSupervisionToday(role)) return res.status(403).json({ error: 'forbidden' });
    const school = String(req.query.school || req.session.school || '').toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'invalid_school' });
    if (role === 'ADMIN') {
      if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    } else if (school !== req.session.school) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const today = supervisionToday();
    const rows = await db.getSupervisionForDate(school, today.dayOfWeek, today.date);
    const visibleRows = db.filterSupervisionAssignments(role, rows, req.session.user_id);
    res.json({
      ok: true, school, date: today.date, dayOfWeek: today.dayOfWeek,
      assigned: visibleRows.map(row => ({
        teacherId: row.teacher_id, name: row.name, dayOfWeek: row.day_of_week,
        checkedInAt: row.checked_in_at,
      })),
      managerView: role === 'ADMIN' || role === 'AGENT' || role === 'SCHOOL_AGENT',
    });
  })().catch(fail(res));
});

app.get('/api/supervision/schedule', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.query.school || req.session.school || '').toUpperCase();
    if ((req.session.role !== 'ADMIN' && req.session.role !== 'AGENT' && req.session.role !== 'SCHOOL_AGENT') || !db.SCHOOLS.includes(school))
      return res.status(403).json({ error: 'forbidden' });
    if (!(canManageUsers(req.session, school) || (req.session.role === 'SCHOOL_AGENT' && school === req.session.school)))
      return res.status(403).json({ error: 'forbidden' });
    const rows = await db.getSupervisionSchedule(school);
    res.json({ ok: true, school, schedule: rows.map(row => ({
      dayOfWeek: row.day_of_week, teacherId: row.teacher_id, enabled: row.enabled, name: row.name,
    })) });
  })().catch(fail(res));
});

app.put('/api/supervision/schedule', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.body && req.body.school || req.session.school || '').toUpperCase();
    if ((req.session.role !== 'ADMIN' && req.session.role !== 'AGENT' && req.session.role !== 'SCHOOL_AGENT') || !db.SCHOOLS.includes(school))
      return res.status(403).json({ error: 'forbidden' });
    if (!(canManageUsers(req.session, school) || (req.session.role === 'SCHOOL_AGENT' && school === req.session.school)))
      return res.status(403).json({ error: 'forbidden' });
    const rows = await db.replaceSupervisionSchedule(school, req.body && req.body.schedule);
    res.json({ ok: true, school, schedule: rows.map(row => ({
      dayOfWeek: row.day_of_week, teacherId: row.teacher_id, enabled: row.enabled, name: row.name,
    })) });
  })().catch(error => {
    if (error && ['invalid_schedule', 'invalid_teacher'].includes(error.message))
      return res.status(400).json({ error: error.message });
    fail(res)(error);
  });
});

app.post('/api/supervision/check-in', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'TEACHER') return res.status(403).json({ error: 'forbidden' });
    const today = supervisionToday();
    const result = await db.checkInSupervision(req.session.school, req.session.user_id, today.dayOfWeek, today.date);
    res.json({ ok: true, alreadyCheckedIn: !result.created, checkIn: result.record });
  })().catch(error => {
    if (error && ['no_supervision_today', 'not_assigned'].includes(error.message))
      return res.status(403).json({ error: error.message });
    fail(res)(error);
  });
});

// الوكيلة/المدير: تسجيل من أدى الإشراف ومن لم يؤده في تاريخ معيّن (افتراضيًا اليوم).
app.post('/api/supervision/record', requireAuth, (req, res) => {
  (async () => {
    const role = req.session.role;
    if (role !== 'ADMIN' && role !== 'AGENT' && role !== 'SCHOOL_AGENT') return res.status(403).json({ error: 'forbidden' });
    const school = String(req.body && req.body.school || req.session.school || '').toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'invalid_school' });
    if (!(canManageUsers(req.session, school) || (role === 'SCHOOL_AGENT' && school === req.session.school)))
      return res.status(403).json({ error: 'forbidden' });
    const teacherId = String(req.body && req.body.teacherId || '');
    const checkIn = Boolean(req.body && req.body.checkIn);
    const date = String(req.body && req.body.date || '').slice(0, 10);
    if (!teacherId) return res.status(400).json({ error: 'invalid_teacher' });
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date))
      return res.status(400).json({ error: 'invalid_date' });
    const target = await db.recordSupervisionCheckIn(school, teacherId, date || (supervisionToday().date), checkIn);
    res.json({ ok: true, recorded: target.checkedInAt ? true : false, cancelled: target.cancelled });
  })().catch(error => {
    if (error && ['not_assigned'].includes(error.message))
      return res.status(403).json({ error: error.message });
    fail(res)(error);
  });
});

app.get('/api/supervision/history', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.query.school || req.session.school || '').toUpperCase();
    if ((req.session.role !== 'ADMIN' && req.session.role !== 'AGENT' && req.session.role !== 'SCHOOL_AGENT') || !db.SCHOOLS.includes(school))
      return res.status(403).json({ error: 'forbidden' });
    if (!(canManageUsers(req.session, school) || (req.session.role === 'SCHOOL_AGENT' && school === req.session.school)))
      return res.status(403).json({ error: 'forbidden' });
    res.json({ ok: true, school, history: await db.getSupervisionHistory(school, req.query.limit) });
  })().catch(fail(res));
});

const EMAIL_VERIFY_TTL_MS = 30 * 60 * 1000;
async function initiateEmailVerification(user, rawEmail, req) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!isRealEmail(email)) return { ok: false, status: 400, error: 'bad_email' };
  if (await db.emailExistsForOtherUser(email, user.id)) return { ok: false, status: 409, error: 'email_in_use' };
  const recent = await db.countRecentEmailVerificationRequests(user.id, 15 * 60 * 1000);
  if (recent.n >= 5) return { ok: false, status: 429, error: 'rate_limited' };
  if (recent.last_at && (Date.now() - new Date(recent.last_at).getTime()) < 30 * 1000) {
    return { ok: false, status: 429, error: 'rate_limited' };
  }
  const prevPending = user.pending_email || null;
  const tokenId = 'evt_' + crypto.randomBytes(8).toString('hex');
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  await db.createEmailVerificationToken({
    id: tokenId,
    userId: user.id,
    pendingEmail: email,
    tokenHash,
    ttlMs: EMAIL_VERIFY_TTL_MS,
    ip: clientIpOf(req),
  });
  await updateSchoolUser(user.school, user.id, { pendingEmail: email });
  const baseUrl = buildPublicBaseUrl(req);
  const verifyUrl = baseUrl + '/verify-email?token=' + encodeURIComponent(rawToken);
  const sent = await sendVerificationLinkEmail(email, verifyUrl, user.name, Math.round(EMAIL_VERIFY_TTL_MS / 60000));
  if (!sent) {
    await db.deleteEmailVerificationToken(tokenId, user.id, prevPending).catch(() => {});
    await updateSchoolUser(user.school, user.id, { pendingEmail: prevPending }).catch(() => {});
    return { ok: false, status: 503, error: 'mail_unavailable', pendingEmail: prevPending };
  }
  return { ok: true, pendingEmail: email, expiresInMin: Math.round(EMAIL_VERIFY_TTL_MS / 60000) };
}

app.post('/api/auth/change-password', requireAuth, (req, res) => {
  (async () => {
    if (rateLimitUser('chpwd', 10, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const targetId = req.body && (req.body.userId || req.body.id);
    if (targetId && String(targetId) !== String(req.session.user_id)) return res.status(403).json({ error: 'forbidden' });
    const pw = String(req.body && req.body.newPassword || '');
    if (pw && !PASSWORD_RE.test(pw)) return res.status(400).json({ error: 'weak_password', min: PASSWORD_MIN });
    const me = await db.userById(req.session.user_id);
    if (!me) return res.status(401).json({ error: 'unauthorized' });
    const email = String(req.body && req.body.email || '').trim().toLowerCase();
    if (email && !isRealEmail(email)) return res.status(400).json({ error: 'bad_email' });
    if (pw) {
      const hash = await bcrypt.hash(pw, BCRYPT_ROUNDS);
      await db.updateUserPasswordHash(me.id, hash, false);
      await db.updateUserPlainPassword(me.id, pw);
    }
    await db.clearFirstLogin(me.id);
    await updateSchoolUser(req.session.school, me.id, { firstLogin: false });
    let verificationSent = false;
    let pendingEmail = null;
    let mailError = null;
    if (email && (email !== String(me.email || '').toLowerCase() || !me.email_verified)) {
      const vRes = await initiateEmailVerification(me, email, req);
      if (vRes.ok) { verificationSent = true; pendingEmail = vRes.pendingEmail; }
      else if (vRes.error === 'rate_limited') return res.status(429).json({ error: 'rate_limited' });
      else if (vRes.error === 'email_in_use') return res.status(409).json({ error: 'email_in_use' });
      else { mailError = vRes.error; pendingEmail = email; }
    }
    const u = await db.userById(me.id);
    res.json({ ok: true, verificationSent, pendingEmail, mailError, user: sendUser(u, req.session, req.session.role) });
  })().catch(fail(res));
});

app.post('/api/auth/update-profile', requireAuth, (req, res) => {
  (async () => {
    if (rateLimitUser('profile', 15, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const targetId = req.body && (req.body.userId || req.body.id);
    if (targetId && String(targetId) !== String(req.session.user_id)) return res.status(403).json({ error: 'forbidden' });
    let u = await db.userById(req.session.user_id);
    if (!u) return res.status(401).json({ error: 'unauthorized' });

    const email = String(req.body && req.body.email || '').trim().toLowerCase();
    if (email && !isRealEmail(email)) return res.status(400).json({ error: 'bad_email' });
    const pw = String(req.body && req.body.newPassword || '');
    if (pw) {
      if (!PASSWORD_RE.test(pw)) return res.status(400).json({ error: 'weak_password', min: PASSWORD_MIN });
      const hash = await bcrypt.hash(pw, BCRYPT_ROUNDS);
      await db.updateUserPasswordHash(u.id, hash, false);
      await db.updateUserPlainPassword(u.id, pw);
      await updateSchoolUser(u.school, u.id, { firstLogin: false });
      u = await db.userById(u.id);
    }
    let verificationSent = false;
    let pendingEmail = null;
    let mailError = null;
    if (email && (email !== String(u.email || '').toLowerCase() || !u.email_verified)) {
      const vRes = await initiateEmailVerification(u, email, req);
      if (vRes.ok) { verificationSent = true; pendingEmail = vRes.pendingEmail; }
      else if (vRes.error === 'rate_limited') return res.status(429).json({ error: 'rate_limited' });
      else if (vRes.error === 'email_in_use') return res.status(409).json({ error: 'email_in_use' });
      else { mailError = vRes.error; pendingEmail = email; }
    }
    const updated = await db.userById(u.id);
    if (!pw && mailError) {
      return res.status(503).json({ error: mailError, passwordSaved: false, user: sendUser(updated, req.session, req.session.role) });
    }
    res.json({ ok: true, verificationSent, pendingEmail, mailError, user: sendUser(updated, req.session, req.session.role) });
  })().catch(fail(res));
});

app.post('/api/auth/request-email-verification', requireAuth, (req, res) => {
  (async () => {
    if (rateLimitUser('email_verify_req', 10, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const targetId = req.body && (req.body.userId || req.body.id);
    if (targetId && String(targetId) !== String(req.session.user_id)) return res.status(403).json({ error: 'forbidden' });
    const me = await db.userById(req.session.user_id);
    if (!me) return res.status(401).json({ error: 'unauthorized' });
    const email = String(req.body && req.body.email || '').trim().toLowerCase();
    if (!isRealEmail(email)) return res.status(400).json({ error: 'invalid_email' });
    const vRes = await initiateEmailVerification(me, email, req);
    if (!vRes.ok) return res.status(vRes.status || 400).json({ error: vRes.error, pendingEmail: vRes.pendingEmail || null });
    const updated = await db.userById(me.id);
    res.json({ ok: true, pendingEmail: vRes.pendingEmail, expiresInMin: vRes.expiresInMin, user: sendUser(updated, req.session, req.session.role) });
  })().catch(fail(res));
});

app.post('/api/auth/verify-email', (req, res) => {
  (async () => {
    if (rateLimit('email_verify_confirm', 15, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const rawToken = String(req.body && req.body.token || '').trim();
    if (!/^[a-f0-9]{64}$/i.test(rawToken)) return res.status(400).json({ error: 'invalid_token' });
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    let updated;
    try {
      updated = await db.consumeEmailVerificationToken(tokenHash);
    } catch (e) {
      if (e && e.code === 'email_in_use') return res.status(409).json({ error: 'email_in_use' });
      throw e;
    }
    if (!updated) return res.status(400).json({ error: 'invalid_or_expired' });
    await updateSchoolUser(updated.school, updated.id, { email: updated.email, emailVerified: true, pendingEmail: null });
    if (updated.role === 'STUDENT') {
      await db.mutateSchoolData(updated.school, (d) => {
        if (!d || !Array.isArray(d.students)) return { changed: false };
        const st = d.students.find(s => s && String(s.id) === String(updated.id));
        if (!st) return { changed: false };
        st.email = updated.email;
        return { changed: true };
      });
    }
    res.json({ ok: true, email: updated.email, username: updated.username });
  })().catch(fail(res));
});

app.post('/api/auth/update-phone', requireAuth, (req, res) => {
  (async () => {
    if (rateLimit('phone', 15, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const me = await db.userById(req.session.user_id);
    if (!me) return res.status(401).json({ error: 'unauthorized' });
    if (!phonePolicy.canSelfEditPhone(me.role)) return res.status(403).json({ error: 'forbidden' });
    const targetId = req.body && (req.body.userId || req.body.id);
    if (targetId && String(targetId) !== String(me.id)) return res.status(403).json({ error: 'forbidden' });
    const v = phonePolicy.validatePhone(req.body && req.body.phone);
    if (!v.ok) return res.status(400).json({ error: v.error });
    const nextData = Object.assign({}, me.data || {}, { phone: v.phone });
    await db.updateUserProfile(me.id, { data: nextData });
    await updateSchoolUser(me.school, me.id, { phone: v.phone });
    const updated = await db.userById(me.id);
    res.json({ ok: true, phone: v.phone, user: sendUser(updated, req.session, req.session.role) });
  })().catch(fail(res));
});

/* ============ استعادة كلمة المرور (رابط آمن عبر البريد الموثق فقط — بدون عرض رمز) ============ */
const RESET_CODE_TTL_MS = 10 * 60 * 1000;
app.post('/api/auth/forgot-password', (req, res) => {
  (async () => {
    if (rateLimit('forgot', 20, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const login = String(req.body && (req.body.login || req.body.email) || '').trim().toLowerCase();
    if (!login) return res.status(400).json({ error: 'missing' });

    let candidates;
    if (login.includes('@')) {
      candidates = (await db.usersByEmail(login)).filter(c => c && c.active && c.email_verified && isRealEmail(c.email));
    } else if (typeof db.usersByUsername === 'function') {
      candidates = (await db.usersByUsername(login)).filter(c => c && c.active);
    } else {
      const single = await db.userByUsername(login);
      candidates = (single && single.active) ? [single] : [];
    }

    if (!candidates.length) {
      return res.json({ ok: true, status: 'sent_if_verified' });
    }

    // الحسابات التي لا تحتوي على بريد إلكتروني موثق تُحال إلى الإدارة لاستكمال التحقق والتحديث
    const verifiedUsers = candidates.filter(c => c.email && c.email_verified && isRealEmail(c.email));
    if (!verifiedUsers.length) {
      return res.status(200).json({ ok: false, error: 'no_verified_email', needsAdmin: true });
    }

    const u = verifiedUsers[0];
    const recent = await db.countRecentPasswordResetRequests(u.id, 15 * 60 * 1000);
    if (recent.n >= 3) return res.status(429).json({ error: 'rate_limited' });
    if (recent.last_at && (Date.now() - new Date(recent.last_at).getTime()) < 60 * 1000) {
      return res.status(429).json({ error: 'rate_limited' });
    }

    const tokenId = 'prt_' + crypto.randomBytes(8).toString('hex');
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    await db.createPasswordResetToken({
      id: tokenId,
      userId: u.id,
      tokenHash,
      ttlMs: RESET_CODE_TTL_MS,
      ip: clientIpOf(req),
    });

    const baseUrl = buildPublicBaseUrl(req);
    const resetUrl = baseUrl + '/reset-password?token=' + encodeURIComponent(rawToken);
    const sent = await sendResetLinkEmail(u.email, resetUrl, u.name, Math.round(RESET_CODE_TTL_MS / 60000));
    if (!sent) {
      await db.deletePasswordResetToken(tokenId).catch(() => {});
      return res.status(503).json({ error: 'mail_unavailable' });
    }
    return res.json({ ok: true, expiresInMin: Math.round(RESET_CODE_TTL_MS / 60000) });
  })().catch(fail(res));
});

app.get('/api/auth/reset-password/validate', (req, res) => {
  (async () => {
    if (rateLimit('reset_val', 20, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const rawToken = String(req.query && req.query.token || '').trim();
    if (!/^[a-f0-9]{64}$/i.test(rawToken)) return res.status(400).json({ ok: false, error: 'invalid_token' });
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const row = await db.findValidPasswordResetToken(tokenHash);
    if (!row) return res.status(400).json({ ok: false, error: 'invalid_or_expired' });
    res.json({ ok: true, username: row.username, name: fixPersonName(row.name), expiresAt: row.expires_at });
  })().catch(fail(res));
});

app.post('/api/auth/reset-password', (req, res) => {
  (async () => {
    if (rateLimit('reset_apply', 10, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const rawToken = String(req.body && req.body.token || '').trim();
    const pw = String(req.body && req.body.newPassword || '');
    const confirmPw = req.body && req.body.confirmPassword;
    if (!/^[a-f0-9]{64}$/i.test(rawToken) || !pw) return res.status(400).json({ error: 'missing' });
    if (confirmPw !== undefined && String(confirmPw) !== pw) return res.status(400).json({ error: 'password_mismatch' });
    if (!PASSWORD_RE.test(pw)) return res.status(400).json({ error: 'weak_password', min: PASSWORD_MIN });

    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const hash = await bcrypt.hash(pw, BCRYPT_ROUNDS);
    const updatedUser = await db.consumePasswordResetTokenAndUpdatePassword({
      tokenHash,
      passwordHash: hash,
      plainPassword: pw,
    });
    if (!updatedUser) return res.status(400).json({ error: 'invalid_or_expired' });
    await updateSchoolUser(updatedUser.school, updatedUser.id, { firstLogin: false });
    res.json({ ok: true });
  })().catch(fail(res));
});

app.post('/api/auth/recover-password', (req, res) => {
  res.status(410).json({ error: 'deprecated_use_reset_link' });
});

/* =============== إدارة الحسابات (مدير / وكيل) =============== */
function canManageUsers(user, targetSchool) {
  if (user.role === 'ADMIN') return true;
  if (user.role === 'AGENT' && user.school === targetSchool) return true;
  return false;
}
function validRoleFor(actor, role) {
  if (actor.role === 'ADMIN') return ['ADMIN','AGENT','COUNSELOR','TEACHER','ADMINISTRATIVE','SCHOOL_AGENT','STUDENT'].includes(role);
  return ['COUNSELOR','TEACHER'].includes(role);
}

app.post('/api/auth/admin/create-user', requireAuth, (req, res) => {
  (async () => {
    if (rateLimit('create', 60, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const school = db.SCHOOLS[0]; // نظام GIRLS فقط: لا يُقبل أي قسم من جسم الطلب
    if (!canManageUsers(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    const name = String(req.body && req.body.name || '').trim();
    const email = String(req.body && req.body.email || '').trim().toLowerCase();
    const pw = String(req.body && req.body.password || '');
    const role = String(req.body && req.body.role || '').toUpperCase();
    const isStudent = role === 'STUDENT';
    const studentId = req.body && req.body.studentId;
    if (!name || !PASSWORD_RE.test(pw) || !validRoleFor(req.session, role))
      return res.status(400).json({ error: 'invalid', min: PASSWORD_MIN });
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
      return res.status(400).json({ error: 'invalid_email' });
    if (!isStudent && !email)
      return res.status(400).json({ error: 'invalid_email' });
    const hash = await bcrypt.hash(pw, BCRYPT_ROUNDS);
    const id = studentId || ('id_' + crypto.randomBytes(6).toString('hex'));
    const preferred = String(req.body && req.body.username || '').trim();
    const username = await db.generateUsername(name, preferred || (isStudent ? name.replace(/\s+/g, '') : email.split('@')[0]));
    const finalEmail = isStudent ? (email || null) : email;
    await db.insertUser({ id, school, name, email: finalEmail, email_verified: isRealEmail(finalEmail), username, password_hash: hash, plain_password: pw, role, active: true, first_login: !isStudent, granted: true, data: {} });
    const created = await db.userById(id);
    await appendSchoolUser(school, sendUser(created, null, 'ADMIN'));
    res.json({ ok: true, user: sendUser(created, null, 'ADMIN') });
  })().catch(fail(res));
});

// إنشاء طالبة وحسابها ومرآتهما في معاملة PostgreSQL واحدة.
app.post('/api/auth/admin/create-student', requireAuth, (req, res) => {
  (async () => {
    if (rateLimit('createStudent', 60, 15 * 60 * 1000, req))
      return res.status(429).json({ error: 'rate_limited' });
    const school = db.SCHOOLS[0]; // نظام GIRLS فقط: لا يُقبل أي قسم من جسم الطلب
    if (!canManageUsers(req.session, school) && !isGirlsAdminStudentManager(req.session))
      return res.status(403).json({ error: 'forbidden' });
    if (!canManageUsers(req.session, school)) {
      const actor = await db.userById(req.session.user_id);
      if (!isGirlsAdminStudentManager(actor)) return res.status(403).json({ error: 'forbidden' });
    }
    const id = String(req.body && req.body.studentId || '').trim();
    const name = String(req.body && req.body.name || '').trim();
    const studentNo = String(req.body && req.body.studentNo || '').trim();
    const gradeId = String(req.body && req.body.gradeId || '').trim();
    const classId = String(req.body && req.body.classId || '').trim() || null;
    const username = String(req.body && req.body.username || '').trim();
    const password = String(req.body && req.body.password || '');
    const email = String(req.body && req.body.email || '').trim().toLowerCase() || null;
    const guardianPhone = String(req.body && req.body.guardianPhone || '').trim().replace(/\D/g,'');
    if (!id || !name || !studentNo || !gradeId || !username)
      return res.status(400).json({ error: 'invalid' });
    if (!PASSWORD_RE.test(password))
      return res.status(400).json({ error: 'weak_password', min: PASSWORD_MIN });
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
      return res.status(400).json({ error: 'invalid_email' });
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const result = await db.createStudentAccountAndRecord({
      id, school, name, username, password, passwordHash: hash, email,
      student: {
        fullName: name, studentNo, gradeId, classId, guardianName: '', guardianPhone: guardianPhone || '',
        guardianPhoneAt: guardianPhone ? Date.now() : undefined,
        active: true, joinedAt: Date.now(),
      },
    });
    res.status(201).json({
      ok: true, id: result.id, name: result.name, grade: result.grade,
      class: result.class, username: result.username, student: result.student,
    });
  })().catch(error => {
    if (error && error.code === 'username_exists')
      return res.status(409).json({ error: 'username_exists' });
    if (error && error.code === 'duplicate_student')
      return res.status(409).json({ error: 'duplicate_student' });
    if (error && error.code === 'student_number_exists')
      return res.status(409).json({ error: 'student_number_exists' });
    if (error && (error.code === 'grade_not_found' || error.code === 'class_not_found'))
      return res.status(400).json({ error: error.code });
    fail(res)(error);
  });
});

// حذف نهائي لطالبة: يُعطّل حسابها (لا يمكنها الدخول)، ويحول سجلها إلى شاهد حذف
// deleted ينتشر لكل الأجهزة، ويسجّل معرّفها في _blockedStudents فلا يعود اسمها لأي
// جهاز قديم مهما دفع نسخته (تُسقط/تُفسد أي نسخة قادمة قبل الحفظ).
app.post('/api/auth/admin/delete-student', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    if (rateLimit('delStu', 30, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const id = String(req.body && req.body.studentId || '').trim();
    if (!id) return res.status(400).json({ error: 'missing_studentId' });
    const school = String(req.body && req.body.school || '').toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!canManageUsers(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    const target = await db.userById(id);
    if (!target) return res.status(404).json({ error: 'not_found' });
    if (target.role !== 'STUDENT' || target.school !== school)
      return res.status(400).json({ error: 'not_student' });

    // 1) تعطيل الحساب نهائيًا (منع الدخول) مع الإبقاء على الصف في users — وإلا
    //    تفلتره guard_filter_mirror_data فلا يصل شاهدُ الحذف للأجهزة الأخرى فيعود الاسم.
    try { await db.setUserActive(id, false); } catch (e) { console.warn('[del-stu] active', e.message); }
    try { await db.deleteUserSessions(id); } catch (e) { console.warn('[del-stu] sessions', e.message); }

    // 2) تحويل سجل الطالبة إلى شاهد حذف + تنقية سجلاتها من المرآة + تسجيل الحظر
    // على الصف المقفول (BEGIN + FOR UPDATE): الحذف يجب أن يُطبَّق على أحدث نسخة،
    // لا أن يمحو أي حفظ جديد بكتابة لقطة قديمة فوقه.
    try {
      await db.mutateSchoolData(school, (d) => {
      if (!d) return { changed: false, value: false };
      const blockSet = new Set(Array.isArray(d._blockedStudents) ? d._blockedStudents.map(String) : []);
      blockSet.add(id);
      d._blockedStudents = [...blockSet];
      if (Array.isArray(d.students)) {
        d.students = d.students.map(s => {
          if (!s) return s;
          if (s.id !== id) return s;
          const t = JSON.parse(JSON.stringify(s));
          t.active = false; t.deleted = true;
          return t;
        });
      }
      if (Array.isArray(d.notes)) d.notes = d.notes.filter(n => n && n.studentId !== id);
      if (Array.isArray(d.attendance)) d.attendance = d.attendance.filter(a => a && a.studentId !== id);
      if (Array.isArray(d.assignments)) {
        d.assignments.forEach(a => {
          if (a && Array.isArray(a.completedBy)) a.completedBy = a.completedBy.filter(x => x !== id);
        });
      }
      if (Array.isArray(d.users)) {
        d.users = d.users.map(u => {
          if (!u) return u;
          if (u.id !== id) return u;
          const c = JSON.parse(JSON.stringify(u));
          c.active = false; c.deleted = true; c.lastLogin = undefined;
          return c;
        });
      }
      return { changed: true, value: true };
      });
    } catch (e) { console.warn('[del-stu] mirror', e.message); }

    res.json({ ok: true, studentId: id, deleted: true });
  })().catch(fail(res));
});

// حذف نهائي جماعي للطالبات (حذف الكل من إدارة الطلاب) — نفس حماية المفرد فوق كل واحدة.
app.post('/api/auth/admin/delete-students', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    if (rateLimit('delStu', 30, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const ids = Array.isArray(req.body && req.body.studentIds) ? req.body.studentIds.map(String) : [];
    if (!ids.length) return res.status(400).json({ error: 'missing_studentIds' });
    const school = String(req.body && req.body.school || '').toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!canManageUsers(req.session, school)) return res.status(403).json({ error: 'forbidden' });

    const valid = [];
    for (const id of ids) {
      const t = await db.userById(id);
      if (!t || t.role !== 'STUDENT' || t.school !== school) continue;
      valid.push({ id, name: t.name });
    }
    for (const v of valid) {
      try { await db.setUserActive(v.id, false); } catch (e) {}
      try { await db.deleteUserSessions(v.id); } catch (e) {}
    }
    const idSet = new Set(valid.map(v => v.id));
    if (idSet.size) {
      // على الصف المقفول (BEGIN + FOR UPDATE) — نفس حماية الحذف المفرد.
      try {
        await db.mutateSchoolData(school, (d) => {
        if (!d) return { changed: false, value: false };
        const blockSet = new Set(Array.isArray(d._blockedStudents) ? d._blockedStudents.map(String) : []);
        for (const id of idSet) blockSet.add(id);
        d._blockedStudents = [...blockSet];
        if (Array.isArray(d.students)) {
          d.students = d.students.map(s => {
            if (!s || !s.id) return s;
            if (!idSet.has(s.id)) return s;
            const t = JSON.parse(JSON.stringify(s));
            t.active = false; t.deleted = true;
            return t;
          });
        }
        if (Array.isArray(d.notes)) d.notes = d.notes.filter(n => n && n.studentId && !idSet.has(n.studentId));
        if (Array.isArray(d.attendance)) d.attendance = d.attendance.filter(a => a && a.studentId && !idSet.has(a.studentId));
        if (Array.isArray(d.assignments)) {
          d.assignments.forEach(a => {
            if (a && Array.isArray(a.completedBy)) a.completedBy = a.completedBy.filter(x => !idSet.has(x));
          });
        }
        if (Array.isArray(d.users)) {
          d.users = d.users.map(u => {
            if (!u || !u.id) return u;
            if (!idSet.has(u.id)) return u;
            const c = JSON.parse(JSON.stringify(u));
            c.active = false; c.deleted = true; c.lastLogin = undefined;
            return c;
          });
        }
        return { changed: true, value: true };
        });
      } catch (e) { console.warn('[del-stus] mirror', e.message); }
    }

    res.json({ ok: true, count: valid.length, ids: valid.map(v => v.id) });
  })().catch(fail(res));
});

// حارس بقاء الطالبات المحذوفات نهائيًا: أي نسخة قادمة تحملها تُفسد (deleted+غير نشطة)
// قبل الدمج والحفظ، فلا تعود للإحياء أبدًا. يُطبَّق على النسخة الواصلة وعلى النتيجة النهائية.
function applyBlockedStudents(data, keys) {
  try {
    const ids = keys instanceof Set ? keys : new Set(Array.isArray(data && data._blockedStudents) ? data._blockedStudents.map(String) : []);
    if (!ids.size) return false;
    let changed = false;
    if (Array.isArray(data.students)) {
      data.students = data.students.map(s => {
        if (s && ids.has(String(s.id)) && s.active !== false) { changed = true; const t = JSON.parse(JSON.stringify(s)); t.active = false; t.deleted = true; return t; }
        if (s && ids.has(String(s.id)) && !s.deleted) { changed = true; s.deleted = true; }
        return s;
      });
    }
    if (Array.isArray(data.users)) {
      data.users = data.users.map(u => {
        if (u && ids.has(String(u.id)) && u.role === 'STUDENT' && u.active !== false) { changed = true; const t = JSON.parse(JSON.stringify(u)); t.active = false; t.deleted = true; return t; }
        return u;
      });
    }
    return changed;
  } catch (e) { console.warn('[blockedStudents]', e.message); return false; }
}

// حذف نهائي لحساب إداري أو معلمة (غير المدير): يُعطّل الحساب في جدول users ويلغي جلساته،
// ويحوّل سجله في المرآة إلى شاهد حذف (active=false, deleted=true) ويسجّل معرّفه في
// _blockedUsers فلا يعود الاسم المكرر أو المحذوف أبداً من أي جهاز قديم أو مزامنة متأخرة.
app.post('/api/auth/admin/delete-user', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    if (rateLimit('delUser', 30, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const id = String(req.body && req.body.userId || '').trim();
    if (!id) return res.status(400).json({ error: 'missing_userId' });
    if (id === String(req.session.user_id || '')) return res.status(400).json({ error: 'cannot_delete_self' });
    if (FORCE_ACTIVE.has(id)) return res.status(403).json({ error: 'protected_user' });
    const school = String(req.body && req.body.school || db.SCHOOLS[0]).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!canManageUsers(req.session, school)) return res.status(403).json({ error: 'forbidden' });

    const target = await db.userById(id);
    if (target) {
      if (target.role === 'ADMIN') return res.status(403).json({ error: 'cannot_delete_admin' });
      if (target.school !== school) return res.status(400).json({ error: 'wrong_school' });
      try { await db.setUserActive(id, false); } catch (e) { console.warn('[del-user] active', e.message); }
      try { await db.deleteUserSessions(id); } catch (e) { console.warn('[del-user] sessions', e.message); }
    }

    const keepIds = new Set(ALWAYS_TEACHER_IDS[school] || []);
    await db.mutateSchoolData(school, (d) => {
      if (!d) return { changed: false, value: false };
      const blockSet = new Set(Array.isArray(d._blockedUsers) ? d._blockedUsers.map(String) : []);
      blockSet.add(id);
      d._blockedUsers = [...blockSet];
      if (Array.isArray(d.users)) {
        d.users = d.users.map(u => {
          if (!u || String(u.id) !== id) return u;
          if (u.role === 'ADMIN') return u;
          const t = JSON.parse(JSON.stringify(u));
          t.active = false;
          t.deleted = true;
          delete t.lastLogin;
          return t;
        });
      }
      if (Array.isArray(d.classes) && !keepIds.has(id)) {
        d.classes = d.classes.map(c => {
          if (!c || !Array.isArray(c.teacherIds)) return c;
          if (!c.teacherIds.some(tid => String(tid) === id)) return c;
          const nc = JSON.parse(JSON.stringify(c));
          nc.teacherIds = nc.teacherIds.filter(tid => String(tid) !== id);
          return nc;
        });
      }
      return { changed: true, value: true };
    });

    console.log('[del-user]', school, 'حُذف الحساب نهائياً:', id, '| بواسطة:', req.session.user_id);
    res.json({ ok: true, id });
  })().catch(fail(res));
});

function applyBlockedUsers(data, keys) {
  try {
    const ids = keys instanceof Set ? keys : new Set(Array.isArray(data && data._blockedUsers) ? data._blockedUsers.map(String) : []);
    if (!ids.size) return false;
    let changed = false;
    if (Array.isArray(data.users)) {
      data.users = data.users.map(u => {
        if (!u || u.id == null) return u;
        const uid = String(u.id);
        if (!ids.has(uid) || FORCE_ACTIVE.has(uid) || u.role === 'ADMIN') return u;
        if (u.active !== false || !u.deleted) {
          changed = true;
          const t = JSON.parse(JSON.stringify(u));
          t.active = false;
          t.deleted = true;
          return t;
        }
        return u;
      });
    }
    return changed;
  } catch (e) { console.warn('[blockedUsers]', e.message); return false; }
}

app.post('/api/auth/admin/reset-password', requireAuth, (req, res) => {
  (async () => {
    if (rateLimit('reset', 15, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const userId = String(req.body && req.body.userId || '');
    const target = await db.userById(userId);
    if (!target) return res.status(404).json({ error: 'not_found' });
    if (!canManageUsers(req.session, target.school)) return res.status(403).json({ error: 'forbidden' });
    const temp = crypto.randomBytes(6).toString('hex').slice(0, 10); // 10 محارف عشوائية
    const hash = await bcrypt.hash(temp, BCRYPT_ROUNDS);
    await db.updateUserPasswordHash(target.id, hash, true);
    await db.updateUserPlainPassword(target.id, temp);
    await db.grantUserAccess(target.id);
    await updateSchoolUser(target.school, target.id, { firstLogin: true, granted: true });
    await db.deleteUserSessions(target.id); // إنهاء جلسات المستخدم فورًا
    res.json({ ok: true, userId: target.id, name: target.name, tempPassword: temp, firstLogin: true });
  })().catch(fail(res));
});

app.post('/api/auth/admin/update-email', requireAuth, (req, res) => {
  (async () => {
    if (rateLimit('adm_email', 60, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const userId = String(req.body && req.body.userId || '').trim();
    if (!userId) return res.status(400).json({ error: 'missing_userId' });
    const target = await db.userById(userId);
    if (!target) return res.status(404).json({ error: 'not_found' });
    const allowed = canManageUsers(req.session, target.school)
      || (target.role === 'STUDENT' && isGirlsAdminStudentManager(req.session));
    if (!allowed) return res.status(403).json({ error: 'forbidden' });

    const rawEmail = String(req.body && req.body.email || '').trim().toLowerCase();
    if (rawEmail) {
      if (!isRealEmail(rawEmail)) return res.status(400).json({ error: 'invalid_email' });
      if (await db.emailExistsForOtherUser(rawEmail, target.id)) return res.status(409).json({ error: 'email_in_use' });
      const vRes = await initiateEmailVerification(target, rawEmail, req);
      if (!vRes.ok) return res.status(vRes.status || 400).json({ error: vRes.error, pendingEmail: vRes.pendingEmail || null });
      const updated = await db.userById(target.id);
      return res.json({ ok: true, verificationSent: true, pendingEmail: vRes.pendingEmail, user: sendUser(updated, null, req.session.role) });
    }
    const updated = await db.setUserEmailByAdmin(target.id, null, false);
    await updateSchoolUser(target.school, target.id, {
      email: null,
      emailVerified: false,
      pendingEmail: null,
    });
    if (target.role === 'STUDENT') {
      await db.mutateSchoolData(target.school, (d) => {
        if (!d || !Array.isArray(d.students)) return { changed: false };
        const st = d.students.find(s => s && String(s.id) === String(target.id));
        if (!st) return { changed: false };
        delete st.email;
        return { changed: true };
      });
    }
    res.json({ ok: true, verificationSent: false, user: sendUser(updated, null, req.session.role) });
  })().catch(fail(res));
});

app.get('/api/auth/admin/email-status', requireAuth, (req, res) => {
  (async () => {
    const school = db.SCHOOLS[0];
    if (!canManageUsers(req.session, school) && !isGirlsAdminStudentManager(req.session)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const rows = await db.listUsers(school);
    const list = (rows || []).filter(u => u && u.active).map(u => ({
      id: u.id,
      name: fixPersonName(u.name),
      username: u.username,
      role: u.role,
      email: u.email || null,
      emailVerified: !!u.email_verified,
      pendingEmail: u.pending_email || null,
      hasRealEmail: isRealEmail(u.email),
    }));
    res.json({ ok: true, users: list });
  })().catch(fail(res));
});

// اعتبار حساب معلمة «مُفعّلاً» بدون تغيير كلمة مرورها — يزيل «بانتظار أول دخول» لمن أنهت أول دخول فعلاً
app.post('/api/auth/admin/mark-activated', requireAuth, (req, res) => {
  (async () => {
    if (rateLimit('markact', 30, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const userId = String(req.body && req.body.userId || '');
    const username = String(req.body && req.body.username || '').trim();
    const school = String((req.body && req.body.school) || req.session.school || '').toUpperCase();
    if (!school || !db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!canManageUsers(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    // بحث بالمعرّف أولاً، ثم باسم المستخدم: بعد تطبيع الأسماء المكررة قد يبقى في الواجهة
    // معرّف يتيم غير موجود في جدول الحسابات، فيفشل db.userById ويبدو التفعيل بلا أثر.
    let target = userId ? await db.userById(userId) : null;
    if (!target && username) target = await db.userByUsername(username);
    if (!target) {
      // ربط حساب الدخول عبر هوية سجل النسخة نفسها: قد يختلف معرّف سجل القسم واسم مستخدمه
      // عن جدول الحسابات (تطبيع الأسماء المكررة) — نحفر من النسخة ثم نطابق البريد/الاسم.
      const rec = await db.getSchoolData(school);
      const list = (rec && rec.data && Array.isArray(rec.data.users)) ? rec.data.users : [];
      let blobUser = userId ? list.find(u => u && String(u.id) === String(userId)) : null;
      if (!blobUser && username) blobUser = list.find(u => u && String(u.username || '').trim().toLowerCase() === username.toLowerCase()) || null;
      if (blobUser) {
        const bId = blobUser.id != null ? String(blobUser.id) : '';
        const bName = String(blobUser.username || '').trim();
        const bEmail = String(blobUser.email || '').trim().toLowerCase();
        if (bId && bId !== String(userId)) target = await db.userById(bId);
        if (!target && bName) target = await db.userByUsername(bName);
        if (!target && bEmail) { const es = await db.usersByEmail(bEmail); if (es.length) target = es[0]; }
      }
    }
    let accountsCleared = false;
    if (target) {
      await db.grantUserAccess(target.id);
      // مصدر الحقيقة لِـ firstLogin هو جدول الحسابات (users.first_login) الذي تُبنى منه
      // /api/db — فبدون ضبطه هنا تبقى «بانتظار أول دخول» رغم التفعيل (خصوصاً لدى المعلمة عند الدخول).
      await db.clearFirstLogin(target.id);
      await db.deleteUserSessions(target.id);
      accountsCleared = true;
    }
    // مزامنة نسخ القسم كلها (بالمعرّف أو الاسم) حتى لو كان المعروض معرّفاً يتيماً.
    const updated = await markSchoolUsersActivated(school, target ? target.id : userId, username || (target && target.username));
    if (!target && !updated) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true, accountsCleared, userId: (target && target.id) || userId, name: (target && target.name) || '', updated });
  })().catch(fail(res));
});

// تفعيل جماعي وفق قائمة المعلمات الظاهرة في الواجهة (نسخة القسم هي الأساس): لكل معلمة تُربط
// بحساب دخلها ويُمحى first_login وتسقط «بانتظار أول دخول»؛ وتُعطَّل حسابات المعلمات المحذوفة غير الظاهرة.
app.post('/api/auth/admin/activate-all-from-list', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    if (rateLimit('activateall', 10, 60 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const school = String((req.body && req.body.school) || req.session.school || '').toUpperCase();
    if (!db.SCHOOLS.includes(school) || !canManageUsers(req.session, school))
      return res.status(403).json({ error: 'forbidden' });
    const result = await activateAllTeachersFromList(school);
    res.json({ ok: true, school, apply: true, ...result });
  })().catch(fail(res));
});

// إصلاح محدود للحسابات التي تحمل first_login=true رغم وجود دليل دخول موثوق.
// المعاينة هي الوضع الافتراضي؛ التطبيق يتطلب apply=true ويطابق الحسابات بالمعرّف.
app.post('/api/auth/admin/repair-first-login', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const school = String(req.body && req.body.school || req.session.school || '').toUpperCase();
    if (!db.SCHOOLS.includes(school) || !canManageUsers(req.session, school))
      return res.status(403).json({ error: 'forbidden' });
    const apply = req.body && req.body.apply === true;
    const result = await db.repairTeacherFirstLoginFromEvidence(school, apply);
    res.json({ ok: true, school, apply, candidateIds: result.candidateIds, updatedIds: result.updatedIds });
  })().catch(fail(res));
});

// معاينة/تفعيل المعلمات: active=true للجميع، وfirstLogin=false لمن ثبت دخولهن فقط.
// المعاينة افتراضية؛ التطبيق يتطلب apply=true ويستخدم معرّفات جدول users فقط.
app.post('/api/auth/admin/activate-teachers-safely', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const school = String(req.body && req.body.school || req.session.school || '').toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    const apply = req.body && req.body.apply === true;
    const result = await db.activateTeachersSafely(school, apply);
    const activationCandidates = result.candidates.filter(item => item.activate);
    const firstLoginCandidates = result.candidates.filter(item => item.clearFirstLogin);
    res.json({
      ok: true,
      school,
      apply,
      teacherCount: result.candidates.length,
      activationCount: activationCandidates.length,
      firstLoginClearCount: firstLoginCandidates.length,
      activationIds: activationCandidates.map(item => item.id),
      firstLoginClearIds: firstLoginCandidates.map(item => item.id),
      updated: result.updated,
    });
  })().catch(fail(res));
});
// توليد كلمة مرور مؤقتة جديدة لكل معلم وإرجاع قائمة (الاسم، اسم المستخدم، كلمة المرور) ليتسلمها المدير
app.post('/api/auth/admin/export-credentials', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    if (rateLimit('export', 10, 60 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const rows = await db.listAllUsers();
    const teachers = rows.filter(u => u.active !== false && u.role === 'TEACHER');
    const out = [];
    for (const u of teachers) {
      const temp = crypto.randomBytes(6).toString('hex').slice(0, 10);
      const hash = await bcrypt.hash(temp, BCRYPT_ROUNDS);
      await db.updateUserPasswordHash(u.id, hash, true);
      await db.updateUserPlainPassword(u.id, temp);
      await db.grantUserAccess(u.id);
      await updateSchoolUser(u.school, u.id, { firstLogin: true, granted: true });
      await db.deleteUserSessions(u.id);
      out.push({ id: u.id, name: u.name, username: u.username, email: u.email, role: u.role, school: u.school, tempPassword: temp });
    }
    res.json({ ok: true, count: out.length, credentials: out });
  })().catch(fail(res));
});

// عرض الرقم السري الحقيقي لأي حساب (المدير فقط) — يعتمد على plain_password المخزّن نصيًا
app.post('/api/auth/admin/show-password', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    if (rateLimit('showpw', 30, 15 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const userId = String(req.body && req.body.userId || '');
    const target = await db.userById(userId);
    if (!target) return res.status(404).json({ error: 'not_found' });
    if (!canManageUsers(req.session, target.school)) return res.status(403).json({ error: 'forbidden' });
    const hashed = !!(target.password_hash);
    res.json({
      ok: true,
      userId: target.id,
      name: target.name,
      username: target.username,
      email: target.email,
      role: target.role,
      school: target.school,
      plainPassword: target.plain_password || '',
      hashed,
      message: target.plain_password ? '' : (hashed ? 'مشفّرة' : 'لا يوجد رقم سري'),
    });
  })().catch(fail(res));
});

// استلام ملف Excel (base64) من المتصفح وإرساله إلى بريد المدير عبر Brevo
app.post('/api/auth/admin/mail-credentials', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    if (rateLimit('mailcreds', 10, 60 * 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const filename = String(req.body && req.body.filename || 'بيانات الدخول.xlsx').slice(0, 120);
    const b64 = String(req.body && req.body.file || '');
    if (!b64) return res.status(400).json({ error: 'missing' });
    const me = await db.userById(req.session.user_id);
    const myEmail = (me && me.email) || '';
    const to = /@(nibras|school|local|example|test)/i.test(myEmail)
      ? (process.env.ADMIN_NOTIFY_EMAIL || 'nassser8@gmail.com')
      : myEmail;
    const sent = await sendMailAttachment(to, 'نبراس — بيانات دخول المعلمين',
      '<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;max-width:520px;margin:auto;border:1px solid #e2e8f0;border-radius:12px;padding:24px;color:#1f2937">'
      + '<h2 style="color:#0f766e;margin:0 0 8px">نظام نبراس</h2>'
      + '<p>المرفق يحتوي <b>بيانات دخول المعلمين</b> (أسماء المستخدمين وكلمات المرور المؤقتة).</p>'
      + '<p>أبلغ كل معلم باسم المستخدم وكلمة المرور الخاصين به، وسيُطلب منه تغيير كلمة المرور وتعيين بريده الحقيقي عند أول دخول.</p>'
      + '<p style="color:#64748b;font-size:13px">إن لم تطلب هذا الملف، تجاهل الرسالة.</p>'
      + '</div>', filename, b64);
    res.json(sent ? { ok: true, emailedTo: to } : { ok: false, error: 'mail_failed', emailedTo: to });
  })().catch(fail(res));
});

/* ================= قائمة الحسابات للدخول (محمية للإدارة فقط) ================= */
app.get('/api/auth/accounts', requireAuth, (req, res) => {
  if (!canManageUsers(req.session, req.session.school)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  db.listAllUsers().then(rows => {
    const accounts = rows
      .filter(u => u.active !== false)
      .map(u => ({ name: u.name, username: u.username, email: u.email, emailVerified: !!u.email_verified, role: u.role, school: u.school }));
    res.json({ ok: true, accounts });
  }).catch(fail(res));
});

/* ================= /api/db (البيانات) ================= */
function schoolAccess(session, school) {
  if (session.role === 'ADMIN') return true;
  // «إداري شامل»: حسابات مخوّلة بإدارة طلاب كلا القسمين (بنين/بنات) مثلًا لتسجيل الغياب/التأخر
  if (session.data && session.data.allSchools) return true;
  return session.school === school;
}
function jsonEqual(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
// هل تغيير قسم المستخدمين مسموح لغير المدير/الوكيل؟
// يُستثنى حساب المستخدم نفسه من المقارنة (تحديثات تلقائية كـ lastSeenAt لا تتعارض مع نسخة العميل المتأخرة)
function usersSectionAllowedFor(role, selfId, prevUsers, nextUsers) {
  if (role === 'ADMIN' || role === 'AGENT') return true;
  const srt = arr => (arr || []).filter(u => u.id !== selfId).sort((a, b) => a.id < b.id ? -1 : 1);
  return jsonEqual(srt(prevUsers), srt(nextUsers));
}

// ===== حماية رقم ولي الأمر بالختم الزمني =====
// السجل يحمل guardianPhoneAt. نسخة أقدم (أو جهاز لم يُحدّث هذا الحقل قط) لا تستطيع
// كتابة رقمٍ أقدم من المخزّن — وإلا لعاد رقمٌ فارغٌ أو مسحوب بعد إصلاحه بمجرد أن
// يدفع جهازٌ قديم نسخته الكاملة. الأحدث يفوز، وبلا أختام يبقى الأقدم كما هو.
function mergeStudentGuardian(prevStudents, inStudents) {
  if (!Array.isArray(inStudents)) return inStudents;
  if (!Array.isArray(prevStudents) || !prevStudents.length) return inStudents;
  const prevById = new Map();
  for (const s of prevStudents) if (s && s.id != null) prevById.set(String(s.id), s);
  return inStudents.map(s => {
    if (!s || s.id == null) return s;
    const p = prevById.get(String(s.id));
    if (!p) return s;
    const tS = Number(p.guardianPhoneAt) || 0;
    const tI = Number(s.guardianPhoneAt) || 0;
    if (!tS || tS <= tI) return s;          // الخادم بلا ختم، أو الواصل أحدث: يفوز الواصل
    const r = Object.assign({}, s);
    r.guardianPhone = p.guardianPhone !== undefined ? p.guardianPhone : s.guardianPhone;
    if (r.whatsapp !== undefined && r.guardianPhone !== undefined) delete r.whatsapp;
    r.guardianPhoneAt = tS;
    if (p.guardianName !== undefined && !s.guardianName) r.guardianName = p.guardianName;
    return r;
  });
}
// ===== دمج الأقسام عند وصول نسخة "قديمة" (stale) لئلا تُفقد تعديلات المعلمين =====
// المشكلة: النظام يختم القسم كاملاً بزمن واحد (_ts)، لذا إذا سجّل معلم آخر (أو كان ساعة
// الجهاز متأخرة) يُرفض الحفظ كاملاً ويضيع. هنا ندمج بدل رفضه: لكل قسم نمزج السجلات
// حسب المفتاح (id) أو المفتاح المضمّن (timetable) مع إبقاء نسخة الخادم الأحدث وكل
// إضافات الواصل — هكذا لا تضيع لا بيانات الخادم ولا تعديلات من يحفظ.
function mergeSection(prevVal, inVal) {
  // قسم الجدول: كائن متداخل teacherId -> day -> period -> {subject, classId}
  if (prevVal && typeof prevVal === 'object' && !Array.isArray(prevVal) &&
      inVal && typeof inVal === 'object' && !Array.isArray(inVal)) {
    return mergeTimetable(prevVal, inVal);
  }
  // بقية الأقسام مصفوفة تُدمج حسب id (الإضافات تُلحق، والتعارض يرجّح الواصل).
  // السجلات بلا id تُحفظ أيضاً بمفتاح مستقر (محتواها) كي لا تختفي سجلات قديمة.
  if (Array.isArray(prevVal) && Array.isArray(inVal)) {
    const keyOf = r => (r && typeof r === 'object' && r.id) ? r.id : '__anon:' + JSON.stringify(r);
    // قائمة منع دائمة: تكليفات معتمة (مثل «1» و«11» لعبدالله) مُحذوفة نهائياً لا يمكن لأي
    // جهاز قديم إعادة إحيائها مهما دفع نسخته — فلترة مباشرة قبل الدمج.
    const blockedKeys = new Set([
      'id_gmrt4bv0mtjke2qi', 'id_ualtqnkfmtjkhr43',
      // الأول الابتدائي: تكليفات حُذفت بأمر الإدارة (نقاطها السلبية تُحسب تلقائياً) —
      // وسمها deleted في القاعدة وفلترتها هنا يمنع الأجهزة القديمة من إحيائها.
      'id_5d17111nmtttorn5', 'id_wk9ojhlymtv7xr3g',
      'id_srbjht5ymts4tp8s', 'id_92j0tg1amtsejasl'
    ]);
    prevVal = prevVal.filter(r => !(r && typeof r === 'object' && blockedKeys.has(keyOf(r))));
    inVal = inVal.filter(r => !(r && typeof r === 'object' && blockedKeys.has(keyOf(r))));
    const tomb = new Set();
    for (const r of prevVal) { if (r && typeof r === 'object' && r.deleted) tomb.add(keyOf(r)); }
    const map = new Map();
    for (const r of prevVal) { if (r && typeof r === 'object') map.set(keyOf(r), r); }
    for (const r of inVal) {
      if (!r || typeof r !== 'object') continue;
      const k = keyOf(r);
      const localDeleted = !!r.deleted;
      // أسافين الحذف (deleted) تكون لاصقة: لا يُعاد إحياء سجل محذوف من جهاز قديم/منافس
      if (tomb.has(k)) continue;
      // إذا وصلت نسخة محذوفة (من جهاز يريد الحذف) نجعلها لاصقة ونُبقي شاهدها في التخزين
      // حتى يُرسل للعملاء عبر GET (يرى كل جهاز أنه محذوف فيحذفه محلياً) ولا يُعرض إطلاقاً.
      if (localDeleted) { tomb.add(k); map.set(k, r); continue; }
      const ex = map.get(k);
      if (ex && typeof ex === 'object') {
        const pv = (typeof ex._v === 'number') ? ex._v : 0;
        const iv = (typeof r._v === 'number') ? r._v : 0;
        if (pv > iv) continue;
      }
      map.set(k, r);
    }
    return Array.from(map.values());
  }
  // لا دمج ممكن: الأحدث (الواصل) يرجح إن كان من نوع الكائن/أو يرجح الموجودة
  return inVal !== undefined ? inVal : prevVal;
}
// ===== دمج التحويلات: الحذف لاصق والحلّ لا يُمحى =====
// mergeSection عامّ: الواصل يكسب، وهو كافٍ للأقسام التي لا تحمل تاريخاً. أما
// التحويل ففيه مساران لا يجوز أن يمحوهما جهاز قديم:
//   1) شاهد الحذف (deleted) — mergeSection يغطيه فعلاً (tomb لاصق).
//   2) الحلّ (solution + status=RESOLVED) — لا يغطيه mergeSection: نسخة جهاز
//      قدية بلا حل كانت تكتب فوق المحلول فتفقد اجتهاد من عالج الطلب، ويُظهر
//      التحويل «قيد المتابعة» من جديد. الحلّ يُنقل إن كان في الخادم وغاب عن
    // حلّان على جهازين: الأحدث (resolvedAt) يكسب أيّهما كان على الخادم.
//      دائماً فلا يُحيي حلٌّ محليٌّ تحويلاً محذوفاً.
function mergeTransfers(prev, incoming) {
  if (!Array.isArray(prev)) prev = [];
  if (!Array.isArray(incoming)) incoming = [];
  const base = mergeSection(prev, incoming);
  const prevById = new Map();
  for (const t of prev) if (t && t.id != null) prevById.set(String(t.id), t);
  const incById = new Map();
  for (const t of incoming) if (t && t.id != null) incById.set(String(t.id), t);
  const solveStamp = (x) => {
    if (!x) return 0;
    const ts = [x.resolvedAt, x.updatedAt, x.createdAt]
      .map((v) => Date.parse(v || '')).filter(Number.isFinite);
    return ts.length ? Math.max.apply(null, ts) : 0;
  };
  return base.map((t) => {
    if (!t || t.id == null || t.deleted === true) return t;
    const id = String(t.id);
    const p = prevById.get(id), inc = incById.get(id);
    let out = t;
    // الحل في الخادم والوارد بلا حل ⇒ نحفظ الحل ولا ننتظر الدفعة التالية.
    if (p && p.solution && !(inc && inc.solution)) {
      out = Object.assign({}, t, {
        solution: p.solution, status: p.status || 'RESOLVED',
        resolvedBy: p.resolvedBy, resolvedByName: p.resolvedByName,
        resolvedAt: p.resolvedAt,
      });
    } else if (p && p.solution && inc && inc.solution) {
      // حلّان على جهازين: الأحدث (resolvedAt) يكسب أيّهما كان على الخادم.
      const newer = solveStamp(inc) > solveStamp(p) ? inc : p;
      out = Object.assign({}, t, {
        solution: newer.solution, status: newer.status || 'RESOLVED',
        resolvedBy: newer.resolvedBy, resolvedByName: newer.resolvedByName,
        resolvedAt: newer.resolvedAt,
      });
    } else if (out.status !== 'RESOLVED' && ((p && p.status === 'IN_PROGRESS') || (inc && inc.status === 'IN_PROGRESS'))) {
      out = Object.assign({}, out, { status: 'IN_PROGRESS' });
    }
    // دمج سجل المشاهدة (اتحاد) حتى لا يضيع الاطلاع عند المزامنة
    const mergedViewedBy = Object.assign({}, (p && p.viewedBy) || {}, (inc && inc.viewedBy) || {});
    if (Object.keys(mergedViewedBy).length > 0) {
      const viewedAt = [p && p.viewedAt, inc && inc.viewedAt].filter(Boolean).sort()[0] || out.viewedAt;
      const lastViewedAt = [p && p.lastViewedAt, inc && inc.lastViewedAt].filter(Boolean).sort().pop() || out.lastViewedAt;
      out = Object.assign({}, out, { viewedBy: mergedViewedBy, viewedAt, lastViewedAt });
    }
    return out;
  });
}
// ===== دمج رسائل المدير/الإشعارات (adminMsgs) =====
// دمج حسب id مع «إزالة تكرار المصدر»: تحويل/نشاط كان يُنشئ سابقاً نسختين متطابقتين
// (نفس transferId/partReqId لجهتين مرسلتين) فتبقى بعد دمجها رسالةٌ شقيقة بنفس المحتوى
// وتعاود الظهور بعد الضغط على «تم الاطلاع». نُبقي نسخة واحدة لكل مصدر — وللمراسلة
// العادية تكون بصمةُ المحتوى (المرسل+الهدف+النص) هي المصدر، فتتحد الشقائق المتطابقة.
// عند ضمّ الأخوات نُدمج الاطلاع/الإسقاط اتحاداً (لا نفقد إسقاط معلمةٍ ضغطت) بدل
// اختيار الأحدث فقط — وإلا جاءت نسخةٌ شقيقةٌ بلا clearedBy فتعود الرسالة بعد الدخول.
function mergeAdminMsgs(prev, incoming) {
  if (!Array.isArray(prev)) prev = [];
  if (!Array.isArray(incoming)) incoming = [];
  const keyOf = r => (r && typeof r === 'object' && r.id) ? r.id : '__anon:' + JSON.stringify(r);
  const normTxt = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const srcKeyOf = r => (r && typeof r === 'object')
    ? ((r.senderRole === 'TRANSFER' && r.transferId) ? 't:' + r.transferId
      : (r.senderRole === 'ACTIVITY' && r.partReqId) ? 'p:' + r.partReqId
      : 'm:' + (r.senderRole || '') + '|' + (r.teacherId || '') + '|' + normTxt(r.text))
    : 'm:' + keyOf(r);
  // ندمج أولاً مع اتحاد معرفات الاطلاع/الإسقاط بين السابق والواصل، ثم نضغط إخوة كل مصدر
  const byId = new Map();
  for (const m of [...prev, ...incoming]) {
    if (!m || typeof m !== 'object') continue;
    const id = keyOf(m);
    const cur = byId.get(id);
    if (!cur) { byId.set(id, JSON.parse(JSON.stringify(m))); continue; }
    const out = Object.assign({}, cur, m);
    out.clearedBy = Object.assign({}, cur.clearedBy || {}, m.clearedBy || {});
    out.seenBy = Object.assign({}, cur.seenBy || {}, m.seenBy || {});
    for (const f of ['read','revealed','dismissed','deleted']) out[f] = !!(cur[f] || m[f]);
    for (const f of ['updatedAt','editedAt','lastViewAt','dismissedAt','revealedAt','firstViewAt','createdAt','deletedAt']) {
      if (cur[f] || m[f]) out[f] = String(m[f] || '') >= String(cur[f] || '') ? (m[f] || cur[f]) : (cur[f] || m[f]);
    }
    byId.set(id, out);
  }
  const merged = Array.from(byId.values());
  const bySrc = new Map();
  merged.forEach(m => {
    if (!m || typeof m !== 'object') return;
    const k = srcKeyOf(m);
    const cur = bySrc.get(k);
    if (!cur) { bySrc.set(k, m); return; }
    // الأخوات من نفس المصدر: اتحاد معرفات الاطلاع/الإسقاط + الأعلام لا تتراجع + أطوابع أحدث.
    const out = JSON.parse(JSON.stringify(cur));
    const cA = (cur && cur.clearedBy) || {}, cB = (m && m.clearedBy) || {};
    out.clearedBy = Object.assign({}, cB, cA);
    const sA = (cur && cur.seenBy) || {}, sB = (m && m.seenBy) || {};
    out.seenBy = Object.assign({}, sB, sA);
    for (const f of ['read','revealed','dismissed','deleted']) out[f] = !!(out[f] || m[f]);
    for (const f of ['updatedAt','editedAt','lastViewAt','dismissedAt','revealedAt','firstViewAt','createdAt','deletedAt']) {
      if (out[f] || m[f]) out[f] = String(m[f] || '') >= String(out[f] || '') ? (m[f] || out[f]) : (out[f] || m[f]);
    }
    bySrc.set(k, out);
  });
  return Array.from(bySrc.values());
}
function mergeEscapeAlerts(prev, incoming) {
  if (!Array.isArray(prev)) prev = [];
  if (!Array.isArray(incoming)) incoming = [];
  const byKey = new Map();
  for (const a of [...prev, ...incoming]) {
    if (!a || typeof a !== 'object') continue;
    const k = (a.date && a.studentId && a.type) ? `${a.date}|${a.studentId}|${a.type}` : String(a.id || Math.random());
    const cur = byKey.get(k);
    if (!cur) { byKey.set(k, JSON.parse(JSON.stringify(a))); continue; }
    const out = Object.assign({}, cur, a);
    out.clearedBy = Object.assign({}, cur.clearedBy || {}, a.clearedBy || {});
    out.seenBy = Object.assign({}, cur.seenBy || {}, a.seenBy || {});
    out.dismissed = !!(cur.dismissed || a.dismissed);
    out._v = Math.max(Number(cur._v || 0), Number(a._v || 0));
    for (const f of ['updatedAt','dismissedAt','createdAt']) {
      if (cur[f] || a[f]) out[f] = String(a[f] || '') >= String(cur[f] || '') ? (a[f] || cur[f]) : (cur[f] || a[f]);
    }
    byKey.set(k, out);
  }
  return Array.from(byKey.values());
}
// ===== دمج قسم الحضور: آخر-كتابة-يفوز حسب (studentId, date) على طابع _t =====
// كان الدمج العام حسب id فقط، فإذا دفع معلم/جهاز آخر نسخة قديمة تظهر الطالبة (حاضر)
// تُستبدل نسخة الخادم ABSENT بموجب المفتاح id فيختفي الغياب بعد إعادة الفتح.
// هنا نحمي سجلّ الحضور: نُبقي السجلّ الأعلى زمناً (_t) عند تعارض (نفس الطالبة/التاريخ)،
// وآخر-كتابة-يفوز عند قيام من يكتب فعلياً. السجلات بلا _t تُعامل كزمن 0.
function mergeAttendance(prev, incoming, session) {
  if (!Array.isArray(prev)) prev = [];
  if (!Array.isArray(incoming)) incoming = [];
  const keyOf = r => (r && typeof r === 'object' && r.id) ? r.id : '__anon:' + JSON.stringify(r);
  const tOf = r => (r && typeof r === 'object' && typeof r._t === 'number') ? r._t : 0;
  // الغياب/التأخر «معلومات حاسمة» — لا يمحوها تسجيلُ حُضورٍ اعتيادي (افتراضي/خطأ) من معلمة أخرى
  const inf = r => (r && typeof r === 'object' && (r.status === 'ABSENT' || r.status === 'LATE')) ? 1 : 0;

  const LEGACY_ABS = '__legacy_abs__';
  const MGR_ABS = '__mgr_abs__';
  const cleanClerk = c => (c != null ? String(c).trim() : '');

  const clerkCount = r => {
    if (!r || typeof r !== 'object') return 0;
    if (!Array.isArray(r.absClerks)) return r.status === 'ABSENT' ? 1 : 0; // قديم بلا قائمة = مؤكد
    const set = new Set();
    for (const c of r.absClerks) {
      const s = cleanClerk(c);
      if (s && s !== LEGACY_ABS && s !== MGR_ABS) set.add(s);
    }
    return set.size;
  };

  const isPrivilegedRole = role => role === 'ADMIN' || role === 'AGENT' || role === 'SCHOOL_AGENT';

  const canOverrideAbsence = (present, absent) => {
    if (!absent || absent.status !== 'ABSENT') return true;
    const clerks = (Array.isArray(absent.absClerks) ? absent.absClerks : []).map(cleanClerk).filter(Boolean);
    const hasLegacy = clerks.includes(LEGACY_ABS) || !Array.isArray(absent.absClerks);
    const hasMgr = clerks.includes(MGR_ABS);

    const presentBy = cleanClerk(present && present.createdBy);
    const absentBy = cleanClerk(absent && absent.createdBy);
    const sessionBy = (session && session.user_id != null) ? cleanClerk(session.user_id) : '';
    const sessionRole = session && session.role ? String(session.role) : '';
    const isSessionAdmin = isPrivilegedRole(sessionRole);
    const isPresentAdmin = (present && present._byAdmin === true) || isSessionAdmin;

    // 1) الإدارة المعتمدة (ADMIN, AGENT, SCHOOL_AGENT) تملك الصلاحية الإدارية لفك وتعديل أي غياب:
    if (isPresentAdmin) return true;

    // 2) السجلات القديمة المستوردة أو المعتمدة إدارياً: لا يعدلها إلا الإدارة:
    if (hasLegacy || hasMgr) return false;

    // 3) المعلمة العادية: يجب أن تكون صاحبة الحاضر هي نفسها منشئة الغياب أو إحدى مؤكداته في absClerks
    const isAuthor = (presentBy && (presentBy === absentBy || clerks.includes(presentBy)))
      || (sessionBy && (sessionBy === absentBy || clerks.includes(sessionBy)));
    if (!isAuthor) return false;

    // 4) إذا كان مؤكداً من معلمتين اثنتين، لا تلغيه معلمة واحدة منفردة:
    const realClerks = new Set(clerks.filter(c => c !== LEGACY_ABS && c !== MGR_ABS));
    if (realClerks.size >= 2) return false;

    return true;
  };

  // اختيار السجل الفائز: الغائب/المتأخر على الحاضر مهما تقدم زمنه، إلا بإلغاء صريح مصرح به
  const better = (a, b) => {
    if (inf(a) !== inf(b)) {
      const absentSide = inf(a) === 1 ? a : b;
      const presentSide = absentSide === a ? b : a;
      if (canOverrideAbsence(presentSide, absentSide) && (typeof presentSide._t === 'number') && (typeof absentSide._t === 'number') && presentSide._t > absentSide._t) {
        return presentSide;
      }
      return inf(a) > inf(b) ? a : b;
    }
    return tOf(a) >= tOf(b) ? a : b;
  };

  // اتحاد قوائم مؤكِّدي الغياب مع توحيد المعرفات النصية بدقة ومنع التكرار
  const unionClerks = (a, b) => {
    const win = better(a, b);
    if (!win) return win;
    if (win.status === 'LATE') {
      if (!win.lateMinutes && (a.lateMinutes || b.lateMinutes)) {
        win.lateMinutes = a.lateMinutes || b.lateMinutes;
      }
      return win;
    }
    if (win.status !== 'ABSENT') return win;
    if (!Array.isArray(a.absClerks) && !Array.isArray(b.absClerks)) return win;

    const seen = new Set();
    const clerks = [];
    const add = c => {
      const s = cleanClerk(c);
      if (s && !seen.has(s)) {
        seen.add(s);
        clerks.push(s);
      }
    };
    [a, b].forEach(r => {
      if (!r || r.status !== 'ABSENT') return;
      if (Array.isArray(r.absClerks)) r.absClerks.forEach(add);
      else add(LEGACY_ABS); // سجل قديم بلا قائمة = غياب مؤكد سابقاً
    });
    const out = Object.assign({}, win);
    out.absClerks = clerks;
    return out;
  };
  const tomb = new Set();
  for (const r of prev) { if (r && typeof r === 'object' && r.deleted) tomb.add(keyOf(r)); }
  // المرحلة 1: دمج حسب id — الغائب/المتأخر يفوز على الحاضر، وإلا آخر-كتابة-يفوز على _t
  const map = new Map();
  for (const r of prev) { if (r && typeof r === 'object') map.set(keyOf(r), r); }
  for (const r of incoming) {
    if (!r || typeof r !== 'object') continue;
    const k = keyOf(r);
    if (tomb.has(k)) continue;
    const ex = map.get(k);
    if (!ex) { map.set(k, r); continue; }
    // قفل الحذف (تومبستون) ألصق: لا يُعاد إحياء
    if ((r.deleted || ex.deleted)) { if (r.deleted) map.set(k, r); continue; }
    map.set(k, unionClerks(r, ex));
  }
  // المرحلة 2: إزالة التكرار حسب (studentId|date) — نفس قاعدة الاختيار (الغائب يفوز)
  const bySD = new Map();
  const all = Array.from(map.values());
  const result = [];
  for (const r of all) {
    if (!r || typeof r !== 'object') { result.push(r); continue; }
    const sd = (r.studentId || '') + '|' + (r.date || '');
    if (!sd) { result.push(r); continue; }
    const cur = bySD.get(sd);
    if (!cur) { bySD.set(sd, r); result.push(r); continue; }
    const idx = result.indexOf(cur);
    const win = unionClerks(r, cur);
    if (win !== cur) { result[idx] = win; bySD.set(sd, win); }
  }
  return result;
}

// ===== دمج الأنشطة عميقاً: لا تمحو نسخة قديمة من جهازٍ آخر طلباتِ المشاركة المضافة حديثاً =====
// كل نشاط يحتوي requests[] (طلبات مشاركة المعلمين) وparticipants[] (المعتمدون) وeventTime..
// عندما يفتح معلمٌ/جهازٌ قديم يملك نسخة سابقة بلا الطلب الجديد ويدفعها، كان الدمج القديم حسب id
// يستهلك كائن النشاط كاملاً فيُفقد الطلب من قاعدة البيانات. الدمج هنا:
//   - للمصفوفات requests/participants: دمج عناصرها حسب id (الإضافات تُلحق، لا شيء يُحذف).
//   - لبقية الحقول (الحقول النصية/الزمن): آخر-كتابة-يفوز بالـ _v إن وُجد وإلا بالواصل.
function mergeActivities(prevActs, inActs) {
  if (!Array.isArray(prevActs)) prevActs = [];
  if (!Array.isArray(inActs)) inActs = [];
  const keyOf = r => (r && typeof r === 'object' && r.id) ? r.id : '__anon:' + JSON.stringify(r);
  const vOf = r => (r && typeof r === 'object' && typeof r._v === 'number') ? r._v : 0;
  const mergeList = (prev, inc) => {
    if (!Array.isArray(prev)) prev = [];
    if (!Array.isArray(inc)) inc = [];
    const tomb = new Set();
    for (const r of prev) if (r && typeof r === 'object' && r.deleted) tomb.add(keyOf(r));
    const map = new Map();
    for (const r of prev) if (r && typeof r === 'object') map.set(keyOf(r), r);
    for (const r of inc) {
      if (!r || typeof r !== 'object') continue;
      const k = keyOf(r);
      if (tomb.has(k)) continue;
      if (r.deleted) { tomb.add(k); map.set(k, r); continue; }
      map.set(k, r);
    }
    return Array.from(map.values());
  };
  const tomb = new Set();
  for (const a of prevActs) if (a && typeof a === 'object' && a.deleted) tomb.add(keyOf(a));
  const map = new Map();
  for (const a of prevActs) if (a && typeof a === 'object') map.set(keyOf(a), a);
  for (const a of inActs) {
    if (!a || typeof a !== 'object') continue;
    const k = keyOf(a);
    if (tomb.has(k)) continue;
    if (a.deleted) { tomb.add(k); map.set(k, a); continue; }
    const ex = map.get(k);
    if (!ex) { map.set(k, JSON.parse(JSON.stringify(a))); continue; }
    const merged = JSON.parse(JSON.stringify(ex));
    if (a.requests || ex.requests) merged.requests = mergeList(ex.requests, a.requests);
    if (a.participants || ex.participants) merged.participants = mergeList(ex.participants, a.participants);
    for (const key of Object.keys(a)) {
      if (key === 'id' || key === 'requests' || key === 'participants') continue;
      merged[key] = a[key];
    }
    if (typeof a._v === 'number') merged._v = a._v;
    map.set(k, merged);
  }
  return Array.from(map.values());
}

// ===== دمج الفصول بعمق: لا تضيع إسنادَات المعلمين (teacherIds) من نسخة قديمة لجهازٍ آخر =====
// لمحة: ابتداءً من v40 أصبح إسَناد المعلم للفصول عملياً متكرراً (حتى كلاً بعدد معلمين يظهر لكل فصل).
// القائمة teacherIds عناصرها سلاسل (لا كائنات)، لذا بدل دمجٍ حسب id لسلاسل (لا معنى) — ندمج
// كمجموعة: اتحاد عناصر الخادم والواصل يُبقى كل الإسنادات المعروفة (لا يُحذف من نسخة قديمة)،
// وحذفُ الإسناد مقصودٌ يُوجَّه بإزاحة سطر الفصل وإنقاص المجموعة من الجهة الأحدث فحسب —
// الشباك نافذة زمنية ضيقة، والتيار الغالب هو إسنادات تُضاف ولا تُوجد حاجة لنسخة قديمة تُنقِصها.
function mergeClasses(prevCls, inCls) {
  if (!Array.isArray(prevCls)) prevCls = [];
  if (!Array.isArray(inCls)) inCls = [];
  const keyOf = r => (r && typeof r === 'object' && r.id) ? r.id : '__anon:' + JSON.stringify(r);
  const tomb = new Set();
  for (const r of prevCls) { if (r && typeof r === 'object' && r.deleted) tomb.add(keyOf(r)); }
  const map = new Map();
  for (const r of prevCls) { if (r && typeof r === 'object') map.set(keyOf(r), JSON.parse(JSON.stringify(r))); }
  for (const r of inCls) {
    if (!r || typeof r !== 'object') continue;
    const k = keyOf(r);
    if (tomb.has(k)) continue;
    if (r.deleted) { tomb.add(k); map.set(k, JSON.parse(JSON.stringify(r))); continue; }
    const ex = map.get(k);
    if (!ex) { map.set(k, JSON.parse(JSON.stringify(r))); continue; }
    // اتحاد teacherIds: الإسنادات من كلا الطرفين تبقى — لا تُحذف إسناد لأي جهة قديمة/منافِسة
    const merged = JSON.parse(JSON.stringify(r));
    const ids = new Set(Array.isArray(ex.teacherIds) ? ex.teacherIds : []);
    for (const id of (Array.isArray(r.teacherIds) ? r.teacherIds : [])) if (id) ids.add(id);
    // removedTeacherIds (من أي جهة يحملها في نسخته): إزالات مقصودة تُحترم عبر الأقسام،
    // وحقل الفصل نفسه (removedTeacherIds) يبقى في نسخة الخادم حتى لو لَم يحمله الواصل.
    const removed = new Set(Array.isArray(ex.removedTeacherIds) ? ex.removedTeacherIds : []);
    for (const id of (Array.isArray(r.removedTeacherIds) ? r.removedTeacherIds : [])) if (id) removed.add(id);
    for (const id of removed) ids.delete(id);
    // قاعدة الحق في الإعادة: الظهور الصريح/الجديد للمعلم في teacherIds الواصل (من جهاز
    // يريد فعلياً إعادة إسناده — مثل addTeacherToClass) يتغلب على سجل الحذف، ولو كان
    // الحذف مسجلاً لدى الخادم مسبقاً. يعاد إضافته إلى ids ويُزال من removed.
    for (const id of (Array.isArray(r.teacherIds) ? r.teacherIds : [])) {
      if (id && removed.has(id)) { removed.delete(id); ids.add(id); }
    }
    for (const id of removed) ids.delete(id);
    merged.teacherIds = Array.from(ids);
    merged.removedTeacherIds = Array.from(removed);
    // للحقول المتبقية: آخر-كتابة-يفوز على _v (وإلا الواصل) — كالأنشطة
    const vOf = x => (typeof x._v === 'number') ? x._v : 0;
    if ((typeof ex._v === 'number') && vOf(r) < vOf(ex)) {
      for (const [key, val] of Object.entries(ex)) {
        if (key === 'id' || key === 'teacherIds' || key === 'removedTeacherIds') continue;
        if (!(key in merged)) merged[key] = val;
        else if (key === '_v') merged[key] = ex[key];
      }
    }
    if (typeof ex._v === 'number') merged._v = ex._v;
    map.set(k, merged);
  }
  return Array.from(map.values());
}

// حارس الفصول المكررة (يعمل على النتيجة النهائية قبل الحفظ): يحوّل أي صف مكرر إلى شاهد حذف
function dedupeClasses(data){
  const classes = data && data.classes;
  if (!Array.isArray(classes)) return;
  const gradeList = Array.isArray(data.grades) ? data.grades.filter(g => g && g.id) : [];
  const gradeIds = new Set(gradeList.map(g => g.id));
  // A stage may be stored under a different id than stages[].id (older rows, imported
  // snapshots), and older class rows carry the stage in grade/stage/stageId/section
  // instead of gradeId. Resolve the stage by id first, then by those legacy fields,
  // so a class is not buried just because its stage id differs while the stage itself
  // is plainly present under another id.
  const tok = v => String(v == null ? '' : v).replace(/[\u064B-\u0652\u0670\u0640]/g, '').replace(/\s+/g, ' ').trim();
  const gradeTokens = new Set();
  for (const g of gradeList) { gradeTokens.add(tok(g.id)); const n = tok(g.name); if (n) gradeTokens.add(n); }
  const resolves = c => {
    if (c.gradeId && gradeIds.has(c.gradeId)) return true;
    for (const k of ['grade', 'stage', 'stageId', 'section']) {
      const t = tok(c[k]);
      if (t && gradeTokens.has(t)) return true;
    }
    return false;
  };
  const keyOf = c => ((c.gradeId || '') + '|' + (c.name || '') + '|' + (c.campus || ''));
  const seen = new Set();
  for (const c of classes) {
    if (!c || typeof c !== 'object' || c.deleted) continue;
    if (!resolves(c)) { c.deleted = true; continue; }
    const k = keyOf(c);
    if (seen.has(k)) { c.deleted = true; continue; }
    seen.add(k);
  }
}

function mergeTimetable(prev, inb) {
  const out = {};
  const keys = new Set([...Object.keys(prev || {}), ...Object.keys(inb || {})]);
  for (const tid of keys) {
    const a = prev && prev[tid];
    const b = inb && inb[tid];
    if (!a && !b) continue;
    // كائن فارغ {} قد يصل من جهاز قديم/ذرة جديدة — لا يمحو أبداً جدولاً محفوظاً
    if (!a || !Object.keys(a).length) { out[tid] = b || a; continue; }
    if (!b || !Object.keys(b).length) { out[tid] = a; continue; }
    const days = new Set([...Object.keys(a), ...Object.keys(b)]);
    const mergedDays = {};
    for (const day of days) {
      const da = a[day], db = b[day];
      if (!da || !db) { mergedDays[day] = da || db; continue; }
      // يوم فارغ في أي جهة لا يمسح حصص اليوم المحفوظة
      if (!Object.keys(da).length) { mergedDays[day] = db; continue; }
      if (!Object.keys(db).length) { mergedDays[day] = da; continue; }
      const periods = new Set([...Object.keys(da), ...Object.keys(db)]);
      const mergedPeriods = {};
      for (const pp of periods){
        const prevCell = da[pp];
        const inCell = db[pp];
        if (inCell === undefined){ mergedPeriods[pp] = prevCell; continue; }
        // شاهد قبر الحذف {_del} لاصق: الخلية المحذوفة لا تعود حتى من جهاز أقدم،
        // ولا تُعطى إلا برقم إصدار أعلى (إعادة إضافة مقصودة من الجهاز الذي رأى الحذف).
        if (inCell && inCell._del){ mergedPeriods[pp] = inCell; continue; }
        if (prevCell && prevCell._del){
          const pv = (typeof prevCell._v === 'number') ? prevCell._v : 0;
          const iv = (typeof inCell._v === 'number') ? inCell._v : 0;
          mergedPeriods[pp] = (iv > pv) ? inCell : prevCell;
          continue;
        }
        mergedPeriods[pp] = inCell;
      }
      mergedDays[day] = mergedPeriods;
    }
    out[tid] = mergedDays;
  }
  return out;
}

// ===== دمج قسم الطلاب الخاص بالمعلم: يسمح للمعلم بتحديث حصرياً حقول التأخر
// (lateMinutes/lateType) على طلابه عند تسجيل الحضور، دون أن يُرفض حفظه كاملاً
// (كان `saveAttendance` يعدّل students فترفض الواجهة/الخادم الحفظ ب403)،
// ودون أن يمسح أي حقول أخرى يملكها المدير/المرشد لبقية الطلاب. =====
function mergeStudentsLateOnly(prevStudents, inStudents, opts) {
  if (!Array.isArray(prevStudents)) prevStudents = [];
  if (!Array.isArray(inStudents)) inStudents = [];
  // opts.guardianPhone: يمنح الحسابات المُصرَّح لها (تهاني) كتابة رقم ولي الأمر أيضاً،
  // بنفس حماية الختم الزمني — دون المساس ببقية حقول الطالبة.
  const withPhone = !!(opts && opts.guardianPhone);
  const map = new Map((prevStudents || []).map(s => [s && s.id, s]));
  for (const s of inStudents) {
    if (!s || !s.id) continue;
    const p = map.get(s.id);
    if (!p) { map.set(s.id, s); continue; } // طالبة جديدة: نُبقيها ونضيفها (بدل إسقاط إضافة المدير حديثاً) // لا ينشئ المعلم طلاباً
    // دمج حقول التأخر فقط
    if (s.lateMinutes && typeof s.lateMinutes === 'object') p.lateMinutes = s.lateMinutes;
    if (s.lateType && typeof s.lateType === 'object') p.lateType = s.lateType;
    if (withPhone && s.guardianPhone !== undefined) {
      const tS = Number(p.guardianPhoneAt) || 0;
      const tI = Number(s.guardianPhoneAt) || 0;
      // نسخة بلا ختم أو أحدث تكتب الرقم؛ ونسخة أقدم بختمٍ أقدم لا تمحو رقماً أحدث.
      if (!tS || tI >= tS) {
        p.guardianPhone = s.guardianPhone;
        if (p.whatsapp !== undefined) delete p.whatsapp;
        if (tI) p.guardianPhoneAt = tI;
      }
    } else if (withPhone && s.guardianName !== undefined && s.guardianName && !p.guardianName) {
      p.guardianName = s.guardianName;
    }
    map.set(s.id, p);
  }
  return Array.from(map.values());
}

// ===== حقول حضور المعلمات/الإداريين داخل سجلّ المستخدم =====
// غياب/تأخر المعلم والإداري ليسا قسماً مستقلاً، بل حقول على كائن المستخدم
// (absences/markedLate/lateMinutes/lateType). يسمح هذا الدمج لأدوار مدرسية
// (وكيلة الشؤون المدرسية) بتسجيل حضور المعلمات/الإداريين فقط، دون أن تمسّ
// أي حقل حساس آخر في الحساب (الدور، كلمة المرور، الإلغاء، الاسم...).
const USER_ATTENDANCE_FIELDS = ['absences', 'markedLate', 'lateMinutes', 'lateType'];
function attTsOf(u) {
  const v = u && u._attTs;
  return (typeof v === 'number' && isFinite(v)) ? v : null;
}
function mergeUsersAttendanceOnly(prevUsers, inUsers) {
  if (!Array.isArray(prevUsers)) prevUsers = [];
  if (!Array.isArray(inUsers)) inUsers = [];
  // نبدأ من نسخة الخادم كما هي: أي حقل لا يُرسل هنا يبقى كما هو على الخادم.
  const map = new Map(prevUsers.map(u => [u && u.id, Object.assign({}, u)]));
  for (const u of inUsers) {
    if (!u || !u.id) continue;
    const p = map.get(u.id);
    // حساب غير موجود على الخادم: يُتجاهل تماماً (لا إضافة ولا حذف حسابات).
    if (!p) continue;
    const inTs = attTsOf(u), prevTs = attTsOf(p);
    if (prevTs !== null && (inTs === null || inTs < prevTs)) continue;
    for (const f of USER_ATTENDANCE_FIELDS) {
      const v = u[f];
      if (Array.isArray(v)) p[f] = v.filter(x => typeof x === 'string');
      else if (v && typeof v === 'object') p[f] = Object.assign({}, v);
      else delete p[f];
    }
    if (inTs !== null) p._attTs = inTs;
  }
  return Array.from(map.values());
}
function mergeUsersAttendanceNewer(prevUsers, inUsers) {
  if (!Array.isArray(prevUsers)) return Array.isArray(inUsers) ? inUsers : [];
  if (!Array.isArray(inUsers)) return prevUsers;
  const map = new Map(prevUsers.map(u => [u && u.id, u]));
  const out = inUsers.map(u => {
    if (!u || !u.id) return u;
    const p = map.get(u.id);
    if (!p) return u;
    const inTs = attTsOf(u), prevTs = attTsOf(p);
    if (prevTs === null || (inTs !== null && inTs >= prevTs)) return u;
    const w = Object.assign({}, u);
    w.absences = Array.isArray(p.absences) ? p.absences.slice() : [];
    w.markedLate = Array.isArray(p.markedLate) ? p.markedLate.slice() : [];
    w.lateMinutes = Object.assign({}, p.lateMinutes || {});
    w.lateType = Object.assign({}, p.lateType || {});
    w._attTs = prevTs;
    return w;
  });
  return out;
}

// نظام GIRLS فقط: لا يوجد «قسم آخر» — أُزيل حارس التلوث المتقاطع بين القسمين
// (كان يمنع 409 خلط accounts البنين بالبنات، ولم يعد له معنى بقسم واحد).

// ===== مطابقة جدول المستخدمين (المصادقة) مع نسخة بيانات القسم بعد كتابة قسم users =====
async function reconcileUserTable(school, prevUsers, nextUsers) {
  // تصحيح الفعّل الإجباري قبل أي مقارنة: أي نسخة (من أي جهاز) تحاول تعطيل حساب
  // مُفعّل إجبارياً تُصحَّح فوراً — يحمي الحسابَ دون التأثير في بقية الحسابات.
  if (nextUsers) {
    let forcedChanged = false;
    for (const n of nextUsers) {
      if (n && FORCE_ACTIVE.has(n.id) && n.active === false) { n.active = true; forcedChanged = true; }
    }
    if (forcedChanged && school) {
      // تعديل على الصف المقفول (نفس سبب تحديث المستخدمين أعلاه) — لا لقطة كاملة قديمة.
      await db.mutateSchoolData(school, (d) => {
        if (!d || !Array.isArray(d.users)) return { changed: false, value: false };
        let hit = false;
        for (const u of d.users) {
          if (u && FORCE_ACTIVE.has(u.id) && u.active === false) { u.active = true; hit = true; }
        }
        return { changed: hit, value: hit };
      });
    }
  }
  const nextMap = new Map((nextUsers || []).map(u => [u.id, u]));
  const prevMap = new Map((prevUsers || []).map(u => [u.id, u]));
  for (const p of (prevUsers || [])) {
    const n = nextMap.get(p.id);
    if (!n) {
      // أُزيل من بيانات هذا القسم = محذوف (نظام قسم واحد، لا يوجد نقل إلى قسم آخر)
      await db.deactivateUser(p.id);
      continue;
    }
    const tbl = await db.userById(p.id);
    if (!tbl) continue;
    if ((tbl.active ? true : false) !== (n.active !== false)) await db.setUserActive(p.id, n.active !== false);
    if (n.email && tbl.email !== n.email) await db.updateUserIdentity(p.id, { email: n.email });
    if (n.name && tbl.name !== n.name) await db.updateUserIdentity(p.id, { name: n.name });
    if (n.username && tbl.username !== n.username) await db.updateUserIdentity(p.id, { username: n.username });
  }
  // مستخدم جديد في بيانات هذا القسم (مثلاً منقول إليه): إعادة تفعيل حسابه وتصحيح قسمه
  for (const n of (nextUsers || [])) {
    if (prevMap.has(n.id)) continue;
    const tbl = await db.userById(n.id);
    if (!tbl) continue;
    await db.setUserSchool(n.id, school);
    await db.setUserActive(n.id, n.active !== false);
    if (n.email && tbl.email !== n.email) await db.updateUserIdentity(n.id, { email: n.email });
  }
}

app.get('/api/db/:school', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    const rec = await db.getSchoolData(school);
    if (!rec.data) return res.json({ ts: 0, data: null });
    // تصحيح أسماء العائلة المثبّتة عند القراءة أيضاً: تظهر صحيحة فوراً في الواجهة
    // حتى قبل أي حفظ جديد من أي جهاز.
    try { fixUsersNames(rec.data.users); } catch (_) {}
    try { applyBlockedUsers(rec.data); } catch (_) {}
    // احقن إحصاءات الدخول الموثوقة من جدول الحسابات (مصدر الحقيقة) في نسخة القسم،
    // حتى لو اختلفت معرّفات/إحصاءات local storage لدى المتصفحات. المطابقة بالمعرّف ثم باسم المستخدم.
    if (Array.isArray(rec.data.users) && rec.data.users.length) {
      const stats = await db.usersForLoginStats(school);
      const byId = new Map();
      const byLower = new Map();
      const byEmail = new Map();
      for (const t of stats) {
        byId.set(t.id, t);
        if (t.username) byLower.set(String(t.username).toLowerCase(), t);
        if (t.email) byEmail.set(String(t.email).toLowerCase(), t);
      }
      const overlay = (u, t) => {
        const d = t.data || {};
        // حالة الحساب و«أول دخول» من جدول الحسابات (مصدر الحقيقة) حتى لو بقي متصفح قديم
        // يدفع علامة قديمة، فعند أي سحب تظهر الحالة الصحيحة لجهاز المدير.
        u.firstLogin = !!t.first_login;
        u.active = t.active !== false;
        // حقن إحصاءات الدخول الفعلية فقط (دخول حقيقي مسجّل)، لا نلمس المعرّف
        if (!d) return;
        const hasLogin = !!d.lastLogin || (d.loginCount || 0) > 0 || (Array.isArray(d.loginHistory) && d.loginHistory.length > 0);
        if (!hasLogin) return;
        if (d.lastLogin) u.lastLogin = d.lastLogin;
        if (d.loginCount) u.loginCount = d.loginCount;
        if (Array.isArray(d.loginHistory)) u.loginHistory = d.loginHistory;
      };
      const seen = new Set();
      rec.data.users = rec.data.users.map(u => {
        const t = byId.get(u.id) || (u.username ? byLower.get(String(u.username).toLowerCase()) : null)
          || (u.email ? byEmail.get(String(u.email).toLowerCase()) : null);
        if (t) { seen.add(t.id); overlay(u, t); }
        return u;
      });
      // إذا وُجدت طالبة مسجّلة في rec.data.students ولها حساب فعلي في جدول users غير ظاهر في rec.data.users،
      // نُلحق إسقاطاً للقراءة فقط بحالة تفعيلها وسجل دخولها دون تعديل قاعدة البيانات.
      if (Array.isArray(rec.data.students) && rec.data.students.length) {
        const activeStudents = rec.data.students.filter(s => s && s.active !== false && !s.deleted);
        const studentIdSet = new Set(activeStudents.map(s => String(s.id)));
        const studentUnameSet = new Set(activeStudents.map(s => String(s.username || '').trim().toLowerCase()).filter(Boolean));
        for (const t of stats) {
          const uname = String(t.username || '').trim().toLowerCase();
          if (seen.has(t.id) || t.role !== 'STUDENT' || (!studentIdSet.has(String(t.id)) && (!uname || !studentUnameSet.has(uname)))) continue;
          const d = t.data || {};
          const proj = { id: t.id, username: t.username, name: t.name, role: 'STUDENT', active: t.active !== false, firstLogin: !!t.first_login };
          if (d.lastLogin) proj.lastLogin = d.lastLogin;
          if (d.loginCount) proj.loginCount = d.loginCount;
          if (Array.isArray(d.loginHistory)) proj.loginHistory = d.loginHistory;
          rec.data.users.push(proj);
        }
      }
    }
    // ===== خصوصية الملاحظات: تُصفّى سطرياً هنا، فلا تُرجَع أصلاً للغير المخوّل =====
    // قبل: كانت data.notes تُرسل كاملةً لكل من له صلاحية المدرسة، فترى كل معلمة
    // نصّ ملاحظات زميلاتها. الآن: الإدارة (ADMIN/AGENT) ترى الكل، وكل دور آخر
    // يرى ملاحظاته فقط (createdBy = sessions.user_id). ملاحظة بلا createdBy صالح
    // تبقى «غير مملوكة» حصراً عند الإدارة — لا حذف ولا إسناد بالاسم.
    const viewer = { role: req.session.role, user_id: req.session.user_id };
    // ===== أرصدة النقاط أولاً: من المخزون الكامل قبل أي تصفية =====
    // الترتيب مقصود: نقاط الطالبة تُحسب في الواجهة من pointItems() على النسخة
    // الكاملة. فلو فلترنا أولاً لأصبح المجموع ناقصاً بقدر ما كتبته الزميلات، وهو
    // عكس المطلوب تماماً. لذلك نحسب ثم نُصفّي.
    let pointsTotals = null;
    try {
      const stCut = await db.getSchoolSettings(school);
      const cutDate = (stCut.pointsStartFrom || '2026-09-07').slice(0, 10);
      pointsTotals = notePrivacy.computePointsTotals(rec.data, cutDate);
    } catch (e) {
      console.warn('[note-privacy] تعذّر حساب أرصدة النقاط:', e.message);
    }
    if (Array.isArray(rec.data.notes)) {
      const before = rec.data.notes.length;
      rec.data.notes = notePrivacy.filterNotesForViewer(rec.data.notes, viewer);
      if (rec.data.notes.length !== before) {
        console.log('[note-privacy] رُشّحت الملاحظات لـ', school, '| دور:', viewer.role,
          '| من', before, 'إلى', rec.data.notes.length);
      }
    }
    // ===== خصوصية التحويلات: من أرسل التحويل + طبقة الإشراف ترى، وغيرها لا =====
    // التحويلات كانت تُرسَل كاملة لكل جهاز: كل معلمة تسحب تحويلات زميلاتها
    // (أسماء طلاب وأسباب تحويل). القاعدة على الاستجابة لا على الواجهة — وإلا
    // بقيت البيانات في تخزين المتصفح قابلة للاستخراج.
    if (Array.isArray(rec.data.transfers)) {
      const tBefore = rec.data.transfers.length;
      rec.data.transfers = transferPrivacy.filterTransfersForViewer(rec.data.transfers, viewer);
      if (rec.data.transfers.length !== tBefore) {
        console.log('[transfer-privacy] رُشّحت التحويلات لـ', school, '| دور:', viewer.role,
          '| من', tBefore, 'إلى', rec.data.transfers.length);
      }
    }
    // الحقل يُرسَل كمصدر موحّد لأرقام النقاط؛ إن فشل الحساب نُرسل null فيقرأ
    // فيعود العميل للحساب المحلي بدل عرض أرقام ناقصة.
    rec.data.pointsTotals = pointsTotals;
    // أسافين الحذف (deleted) تُرسل للعملاء كشواهد حذف: هكذا يعرف كل جهازٍ التكليفات
    // المحذوفة فيحذفها محلياً (لا تُصفّى هنا — التصفية للعرض تتم في loadDB داخل العميل).
    // إرسالها يضمن انتشار الحذف عبر كل الأجهزة مهما احتفظ بعضها بنسخة قديمة.
    res.json({ ts: rec.ts, data: ensureDataSections(rec.data) });
  })().catch(fail(res));
});

// ===== سلامة الأقسام: كل قسم في التطبيق مصفوفة، ولا تُسلَّم نسخة ناقصة =====
// النسخة القديمة الناقصة مفتاحاً كانت تُسلَّم للعميل كما هي، فيرمي بناء الصفحة
// استثناءً وتظهر شاشة بيضاء. الناقص يُؤخذ من نسخة الخادم السابقة إن وُجدت،
// وإلا فقائمة فارغة — لا حذف ولا محو: ما لا وجود له عندنا لا وجود له عند غيرنا.
const DATA_SECTION_KEYS = ['users','grades','classes','students','attendance','notes','transfers','maintenance','adminMsgs','announcements','suggestions','assignments','activities'];
function ensureDataSections(data, prev){
  if(!data || typeof data !== 'object' || Array.isArray(data)) return data;
  for(const k of DATA_SECTION_KEYS){
    if(Array.isArray(data[k])) continue;
    data[k] = (prev && Array.isArray(prev[k])) ? JSON.parse(JSON.stringify(prev[k])) : [];
  }
  return data;
}

// ===== تطبيع المعلمات المكررة (مركزي، يُستدعى عند كل حفظ/تنظيف) =====
// مشكلة تكرار معلمة واحدة بمعرّفين (نسخة قديمة + جديدة). لكل اسم مستخدم نُبقي المعرّف
// الموجود في جدول users (المصدر الموثوق للمصادقة) ونحوّل الباقي لـ«تومبستون» deleted:true
// لاصق بالمعرّف اليتيم الأصلي (يمنع أي جهاز قديم يعيد إحياءه)، ونعيد توجيه كل مرجعات اليتيم
// (تيميتابل/فصول/حضور/ملاحظات...) نحو الحقيقي كي لا تضيع جداول الواصلة.
async function normalizeTeacherDuplicates(school, data) {
  // السبيل الآمن: لا نحذف حسابات حية من القسم ولا نعيد توجيه ملكية التسجيلات
  // (ملاحظات/تحويلات/تكليفات) ولا نتحفظ في الأسماء المشتركة إطلاقاً.
  // النسخة القديمة كانت عند تعارض اسمين (نفس username لرقمَين مختلفَين) تتخذ
  // واحداً «أساسياً» وتحذف الآخر وتستبدل مرجعات المؤلَّفـة كلّها عبر استبدال نصي
  // على JSON كامل القاعدة — فتنقل ملكية تسجيلات معلمات حقيقيات إلى معرّف آخر،
  // وهي التي «تختفي» سفلهن بعد الحفظ. الحذف/الضبط الحقيقي للتكرارات يبقى يدوياً
  // (diag/teacher-dup) بقرار إداري، لا تلقائياً في كل حفظ لأي جهة.
  if (!data || !Array.isArray(data.users)) return { remapped: 0, dropped: 0 };
  const seen = new Set();
  const out = [];
  for (const u of data.users) {
    if (u && u.id != null && String(u.id) !== '') {
      const k = String(u.id);
      if (seen.has(k)) continue;
      seen.add(k);
    }
    out.push(u);
  }
  const dropped = data.users.length - out.length;
  data.users = out;
  return { remapped: 0, dropped };
}

app.put('/api/db/:school', requireAuth, (req, res) => {
  (async () => {
    // تدقيق الرفض: كل ردٍّ غير ناجح على هذا المسار يُسجَّل بسببه ومَن صاحبه،
    // فيُعرف من لوحة الإدارة أيّ جهازٍ رُفض حفظه ولماذا (تشخيص «اختفاء الحفظ»).
    const __origJson = res.json.bind(res);
    res.json = (body) => {
      try {
        if (!(body && body.ok === true)) {
          db.auditSync({
            school: String(req.params.school || '').toUpperCase(),
            ip: req.ip, ua: req.headers['user-agent'] || '',
            user_id: req.session && req.session.user_id, role: req.session && req.session.role,
            reason: 'reject:' + String((body && (body.error || body.reason)) || 'unknown'),
            payload: req.body ? Buffer.byteLength(JSON.stringify(req.body)) : 0,
          }).catch(() => {});
        }
      } catch (_) {}
      return __origJson(body);
    };
    if (rateLimit('dbwrite', 180, 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    if (req.session.first_login) return res.status(403).json({ error: 'change_password_first' });

    const reqOpId = (req.body && typeof req.body.opId === 'string') ? req.body.opId.trim() : '';
    if (reqOpId && await db.hasOfflineSyncOp(reqOpId)) {
      const cur = await db.getSchoolData(school);
      return res.json({ ok: true, deduplicated: true, ts: (cur && cur.ts) || Date.now() });
    }

    let data = req.body && req.body.data;
    if (!data || typeof data !== 'object' || Array.isArray(data))
      return res.status(400).json({ error: 'invalid_payload' });
    for (const k of ['users','grades','classes','students','attendance','notes','transfers','maintenance']) {
      if (!Array.isArray(data[k])) return res.status(400).json({ error: 'invalid_section:' + k });
    }
    // أقسام الرسائل/الإعلان/الاقتراحات: أجهزة أقدم لا ترسلها بعد — تُعامَل كفارغة دون رفض الحفظ.
    for (const k of ['adminMsgs','announcements','suggestions']) {
      if (data[k] === undefined) data[k] = [];
      else if (!Array.isArray(data[k])) return res.status(400).json({ error: 'invalid_section:' + k });
    }
    // pointsTotals حقل مشتقّ: الخادم يحسبه ويعرضه، ولا يُكتب من أي جهاز. نُسقطه
    // من الوارد عند الاستقبال لا عند الدمج فقط، لأن مسار الاستبدال الكامل
    // (المدير/الوكيل، نسخة غير قديمة) لا يمرّ بـ applyMerged أصلاً.
    delete data.pointsTotals;
    const ts = Number(req.body.ts) || Date.now();
    // ===== تطبيع المعلمات المكررة عند الحفظ: أي جهاز كان (حتى نسخة قديمة) تمر قائمة
    // users بترتيب يحذف المعرّف اليتيم لصالح المعرّف الحقيقي + إعادة توجيه مرجعاته.
    // ننفذ على النسخة الواصلة قبل كل الحمايات حتى يرى المُدمج قائمة نقية.
    try {
      await normalizeTeacherDuplicates(school, data);
    } catch (e) { console.warn('[normalizeTeacherDuplicates]', e.message); }
    const prev = await db.getSchoolData(school);
    const prevUsers = (prev.data && Array.isArray(prev.data.users)) ? prev.data.users : [];
    // ===== حارس ضد المسح الفارغ (wipe-guard) =====
    // متصفح/جهاز جديد يفتح التطبيق أول مرة يكون تخزينه المحلي فارغاً، ومع خوارزميات
    // الوقت القديمة يُرى «أحدث» فيدفع القسم فارغاً فيمسح قسمَ المدرسة كله (users=students=classes=0).
    // نرفض كتابةً تفرّغ قسماً كان ممتلئاً — لا يجوز رمياً أن يختفي القسم كاملاً بهذه الطريقة.
    const nowUsers = Array.isArray(data.users) ? data.users : [];
    const nowStudents = Array.isArray(data.students) ? data.students : [];
    const nowClasses = Array.isArray(data.classes) ? data.classes : [];
    const wasFull = prevUsers.length > 0
      || ((prev.data) && Array.isArray(prev.data.students) && prev.data.students.length > 0);
    const nowEmptyAll = nowUsers.length === 0 && nowStudents.length === 0 && nowClasses.length === 0;
    if (prevUsers.length > 0 && nowUsers.length === 0) {
      console.warn('[wipe-guard] رفض تفريغ قسم users لـ', school, 'من', req.session && req.session.role || '?', 'ts=', ts);
      return res.status(409).json({ error: 'wipe_blocked', reason: 'users' });
    }
    if (wasFull && nowEmptyAll) {
      console.warn('[wipe-guard] رفض تفريغ قسم كامل لـ', school, 'من', req.session && req.session.role || '?', 'ts=', ts);
      return res.status(409).json({ error: 'wipe_blocked', reason: 'full_section' });
    }
    // "قديمة": وصول نسخة بزمن أقل مما لدى الخادم (حفظ معلم آخر/فرق ساعة الأجهزة).
    // بدلاً من رفضها فتضيع تعديلات من يحفظ، ندمجها لاحقاً (مزج حسب المفتاح) مع بقاء نسخة الخادم سليمة.
    //
    // قاعدة حرجة: الدمج (mergeSection/mergeClasses) اتحادٌ بشواهد حذف فقط —
    // لا حذف صلب. لذلك لا يجوز إطلاقاً اعتبار نسخة متأخرة «طازجة»، وإلا محت
    // دفعاتِ الطلاب كاملةً باستبدالٍ كامل، والعكس يُعيد محذوفاً بلا سبب.
    //
    // نافذة الـ5 دقائق السابقة كانت تسمح لجهاز متأخر **ثانية واحدة فقط** بأن
    // يستبدل 162 فوق 172 — وهي الحادثة الموثّقة. القاعدة الآن:
    //   • عميل جديد يُرسل baseTs = النسخة التي اشتُقّ منها فعلاً بعد GET ثم الدمج:
    //       إن كانت الأحدث  ⇒ استبدال كامل يُحترم (فيستطيع المدير الحذف كالمعتاد).
    //       إن كانت أقدم    ⇒ دمجٌ محافظ (لا يُمحى أحد).
    //   • عميل قديم لا يُرسل baseTs ⇒ نافذة الـ5 دقيقة كما هي (سلوك مطابق للنشر الحالي).
    const declaredBase = Number(req.body && req.body.baseTs) || 0;
    const storedTsNow = (prev && Number(prev.ts)) || 0;
    const behindBy = storedTsNow - ts;
    const stale = !!(prev && prev.data && storedTsNow && (
      declaredBase > 0 ? declaredBase < storedTsNow : behindBy > 5 * 60 * 1000
    ) || (storedTsNow && declaredBase > 0 && declaredBase > storedTsNow));
    // أساس مُدّعى أحدث مما لدى الخادم لا يكون «طازجاً»: يحدث بعد استرجاع نسخة
    // احتياطية (يتراجع ts المخزَّن) أو بتعديل أساس يدوي. الاستبدال الكامل حينها
    // يمحو الاسترجاع ويُعيد البيانات القديمة — فالدمج المحافظ هو الصحيح.
    // (الشرط أعلاه مُبقي كما هو حرفياً ليبقى توافق الاختبارات القديمة.)

    // ===== تحقق الصلاحيات لكل قسم تغيّر =====
    // المدير/الوكيل: يمكنه تعديل قسم المستخدمين، والبقية يحفظون أقسامهم (حضور/غياب...) فقط.
    const canEditUsers = (req.session.role === 'ADMIN' || req.session.role === 'AGENT');
    // وكيل الشؤون المدرسية: يُسجّل حضور المعلمات/الإداريين (حقول الغياب/التأخر) فقط.
    const canEditUserAttendance = (req.session.role === 'SCHOOL_AGENT');
    // ===== بلاغ صريح للأقسام المرفوضة (لا صلاحية لهذا الدور) =====
    // كان الخادم يُسقِط صامتاً أي قسم خارج صلاحيات الدور، فيظن المستخدم أن حفظه
    // وصل بينما بقي محلياً وحده. نجمع الأقسام المرفوضة ونعيدها للعميل عبر ترويسة
    // X-Nibras-Dropped فيُنبّه الواجهة بدل الإخفاء الصامت. (جسم ردّ النجاح
    // يبقى كما هو تماماً للتوافق مع العملاء القديمة.)
    const droppedSections = [];
    if (!canEditUsers) {
      if (canEditUserAttendance) {
        // يُقبل تغيّر حقول الحضور على سجلات المستخدمين، ويبقى سائر الحقول نسخة الخادم.
        data.users = mergeUsersAttendanceOnly(prevUsers, data.users);
      } else {
        // لا يحق لهذا الدور تعديل الحسابات: نتجاهل أي تغيير أرسله على قسم users
        // ونُبقي نسخة الخادم الموثوقة سليمة، دون فقدان بقية الأقسام المشروعة (مثل الحضور).
        if (!jsonEqual(prevUsers, data.users)) droppedSections.push('users');
        data.users = JSON.parse(JSON.stringify(prevUsers));
      }
    }
    for (const key of SECTION_KEYS) {
      const a = prev.data ? prev.data[key] : undefined;
      const b = data[key];
      if (jsonEqual(a, b)) continue;
      if (key === 'users' && !usersSectionAllowedFor(req.session.role, req.session.user_id, a, b))
        // لا يُرفض الحفظ كاملاً؛ يُدمج لاحقاً وقسم المستخدمين يبقى نسخة الخادم لغير المدير
        continue;
    }

    // ===== بناء النسخة المدمجة =====
    // قاعدة شاملة: لا يوجد "استبدال كامل" لأي جهة غير المدير/الوكيل، حتى لو وصلت نسختها
    // طازجة الزمن، بل تُدمج تعديلاتها حسب الصلاحيات داخل نسخة الخادم الحالية (مزج حسب المفتاح).
    // هكذا لا يمسح معلم (جدول/حضور/ملاحظات/تكليفات...) بيانات زملائه ولا يمسح أحد القسم ككل،
    // وخلايا الجدول المضافة تبقى محفوظة بعد التحديث/إعادة الدخول.
    const applyMerged = (base, src, role, canEditU, attOnlyU) => {
      const merged = JSON.parse(JSON.stringify(base));
      delete merged._ts;
      const allKeys = new Set([...SECTION_KEYS, ...Object.keys(src || {})]);
      // ===== حقول مشتقّة من الخادم: لا تُكتب من العميل ولا تُدمج =====
      // pointsTotals ناتج حسابي (computePointsTotals) يعيد حسابه الخادم في كل GET.
      // لو ادمجناه لأمكن لعميل أن يكتب أرقام نقاط في نسخته المخزّنة، ولأن handler
      // PUT يمرّ بـ replace كامل (canEditUsers) لكتب السجل كما هو. فنسقطه هنا،
      // والعميل لن يجد فرقاً بين ما يرسله وما يلقاه (jsonEqual) لن يتكرر الحفظ.
      const SERVER_DERIVED_KEYS = new Set(['_ts', 'pointsTotals']);
      for (const key of allKeys) {
        if (SERVER_DERIVED_KEYS.has(key)) continue;
        const a = base[key];
        const b = src[key];
        if (jsonEqual(a, b)) continue;
        if (key === 'users') {
          if (canEditU) merged[key] = mergeUsersAttendanceNewer(prevUsers, mergeSection(a, b));
          else if (attOnlyU) merged[key] = mergeUsersAttendanceOnly(prevUsers, b);
          else merged[key] = JSON.parse(JSON.stringify(prevUsers));
          continue;
        }
        // قسم الحضور يُدمج بمنطق خاص (last-write-wins حسب studentId|date) لكافة الأدوار
        // حتى يبقى الغياب المسجَّل قائماً ولا يختفي بأي نسخة قديمة من أي دور.
        if (key === 'attendance') { merged[key] = mergeAttendance(a, b, req.session); continue; }
        if (key === 'activities') { merged[key] = mergeActivities(a, b); continue; }
        if (key === 'adminMsgs') { merged[key] = mergeAdminMsgs(a, b); continue; }
        if (key === 'escapeAlerts') { merged[key] = mergeEscapeAlerts(a, b); continue; }
        // نجمة الأسبوع: last-write-wins (النسخة الأحدث حسب setAt) — لا تُدمج كجدول
        if (key === 'starOfWeek') {
          const canManageStar = (role === 'ADMIN' || role === 'AGENT' || role === 'COUNSELOR');
          if (b === null && canManageStar) {
            merged[key] = null;
            continue;
          }
          const pa = a && typeof a === 'object' ? a : null;
          const pb = b && typeof b === 'object' ? b : null;
          if (pa && pb) {
            merged[key] = ( (pb.setAt||0) >= (pa.setAt||0) ) ? JSON.parse(JSON.stringify(pb)) : JSON.parse(JSON.stringify(pa));
          } else if (pb) {
            merged[key] = JSON.parse(JSON.stringify(pb));
          } else if (pa) {
            merged[key] = (canManageStar && b === null) ? null : JSON.parse(JSON.stringify(pa));
          } else {
            merged[key] = null;
          }
          continue;
        }
        // سجل النجمات السابقات: اتحاد حسب setAt (لا حذف)
        if (key === 'starOfWeekHistory') {
          const pa = Array.isArray(a) ? a : [];
          const pb = Array.isArray(b) ? b : [];
          const seen = new Set();
          const out = [];
          for (const h of [...pa, ...pb]) {
            const k = h && h.setAt ? h.setAt : JSON.stringify(h);
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(JSON.parse(JSON.stringify(h)));
          }
          merged[key] = out;
          continue;
        }
        if (key === 'classes') { merged[key] = mergeClasses(a, b); continue; }
        // التحويلات: شاهد الحذف لاصق والحل لا يُمحى (mergeTransfers)،
        // بخلاف mergeSection العام الذي يترك الواصل يكفي فتفقد الحلول.
        if (key === 'transfers') { merged[key] = mergeTransfers(a, b); continue; }
        // الطلاب: دمج عام مع حماية رقم ولي الأمر بختم زمني — فأي دور يحق له كتابة
        // القسم لا يمحو رقماً أحدث سجّله جهازٌ آخر، سواء أكان الإدارة أو الإرشاد.
        if (key === 'students' &&
            (canEditU || (SECTION_RULES[key] || []).includes(role))) {
          merged[key] = mergeStudentGuardian(Array.isArray(a) ? a : [], mergeSection(a, b));
          continue;
        }
        if (canEditU) { merged[key] = mergeSection(a, b); continue; }
        // غير المدير: يكتب الأقسام المصرَّح بها فقط، والباقي يبقى نسخة الخادم سليمة
        if (SECTION_RULES[key] && SECTION_RULES[key].includes(role)) merged[key] = mergeSection(a, b);
        // مفاتيح غير معروفة (مثل escapeAlerts): تُدمج عاماً كي لا تُفقد إضافات/تعديلات أي جهة
        else if (!SECTION_RULES[key]) merged[key] = mergeSection(a, b);
        // قسم مرفوض فعلاً (لا صلاحية): يُسجَّل ليُبلَّغ العميل بدل الإسقاط الصامت.
        // استثناء الطلاب هنا لأنهم يُعالَجون لاحقاً بحقول التأخر فقط (mergeStudentsLateOnly).
        else if (key !== 'students') droppedSections.push(key);
      }
      return merged;
    };
    const role = req.session.role;
    // نحتفظ بنسخة الواصل الأصلية لقسم الطلاب (قبل الدمج) لنطبق منها حقول التأخر
    // على بيانات الخادم للمعلم: `saveAttendance` يعدّل students (lateMinutes/lateType)
    // عند تسجيل الحضور، وقديماً كان هذا يرفض الحفظ كاملاً 403 فتضيع التعديلات.
    const incomingStudents = (data && Array.isArray(data.students)) ? data.students : null;
    if (canEditUsers) {
      // المدير/الوكيل: يُبقي الاستبدال الكامل الطازج للأقسام الهيكلية (الفصول/الطلاب/المستخدمون...)
      // ليدير الإضافة والحذف، لكن قسمي الحضور والجدول لا يُستبدلان أبداً ببيانات جهازٍ أقدم:
      // يُدمجان دائماً حتى لا يمسح جهاز إداري حصة/غياباً سجّله المعلمون حديثاً.
      if (prev.data && prev.data.hasOwnProperty) {
        if (stale) {
          data = applyMerged(prev.data, data, role, true, false);
        } else {
          const cf = JSON.parse(JSON.stringify(data));
          // التكليفات/النشاطات (وشواهد الحذف فيها) تُدمج دائماً حتى للمدير/الوكيل:
          // استبدالها كلياً بنسخة جهازٍ قديم يمسح شاهد الحذف فيعود التكليف المحذوف.
          if (!jsonEqual(prev.data.assignments, cf.assignments)) cf.assignments = mergeSection(prev.data.assignments, cf.assignments);
          if (!jsonEqual(prev.data.activities, cf.activities)) cf.activities = mergeActivities(prev.data.activities, cf.activities);
          if (!jsonEqual(prev.data.classes, cf.classes)) cf.classes = mergeClasses(prev.data.classes, cf.classes);
          if (!jsonEqual(prev.data.timetable, cf.timetable)) cf.timetable = mergeTimetable(prev.data.timetable, cf.timetable);
          if (!jsonEqual(prev.data.attendance, cf.attendance)) cf.attendance = mergeAttendance(prev.data.attendance, cf.attendance, req.session);
          // الرسائل/الإعلان/الاقتراحات: تُدمج دائماً حتى مع استبدال المدير الكامل،
          // حتى لا يمسح حفظٌ إداري على جهاز قديم رسائلَ وصلت حديثاً للمعلمين من جهات أخرى.
          if (Array.isArray(prev.data.adminMsgs) && !jsonEqual(prev.data.adminMsgs, cf.adminMsgs)) cf.adminMsgs = mergeAdminMsgs(prev.data.adminMsgs, cf.adminMsgs);
          if (Array.isArray(prev.data.announcements) && !jsonEqual(prev.data.announcements, cf.announcements)) cf.announcements = mergeSection(prev.data.announcements, cf.announcements);
          if (Array.isArray(prev.data.suggestions) && !jsonEqual(prev.data.suggestions, cf.suggestions)) cf.suggestions = mergeSection(prev.data.suggestions, cf.suggestions);
          // نقاط المعلمات (notes): تُدمج دائماً حتى مع استبدال المدير الكامل، حتى لا يمسح
          // حفظٌ إداري على جهازٍ قديم ملاحظاتِ معلمات أُضيفت حديثاً من جهات أخرى.
          if (Array.isArray(prev.data.notes) && !jsonEqual(prev.data.notes, cf.notes)) cf.notes = mergeSection(prev.data.notes, cf.notes);
          // التحويلات: تُدمج دائماً كما يُدمج كل قسم آخر. كان الاستبدال الكامل للمدير
          // يمسحها بلا دمج، فدفعة من جهاز قديم (أو من متصفح نُسخت بياناته قبل الحذف)
          // تُعيد تحويلاً محذوفاً أو محلولاً: الشاهد يُ والحل يختفي — وتظهر
          // العلة للمدير بعد الخروج وإعادة الدخول لأن logout يمسح ذاكرة الجهاز.
          if (Array.isArray(prev.data.transfers) && !jsonEqual(prev.data.transfers, cf.transfers)) {
            cf.transfers = mergeTransfers(prev.data.transfers, cf.transfers);
          }
          if (Array.isArray(prev.data.users) && !jsonEqual(prev.data.users, cf.users)) cf.users = mergeUsersAttendanceNewer(prevUsers, cf.users);
          // الاستبدال الكامل يشمل قسم الطلاب: نحمي رقم ولي الأمر من الكتابة فوقه
          // بنسخة أقدم قدمها جهازٌ لم يُحدّث الرقم بعد.
          if (Array.isArray(prev.data.students) && Array.isArray(cf.students) &&
              !jsonEqual(prev.data.students, cf.students)) {
            cf.students = mergeStudentGuardian(prev.data.students, cf.students);
          }
          data = cf;
        }
      }
    } else if (prev.data && prev.data.hasOwnProperty) {
      // كل الباقين: دمج دائماً (لا خسارة لبيانات أحد). قسم الطلاب للمعلم يُدمج
      // بحقول التأخر فقط (lateMinutes/lateType) فلا يُرفض الحفظ ولا يمسح بيانات الطالب.
      data = applyMerged(prev.data, data, role, false, canEditUserAttendance);
    }
    if (!canEditUsers && (role === 'TEACHER' || role === 'ADMINISTRATIVE' || role === 'SCHOOL_AGENT') && incomingStudents) {
      // المعلم والإداري ووكيل الشؤون المدرسية: يُسمح لهم بتعديل حقول التأخر للطلاب (lateMinutes/lateType) فقط
      // (وللحسابات المُصرَّح لها بالمعرّف — تهاني — يُسمح أيضاً برقم ولي الأمر بحماية الختم.)
      data.students = mergeStudentsLateOnly(prev.data ? prev.data.students : [], incomingStudents,
        { guardianPhone: isGuardianPhoneEditor(req.session.user_id) });
      // هل أرسل الجهاز تغييراً خارج الحقول المسموحة (اسم/فصل/حالة/صف...)؟ نُبلّغ بدل الصمت.
      try {
        const STU_ALLOWED = ['lateMinutes', 'lateType', 'guardianPhone', 'guardianPhoneAt', 'guardianName', 'whatsapp'];
        const outById = new Map((Array.isArray(data.students) ? data.students : []).filter(s => s && s.id != null).map(s => [s.id, s]));
        let stuRejected = false;
        for (const s of incomingStudents) {
          if (!s || s.id == null) continue;
          const o = outById.get(s.id);
          if (!o) continue;
          for (const k of Object.keys(s)) {
            if (STU_ALLOWED.indexOf(k) !== -1) continue;
            if (!jsonEqual(s[k], o[k])) { stuRejected = true; break; }
          }
          if (stuRejected) break;
        }
        if (stuRejected && droppedSections.indexOf('students') === -1) droppedSections.push('students');
      } catch (e) { console.warn('[dropped-students]', e.message); }
    }

    // ===== فرض مالك الملاحظة من الجلسة قبل أي دمج =====
    // يُطبَّق على النسخة *الواردة* قبل الدمج، فتصبح قيمة `createdBy` القادمة من
    // العميل بلا أثر: ملاحظة جديدة تأخذ sessions.user_id، وملاحظة موجودة تأخذ
    // مالك نسخة الخادم. ولا يستطيع حتى المدير نقل ملكية ملاحظة إلى غيره.
    // الملاحظات القديمة بلا createdBy تصل كما هي (غير مملوكة): لا يُحذف شيء ولا
    // يُنسب لأحد — تبقى في المخزون كما هي، ويراها لا أحد غير الإدارة.
    try {
      const prevNotes = prev.data && Array.isArray(prev.data.notes) ? prev.data.notes : [];
      if (Array.isArray(data.notes)) {
        data.notes = notePrivacy.enforceNoteOwners(data.notes, req.session, prevNotes);
        // ===== حق الحذف: الخادم يمنع حذفَ ملاحظة غير مالكها =====
        // الواجهة تُظهر الزر للمدير ولمالكة المعلمة لنفسها فقط، لكن أي عميل
        // يستطيع من الـ API أن يرسل deleted:true لملاحظة زميلة. الخادم الآن
        // يلغي العَلَم عند من لا يملك الحق (ويُبقي بقية دفعه سليمة) ويسجّل
        // المحاولة المرفوضة باسم من حاول والمالك الحقيقي.
        const delRights = notePrivacy.enforceNoteDeleteRights(data.notes, req.session, prevNotes);
        data.notes = delRights.notes;
        for (const bad of delRights.blocked) {
          console.warn('[note-delete-rights] حذف مرفوض | ملاحظة:', bad.id,
            '| صاحبها:', bad.owner, '| يحاول:', bad.by, '(' + bad.role + ')');
        }
        if (Array.isArray(delRights.blocked) && delRights.blocked.length) droppedSections.push('notes');
      }
    } catch (e) { console.warn('[note-privacy] enforceNoteOwners:', e.message); }

    // ===== حق حذف التحويل: المدير وحده =====
    // كما في الملاحظات: الواجهة تُظهر الزر للمدير فقط، لكن أي عميل يستطيع
    // من الـ API أن يرسل deleted:true. الخادم يلغي العَلَم عند من لا يملك
    // الحق (ويُبقي بقية دفعه سليمة) ويسجّل المحاولة المرفوضة.
    try {
      const prevTransfers = prev.data && Array.isArray(prev.data.transfers) ? prev.data.transfers : [];
      if (Array.isArray(data.transfers)) {
        data.transfers = transferPrivacy.enforceTransferOwners(data.transfers, req.session, prevTransfers);
        const tDel = transferPrivacy.enforceTransferDeleteRights(data.transfers, req.session, prevTransfers);
        data.transfers = tDel.transfers;
        for (const bad of tDel.blocked) {
          console.warn('[transfer-delete-rights] حذف مرفوض | تحويل:', bad.id,
            '| صاحبه:', bad.owner, '| يحاول:', bad.by, '(' + bad.role + ')');
        }
        if (Array.isArray(tDel.blocked) && tDel.blocked.length) droppedSections.push('transfers');
      }
    } catch (e) { console.warn('[transfer-privacy]', e.message); }

    // حماية «بداية النقاط»: أي ملاحظة سلبية (points < 0) بتاريخ قبل بداية العام الدراسي تُحذف
    // حتى لو حملها جهاز قديم لا يزال يحتوي نسخة كاملة — تمنع عودة النقاط السلبية المحذوفة.
    try {
      const stCut = await db.getSchoolSettings(school);
      const cutDate = (stCut.pointsStartFrom || '2026-09-07').slice(0, 10);
      if (Array.isArray(data.notes)) {
        data.notes = data.notes.filter(n => !((typeof n.points === 'number' && n.points < 0) && (n.createdAt || '').slice(0, 10) < cutDate));
      }
    } catch (_) {}

    // حارس الفصول المكررة: أجهزة قديمة تعيد دفع نسخ فيها الفصل نفسه مكرراً (مثلاً 4 مرات، كانت 12
    // فتحولت 48). أي صف مكرر في (المرحلة+الاسم)، أو بلا مرحلة، أو بمرحلة وهمية بلا طالبات فيه،
    // يُحوَّل إلى شاهد حذف (deleted) فيبقى المكرر مخفياً ولا يعود العدد يصعد مع كل حفظ.
    try { dedupeClasses(data); } catch (e) { console.warn('[dedupeClasses]', e.message); }

    // حارس التكليفات المُلغاة: أجهزة قديمة تعيد دفع تكليفات حذفتها الإدارة (نقاطها
    // السلبية تُحتسب تلقائياً على من لم ينجزها) — أي وصول لها يُعاد وسمه deleted:true
    // فيبقى مصدر التحميل منتعشاً ولا تهبط نقاط الطالبات من جديد.
    try {
      const BANNED_ASSIGN = ['id_5d17111nmtttorn5', 'id_wk9ojhlymtv7xr3g', 'id_srbjht5ymts4tp8s', 'id_92j0tg1amtsejasl'];
      if (Array.isArray(data.assignments)) {
        data.assignments.forEach(a => {
          if (a && typeof a === 'object' && BANNED_ASSIGN.includes(a.id)) a.deleted = true;
        });
      }
    } catch (e) { console.warn('[banAssign]', e.message); }

    // حارس الطالبات المحذوفات نهائيًا: أي نسخة قادمة تحمل طالبة أُزيل حسابها
    // (من قِبل المدير عبر حذف نهائي) تُسقط سجلها واسمها قبل الحفظ — لا عودة أبدًا.
    try {
      const bset = new Set(Array.isArray(prev.data && prev.data._blockedStudents) ? prev.data._blockedStudents.map(String) : []);
      applyBlockedStudents(data, bset);
    } catch (e) { console.warn('[blockedStudents]', e.message); }

    // تنظيف دفاعي: لا تُخزن أي بيانات اعتماد في نسخة البيانات + حقن أسماء المستخدمين الحالية حتى لا تضيع
    const clean = JSON.parse(JSON.stringify(data));
    // تصحيح أسماء العائلة المثبّتة قبل التخزين (فيصحّح جدول الحسابات عبر reconcileUserTable)
    fixUsersNames(clean.users);
    // تطبيع ثانٍ بعد الدمج: الدمج (mergeSection/mergeClasses...) قد يعيد مرجعات يتيمة
    // لمعلمات مكررة من نسخة جهاز قديم، فننظف النتيجة النهائية التي ستُخزن.
    try { await normalizeTeacherDuplicates(school, clean); } catch (e) { console.warn('[normalize#2]', e.message); }
    // ===== حارس اسم المستخدم =====
    // اسم المستخدم فريد في جدول الحسابات، ولا يُطبَّق تغييره في ذلك الجدول
    // إلا بعد حفظ نسخة القسم. فلو كُتبت النسخة قبل الفحص لأمكن أن تحمل اسماً
    // لا يقبله الجدول: تناقض صامت بين الأجهزة.
    // وموضع الفحص هنا مقصود: فهناك خطوة لاحقة في هذا المعالج تفرض اسم
    // المستخدم من جدول الحسابات على كل حفظ (حمايةً من النسخ القديمة)، فكانت
    // تُلغي أي طلب تعديل قبل أن يصل إلى جدول الحسابات — فلا يُحفظ أبداً.
    // الشكل المقبول: من 3 إلى 32 رمزاً بحروف لاتينية صغيرة أو أرقام أو
    // . _ - فقط، بلا مسافات.
    try {
      const prevMapU = new Map((prevUsers || []).map(u => [u.id, usernamePolicy.normalizeUsername(u && u.username)]));
      const dbUnameMap = await db.usernamesByIds((clean.users || []).map(u => u && u.id).filter(Boolean));
      const seenLocal = new Set();
      for (const nu of (clean.users || [])) {
        if (!nu || nu.deleted || nu.active === false) continue;
        const uname = usernamePolicy.normalizeUsername(nu && nu.username);
        if (!uname) continue;
        let check = usernamePolicy.checkSyncUsername({
          uname,
          prevSchoolUname: prevMapU.get(nu.id),
          dbUserUname: dbUnameMap.get(nu.id),
        });
        // دعم الحسابات القديمة جداً في جدول users حتى لو اختلفت معرفاتها عن نسخة القسم
        if (!check.ok && usernamePolicy.isValidLegacyUsername(uname)) {
          const legacyRow = await db.userByUsername(uname);
          if (legacyRow && String(legacyRow.school || '').toUpperCase() === school) {
            check = { ok: true, unchanged: true };
          }
        }
        if (!check.ok)
          return res.status(400).json({ error: check.error || 'username_invalid', username: uname });
        // تجاوز شرط الشكل لا يعني تجاوز فحص التكرار: بياناتٌ تالفة فيها
        // حسابان بالاسم نفسه كانت تُرفض قبل هذا الإصلاح، ولو تجاوزنا
        // التجاوزُ كشفَ التكرار لثُبِّت التلف في القاعدة بدل أن يُعلن.
        if (seenLocal.has(uname))
          return res.status(409).json({ error: 'username_taken', username: uname });
        seenLocal.add(uname);
        if (check.unchanged) continue;
        if (!['ADMIN', 'AGENT'].includes(req.session.role))
          return res.status(403).json({ error: 'username_change_forbidden', username: uname });
        const holder = await db.userByUsername(uname);
        if (holder && String(holder.id) !== String(nu.id))
          return res.status(409).json({ error: 'username_taken', username: uname });
      }
    } catch (e) {
      console.warn('[username-guard]', e.message);
      return res.status(500).json({ error: 'username_check_failed' });
    }
    // ===== نهاية حارس اسم المستخدم =====
    if (Array.isArray(clean.users) && clean.users.length) {
      const uidSet = new Set(clean.users.map(u => u.id));
      const unameMap0 = await db.usernamesByIds([...uidSet]);
      // طلب تغيير اسم المستخدم يصل من زر التصحيح في صفحة الإداريين. كان السطر
      // التالي يفرض اسم المستخدم من جدول الحسابات على النسخة في كل حفظ، فيلغي
      // الطلب قبل أن يصل إلى جدول الحسابات ولا يُحفظ أبداً. لذلك نطبّق الطلب
      // على جدول الحسابات هنا — بعد التحقق الذي سبق — ثم نعيد القراءة فيصير
      // الاسم الجديد هو المرجع الذي تُحقن به النسخة.
      const wantedNames = [];
      for (const u of clean.users) {
        const want = String((u && u.username) || '').trim().toLowerCase();
        const cur = unameMap0.has(u.id) ? String(unameMap0.get(u.id) || '').trim().toLowerCase() : '';
        if (want && want !== cur) wantedNames.push({ id: u.id, username: want });
      }
      if (['ADMIN', 'AGENT'].includes(req.session.role)) {
        for (const w of wantedNames) {
          try {
            await db.updateUserIdentity(w.id, { username: w.username });
            console.log('[username-apply]', school, 'طلب تصحيح اسم مستخدم →', w.username, '|', req.session.user_id);
          } catch (e) {
            console.warn('[username-apply] فشل', w.id, e.message);
            return res.status(409).json({ error: 'username_taken', username: w.username });
          }
        }
      }
      const unameMap = wantedNames.length ? await db.usernamesByIds([...uidSet]) : unameMap0;
      // حالة «أول دخول» إلزامية من جدول الحسابات (مصدر الحقيقة): أي جهاز (حتى مدير بنسخة قديمة)
      // يدفع users بعلامة تقدّم قديمة يُعاد تصحيحها — فلا يمكن لمن دخل فعلاً أن يظهر «بانتظار أول دخول»
      const statusRows = await db.usersForLoginStats(school);
      const statusMap = new Map(statusRows.map(r => [r.id, !!r.first_login]));
      clean.users.forEach(u => { if (unameMap.has(u.id)) u.username = unameMap.get(u.id); if (statusMap.has(u.id)) u.firstLogin = statusMap.get(u.id); });
      clean.users.forEach(u => STRIP_FIELDS.forEach(f => delete u[f]));
    }
    // حماية الحسابات المُفعّلة قسرياً من أي نسخة قديمة: أي جهة تدفع active=false لأحدها
    // تُكتب active=true (تُصلح نسخة القسم)، وَتُفعَّل في جدول الحسابات عند اللزوم.
    if (Array.isArray(clean.users)) {
      clean.users.forEach(u => { if (u && FORCE_ACTIVE.has(u.id) && u.active === false) u.active = true; });
    }
    // زمن الحفظ دائمًا أكبر من نسخة الخادم (حتى لا نُرفض مستقبلًا بزمن متساو/أقل).
    // مع حماية من ساعة متقدمة جدًا: لا نسمح لجهاز بساعة بعيدة عن الواقع أن يرتكز عليه الجميع
    // (يمنع ذلك انتشار الحذف عبر الدمج)، فيُقيّد الزمن بنطاق 5 دقائق حول ساعة الخادم.
    const nowTs = Date.now();
    const saneTs = Math.min(ts, nowTs + 5 * 60 * 1000);
    let nextTs = Math.max(saneTs, (prev && prev.ts) || 0) + 1;
    if (clean && typeof clean === 'object') clean._ts = nextTs;
    // تثبيت الإسناد الإداري: إعادة فرض مسؤولي القسم في كل فصل مهما حمل جهاز الحفظ
    try {
      const keepIds = ALWAYS_TEACHER_IDS[school];
      if (keepIds && Array.isArray(clean.classes)) {
        for (const c of clean.classes) {
          if (!c || (typeof c !== 'object')) continue;
          const t = Array.isArray(c.teacherIds) ? c.teacherIds.filter(x => typeof x === 'string') : [];
          let changed = false;
          for (const id of keepIds) { if (!t.includes(id)) { t.push(id); changed = true; } }
          if (changed) c.teacherIds = t;
        }
      }
    } catch (_) {}
    // ===== حارس الفصول المحظورة (blocked-classes) =====
    // قائمة معرّفات فصول تُعدّ محذوفة نهائياً من القسم (فصول بلا طلاب/مكررة أُزيلت إدارياً).
    // أي جهاز قديم يحملها لاحقاً تحذف فصوله فوراً ولا تُخزن — تمنع عودة التكرار المُزالة أبداً.
    const prevBlocked = new Set(Array.isArray(prev.data && prev.data._blockedClasses) ? prev.data._blockedClasses : []);
    const inBlocked = new Set(Array.isArray(clean._blockedClasses) ? clean._blockedClasses : []);
    for (const id of prevBlocked) inBlocked.add(id);
    if (Array.isArray(clean.classes) && inBlocked.size) {
      clean.classes = clean.classes.filter(c => c && !inBlocked.has(c.id));
    }
    clean._blockedClasses = [...inBlocked];

    // دمج قائمة الطالبات المحذوفة نهائيًا من نسخة الخادم (لو أتى جهاز قديم بلا قائمة)
    // وتطبيق الحارس على النسخة النهائية قبل التخزين — لا يعود اسم محذوفة أبدًا.
    try {
      const pb = new Set(Array.isArray(prev.data && prev.data._blockedStudents) ? prev.data._blockedStudents.map(String) : []);
      const ib = new Set(Array.isArray(clean._blockedStudents) ? clean._blockedStudents.map(String) : []);
      for (const x of pb) ib.add(x);
      clean._blockedStudents = [...ib];
      applyBlockedStudents(clean, ib);
    } catch (e) { console.warn('[blockedStudents#final]', e.message); }

    // دمج قائمة الحسابات المحذوفة نهائيًا (_blockedUsers) من نسخة الخادم والواصل،
    // وأي مستخدم وُسِم deleted:true في أي منهما — فلا يعود حسابٌ مكرر أو محذوف أبداً.
    try {
      const pu = new Set(Array.isArray(prev.data && prev.data._blockedUsers) ? prev.data._blockedUsers.map(String) : []);
      const iu = new Set(Array.isArray(clean._blockedUsers) ? clean._blockedUsers.map(String) : []);
      for (const x of pu) iu.add(x);
      for (const u of prevUsers) { if (u && u.id != null && u.deleted) iu.add(String(u.id)); }
      if (Array.isArray(clean.users)) {
        for (const u of clean.users) { if (u && u.id != null && u.deleted) iu.add(String(u.id)); }
      }
      clean._blockedUsers = [...iu];
      applyBlockedUsers(clean, iu);
    } catch (e) { console.warn('[blockedUsers#final]', e.message); }

    // ===== حارس تاريخ الانضمام (joinedAt) =====
    // أجهزة قديمة (localStorage بلا joinedAt) تستبدل قسم الطلاب كاملاً للمدير/الوكيل
    // فيُفقد تاريخ انضمام الطالبات الجدد وتعود عقوبات تكليفات أُسندت قبل انضمامهن.
    // نستعيد joinedAt من نسخة الخادم لأي طالبة ينقصها في النسخة الواردة قبل التخزين.
    try {
      const prevJoined = new Map();
      if (prev.data && Array.isArray(prev.data.students)) {
        prev.data.students.forEach(s => { if (s && s.id && s.joinedAt) prevJoined.set(s.id, s.joinedAt); });
      }
      if (prevJoined.size && Array.isArray(clean.students)) {
        clean.students.forEach(s => {
          if (s && s.id && !s.joinedAt && prevJoined.has(s.id)) s.joinedAt = prevJoined.get(s.id);
        });
      }
    } catch (e) { console.warn('[joinedAt-preserve]', e.message); }

    // لا تُكتب نسخة بلا قسم: المفتاح الناقص يُملأ من نسخة الخادم السابقة أو
    // بقائمة فارغة، فيتوقف زوال المفتاح من الجذر (كان يُسقط شاشات العميل).
    ensureDataSections(clean, prev ? prev.data : null);

    let putRes = await db.setSchoolData(school, clean, nextTs);
    // nextTs = max(saneTs, prev.ts)+1 فيلزم أن يسبق الصف المخزَّن. إن رُفضت الكتابة
    // فهناك كاتب أحدث سباقنا بين القراءة والكتابة — ولم تُمحَ بيانات أحدث.
    //
    // لماذا إعادة المحاولة لا الإهمال: الجهاز نفسه يرفع كل ~700ms عبر __syncSchedule،
    // فيرفع ts المخزَّن بمقدار 1 في كل مرة، فيرفض حارسُ ts حفظَ المدير الشرعي
    // في كل مرة (سباق ذاتي بين اللوحة وخطّ الرفع الخاص بها) — وكان المسار يُرجع 200
    // فيصدّق العميل أن حفظه نجح ثم يفقد تعديلاته بصمت.
    let putAttempts = 0;
    while (!putRes.written && putAttempts < 3) {
      putAttempts++;
      const cur = await db.getSchoolData(school);
      const curTs = (cur && Number(cur.ts)) || putRes.storedTs || 0;
      // وصل تغيير جديد بعد قراءتنا الأولى من كاتب آخر (أي قسم: طلاب/فصول/ملاحظات/
      // تحويلات/حضور/تكليفات...): لا نطمسه بكتابة نسختنا القديمة فوقه — نُرجع 409
      // فيقرأ العميل من جديد ويدمج ثم يدفع (هو سلوك __syncPush أصلاً). كانت المقارنة
      // سابقاً على الطلاب وحدهم، فكان حفظٌ متزامن لقسمٍ آخر (ملاحظات/تحويلات/تكليفات
      // — ما يحفظه المعلمون) يُكتب فوقه نسختُنا القديمة برضا 200 فتضيع تسجيلات تُحفظ
      // في اللحظة ذاتها من جهازٍ آخر.
      if (cur && cur.data && prev && prev.data) {
        const anySectionChanged = SECTION_KEYS.some((k) => {
          const a = prev.data[k];
          const b = cur.data[k];
          const na = (a === undefined || a === null) ? [] : a;
          const nb = (b === undefined || b === null) ? [] : b;
          return !jsonEqual(na, nb);
        });
        if (anySectionChanged) {
          console.warn('[db-put] تغيير متزامن لـ', school, '| user:', req.session.user_id, '(' + req.session.role + ')', '| reqTs:', ts, '| baseTs:', declaredBase, '| storedTs:', curTs);
          return res.status(409).json({ error: 'write_rejected', reason: 'concurrent_change', storedTs: curTs });
        }
      }
      nextTs = Math.max(saneTs, curTs) + 1;
      if (clean && typeof clean === 'object') clean._ts = nextTs;
      putRes = await db.setSchoolData(school, clean, nextTs);
    }
    if (!putRes.written) {
      console.warn('[db-put] استُنفدت إعادة المحاولة لـ', school, '| user:', req.session.user_id, '| reqTs:', ts, '| storedTs:', putRes.storedTs);
      return res.status(409).json({ error: 'write_rejected', reason: 'stale_ts', storedTs: putRes.storedTs });
    }
    // مزامنة جدول المصادقة مع أي تغيير في قسم المستخدمين (حذف/نقل/تعطيل)
    if (['ADMIN','AGENT'].includes(req.session.role)) {
      if (!jsonEqual(prevUsers, clean.users)) await reconcileUserTable(school, prevUsers, clean.users);
    }
    // تدقيق المزامنة: تسجيل كل حفظ لمعرفة الجهاز الذي يكتب فعلاً (IP/متصفح) عند التشخيص
    try {
      await db.auditSync({
        school, ip: req.ip,
        ua: req.headers['user-agent'] || '',
        user_id: req.session.user_id, role: req.session.role,
        n_assign: (clean.assignments || []).length,
        n_tomb: (clean.assignments || []).filter(a => a && a.deleted).length,
        assign_ids: (clean.assignments || []).map(a => a && a.id).filter(Boolean),
        data_ts: nextTs,
        payload: req.body ? Buffer.byteLength(JSON.stringify(req.body)) : 0,
      });
    } catch (auditErr) { console.error('audit failed (non-blocking):', auditErr.message); }
    // ترويسة بلاغ الأقسام المرفوضة: العميل يُنبّه المستخدم بدل الإسقاط الصامت.
    // جسم الردّ يبقى كما هو (توافق) — الترويسة إضافة اختيارية لا تكسر أي عميل قديم.
    if (droppedSections.length) {
      try { res.set('X-Nibras-Dropped', Array.from(new Set(droppedSections)).join(',')); } catch (e) {}
    }
    if (reqOpId) {
      try { await db.recordOfflineSyncOp(reqOpId, school, req.session.user_id, 'DB_PUT'); } catch (_) {}
    }
    res.json({ ok: true, ts: nextTs });
  })().catch(fail(res));
});

/* ================= إعدادات مشتركة لكل قسم (بداية العام/الأسبوع...) ================= */
// مقروء من أي مستخدم مسجّل الدخول لمدرسته، وقابل للتعديل من المدير فقط.
app.get('/api/settings/:school', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    const raw = (await db.getSchoolSettings(school)) || {};
    const data = Object.assign({}, raw);
    if (!data.academicStart) {
      data.academicStart = data.pointsStartFrom ? String(data.pointsStartFrom).slice(0, 10) : '2026-09-07';
    }
    res.json({ ok: true, data });
  })().catch(fail(res));
});

app.put('/api/settings/:school', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    if (req.session.role !== 'ADMIN' && req.session.role !== 'COUNSELOR') return res.status(403).json({ error: 'forbidden' });
    const data = req.body && req.body.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ error: 'invalid_payload' });
    const existing = (await db.getSchoolSettings(school)) || {};
    if (req.session.role !== 'ADMIN') {
      const schedKeys = ['scheduleMode', 'scheduleTimes', 'scheduleTimesWinter', 'scheduleTimesSummer'];
      for (const k of schedKeys) {
        if (JSON.stringify(data[k] ?? null) !== JSON.stringify(existing[k] ?? null)) {
          return res.status(403).json({ error: 'admin_only_schedule' });
        }
      }
    }
    const merged = Object.assign({}, existing, data);
    await db.setSchoolSettings(school, merged);
    res.json({ ok: true });
  })().catch(fail(res));
});

/* ===== نجمة الأسبوع — API مخصص (حفظ واسترجاع من قاعدة البيانات) ===== */
app.get('/api/star-of-week/:school', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    const settings = await db.getSchoolSettings(school);
    let star = (settings && settings.starOfWeek) ? settings.starOfWeek : null;
    let history = (settings && Array.isArray(settings.starOfWeekHistory)) ? settings.starOfWeekHistory : [];
    if (!star) {
      const rec = await db.getSchoolData(school);
      const sd = (rec && rec.data) ? rec.data : {};
      if (sd.starOfWeek && sd.starOfWeek.name) star = sd.starOfWeek;
      if (history.length === 0 && Array.isArray(sd.starOfWeekHistory)) history = sd.starOfWeekHistory;
    }
    res.json({ ok: true, star, history });
  })().catch(fail(res));
});
app.post('/api/star-of-week/:school', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    if (req.session.role !== 'ADMIN' && req.session.role !== 'COUNSELOR' && req.session.role !== 'AGENT') return res.status(403).json({ error: 'forbidden' });
    const star = (req.body && req.body.star && req.body.star.name) ? req.body.star : null;
    const history = req.body && Array.isArray(req.body.history) ? req.body.history : null;
    const settings = await db.getSchoolSettings(school);
    const merged = Object.assign({}, settings || {});
    if (star) merged.starOfWeek = star;
    else delete merged.starOfWeek;
    if (history) merged.starOfWeekHistory = history;
    await db.setSchoolSettings(school, merged);

    // مزامنة فورية في school_data لمنع أي تعارض أو إحياء بين الجدولين
    await db.mutateSchoolData(school, (d) => {
      if (!d) return { changed: false, value: null };
      if (star) d.starOfWeek = star;
      else delete d.starOfWeek;
      if (history) d.starOfWeekHistory = history;
      return { changed: true, value: true };
    });

    res.json({ ok: true });
  })().catch(fail(res));
});

/* ===== استرداد ملكية الملاحظات غير المملوكة: مطالبة + موافقة =====
   الملاحظات القديمة بلا createdBy لا تُحذف ولا تُنسب بالاسم، لكن صاحبتها
   الشرعية لا تراها. هذا المسار يعالج ذلك في خطوتين:
     1) POST /api/notes/claim  — المعلمة تقول «هذه ملاحظتي». لا ينقل الملكية.
     2) POST /api/notes/claim/decide — الإدارة تعتمد أو ترفض. الاعتماد هو
        النمط الوحيد الذي يُكتب فيه createdBy لمملوك سابق.
   لولا خط الموافقة لأمكنت أي معلمة أن تسحب ملكية ملاحظة زميلة بمجرد معرّفها،
   وهو ليس سرّاً يُبنى هذا النظام أصلاً على حمايته. */
function _claimsSchool(req) {
  return String(req.body && req.body.school || req.session.school || '').toUpperCase();
}
const _CLAIM_REASON_STATUS = {
  unauthenticated: 401, forbidden: 403, invalid_school: 400, bad_school: 400,
  not_found: 404, not_claimable: 409, already_owned: 409, no_pending_claim: 409,
  claim_expired: 409, too_many_claims: 429,
};
function _failClaim(res, reason) {
  return res.status(_CLAIM_REASON_STATUS[reason] || 400).json({ error: reason });
}

app.post('/api/notes/claim', requireAuth, async (req, res) => {
  const school = _claimsSchool(req);
  if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
  if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
  const noteId = req.body && req.body.noteId;
  if (!noteId) return res.status(400).json({ error: 'missing_note_id' });
  try {
    // mutateSchoolData يقرأ الصف ويقفله داخل معاملة ويكتب إن changed=true فقط،
    // فلا نكتب شيئاً عند رفض الطلب ولا عند تكرار مطالبة مفتوحة.
    const r = await db.mutateSchoolData(school, data => {
      const before = Array.isArray(data.notes) ? data.notes : [];
      const out = notePrivacy.requestNoteClaim(before, req.session, noteId);
      if (!out.ok) return { changed: false, value: out.reason };
      data.notes = out.notes;
      return { changed: true, value: out.note };
    });
    // mutateSchoolData يردّ { written, value, reason:'no_change' } عند الرفض،
    // والسبب الدقيق الذي أعادته الدالة هو value لا reason.
    if (!r.written) return _failClaim(res, typeof r.value === 'string' ? r.value : 'no_change');
    res.json({ ok: true, pending: true, noteId: String(noteId) });
  } catch (e) { fail(res)(e); }
});

app.get('/api/notes/claims', requireAuth, async (req, res) => {
  const school = _claimsSchool(req);
  if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
  if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
  // الإدارة فقط: القائمة تكشف من طالب بماذا، فهي بيانات إدارية.
  if (!notePrivacy.isPrivilegedNotesRole(req.session.role)) return res.status(403).json({ error: 'forbidden' });
  try {
    const rec = await db.getSchoolData(school);
    const notes = rec && rec.data && Array.isArray(rec.data.notes) ? rec.data.notes : [];
    res.json({ ok: true, school, claims: notePrivacy.listPendingClaims(notes) });
  } catch (e) { fail(res)(e); }
});

app.post('/api/notes/claim/decide', requireAuth, async (req, res) => {
  const school = _claimsSchool(req);
  if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
  if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
  if (!notePrivacy.isPrivilegedNotesRole(req.session.role)) return res.status(403).json({ error: 'forbidden' });
  const noteId = req.body && req.body.noteId;
  const approve = !!(req.body && req.body.approve);
  if (!noteId) return res.status(400).json({ error: 'missing_note_id' });
  try {
    const r = await db.mutateSchoolData(school, data => {
      const before = Array.isArray(data.notes) ? data.notes : [];
      const out = notePrivacy.decideNoteClaim(before, req.session, noteId, approve);
      if (!out.ok) return { changed: false, value: out.reason };
      data.notes = out.notes;
      return { changed: true, value: { note: out.note, approved: out.approved } };
    });
    if (!r.written) return _failClaim(res, typeof r.value === 'string' ? r.value : 'no_change');
    console.log('[note-claim]', school, 'ملاحظة', noteId, approve ? '=> اعتُمدت' : '=> رُفضت',
      'بواسطة', req.session.user_id);
    res.json({ ok: true, approved: !!r.value && r.value.approved, noteId: String(noteId) });
  } catch (e) { fail(res)(e); }
});

app.post('/api/notes/:school', requireAuth, async (req, res) => {
  const school = String(req.params.school || '').toUpperCase();
  if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
  if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
  if (req.session.first_login) return res.status(403).json({ error: 'change_password_first' });
  if (!SECTION_RULES.notes.includes(req.session.role)) return res.status(403).json({ error: 'forbidden' });

  const incoming = Array.isArray(req.body && req.body.notes) ? req.body.notes : [];
  if (!incoming.length) return res.status(400).json({ error: 'empty_notes' });
  const reqOpId = (req.body && typeof req.body.opId === 'string') ? req.body.opId.trim() : '';

  try {
    if (reqOpId && await db.hasOfflineSyncOp(reqOpId)) {
      const cur = await db.getSchoolData(school);
      return res.json({ ok: true, deduplicated: true, ts: (cur && cur.ts) || Date.now(), notes: [] });
    }
    const uidStr = String(req.session.user_id);
    const r = await db.mutateSchoolData(school, (data) => {
      if (!Array.isArray(data.notes)) data.notes = [];
      const saved = [];
      for (const raw of incoming) {
        if (!raw || typeof raw !== 'object' || !raw.studentId || !raw.category) continue;
        const norm = notePrivacy.normalizeNoteTypeAndPoints({
          type: raw.type,
          category: String(raw.category).trim(),
          points: raw.points,
        });
        const idStr = raw.id != null ? String(raw.id) : ('n_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
        const batchStr = raw.batchId != null ? String(raw.batchId).trim() : '';
        const sidStr = String(raw.studentId);
        let existing = data.notes.find(x => x && !x.deleted && (
          String(x.id) === idStr ||
          (batchStr && x.batchId && String(x.batchId).trim() === batchStr && String(x.studentId) === sidStr)
        ));
        if (existing) {
          if (String(existing.createdBy || '') !== uidStr && !notePrivacy.isPrivilegedNotesRole(req.session.role)) {
            continue;
          }
          existing.category = norm.category;
          existing.description = raw.description != null ? String(raw.description).trim() : '';
          existing.type = norm.type;
          existing.points = norm.points;
          existing.updatedAt = new Date().toISOString();
          saved.push(existing);
        } else {
          const rec = {
            id: idStr,
            studentId: sidStr,
            studentNo: raw.studentNo != null ? String(raw.studentNo) : '',
            studentName: raw.studentName != null ? String(raw.studentName) : '',
            type: norm.type,
            category: norm.category,
            description: raw.description != null ? String(raw.description).trim() : '',
            points: norm.points,
            createdBy: uidStr,
            createdByName: req.session.name || (raw.createdByName != null ? String(raw.createdByName) : ''),
            createdByRole: req.session.role,
            createdAt: raw.createdAt ? String(raw.createdAt) : new Date().toISOString(),
            batchId: batchStr || undefined,
          };
          data.notes.push(rec);
          saved.push(rec);
        }
      }
      if (!saved.length) return { changed: false, value: 'invalid_notes' };
      return { changed: true, value: saved };
    });
    if (!r.written) {
      console.warn('[notes-post] rejected', school, req.session.user_id, r.reason || r.value);
      return res.status(400).json({ error: typeof r.value === 'string' ? r.value : 'save_failed' });
    }
    if (reqOpId) {
      try { await db.recordOfflineSyncOp(reqOpId, school, req.session.user_id, 'NOTE_POST'); } catch (_) {}
    }
    console.log('[notes-post]', school, '| saved:', r.value.length, '| by:', req.session.user_id, '(' + req.session.role + ')', '| ts=' + r.ts);
    res.json({ ok: true, ts: r.ts, notes: r.value });
  } catch (e) {
    console.error('[notes-post] error:', e && e.message ? e.message : e);
    fail(res)(e);
  }
});

/* ===== مسار المزامنة الذرية ومنع التكرار (Offline-First Idempotent Ops) ===== */
app.post('/api/sync/ops/:school', requireAuth, async (req, res) => {
  const school = String(req.params.school || '').toUpperCase();
  if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
  if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
  if (req.session.first_login) return res.status(403).json({ error: 'change_password_first' });

  const opId = (req.body && typeof req.body.opId === 'string') ? req.body.opId.trim() : '';
  const kind = (req.body && typeof req.body.kind === 'string') ? req.body.kind.trim().toUpperCase() : '';
  const payload = (req.body && req.body.payload && typeof req.body.payload === 'object') ? req.body.payload : null;
  if (!opId || !kind || !payload) return res.status(400).json({ error: 'invalid_op' });

  try {
    if (await db.hasOfflineSyncOp(opId)) {
      const cur = await db.getSchoolData(school);
      return res.json({ ok: true, deduplicated: true, opId, ts: (cur && cur.ts) || Date.now() });
    }
    const uidStr = String(req.session.user_id);

    if (kind === 'NOTE_UPSERT') {
      if (!SECTION_RULES.notes.includes(req.session.role)) return res.status(403).json({ error: 'forbidden' });
      const raw = payload.note;
      if (!raw || typeof raw !== 'object' || !raw.studentId || !raw.category) {
        return res.status(400).json({ error: 'invalid_note' });
      }
      const r = await db.mutateSchoolData(school, (data) => {
        if (!Array.isArray(data.notes)) data.notes = [];
        const norm = notePrivacy.normalizeNoteTypeAndPoints({
          type: raw.type,
          category: String(raw.category).trim(),
          points: raw.points,
        });
        const idStr = raw.id != null ? String(raw.id) : ('n_' + opId.slice(0, 12));
        let existing = data.notes.find(x => x && String(x.id) === idStr);
        if (existing) {
          if (existing.deleted) return { changed: false, value: existing };
          if (String(existing.createdBy || '') !== uidStr && !notePrivacy.isPrivilegedNotesRole(req.session.role)) {
            return { changed: false, value: 'forbidden' };
          }
          const incomingTs = Date.parse(raw.updatedAt || raw.createdAt || 0) || 0;
          const existingTs = Date.parse(existing.updatedAt || existing.createdAt || 0) || 0;
          if (existingTs > incomingTs && incomingTs > 0) {
            return { changed: false, value: existing };
          }
          existing.category = norm.category;
          existing.description = raw.description != null ? String(raw.description).trim() : '';
          existing.type = norm.type;
          existing.points = norm.points;
          existing.updatedAt = raw.updatedAt ? String(raw.updatedAt) : new Date().toISOString();
          return { changed: true, value: existing };
        }
        const rec = {
          id: idStr,
          studentId: String(raw.studentId),
          studentNo: raw.studentNo != null ? String(raw.studentNo) : '',
          studentName: raw.studentName != null ? String(raw.studentName) : '',
          type: norm.type,
          category: norm.category,
          description: raw.description != null ? String(raw.description).trim() : '',
          points: norm.points,
          createdBy: uidStr,
          createdByName: req.session.name || (raw.createdByName != null ? String(raw.createdByName) : ''),
          createdByRole: req.session.role,
          createdAt: raw.createdAt ? String(raw.createdAt) : new Date().toISOString(),
          updatedAt: raw.updatedAt ? String(raw.updatedAt) : undefined,
        };
        data.notes.push(rec);
        return { changed: true, value: rec };
      });
      if (r.value === 'forbidden') return res.status(403).json({ error: 'forbidden' });
      await db.recordOfflineSyncOp(opId, school, req.session.user_id, kind);
      return res.json({ ok: true, opId, ts: r.ts, note: r.value });
    }

    if (kind === 'NOTE_DELETE') {
      if (!SECTION_RULES.notes.includes(req.session.role)) return res.status(403).json({ error: 'forbidden' });
      const noteId = payload.noteId != null ? String(payload.noteId) : '';
      if (!noteId) return res.status(400).json({ error: 'invalid_note_id' });
      const r = await db.mutateSchoolData(school, (data) => {
        if (!Array.isArray(data.notes)) data.notes = [];
        const existing = data.notes.find(x => x && String(x.id) === noteId);
        if (!existing || existing.deleted) return { changed: false, value: true };
        if (String(existing.createdBy || '') !== uidStr && !notePrivacy.isPrivilegedNotesRole(req.session.role)) {
          return { changed: false, value: 'forbidden' };
        }
        existing.deleted = true;
        existing.deletedAt = payload.deletedAt || new Date().toISOString();
        existing.deletedBy = uidStr;
        return { changed: true, value: true };
      });
      if (r.value === 'forbidden') return res.status(403).json({ error: 'forbidden' });
      await db.recordOfflineSyncOp(opId, school, req.session.user_id, kind);
      return res.json({ ok: true, opId, ts: r.ts });
    }

    if (kind === 'ATTENDANCE') {
      if (!SECTION_RULES.attendance.includes(req.session.role)) return res.status(403).json({ error: 'forbidden' });
      const records = Array.isArray(payload.records) ? payload.records : [];
      const userUpdates = Array.isArray(payload.userUpdates) ? payload.userUpdates : [];
      const r = await db.mutateSchoolData(school, (data) => {
        if (!Array.isArray(data.attendance)) data.attendance = [];
        if (!Array.isArray(data.users)) data.users = [];
        let changed = false;
        for (const rec of records) {
          if (!rec || !rec.date || !rec.studentId) continue;
          const idx = data.attendance.findIndex(a => a && a.date === rec.date && String(a.studentId) === String(rec.studentId));
          if (idx === -1) {
            data.attendance.push(rec);
            changed = true;
          } else {
            const cur = data.attendance[idx];
            const curTs = Number(cur._t || Date.parse(cur._updatedAt || cur.updatedAt || 0) || 0);
            const incTs = Number(rec._t || Date.parse(rec._updatedAt || rec.updatedAt || 0) || 0);
            if (incTs >= curTs) {
              data.attendance[idx] = rec;
              changed = true;
            }
          }
        }
        for (const uu of userUpdates) {
          if (!uu || !uu.id) continue;
          const u = data.users.find(x => x && String(x.id) === String(uu.id));
          if (!u) continue;
          const curTs = Number(u._attUpdatedAt || 0);
          const incTs = Number(uu._attUpdatedAt || 0);
          if (incTs >= curTs) {
            u.absences = Array.isArray(uu.absences) ? uu.absences : [];
            u.markedLate = Array.isArray(uu.markedLate) ? uu.markedLate : [];
            u.lateMinutes = (uu.lateMinutes && typeof uu.lateMinutes === 'object') ? uu.lateMinutes : {};
            u.lateType = (uu.lateType && typeof uu.lateType === 'object') ? uu.lateType : {};
            u._attUpdatedAt = incTs || Date.now();
            changed = true;
          }
        }
        return { changed, value: true };
      });
      await db.recordOfflineSyncOp(opId, school, req.session.user_id, kind);
      return res.json({ ok: true, opId, ts: r.ts });
    }

    return res.status(400).json({ error: 'unsupported_op_kind' });
  } catch (e) {
    console.error('[sync-ops] error:', e && e.message ? e.message : e);
    return fail(res)(e);
  }
});

/* ===== إشعار التحويل: المستلِم من جدول الحسابات، لا من نسخة الجهاز =====
   كان الإشعار يُبنى على قائمة المستخدمين الموجودة في ذاكرة الجهاز، فإذا لم
   تكن هناك نسخة من حساب المدير (وهو ما يحدث لحساب التهيئة: يُنشأ في جدول
   users ولا يُنسخ إلى school_data.users إلا عند إنشائه من شاشة المستخدمين)
  خرجت التصفية فارغة ولم يُكتب إشعار واحد — بينما ظهر التحويل نفسه في
   قائمته لأن التحويلات تُزامَن. هنا الخادم هو المرجع: يجد المستلِم من جدول
   الحسابات (مصدر الحقيقة) ويكتب الرسالة بنفسه. */
app.post('/api/transfer/notify', requireAuth, async (req, res) => {
  const school = String(req.body && req.body.school || req.session.school || '').toUpperCase();
  if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
  if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
  const transferId = req.body && req.body.transferId;
  if (!transferId) return res.status(400).json({ error: 'missing_transfer_id' });
  try {
    // 1) من جدول الحسابات (مصدر الحقيقة): من الهدف موجود فعلاً، ومن هو نشط.
    const receivers = (await db.listUsers(school))
      .filter(u => u && u.role && String(u.role) === String((req.body && req.body.target) || '') && u.active)
      .map(u => ({ id: String(u.id), name: String(u.name || '') }));
    if (!receivers.length) return res.status(409).json({ error: 'no_receivers' });

    const studentLabel = school === 'GIRLS' ? 'الطالبات' : 'الطلاب';
    const targetLabel = req.body && req.body.targetLabel || receivers[0].name;
    const sName = String(req.body && req.body.studentName || '').trim();
    const reason = String(req.body && req.body.reason || '').trim();
    const text = `📨 تحويل ${studentLabel}: ${sName} — إلى: ${targetLabel} — السبب: ${reason}`;

    // 2) الكتابة: داخل mutateSchoolData (قفل صف + معاملة) ومعها منع التكرار
    //    بمعرّف التحويل والمستلِم، فجهازان يكرّران الطلب لا يضاعفان الرسالة.
    const r = await db.mutateSchoolData(school, data => {
      const msgs = Array.isArray(data.adminMsgs) ? data.adminMsgs.slice() : [];
      const before = msgs.length;
      for (const rcv of receivers) {
        if (msgs.some(m => m && m.transferId === String(transferId) && m.teacherId === rcv.id)) continue;
        msgs.push({
          id: 'srv_' + String(transferId) + '_' + rcv.id,
          teacherId: rcv.id, teacherName: rcv.name, text,
          createdAt: new Date().toISOString(), read: false, dismissed: false, views: 0,
          senderRole: 'TRANSFER', senderName: String(req.session.name || ''), senderId: String(req.session.user_id),
          transferId: String(transferId), studentName: sName,
        });
      }
      const added = msgs.length - before;
      if (!added) return { changed: false, value: { added: 0, total: msgs.length } };
      data.adminMsgs = msgs;
      return { changed: true, value: { added, total: msgs.length } };
    });
    const info = (r.value && typeof r.value === 'object') ? r.value : { added: 0, total: 0 };
    console.log('[transfer-notify]', school, 'تحويل', transferId, '=> مستلِمون:', receivers.length,
      '| رسائل جديدة:', info.added, r.written ? '(كُتبت)' : '(موجودة مسبقاً)');
    res.json({ ok: true, school, receivers: receivers.length, added: info.added });
  } catch (e) { fail(res)(e); }
});

app.post('/api/notifications/:school/ack', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    const uid = String(req.session.user_id || req.session.userId || '');
    const actorName = String(req.session.name || '').trim();
    if (!uid) return res.status(401).json({ error: 'unauthorized' });

    const kind = String((req.body && req.body.kind) || '').trim();
    const id = String((req.body && req.body.id) || '').trim();
    const srcKey = String((req.body && req.body.srcKey) || '').trim();
    const now = new Date().toISOString();

    const normTxt = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const msgSrcKey = (m) => (m && m.senderRole === 'TRANSFER' && m.transferId) ? 't:' + m.transferId
      : (m && m.senderRole === 'ACTIVITY' && m.partReqId) ? 'p:' + m.partReqId
      : 'm:' + (m.senderRole || '') + '|' + (m.teacherId || '') + '|' + normTxt(m.text);

    let acked = 0;
    const mutRes = await db.mutateSchoolData(school, (data) => {
      if (kind === 'escapeAlert') {
        const alerts = Array.isArray(data.escapeAlerts) ? data.escapeAlerts : [];
        const target = alerts.find(a => a && String(a.id) === id);
        if (target) {
          alerts.forEach(a => {
            if (!a) return;
            const same = String(a.id) === id || (a.date === target.date && a.studentId === target.studentId && a.type === target.type);
            if (!same) return;
            a.clearedBy = Object.assign({}, a.clearedBy || {}, { [uid]: now });
            a.seenBy = Object.assign({}, a.seenBy || {}, { [uid]: (a.seenBy && a.seenBy[uid]) || now });
            a.dismissedAt = now;
            a.updatedAt = now;
            a._v = (typeof a._v === 'number' ? a._v : 0) + 1;
            acked++;
          });
          // إسقاط أي رسالة adminMsgs مرافقة لنفس تنبيه الهروب لهذا المستخدم فقط
          const msgs = Array.isArray(data.adminMsgs) ? data.adminMsgs : [];
          const sName = String(target.studentName || '').trim();
          msgs.forEach(m => {
            if (!m || m.senderRole !== 'ESCAPE') return;
            if (sName && !String(m.text || '').includes(sName)) return;
            m.clearedBy = Object.assign({}, m.clearedBy || {}, { [uid]: now });
            m.seenBy = Object.assign({}, m.seenBy || {}, { [uid]: (m.seenBy && m.seenBy[uid]) || now });
            m.read = true;
            m.updatedAt = now;
          });
          data.escapeAlerts = alerts;
          data.adminMsgs = msgs;
        }
        return { changed: acked > 0, value: acked };
      }

      if (kind === 'adminMsg') {
        const msgs = Array.isArray(data.adminMsgs) ? data.adminMsgs : [];
        const target = msgs.find(m => m && String(m.id) === id);
        const targetKey = srcKey || (target ? msgSrcKey(target) : '');
        msgs.forEach(m => {
          if (!m) return;
          if (String(m.id) !== id && (!targetKey || msgSrcKey(m) !== targetKey)) return;
          m.clearedBy = Object.assign({}, m.clearedBy || {}, { [uid]: now });
          m.seenBy = Object.assign({}, m.seenBy || {}, { [uid]: (m.seenBy && m.seenBy[uid]) || now });
          m.lastViewAt = now;
          m.lastViewBy = uid;
          m.lastViewByName = actorName;
          m.read = true;
          m.updatedAt = now;
          if (m.teacherId === uid && m.teacherId !== 'ALL') {
            m.dismissed = true;
            m.dismissedAt = now;
          }
          acked++;
        });
        data.adminMsgs = msgs;
        return { changed: acked > 0, value: acked };
      }

      return { changed: false, value: 0 };
    });

    res.json({ ok: true, acked, ts: mutRes.ts });
  })().catch(fail(res));
});

/* ================= النسخ الاحتياطي والاسترجاع ================= */
// لقطة دورية للقسمين تُخزَّن في جدول منفصل (data_backups) فلا تُمسح حتى لو استُبدلت
// بيانات school_data نفسها — حماية من فقدان كل شيء وتكرار حادثة الأمس.
async function takeBackups() {
  try {
    for (const school of db.SCHOOLS) {
      const rec = await db.getSchoolData(school);
      if (rec.data) await db.saveBackup(school, rec.ts, rec.data);
    }
  } catch (e) { console.error('[backup]', e.message); }
}
app.get('/api/backups', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const out = { ok: true, latest: {}, recent: {} };
    for (const school of db.SCHOOLS) {
      const rows = await db.listBackups(school, 10);
      out.recent[school] = rows;
      out.latest[school] = rows[0] || null;
    }
    res.json(out);
  })().catch(fail(res));
});
// استرجاع بيانات قسم (بنين/بنات) من نسخة احتياطية قديمة — تجاوز كامل للبيانات الحالية
app.post('/api/backups/restore', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const id = Number(req.body && req.body.id) || 0;
    if (!id) return res.status(400).json({ error: 'missing' });
    const bak = await db.getBackup(id);
    if (!bak) return res.status(404).json({ error: 'not_found' });
    // ts رتيب: الخادم قد يخزّن ts يتقدّم على ساعة الحائط (ساعة جهاز عميل متأخرة
    // +5د). بمجرد إضافة حارس monotonicity على setSchoolData كان ts=Date.now()
    // يُرفض بصمت — والاستعادة تُبلّغ ok:true وهي لم تكتب شيئاً.
    // فنقرأ السطر الحالي ونُhalbه للأعلى، ونتحقق من نتيجة الكتابة.
    const prevRow = await db.getSchoolData(bak.school);
    const ts = Math.max(Date.now(), (prevRow && prevRow.ts) || 0) + 1;
    const data = JSON.parse(JSON.stringify(bak.data));
    if (data && typeof data === 'object') data._ts = ts;
    if (data && Array.isArray(data._blockedClasses) && Array.isArray(data.classes)) {
      const bl = new Set(data._blockedClasses);
      data.classes = data.classes.filter(c => c && !bl.has(c.id));
    }
    // حارس: استرجاع نسخة بلا مستخدمين = تفريغ مقنّع — يُرفض مع تسجيل الفاعل
    if (!data || !Array.isArray(data.users) || data.users.length === 0) {
      console.warn('[restore-guard] رفض استرجاع بلا users لـ', bak.school, 'من', req.session.user_id, 'IP', req.ip);
      return res.status(409).json({ error: 'wipe_blocked', reason: 'restore_empty' });
    }
    const w = await db.setSchoolData(bak.school, data, ts);
    if (!w.written) {
      console.warn('[restore-guard] رفضت الاستعادة كتابة غير متفوقة لـ', bak.school,
                  'ts=', ts, 'المخزَّن=', prevRow && prevRow.ts, 'من', req.session.user_id, 'IP', req.ip);
      return res.status(409).json({ error: 'write_rejected', reason: 'stale_ts', storedTs: (prevRow && prevRow.ts) || 0 });
    }
    res.json({ ok: true, school: bak.school, ts, takenAt: bak.taken_at });
  })().catch(fail(res));
});
// استرجاع من ملف نسخة احتياطية محفوظة على جهازك (غلاف الحماية الأخير):
// حتى لو فقدت نسخ الخادم كلها، يُعاد رفع الملف الموجود على سطح المكتب بضغطة.
app.post('/api/backups/import', requireAuth, (req, res) => {
  (async () => {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const school = String(req.body && req.body.school || '').toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    const data = req.body && req.body.data;
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.users))
      return res.status(400).json({ error: 'invalid_payload' });
    // حارس ثانٍ: استيراد قسم بلا مستخدمين إطلاقاً = تفريغ مقنّع — يُرفض (الاستيراد
    // المشروع يحمل دائماً حسابات النظام). مع تسجيل الفاعل في سجل الخادم للتشخيص.
    if (data.users.length === 0) {
      console.warn('[import-guard] رفض استيراد بلا users لـ', school, 'من', req.session.user_id, 'IP', req.ip);
      return res.status(409).json({ error: 'wipe_blocked', reason: 'import_empty' });
    }
    // نفس منطق الاستعادة أعلاه: ts فوق السطر المخزَّن (وإلا رفضه حارس monotonicity
    // بصمت بينما يُرجع ok:true)، مع تحقق من قبول الكتابة.
    const prevRow = await db.getSchoolData(school);
    const ts = Math.max(Date.now(), (prevRow && prevRow.ts) || 0) + 1;
    const clean = JSON.parse(JSON.stringify(data));
    if (clean && typeof clean === 'object') clean._ts = ts;
    if (Array.isArray(clean._blockedClasses) && Array.isArray(clean.classes)) {
      const bl = new Set(clean._blockedClasses);
      clean.classes = clean.classes.filter(c => c && !bl.has(c.id));
    }
    const w = await db.setSchoolData(school, clean, ts);
    if (!w.written) {
      console.warn('[import-guard] رفض الاستيراد كتابة غير متفوقة لـ', school,
                  'ts=', ts, 'المخزَّن=', prevRow && prevRow.ts, 'من', req.session.user_id, 'IP', req.ip);
      return res.status(409).json({ error: 'write_rejected', reason: 'stale_ts', storedTs: (prevRow && prevRow.ts) || 0 });
    }
    res.json({ ok: true, school, ts });
  })().catch(fail(res));
});
// لقطة أولية عند الإقلاع ثم كل 30 دقيقة
setInterval(takeBackups, 6 * 60 * 60 * 1000).unref();

/* ================= صحة وأمان ================= */
const net = require('net');
function tcpTest(host, port, ms) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, family: 4, timeout: ms });
    const done = (ok, why) => { try { s.destroy(); } catch (_) {} resolve(ok ? 'OK' : 'FAIL ' + why); };
    s.on('connect', () => done(true, ''));
    s.on('timeout', () => done(false, 'timeout'));
    s.on('error', (e) => done(false, e.code || e.message));
  });
}
app.get('/api/health', (req, res) => {
  res.json({
    ok: true, ver: 'nibras-server-v22', schools: db.SCHOOLS, db: 'postgres',
    supervisionRoles: db.supervisionVisibleRoles(),
    /* صحة فحسب: لا نكشف البيانات الداخلية للبريد (المضيف/المستخدم/الطول/المفتاح). */
    mail: { configured: !!(MAIL_HOST && MAIL_USER && (MAIL_PASS || MAIL_API_KEY)) },
  });
});

/* =============== مترجم الوسيط (ترجمة اللوحة عبر خادمنا بدل مباشرة المتصفح) ===============
 * البنات: المتصفح قد ينقطع عن خدمة الترجمة أو يحجبها الحاجز العام، فتمر الترجمة عبر
 * خادمنا الذي يستشير MyMemory ويعيد النص الناتج إلى اللوحة (نفس الأصل فلا CORS). */
app.get('/api/translate', requireAuth, (req, res) => {
  (async () => {
    const q = String(req.query.q || '').trim().slice(0, 1000);
    const from = String(req.query.from || '').trim().slice(0, 10);
    const to = String(req.query.to || '').trim().slice(0, 10);
    if (!q || !from || !to) return res.status(400).json({ error: 'missing' });
    if (!/^[a-z]{2,5}$/.test(from) || !/^[a-z]{2,5}$/.test(to)) return res.status(400).json({ error: 'bad_langs' });
    const r = await fetch('https://api.mymemory.translated.net/get?q=' + encodeURIComponent(q) + '&langpair=' + encodeURIComponent(from + '|' + to));
    const j = await r.json();
    const t = j && j.responseData && j.responseData.translatedText;
    if (!t || /MYMEMORY WARNING|INVALID/i.test(String(t))) return res.status(502).json({ error: 'no_translation' });
    res.json({ ok: true, text: String(t) });
  })().catch(() => res.status(502).json({ error: 'no_translation' }));
});

/* =============== مواقيت الصلاة عبر خادمنا (يستشير aladhan ويحوّلها لمنطقة عمّان) =============== */
app.get('/api/prayer', requireAuth, (req, res) => {
  (async () => {
    const lat = parseFloat(req.query.lat);
    const lon = parseFloat(req.query.lon);
    if (!isFinite(lat) || Math.abs(lat) > 90 || !isFinite(lon) || Math.abs(lon) > 180) return res.status(400).json({ error: 'bad_coords' });
    let m = parseInt(req.query.method, 10);
    if (!isFinite(m) || m < 1 || m > 99) m = 4;
    const reqTz = /^[A-Za-z_\/+-]{2,60}$/.test(String(req.query.tz || '')) ? String(req.query.tz) : 'Asia/Amman';
    const r = await fetch('https://api.aladhan.com/v1/timings?latitude=' + lat + '&longitude=' + lon + '&method=' + m + '&timezonestring=' + encodeURIComponent(reqTz));
    const j = await r.json();
    const timings = j && j.data && j.data.timings;
    if (!timings) return res.status(502).json({ error: 'no_timings' });
    const tz = (j.data && j.data.meta && j.data.meta.timezone) || reqTz;
    let y = 0, mo = 0, da = 0, off = 0;
    if (/^[A-Za-z_/+-]{2,60}$/.test(String(tz))) {
      const now = new Date();
      try {
        const wall = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(now);
        const sp = wall.split(', ');
        const dp = sp[0].split('-'); const tp = sp[1].split(':');
        y = +dp[0]; mo = +dp[1] - 1; da = +dp[2];
        off = Date.UTC(y, mo, da, +tp[0] % 24, +tp[1], +tp[2]) - now.getTime();
      } catch (e) { /* نبقى صفراً */ }
    }
    const day = y ? (y + '-' + String(mo + 1).padStart(2, '0') + '-' + String(da).padStart(2, '0')) : '';
    const out = {};
    Object.keys(timings).forEach(function (k) {
      const p = String(timings[k]).match(/(\d{1,2}):(\d{2})/);
      if (!p) return;
      const hh = +p[1] % 24, mm = +p[2];
      out[k.toLowerCase()] = y ? (Date.UTC(y, mo, da, hh, mm, 0) - off) : (hh + ':' + String(mm).padStart(2, '0'));
    });
    res.json({ ok: true, day: day, tz: tz || null, t: out });
  })().catch(() => res.status(502).json({ error: 'no_timings' }));
});
app.get('/api/diag/smtp', requireAuth, (req, res) => {
  if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
  /* فحص المنافذ بلا مصادقة كان مسارَ استنزافٍ للموارد؛ معطّل افتراضياً في الإنتاج
   * إلا بضبط ENABLE_SMTP_DIAG=1 صراحةً. */
  if (process.env.ENABLE_SMTP_DIAG !== '1') return res.status(403).json({ error: 'smtp_diag_disabled' });
  (async () => {
    const targets = [
      ['smtp.gmail.com', 587], ['smtp.gmail.com', 465],
      ['smtp.gmail.com', 25], ['142.251.127.108', 587],
      ['smtp-relay.brevo.com', 587], ['smtp-relay.brevo.com', 465], ['smtp-relay.brevo.com', 25],
      ['www.google.com', 443], ['example.com', 80],
      ['api.brevo.com', 443], ['app.brevo.com', 443], ['smtp-relay.brevo.com', 443],
    ];
    const out = [];
    for (const [h, p] of targets) {
      out.push(h + ':' + p + ' => ' + await tcpTest(h, p, 8000));
    }
    res.json({ targets: out });
  })().catch(() => res.status(500).json({ error: 'smtp_diag_failed' }));
});
app.get('/api/diag/mail', requireAuth, async (req, res) => {
  if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
  try {
    /* لا نرسل بريداً بمجرد طلب المسار: الإرسال مقصود ومصرّح به بمعلمة send=1
     * صراحةً من المدير، وبلا أي كشف للمفتاح/المستخدم/الطول. */
    const configured = !!(MAIL_HOST && MAIL_USER && (MAIL_PASS || MAIL_API_KEY));
    const out = { configured };
    if (req.query.send === '1' && configured) {
      const sent = await sendResetEmail('nassser8@gmail.com', 'TEST' + Date.now() % 100000, 10);
      out.sent = !!sent;
      if (!sent) {
        console.warn('[diag:mail] إرسال تشخيصي فشل');
        out.error = 'send_failed';
      }
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: 'mail_diag_failed' });
  }
});
app.get('/api/diag/teacher-dup', requireAuth, async (req, res) => {
  if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
  if (rateLimit('diag-teacher-dup', 10, 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
  try {
    const r = await db.pool.query(`SELECT id, school, username, name, role, active, first_login, granted FROM users WHERE school='GIRLS' AND role IN ('TEACHER','ADMIN','AGENT') ORDER BY username`);
    res.json({ total: r.rows.length, rows: r.rows });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e) }); }
});

// تشخيص المزامنة: آخر عمليات الرفع (ناجحة أو مرفوضة) مع السبب ومَن أرسلها —
// يُعرف منه أي معلمةٍ لم يصل حفظها ولماذا (403 انتظار كلمة مرور / 409 / 429 ...).
app.get('/api/diag/sync-audit', requireAuth, async (req, res) => {
  if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
  if (rateLimit('diag-sync-audit', 20, 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
  try {
    const school = req.query.school ? String(req.query.school) : null;
    const rows = await db.listSyncAudit(req.query.limit, school);
    res.json({ ok: true, count: rows.length, rows });
  } catch (e) { console.error(e); res.status(500).json({ error: String(e) }); }
});

app.get('/api/diag/db', requireAuth, async (req, res) => {
  if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
  if (rateLimit('diag-db', 10, 60 * 1000, req)) return res.status(429).json({ error: 'rate_limited' });
  try {
    const r = await db.pool.query('SELECT current_database() AS db, current_user AS usr, (SELECT count(*) FROM users) AS users');
    res.json({ ...r.rows[0], webroot: process.env.WEBROOT || '', root: ROOT, cwd: process.cwd(), hasIndex: staticHasIndex(ROOT) });
  } catch (e) {
    res.json({ error: e.message });
  }
});

// نقطة تشخيص مؤقتة للمدير فقط — قراءة محدودة للحسابين المطلوبين دون أسرار.
app.get('/api/diag/orphan-accounts', requireAuth, async (req, res) => {
  if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
  if (rateLimit('diag-orphan-accounts', 10, 60 * 1000, req))
    return res.status(429).json({ error: 'rate_limited' });
  try {
    const rows = await db.findDiagnosticUsers(['noura2', 'nwrh']);
    res.json({
      ok: true,
      rows: rows.map(row => ({
        id: row.id,
        username: row.username,
        school: row.school,
        role: row.role,
        active: row.active,
        name: row.name,
        schoolDataUserExists: row.school_data_user_exists === true,
        schoolDataStudentExists: row.school_data_student_exists === true,
      })),
    });
  } catch (e) {
    console.error('[diag-orphan-accounts]', e);
    res.status(500).json({ error: 'db' });
  }
});

app.use((req,res,next)=>{
  const p = (req.path || '').split('?')[0];
  if (p === '/' || p === '/index.html' || p === '/sw.js' || p === '/manifest.webmanifest')
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  next();
});

// نقطة مؤقتة لإصلاح school في جدول users (تُشغّل مرة واحدة ثم تُحذف)
app.post('/api/admin/fix-user-school', requireAuth, (req, res) => {
  if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
  const { userId, newSchool } = req.body || {};
  if (!userId || !newSchool) return res.status(400).json({ error: 'missing userId/newSchool' });
  db.pool.query('UPDATE users SET school = $1 WHERE id = $2 RETURNING id, school', [newSchool, userId])
    .then(r => {
      if (!r.rows.length) return res.status(404).json({ error: 'user not found' });
      res.json({ ok: true, user: r.rows[0] });
    })
    .catch(e => { console.error('[fix-user-school]', e); res.status(500).json({ error: 'db' }); });
});

// نقطة مؤقتة: إنشاء/إصلاح مدير قسم البنات (تُستدعى مرة واحدة ثم تُحذف).
// محمية بنفس نمط مسارات الإدارة في المشروع: requireAuth + role ADMIN فقط.
// ملاحظة: هذه النقطة تنشئ حساب ADMIN بكلمة مرور مُضمَّنة، فبلا حماية كان أي
// زائر قادراً على إنشاء/إعادة تعيين حساب المدير عبر الإنترنت.
app.post('/api/ops/ensure-girls-admin', requireAuth, async (req, res) => {
  try {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const bcrypt = require('bcryptjs');
    const hash = await bcrypt.hash('a1111111', 10);
    const r = await db.pool.query(
      `INSERT INTO users (id, school, name, email, username, password_hash, role, active, first_login, granted, data)
       VALUES ($1,'GIRLS','مدير النظام','nasser8@gmail.com','admin',$2,'ADMIN',true,false,true,'{}')
       ON CONFLICT (username) DO UPDATE SET school='GIRLS', password_hash=EXCLUDED.password_hash,
         role='ADMIN', active=true, granted=true, first_login=false
       RETURNING id, school, username, role`,
      ['id_admin_seed', hash]);
    res.json({ ok: true, admin: r.rows[0] });
  } catch (e) { console.error('[ensure-girls-admin]', e); res.status(500).json({ error: 'db' }); }
});

// نقطة مؤقتة: تنظيف بيانات قسم البنات على مستوى القاعدة مباشرة (campus=GIRLS،
// حذف الفصول الميتة والمواد المكررة بلا طلاب). تُستدعى مرة واحدة ثم تُحذف.
app.post('/api/ops/clean-girls', requireAuth, async (req, res) => {
  try {
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    // على الصف المقفول (BEGIN + SELECT..FOR UPDATE) — نفس سبب تحديث المستخدمين أعلاه:
    // لا تُحسب الإحصاءات على لقطة أقدم مما سيُكتب فعلاً.
    const out = await db.mutateSchoolData('GIRLS', async (d) => {
    if (!d) return { changed: false, value: null };
    let data = d;
    const studentCounts = {};
    for (const s of (d.students || [])) {
      if (s && s.active !== false && s.classId) studentCounts[s.classId] = (studentCounts[s.classId] || 0) + 1;
    }
    // الفصول: حذف الميتة/الفارغة، وتحويل البقية إلى GIRLS
    const keepCls = [];
    for (const c of (d.classes || [])) {
      if (!c) continue;
      if (c.deleted) continue;
      if ((studentCounts[c.id] || 0) === 0) continue;
      c.campus = 'GIRLS';
      delete c.deleted;
      keepCls.push(c);
    }
    const keepGradeIds = new Set(keepCls.map(c => c.gradeId).filter(Boolean));
    // المواد: الإبقاء على مادة واحدة لكل اسم (الأولى) واستبدال معرفات الفصول بنفس المعرف
    const gradeByName = {};
    const keepGrades = [];
    for (const g of (d.grades || [])) {
      if (!g) continue;
      if (g.deleted) continue;
      const nm = g.name;
      if (gradeByName[nm]) {
        gradeByName[nm].aliases = gradeByName[nm].aliases || [];
        gradeByName[nm].aliases.push(g.id);
        continue;
      }
      const g2 = JSON.parse(JSON.stringify(g));
      g2.aliases = g2.aliases || [];
      g2.aliases.push(g.id);
      gradeByName[nm] = g2;
    }
    const gradeIdMap = {};
    for (const g of Object.values(gradeByName)) {
      const primary = g.id;
      for (const a of g.aliases) gradeIdMap[a] = primary;
    }
    for (const c of keepCls) {
      const mapped = gradeIdMap[c.gradeId] || c.gradeId;
      c.gradeId = mapped;
      delete c.deleted;
    }
    for (const g of Object.values(gradeByName)) keepGrades.push(g);
    // تحديث مزامنة students -> classes غير مطلوبة هنا (لا نلمس classId)
    d.classes = keepCls;
    d.grades = keepGrades;
    // إزالة تكرار المعلمات عبر الدالة المركزية (تومبستون لاصق + إعادة توجيه المرجعات)
    const normRes = await normalizeTeacherDuplicates('GIRLS', d);
    return { changed: true, value: {
      classes: keepCls.length,
      grades: keepGrades.length,
      students: (d.students || []).length,
      users: (d.users || []).filter(u => u && u.deleted !== true).length,
      tombstones: (d.users || []).filter(u => u && u.deleted).length,
      remapped: normRes.remapped,
      dropped: normRes.dropped,
    } };
    });
    if (!out.written) return res.json({ ok: false, error: 'no data', reason: out.reason });
    res.json({ ok: true, ...out.value });
  } catch (e) { console.error('[clean-girls]', e); res.status(500).json({ error: String(e && e.message || e) }); }
});

// موافقة واتساب الفردية: إرسال من واجهة ولي الأمر فقط (بلا حملات جماعية).
app.post('/api/wa/consent', requireAuth, async (req, res) => {
  try {
    const school = db.SCHOOLS[0];
    const uid = req.session.user_id;
    if (!wa.canBroadcast(req.session, school) && !isGuardianPhoneEditor(uid)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const body = req.body || {};
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    const value = body.value === true;
    if (!ids.length) return res.status(400).json({ error: 'invalid' });
    const idSet = new Set(ids);
    const now = Date.now();
    const out = await db.mutateSchoolData(school, (d) => {
      if (!d || !Array.isArray(d.students)) return { changed: false, value: 0 };
      let n = 0;
      for (const s of d.students) {
        if (!s || !idSet.has(String(s.id))) continue;
        if (s.waConsent === value) continue;
        s.waConsent = value;
        s.waConsentAt = now;
        s.waConsentBy = uid;
        n++;
      }
      return { changed: n > 0, value: n };
    });
    res.json({ ok: true, updated: out.value || 0, value });
  } catch (e) { fail(res)(e); }
});

/* ===== إعلانات المدرسة — API مستقل لكل قسم بصلاحيات خادم صارمة ===== */
function todayAnnouncementDate() {
  return new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);
}
function stripAnnouncementAttachment(a) {
  if (!a) return a;
  return {
    id: a.id, school: a.school, title: a.title, body: a.body,
    category: a.category, pinned: !!a.pinned, status: a.status,
    targetType: a.targetType, targetValue: a.targetValue,
    startDate: a.startDate, endDate: a.endDate,
    attachmentName: a.attachmentName || '', attachmentType: a.attachmentType || '',
    hasAttachment: !!a.attachmentData,
    createdBy: a.createdBy || '', createdByName: a.createdByName || '',
    createdAt: a.createdAt, updatedAt: a.updatedAt,
  };
}
async function resolveStudentAnnouncementContext(school, session) {
  const rec = await db.getSchoolData(school);
  const data = (rec && rec.data) ? rec.data : {};
  const students = Array.isArray(data.students) ? data.students : [];
  const grades = Array.isArray(data.grades) ? data.grades : [];
  const classes = Array.isArray(data.classes) ? data.classes : [];
  const uid = String((session && (session.user_id || session.userId)) || '').trim();
  const uname = String((session && session.username) || '').trim().toLowerCase();
  const extraSid = String((session && session.data && session.data.studentId) || '').trim();
  const student = students.find(s => s && (
    (uid && String(s.id) === uid) ||
    (extraSid && String(s.id) === extraSid) ||
    (uname && s.username && String(s.username).trim().toLowerCase() === uname)
  )) || null;
  const gradeMap = {};
  grades.forEach(g => { if (g && g.id) gradeMap[g.id] = g; });
  const classMap = {};
  classes.forEach(c => { if (c && c.id) classMap[c.id] = c; });
  return { data, student, gradeMap, classMap, uid };
}
function studentMatchesAnnouncement(ann, ctx) {
  if (!ann) return false;
  if (String(ann.targetType || 'all') === 'all') return true;
  if (!ctx || !ctx.student) return false;
  return schoolAnn.matchesTarget(ann, ctx.student, ctx.gradeMap, ctx.classMap);
}
function checkAnnouncementSchoolAccess(req, res) {
  const reqSchool = String(req.params.school || '').toUpperCase();
  const school = db.SCHOOLS[0];
  if (reqSchool !== school || !schoolAccess(req.session, school)) {
    res.status(403).json({ error: 'forbidden' });
    return null;
  }
  return school;
}

app.get('/api/announcements/:school', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    const role = req.session.role;
    if (role !== 'ADMIN' && role !== 'STUDENT') return res.status(403).json({ error: 'forbidden' });
    const rows = await db.listSchoolAnnouncements(school);
    if (role === 'ADMIN') {
      return res.json({ ok: true, announcements: schoolAnn.sortAnnouncements(rows).map(stripAnnouncementAttachment) });
    }
    const ctx = await resolveStudentAnnouncementContext(school, req.session);
    const today = todayAnnouncementDate();
    const visible = rows.filter(a =>
      schoolAnn.isAnnouncementActiveOnDate(a, today) &&
      studentMatchesAnnouncement(a, ctx)
    );
    const viewKey = (ctx.student && ctx.student.id) || ctx.uid;
    const viewedIds = new Set(viewKey ? await db.listStudentAnnouncementViewIds(school, viewKey) : []);
    const list = schoolAnn.sortAnnouncements(visible).map(a =>
      Object.assign(stripAnnouncementAttachment(a), { viewed: viewedIds.has(a.id) })
    );
    res.json({ ok: true, announcements: list });
  })().catch(fail(res));
});

app.get('/api/announcements/:school/:id', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    const role = req.session.role;
    if (role !== 'ADMIN' && role !== 'STUDENT') return res.status(403).json({ error: 'forbidden' });
    const ann = await db.getSchoolAnnouncement(school, req.params.id);
    if (!ann) return res.status(404).json({ error: 'not_found' });
    if (role === 'STUDENT') {
      const ctx = await resolveStudentAnnouncementContext(school, req.session);
      const today = todayAnnouncementDate();
      if (!schoolAnn.isAnnouncementActiveOnDate(ann, today) || !studentMatchesAnnouncement(ann, ctx)) {
        return res.status(403).json({ error: 'forbidden' });
      }
    }
    res.json({ ok: true, announcement: ann });
  })().catch(fail(res));
});

app.post('/api/announcements/:school', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const v = schoolAnn.validateAnnouncementPayload(req.body);
    if (!v.ok) return res.status(400).json({ error: v.error });
    const id = 'ann_' + crypto.randomBytes(8).toString('hex');
    const created = await db.createSchoolAnnouncement(Object.assign({
      id, school, createdBy: req.session.user_id || req.session.userId || '', createdByName: req.session.name || '',
    }, v.value));
    res.json({ ok: true, announcement: stripAnnouncementAttachment(created) });
  })().catch(fail(res));
});

app.put('/api/announcements/:school/:id', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const existing = await db.getSchoolAnnouncement(school, req.params.id);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    const body = req.body || {};
    const merged = Object.assign({}, existing, body);
    if (body.removeAttachment) {
      merged.attachment = null;
    } else if (!Object.prototype.hasOwnProperty.call(body, 'attachment')) {
      merged.attachment = existing.attachmentData
        ? { name: existing.attachmentName, type: existing.attachmentType, data: existing.attachmentData }
        : null;
    }
    const v = schoolAnn.validateAnnouncementPayload(merged);
    if (!v.ok) return res.status(400).json({ error: v.error });
    const updated = await db.updateSchoolAnnouncement(school, req.params.id, v.value);
    res.json({ ok: true, announcement: stripAnnouncementAttachment(updated) });
  })().catch(fail(res));
});

app.delete('/api/announcements/:school/:id', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const ok = await db.deleteSchoolAnnouncement(school, req.params.id);
    if (!ok) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true, deleted: true });
  })().catch(fail(res));
});

app.post('/api/announcements/:school/:id/view', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    if (req.session.role !== 'STUDENT') return res.status(403).json({ error: 'forbidden' });
    const ann = await db.getSchoolAnnouncement(school, req.params.id);
    if (!ann) return res.status(404).json({ error: 'not_found' });
    const ctx = await resolveStudentAnnouncementContext(school, req.session);
    const today = todayAnnouncementDate();
    if (!schoolAnn.isAnnouncementActiveOnDate(ann, today) || !studentMatchesAnnouncement(ann, ctx)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const cls = (ctx.student && ctx.student.classId) ? ctx.classMap[ctx.student.classId] : null;
    const view = await db.recordSchoolAnnouncementView({
      announcementId: ann.id,
      school,
      studentId: (ctx.student && ctx.student.id) || ctx.uid,
      studentName: (ctx.student && ctx.student.name) || req.session.name || '',
      className: cls ? cls.name : '',
    });
    res.json({ ok: true, view });
  })().catch(fail(res));
});

app.get('/api/announcements/:school/:id/views', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });
    const ann = await db.getSchoolAnnouncement(school, req.params.id);
    if (!ann) return res.status(404).json({ error: 'not_found' });
    const views = await db.listSchoolAnnouncementViews(school, ann.id);
    const rec = await db.getSchoolData(school);
    const data = (rec && rec.data) ? rec.data : {};
    const students = Array.isArray(data.students) ? data.students : [];
    const grades = Array.isArray(data.grades) ? data.grades : [];
    const classes = Array.isArray(data.classes) ? data.classes : [];
    const classMap = {};
    classes.forEach(c => { if (c && c.id) classMap[c.id] = c; });
    const targeted = schoolAnn.resolveTargetedStudents(ann, students, grades, classes);
    const viewedSet = new Set(views.map(v => String(v.studentId)));
    const notViewed = targeted
      .filter(s => s && !viewedSet.has(String(s.id)))
      .map(s => ({
        studentId: s.id,
        studentName: s.name || '',
        className: (s.classId && classMap[s.classId] && classMap[s.classId].name) || '',
      }));
    res.json({
      ok: true,
      announcementId: ann.id,
      totalTargeted: targeted.length,
      viewedCount: views.length,
      notViewedCount: notViewed.length,
      views,
      notViewed,
    });
  })().catch(fail(res));
});

/* ===== الخطة الأسبوعية — API موحد بصلاحيات صارمة ===== */
function isWeeklyPlanManagerRole(role) {
  return role === 'ADMIN' || role === 'AGENT' || role === 'SCHOOL_AGENT';
}
function canAccessWeeklyPlan(role, uid, studentCtx, plan) {
  if (!plan) return false;
  if (isWeeklyPlanManagerRole(role)) return true;
  if (role === 'TEACHER') return String(plan.teacherId) === String(uid);
  if (role === 'STUDENT') {
    return plan.status === 'published' && studentCtx && studentCtx.student && String(studentCtx.student.classId || '') === String(plan.classId);
  }
  return false;
}
function teacherAssignedElementaryClassIds(schoolData, uid) {
  return weeklyPlans.extractTeacherAssignments(schoolData || {}, uid, { elementaryOnly: true }).classIds;
}

app.get('/api/weekly-plans/:school', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    const role = req.session.role;
    const uid = String(req.session.user_id || req.session.userId || '');
    if (!isWeeklyPlanManagerRole(role) && role !== 'TEACHER' && role !== 'STUDENT') return res.status(403).json({ error: 'forbidden' });

    const weeks = await db.listWeeklyPlanWeeks(school);
    const reqWeek = weeklyPlans.normalizeDateStr(req.query && req.query.weekStart);
    const weekStart = reqWeek || (weeks[0] && weeks[0].weekStart) || weeklyPlans.currentSundayKey();

    if (role === 'STUDENT') {
      const ctx = await resolveStudentAnnouncementContext(school, req.session);
      const classId = ctx.student && ctx.student.classId ? String(ctx.student.classId) : '';
      if (!classId || !weeklyPlans.isElementaryClass(ctx.data || {}, classId)) {
        return res.status(403).json({ error: 'elementary_only' });
      }
      const stuId = (ctx.student && ctx.student.id) || uid;
      const allClassPub = await db.listWeeklyPlans(school, { classId, status: 'published' });
      const schoolData = ctx.data || {};
      const weekMap = new Map();
      for (const p of allClassPub) {
        const sun = weeklyPlans.sundayOfDateStr(p.weekStart) || p.weekStart;
        if (!sun) continue;
        const prev = weekMap.get(sun) || { weekStart: sun, weekLabel: '', planCount: 0 };
        if (!prev.weekLabel && p.weekLabel) prev.weekLabel = p.weekLabel;
        prev.planCount++;
        weekMap.set(sun, prev);
      }
      for (const a of (Array.isArray(schoolData.assignments) ? schoolData.assignments : [])) {
        if (!a || a.deleted || String(a.classId || '') !== classId || !a.date) continue;
        if (!weeklyPlans.dayKeyOfIsoDate(a.date)) continue;
        const sun = weeklyPlans.sundayOfDateStr(a.date);
        if (!sun) continue;
        if (!weekMap.has(sun)) weekMap.set(sun, { weekStart: sun, weekLabel: '', planCount: 1 });
      }
      const classWeeks = Array.from(weekMap.values()).sort((a, b) => String(b.weekStart).localeCompare(String(a.weekStart)));
      const curSun = weeklyPlans.currentSundayKey();
      const targetWeek = reqWeek
        ? (weeklyPlans.sundayOfDateStr(reqWeek) || reqWeek)
        : (weekMap.has(curSun) ? curSun : ((classWeeks[0] && classWeeks[0].weekStart) || curSun));

      const stripped = allClassPub.map(weeklyPlans.stripPlanAttachments);
      const unified = weeklyPlans.aggregateUnifiedStudentPlan(stripped, classId, targetWeek);
      const assignRes = weeklyPlans.extractClassAssignmentsForWeek(schoolData, classId, targetWeek, stuId);
      const dayOrder = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4 };
      const allTasks = [...unified.tasks, ...assignRes.tasks].sort((a, b) => {
        const da = dayOrder[a.dayKey] != null ? dayOrder[a.dayKey] : 9;
        const db = dayOrder[b.dayKey] != null ? dayOrder[b.dayKey] : 9;
        if (da !== db) return da - db;
        const sc = String(a.subject || '').localeCompare(String(b.subject || ''), 'ar');
        if (sc !== 0) return sc;
        return String(a.teacherName || '').localeCompare(String(b.teacherName || ''), 'ar');
      });
      const allSubjects = Array.from(new Set([...unified.subjects, ...assignRes.subjects])).sort((a, b) => a.localeCompare(b, 'ar'));
      const progRows = await db.listStudentWeeklyProgress(school, stuId);
      const progress = Object.assign({}, assignRes.completedKeys);
      const progressMeta = {};
      progRows.forEach(r => {
        const k = r.planId + '|' + r.itemId;
        progress[k] = !!r.completed;
        progressMeta[k] = { updatedByName: r.updatedByName || '', completedAt: r.completedAt || null };
      });
      return res.json({
        ok: true,
        weekStart: targetWeek,
        weeks: classWeeks,
        classId,
        plans: unified.plans,
        tasks: allTasks,
        subjects: allSubjects,
        progress,
        progressMeta,
      });
    }

    if (role === 'TEACHER') {
      const rec = await db.getSchoolData(school);
      const schoolData = (rec && rec.data) || {};
      const elemClassIds = teacherAssignedElementaryClassIds(schoolData, uid);
      if (elemClassIds.size === 0) return res.status(403).json({ error: 'elementary_teachers_only' });
      const targetSun = weeklyPlans.sundayOfDateStr(weekStart) || weekStart;
      const rawPlans = await db.listWeeklyPlans(school, { teacherId: uid });
      const filtered = rawPlans
        .filter(p => elemClassIds.has(String(p.classId)) && (weeklyPlans.sundayOfDateStr(p.weekStart) || p.weekStart) === targetSun)
        .map(weeklyPlans.stripPlanAttachments);
      return res.json({ ok: true, weekStart: targetSun, weeks, plans: filtered });
    }

    const rec = await db.getSchoolData(school);
    const schoolData = (rec && rec.data) ? rec.data : {};
    const targetSun = weeklyPlans.sundayOfDateStr(weekStart) || weekStart;
    const rawPlans = await db.listWeeklyPlans(school, {});
    const weekPlans = rawPlans.filter(p => (weeklyPlans.sundayOfDateStr(p.weekStart) || p.weekStart) === targetSun);
    const stripped = weekPlans.map(weeklyPlans.stripPlanAttachments);
    const coverage = weeklyPlans.buildAdminCoverageSummary(schoolData, stripped, targetSun);
    res.json({ ok: true, weekStart: targetSun, weeks, plans: stripped, coverage });
  })().catch(fail(res));
});

app.get('/api/weekly-plans/:school/:id', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    const role = req.session.role;
    const uid = String(req.session.user_id || req.session.userId || '');
    const plan = await db.getWeeklyPlan(school, req.params.id);
    if (!plan) return res.status(404).json({ error: 'not_found' });
    const ctx = role === 'STUDENT' ? await resolveStudentAnnouncementContext(school, req.session) : null;
    if (!canAccessWeeklyPlan(role, uid, ctx, plan)) return res.status(403).json({ error: 'forbidden' });
    if (role === 'TEACHER') {
      const rec = await db.getSchoolData(school);
      if (!teacherAssignedElementaryClassIds(rec && rec.data, uid).has(String(plan.classId))) {
        return res.status(403).json({ error: 'elementary_teachers_only' });
      }
    } else if (role === 'STUDENT' && !weeklyPlans.isElementaryClass(ctx && ctx.data, plan.classId)) {
      return res.status(403).json({ error: 'elementary_only' });
    }
    res.json({ ok: true, plan });
  })().catch(fail(res));
});

app.get('/api/weekly-plans/:school/:id/attachment/:itemId', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    const role = req.session.role;
    const uid = String(req.session.user_id || req.session.userId || '');
    const plan = await db.getWeeklyPlan(school, req.params.id);
    if (!plan) return res.status(404).json({ error: 'not_found' });
    const ctx = role === 'STUDENT' ? await resolveStudentAnnouncementContext(school, req.session) : null;
    if (!canAccessWeeklyPlan(role, uid, ctx, plan)) return res.status(403).json({ error: 'forbidden' });
    if (role === 'TEACHER') {
      const rec = await db.getSchoolData(school);
      if (!teacherAssignedElementaryClassIds(rec && rec.data, uid).has(String(plan.classId))) {
        return res.status(403).json({ error: 'elementary_teachers_only' });
      }
    } else if (role === 'STUDENT' && !weeklyPlans.isElementaryClass(ctx && ctx.data, plan.classId)) {
      return res.status(403).json({ error: 'elementary_only' });
    }
    const item = (plan.items || []).find(it => String(it.id) === String(req.params.itemId));
    if (!item || !item.attachmentData) return res.status(404).json({ error: 'not_found' });
    res.json({
      ok: true,
      attachmentName: item.attachmentName || 'attachment',
      attachmentType: item.attachmentType || '',
      attachmentData: item.attachmentData,
    });
  })().catch(fail(res));
});

app.post('/api/weekly-plans/:school', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    const role = req.session.role;
    const uid = String(req.session.user_id || req.session.userId || '');
    if (role !== 'TEACHER' && !isWeeklyPlanManagerRole(role)) return res.status(403).json({ error: 'forbidden' });
    const v = weeklyPlans.validateWeeklyPlanPayload(req.body);
    if (!v.ok) return res.status(400).json({ error: v.error });
    const rec = await db.getSchoolData(school);
    const schoolData = (rec && rec.data) || {};
    if (!weeklyPlans.isElementaryClass(schoolData, v.value.classId)) {
      return res.status(403).json({ error: 'elementary_classes_only' });
    }
    if (role === 'TEACHER') {
      const assigned = weeklyPlans.extractTeacherAssignments(schoolData, uid, { elementaryOnly: true });
      if (!assigned.classIds.has(String(v.value.classId))) {
        return res.status(403).json({ error: 'class_not_assigned' });
      }
    }
    const teacherId = (isWeeklyPlanManagerRole(role) && req.body && req.body.teacherId) ? String(req.body.teacherId) : uid;
    const teacherName = (isWeeklyPlanManagerRole(role) && req.body && req.body.teacherName) ? String(req.body.teacherName) : (req.session.name || '');
    const id = 'wp_' + crypto.randomBytes(8).toString('hex');
    const saved = await db.upsertWeeklyPlan(Object.assign({
      id, school, teacherId, teacherName,
    }, v.value));
    res.json({ ok: true, plan: weeklyPlans.stripPlanAttachments(saved) });
  })().catch(fail(res));
});

app.put('/api/weekly-plans/:school/:id', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    const role = req.session.role;
    const uid = String(req.session.user_id || req.session.userId || '');
    if (role !== 'TEACHER' && !isWeeklyPlanManagerRole(role)) return res.status(403).json({ error: 'forbidden' });
    const existing = await db.getWeeklyPlan(school, req.params.id);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    if (role === 'TEACHER' && String(existing.teacherId) !== uid) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const v = weeklyPlans.validateWeeklyPlanPayload(Object.assign({}, existing, req.body || {}));
    if (!v.ok) return res.status(400).json({ error: v.error });
    const rec = await db.getSchoolData(school);
    const schoolData = (rec && rec.data) || {};
    if (!weeklyPlans.isElementaryClass(schoolData, v.value.classId)) {
      return res.status(403).json({ error: 'elementary_classes_only' });
    }
    if (role === 'TEACHER') {
      const assigned = weeklyPlans.extractTeacherAssignments(schoolData, uid, { elementaryOnly: true });
      if (!assigned.classIds.has(String(v.value.classId))) {
        return res.status(403).json({ error: 'class_not_assigned' });
      }
    }
    const updated = await db.updateWeeklyPlanById(school, req.params.id, v.value);
    res.json({ ok: true, plan: weeklyPlans.stripPlanAttachments(updated) });
  })().catch(fail(res));
});

app.delete('/api/weekly-plans/:school/:id', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    const role = req.session.role;
    const uid = String(req.session.user_id || req.session.userId || '');
    if (role !== 'TEACHER' && !isWeeklyPlanManagerRole(role)) return res.status(403).json({ error: 'forbidden' });
    const existing = await db.getWeeklyPlan(school, req.params.id);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    if (role === 'TEACHER') {
      if (String(existing.teacherId) !== uid) return res.status(403).json({ error: 'forbidden' });
      const rec = await db.getSchoolData(school);
      if (!teacherAssignedElementaryClassIds(rec && rec.data, uid).has(String(existing.classId))) {
        return res.status(403).json({ error: 'elementary_teachers_only' });
      }
    }
    await db.deleteWeeklyPlan(school, req.params.id);
    res.json({ ok: true, deleted: true });
  })().catch(fail(res));
});

app.post('/api/weekly-plans/:school/:id/items/:itemId/progress', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    // تسجيل إنجاز المهام في الخطة الأسبوعية مقتصر على المعلم صاحب المادة والخطة فقط
    if (req.session.role !== 'TEACHER') return res.status(403).json({ error: 'forbidden' });
    const uid = String(req.session.user_id || req.session.userId || '');
    const plan = await db.getWeeklyPlan(school, req.params.id);
    if (!plan) return res.status(404).json({ error: 'not_found' });
    if (String(plan.teacherId) !== uid) return res.status(403).json({ error: 'forbidden' });

    const itemExists = (plan.items || []).some(it => String(it.id) === String(req.params.itemId));
    if (!itemExists) return res.status(404).json({ error: 'item_not_found' });

    const rec = await db.getSchoolData(school);
    const schoolData = (rec && rec.data) ? rec.data : {};
    if (!teacherAssignedElementaryClassIds(schoolData, uid).has(String(plan.classId))) return res.status(403).json({ error: 'class_not_assigned' });

    const stuName = (s) => String((s && (s.fullName || s.name || s.studentName)) || '').trim();
    const classStudents = (Array.isArray(schoolData.students) ? schoolData.students : [])
      .filter(s => s && !s.deleted && s.active !== false && String(s.classId || '') === String(plan.classId));
    const completed = !(req.body && req.body.completed === false);
    const updatedByName = req.session.name || plan.teacherName || '';

    if (req.body && req.body.bulkAll === true) {
      const updatedCount = await db.setWeeklyPlanItemProgressBulk({
        planId: plan.id,
        itemId: req.params.itemId,
        school,
        students: classStudents.map(s => ({ id: s.id, name: stuName(s), fullName: stuName(s) })),
        completed,
        updatedBy: uid,
        updatedByName,
      });
      return res.json({ ok: true, bulkAll: true, updatedCount });
    }

    const targetStuId = String((req.body && req.body.studentId) || '').trim();
    if (!targetStuId) return res.status(400).json({ error: 'student_required' });
    const targetStu = classStudents.find(s => String(s.id) === targetStuId);
    if (!targetStu) return res.status(403).json({ error: 'student_not_in_class' });

    const row = await db.setWeeklyPlanItemProgress({
      planId: plan.id,
      itemId: req.params.itemId,
      school,
      studentId: targetStu.id,
      studentName: stuName(targetStu),
      completed,
      updatedBy: uid,
      updatedByName,
    });
    res.json({ ok: true, progress: row });
  })().catch(fail(res));
});

app.get('/api/weekly-plans/:school/:id/progress', requireAuth, (req, res) => {
  (async () => {
    const school = checkAnnouncementSchoolAccess(req, res);
    if (!school) return;
    const role = req.session.role;
    const uid = String(req.session.user_id || req.session.userId || '');
    if (role !== 'TEACHER' && !isWeeklyPlanManagerRole(role)) return res.status(403).json({ error: 'forbidden' });
    const plan = await db.getWeeklyPlan(school, req.params.id);
    if (!plan) return res.status(404).json({ error: 'not_found' });
    if (role === 'TEACHER' && String(plan.teacherId) !== uid) return res.status(403).json({ error: 'forbidden' });
    const rec = await db.getSchoolData(school);
    const data = (rec && rec.data) ? rec.data : {};
    if (role === 'TEACHER' && !teacherAssignedElementaryClassIds(data, uid).has(String(plan.classId))) {
      return res.status(403).json({ error: 'elementary_teachers_only' });
    }
    const progress = await db.listPlanWeeklyProgress(school, plan.id);
    const stuName = (s) => String((s && (s.fullName || s.name || s.studentName)) || '').trim();
    const classStudents = (Array.isArray(data.students) ? data.students : [])
      .filter(s => s && !s.deleted && s.active !== false && String(s.classId || '') === String(plan.classId))
      .map(s => ({ id: s.id, name: stuName(s), fullName: stuName(s) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
    const strippedPlan = weeklyPlans.stripPlanAttachments(plan);
    res.json({
      ok: true,
      planId: plan.id,
      subject: plan.subject,
      classId: plan.classId,
      items: strippedPlan.items || [],
      itemsCount: (plan.items || []).length,
      totalStudents: classStudents.length,
      students: classStudents,
      progress,
    });
  })().catch(fail(res));
});

app.get(['/reset-password', '/reset-password.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(ROOT, 'reset-password.html'));
});
app.get(['/verify-email', '/verify-email.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(ROOT, 'verify-email.html'));
});
app.post('/api/auth/admin/bulk-create-teachers', requireAuth, (req, res) => {
  (async () => {
    if (rateLimit('bulkCreateTeachers', 5, 15 * 60 * 1000, req)) {
      return res.status(429).json({ error: 'rate_limited' });
    }

    const school = db.SCHOOLS[0]; // GIRLS فقط؛ لا نقبل تحديد القسم من جسم الطلب.
    if (!canManageUsers(req.session, school)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    const rows = req.body && (req.body.teachers || req.body.rows);
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 200) {
      return res.status(400).json({ error: 'invalid_batch_size', max: 200 });
    }

    const normTeacherName = (value) => String(value || '')
      .normalize('NFKC')
      .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
      .replace(/[إأآٱ]/g, 'ا')
      .replace(/ى/g, 'ي')
      .replace(/ة/g, 'ه')
      .toLowerCase()
      .replace(/[^\u0600-\u06FFa-z0-9]/g, '');

    const roleOf = (row) => String(
      row.role || row.category || row['الفئة'] || row['الدور'] || ''
    ).trim();
    const isClearlyNotTeacher = (roleValue) => {
      const raw = String(roleValue || '').trim();
      if (!raw) return false;
      const upper = raw.toUpperCase();
      if (upper === 'TEACHER' || raw === 'معلم' || raw === 'معلّم' || raw === 'معلمة' || raw === 'معلّمة' || raw === 'معلمة بنات') return false;
      if (/ADMIN|AGENT|COUNSELOR|STUDENT|SCHOOL_AGENT|إدار|وكيل|موجه|طالب|مدير|محاسب/i.test(raw)) return true;
      return true;
    };
    const validEmail = (value) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(value || '').trim());

    let existingUsers = [];
    try { existingUsers = await db.listUsers(school); } catch (_) {}
    const existingTeacherNames = new Set((existingUsers || [])
      .filter(u => u && String(u.role || '').toUpperCase() === 'TEACHER')
      .map(u => normTeacherName(u.name)));
    const seenNames = new Set();
    const results = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] && typeof rows[i] === 'object' ? rows[i] : {};
      const name = String(row.name || row.fullName || row['الاسم'] || row['الاسم الكامل'] || row['اسم'] || '').trim();
      const preferredUsername = String(row.username || row.userName || row['اسم المستخدم'] || row['اسم المستخدم (اختياري)'] || '').trim();
      const password = String(row.password || row.plain_password || row['الرقم السري'] || row['كلمة المرور'] || '').trim();
      const roleValue = roleOf(row);
      const normalizedName = normTeacherName(name);

      if (!name) {
        results.push({ name: '', username: preferredUsername, status: 'failed', reason: 'missing_name' });
        continue;
      }
      if (isClearlyNotTeacher(roleValue)) {
        results.push({ name, username: preferredUsername, status: 'skipped', reason: 'not_teacher_role' });
        continue;
      }
      if (existingTeacherNames.has(normalizedName) || seenNames.has(normalizedName)) {
        results.push({ name, username: preferredUsername, status: 'skipped', reason: 'teacher_exists' });
        continue;
      }
      if (!PASSWORD_RE.test(password)) {
        results.push({ name, username: preferredUsername, status: 'failed', reason: 'invalid_password_policy' });
        continue;
      }
      if (preferredUsername && !/^[A-Za-z0-9._-]{3,32}$/.test(preferredUsername)) {
        results.push({ name, username: preferredUsername, status: 'failed', reason: 'invalid_username' });
        continue;
      }

      try {
        const username = await db.generateUsername(name, preferredUsername || name);
        if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
          results.push({ name, username, status: 'failed', reason: 'invalid_username' });
          continue;
        }
        const emailFromFile = String(row.email || row.emailAddress || row['البريد الإلكتروني'] || '').trim().toLowerCase();
        const email = validEmail(emailFromFile) ? emailFromFile : null;
        const id = 'id_' + crypto.randomBytes(8).toString('hex');
        const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

        await db.insertUser({
          id,
          school,
          name,
          email,
          username,
          password_hash: passwordHash,
          plain_password: password,
          role: 'TEACHER',
          active: true,
          first_login: true,
          granted: true,
          data: {},
        });

        const createdUser = await db.userById(id);
        if (!createdUser) throw new Error('created_user_missing');
        await appendSchoolUser(school, sendUser(createdUser, null, 'ADMIN'));

        existingTeacherNames.add(normalizedName);
        seenNames.add(normalizedName);
        results.push({
          name: createdUser.name,
          username: createdUser.username,
          password,
          email: createdUser.email || '',
          status: 'created',
        });
      } catch (error) {
        const code = String(error && (error.code || error.message) || '');
        const reason = code.includes('username') || code.includes('23505')
          ? 'username_exists'
          : 'creation_failed';
        results.push({ name, username: preferredUsername, status: 'failed', reason });
      }
    }

    const created = results.filter(r => r.status === 'created').length;
    const skipped = results.filter(r => r.status === 'skipped').length;
    const failed = results.filter(r => r.status === 'failed').length;
    return res.json({ ok: true, total: results.length, created, skipped, failed, results });
  })().catch(error => fail(res)(error));
});

app.post('/api/auth/admin/bulk-create-students', requireAuth, (req, res) => {
  (async () => {
    if (rateLimit('bulkCreateStudents', 3, 15 * 60 * 1000, req)) {
      return res.status(429).json({ error: 'rate_limited' });
    }

    const sessionSchool = String(req.session && req.session.school || '').toUpperCase();
    if (sessionSchool !== 'GIRLS') return res.status(403).json({ error: 'girls_only' });
    if (!canManageUsers(req.session, 'GIRLS')) return res.status(403).json({ error: 'forbidden' });

    const rows = req.body && req.body.students;
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 200) {
      return res.status(400).json({ error: 'invalid_batch_size', max: 200 });
    }

    const results = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      const name = String(row.name || row.fullName || '').trim();
      const studentNo = String(row.studentNo || '').trim();
      const username = String(row.username || '').trim().toLowerCase();
      const password = String(row.password || '');
      const classId = String(row.classId || '').trim();
      const grade = String(row.grade || '').trim();
      const guardianPhone = String(row.guardianPhone || '').trim();

      if (!name || !studentNo || !username || !classId || !grade || !PASSWORD_RE.test(password)) {
        results.push({ name, grade, username, status: 'failed', reason: 'invalid_fields_or_password_policy' });
        continue;
      }
      if (!/^[a-z0-9._-]{3,40}$/.test(username)) {
        results.push({ name, grade, username, status: 'failed', reason: 'invalid_username' });
        continue;
      }

      try {
        const id = require('crypto').randomUUID();
        const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
        const created = await db.createStudentAccountAndRecord({
          id, school: 'GIRLS', name, username, password, passwordHash: hash,
          email: null,
          student: {
            fullName: name, studentNo, classId, guardianName: '', guardianPhone,
            active: true, joinedAt: Date.now()
          }
        });
        results.push({ name, grade, username, status: 'created', studentId: created && created.id ? created.id : id });
      } catch (error) {
        const code = String(error && (error.code || error.message) || '');
        const reason = code.includes('username_exists') ? 'username_exists' :
          code.includes('duplicate_student') ? 'duplicate_student' :
          code.includes('student_number_exists') ? 'student_number_exists' : 'creation_failed';
        results.push({ name, grade, username, status: 'skipped', reason });
      }
    }

    const created = results.filter(r => r.status === 'created').length;
    const skipped = results.filter(r => r.status === 'skipped').length;
    const failed = results.filter(r => r.status === 'failed').length;
    return res.json({ ok: true, total: results.length, created, skipped, failed, results });
  })().catch(error => fail(res)(error));
});

app.use(express.static(ROOT, { index: 'index.html', fallthrough: true, etag: true, maxAge: 0 }));

/* ===== الأنشطة والفعاليات — API مخصص (حفظ واسترجاع من قاعدة البيانات) ===== */
app.get('/api/activities/:school', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    const rec = await db.getSchoolData(school);
    const schoolData = (rec && rec.data) ? rec.data : {};
    let activities = [];
    if (Array.isArray(schoolData.activities)) {
      activities = schoolData.activities;
    } else if (schoolData.data && Array.isArray(schoolData.data.activities)) {
      activities = schoolData.data.activities;
    }
    res.json({ ok: true, activities });
  })().catch(fail(res));
});
app.post('/api/activities/:school', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    if (req.session.role !== 'ADMIN' && req.session.role !== 'AGENT' && req.session.role !== 'COUNSELOR' && req.session.role !== 'TEACHER') return res.status(403).json({ error: 'forbidden' });
    const incoming = req.body && Array.isArray(req.body.activities) ? req.body.activities : null;
    if (!incoming) return res.status(400).json({ error: 'invalid_payload' });

    const mutRes = await db.mutateSchoolData(school, (data) => {
      const current = Array.isArray(data.activities) ? data.activities.slice() : [];
      if (incoming.length === 0 && current.length > 0 && req.session.role !== 'ADMIN') {
        return { changed: false, value: current.length };
      }

      const byId = new Map(current.map(a => [a.id, a]));
      const next = [];

      if (req.session.role === 'ADMIN' || req.session.role === 'AGENT') {
        for (const inc of incoming) {
          if (!inc || !inc.id) continue;
          const old = byId.get(inc.id);
          if (old) {
            if (!inc.requests && old.requests) inc.requests = old.requests;
            next.push(inc);
            byId.delete(inc.id);
          } else {
            next.push(inc);
          }
        }
        data.activities = next;
      } else {
        const uid = String(req.session.user_id || req.session.userId || '');
        const actorName = String(req.session.name || '').trim();
        for (const a of current) {
          const inc = incoming.find(x => x && x.id === a.id);
          if (inc && Array.isArray(inc.requests) && inc.requests.length) {
            const reqMap = new Map((a.requests || []).map(r => [r.id, r]));
            for (const r of inc.requests) {
              if (!r || !r.id) continue;
              const existing = reqMap.get(r.id);
              if (existing) {
                // لا يُسمح للمعلمة بتعديل قرار المديرة أو اعتماد مشاركتها بنفسها
                if (String(existing.teacherId || '') !== uid) continue;
                if (existing.status === 'NEEDS_INFO' && r.status === 'PENDING') {
                  reqMap.set(r.id, {
                    ...existing,
                    kind: String(r.kind || existing.kind || '').slice(0, 120),
                    description: String(r.description || existing.description || '').slice(0, 1000),
                    note: String(r.note || '').slice(0, 600),
                    attachment: r.attachment || existing.attachment || null,
                    status: 'PENDING',
                    updatedAt: new Date().toISOString(),
                    auditLog: [...(Array.isArray(existing.auditLog) ? existing.auditLog : []), {
                      action: 'RESUBMITTED', by: uid, byName: actorName, at: new Date().toISOString(), note: String(r.note || '').slice(0, 300),
                    }],
                  });
                }
              } else {
                // أي طلب جديد من معلمة يبدأ دائماً بحالة بانتظار اعتماد المديرة
                reqMap.set(r.id, {
                  id: String(r.id),
                  teacherId: uid,
                  teacherName: actorName || String(r.teacherName || ''),
                  activityId: a.id,
                  activityName: a.name || '',
                  activityDate: a.date || '',
                  kind: String(r.kind || '').slice(0, 120),
                  description: String(r.description || r.kind || '').slice(0, 1000),
                  note: String(r.note || '').slice(0, 600),
                  attachment: r.attachment || null,
                  status: 'PENDING',
                  createdAt: r.createdAt || new Date().toISOString(),
                  auditLog: [{
                    action: 'SUBMITTED', by: uid, byName: actorName, at: new Date().toISOString(), note: String(r.note || '').slice(0, 300),
                  }],
                });
              }
            }
            a.requests = Array.from(reqMap.values());
          }
        }
        data.activities = current;
      }

      return { changed: true, value: data.activities.length };
    });

    res.json({ ok: true, count: mutRes.value, ts: mutRes.ts });
  })().catch(fail(res));
});

app.post('/api/activities/:school/:id/requests', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    if (req.session.role !== 'TEACHER' && req.session.role !== 'COUNSELOR') return res.status(403).json({ error: 'forbidden' });

    const uid = String(req.session.user_id || req.session.userId || '');
    const actorName = String(req.session.name || '').trim();
    const body = req.body || {};
    const kind = String(body.kind || '').trim().slice(0, 120);
    const description = String(body.description || '').trim().slice(0, 1000);
    const note = String(body.note || '').trim().slice(0, 600);
    if (!kind && !description) return res.status(400).json({ error: 'description_required' });

    let attachment = null;
    if (body.attachment && typeof body.attachment === 'object' && body.attachment.data) {
      const dataStr = String(body.attachment.data || '');
      if (dataStr.length > 4 * 1024 * 1024) return res.status(400).json({ error: 'attachment_too_large' });
      attachment = {
        name: String(body.attachment.name || 'attachment').slice(0, 140),
        type: String(body.attachment.type || 'application/octet-stream').slice(0, 80),
        data: dataStr,
      };
    }

    let savedReq = null;
    let errorCode = null;
    const now = new Date().toISOString();

    await db.mutateSchoolData(school, (data) => {
      const acts = Array.isArray(data.activities) ? data.activities : [];
      const act = acts.find(x => x && String(x.id) === String(req.params.id));
      if (!act) { errorCode = 'not_found'; return { changed: false }; }
      act.requests = Array.isArray(act.requests) ? act.requests : [];

      const activeBlocking = act.requests.find(r => r && String(r.teacherId) === uid && (r.status === 'PENDING' || r.status === 'APPROVED'));
      if (activeBlocking) { errorCode = 'already_exists'; return { changed: false }; }

      const needsInfoReq = act.requests.find(r => r && String(r.teacherId) === uid && r.status === 'NEEDS_INFO');
      if (needsInfoReq) {
        needsInfoReq.kind = kind || needsInfoReq.kind || description;
        needsInfoReq.description = description || kind || needsInfoReq.description || '';
        needsInfoReq.note = note;
        if (attachment) needsInfoReq.attachment = attachment;
        needsInfoReq.status = 'PENDING';
        needsInfoReq.updatedAt = now;
        needsInfoReq.auditLog = Array.isArray(needsInfoReq.auditLog) ? needsInfoReq.auditLog : [];
        needsInfoReq.auditLog.push({ action: 'RESUBMITTED', by: uid, byName: actorName, at: now, note });
        savedReq = needsInfoReq;
      } else {
        savedReq = {
          id: 'req_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          teacherId: uid,
          teacherName: actorName || 'معلمة',
          activityId: act.id,
          activityName: act.name || '',
          activityDate: act.date || '',
          kind: kind || description,
          description: description || kind,
          note,
          attachment,
          status: 'PENDING',
          createdAt: now,
          auditLog: [{ action: 'SUBMITTED', by: uid, byName: actorName, at: now, note }],
        };
        act.requests.push(savedReq);
      }
      act._v = (typeof act._v === 'number' ? act._v : 0) + 1;
      return { changed: true, value: act.requests.length };
    });

    if (errorCode === 'not_found') return res.status(404).json({ error: 'not_found' });
    if (errorCode === 'already_exists') return res.status(409).json({ error: 'request_already_exists' });
    res.json({ ok: true, request: savedReq });
  })().catch(fail(res));
});

app.post('/api/activities/:school/:id/requests/:reqId/decision', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    // الاعتماد والرفض والإعادة للاستكمال من صلاحيات المديرة فقط
    if (req.session.role !== 'ADMIN') return res.status(403).json({ error: 'forbidden' });

    const uid = String(req.session.user_id || req.session.userId || '');
    const adminName = String(req.session.name || 'المديرة').trim();
    const decision = String((req.body && req.body.decision) || '').trim().toUpperCase();
    const decisionNote = String((req.body && (req.body.decisionNote ?? req.body.note)) || '').trim().slice(0, 500);
    if (!['APPROVED', 'REJECTED', 'NEEDS_INFO'].includes(decision)) {
      return res.status(400).json({ error: 'invalid_decision' });
    }
    if ((decision === 'REJECTED' || decision === 'NEEDS_INFO') && !decisionNote) {
      return res.status(400).json({ error: 'decision_note_required' });
    }

    let updatedReq = null;
    let errorCode = null;
    const now = new Date().toISOString();

    await db.mutateSchoolData(school, (data) => {
      const acts = Array.isArray(data.activities) ? data.activities : [];
      const act = acts.find(x => x && String(x.id) === String(req.params.id));
      if (!act) { errorCode = 'not_found'; return { changed: false }; }
      const target = (Array.isArray(act.requests) ? act.requests : []).find(r => r && String(r.id) === String(req.params.reqId));
      if (!target) { errorCode = 'request_not_found'; return { changed: false }; }

      target.status = decision;
      target.decisionNote = decisionNote;
      target.reason = decision === 'REJECTED' ? decisionNote : '';
      target.decidedBy = uid;
      target.decidedByName = adminName;
      target.decidedAt = now;
      target.auditLog = Array.isArray(target.auditLog) ? target.auditLog : [];
      target.auditLog.push({ action: decision, by: uid, byName: adminName, at: now, note: decisionNote });

      act.participants = Array.isArray(act.participants) ? act.participants : [];
      if (decision === 'APPROVED') {
        if (!act.participants.includes(target.teacherId)) act.participants.push(target.teacherId);
      } else {
        act.participants = act.participants.filter(pid => String(pid) !== String(target.teacherId));
      }
      act._v = (typeof act._v === 'number' ? act._v : 0) + 1;
      updatedReq = target;
      return { changed: true, value: target.status };
    });

    if (errorCode) return res.status(404).json({ error: errorCode });
    res.json({ ok: true, request: updatedReq });
  })().catch(fail(res));
});

/* ===== التكليفات — API مخصص (حفظ واسترجاع ذري من قاعدة البيانات لجميع المعلمات والإدارة) ===== */
app.get('/api/assignments/:school', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    const rec = await db.getSchoolData(school);
    const schoolData = (rec && rec.data) ? rec.data : {};
    const assignments = Array.isArray(schoolData.assignments) ? schoolData.assignments : [];
    res.json({ ok: true, assignments });
  })().catch(fail(res));
});

app.post('/api/assignments/:school', requireAuth, (req, res) => {
  (async () => {
    const school = String(req.params.school).toUpperCase();
    if (!db.SCHOOLS.includes(school)) return res.status(400).json({ error: 'bad_school' });
    if (!schoolAccess(req.session, school)) return res.status(403).json({ error: 'forbidden' });
    if (!['ADMIN', 'AGENT', 'COUNSELOR', 'TEACHER', 'ADMINISTRATIVE', 'SCHOOL_AGENT'].includes(req.session.role)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const rawIncoming = req.body && Array.isArray(req.body.assignments) ? req.body.assignments
      : (req.body && req.body.assignment && typeof req.body.assignment === 'object' ? [req.body.assignment] : null);
    if (!rawIncoming || !rawIncoming.length) return res.status(400).json({ error: 'invalid_payload' });

    const uidStr = String(req.session.user_id || '').trim();
    const isTeacherRole = req.session.role === 'TEACHER';
    const isForTeacher = (a, tid) => {
      if (!a || !tid) return false;
      if (String(a.teacherId || '') === tid) return true;
      return Array.isArray(a.teacherIds) && a.teacherIds.some(x => String(x || '') === tid);
    };

    const incoming = [];
    for (const item of rawIncoming) {
      if (!item || typeof item !== 'object' || !item.id) return res.status(400).json({ error: 'invalid_assignment' });
      const copy = JSON.parse(JSON.stringify(item));
      if (isTeacherRole) {
        if (!copy.teacherId) copy.teacherId = uidStr;
        if (!Array.isArray(copy.teacherIds) || !copy.teacherIds.length) copy.teacherIds = [uidStr];
        else if (!copy.teacherIds.some(x => String(x || '') === uidStr)) copy.teacherIds.push(uidStr);
      }
      if (!copy.deleted && (!String(copy.title || '').trim() || !String(copy.classId || '').trim())) {
        return res.status(400).json({ error: 'missing_fields' });
      }
      incoming.push(copy);
    }

    let forbiddenErr = false;
    const mutRes = await db.mutateSchoolData(school, (data) => {
      const current = Array.isArray(data.assignments) ? data.assignments.slice() : [];
      if (isTeacherRole) {
        for (const inc of incoming) {
          const existing = current.find(x => x && x.id === inc.id);
          if (existing && !isForTeacher(existing, uidStr)) {
            forbiddenErr = true;
            return { changed: false, value: current };
          }
        }
      }
      const merged = mergeSection(current, incoming);
      const BANNED_ASSIGN = ['id_5d17111nmtttorn5', 'id_wk9ojhlymtv7xr3g', 'id_srbjht5ymts4tp8s', 'id_92j0tg1amtsejasl'];
      merged.forEach(a => {
        if (a && typeof a === 'object' && BANNED_ASSIGN.includes(a.id)) a.deleted = true;
      });
      data.assignments = merged;
      if (Array.isArray(data.classes)) {
        for (const inc of incoming) {
          if (!inc || inc.deleted || !inc.classId) continue;
          const cls = data.classes.find(c => c && c.id === inc.classId && !c.deleted);
          if (!cls) continue;
          if (!Array.isArray(cls.teacherIds)) cls.teacherIds = [];
          const tids = [];
          if (inc.teacherId && typeof inc.teacherId === 'string') tids.push(inc.teacherId);
          if (Array.isArray(inc.teacherIds)) {
            inc.teacherIds.forEach(t => { if (t && typeof t === 'string' && !tids.includes(t)) tids.push(t); });
          }
          for (const tid of tids) {
            if (tid === 'id_admin_seed') continue;
            if (!cls.teacherIds.includes(tid)) cls.teacherIds.push(tid);
            if (Array.isArray(cls.removedTeacherIds)) {
              cls.removedTeacherIds = cls.removedTeacherIds.filter(x => x !== tid);
            }
          }
        }
      }
      return { changed: true, value: data.assignments };
    });

    if (forbiddenErr) return res.status(403).json({ error: 'forbidden' });
    res.json({ ok: true, count: Array.isArray(mutRes.value) ? mutRes.value.length : 0, assignments: mutRes.value || [], ts: mutRes.ts });
  })().catch(fail(res));
});
app.use((req, res) => res.status(404).json({ error: 'not_found' }));

// إبقاء المثيل نشطًا على خطة Render المجانية (ينام بعد 15 دقيقة خمول فيبرد أول دخول)
if (process.env.RENDER && process.env.PING_URL_DISABLED !== '1') {
  const pingUrl = process.env.PING_URL || 'https://https-nibras-school-netlify-app-1.onrender.com';
  setInterval(() => { fetch(pingUrl + '/api/health').catch(() => {}); }, 4 * 60 * 1000).unref();
}

app.listen(PORT, async () => {
  const dbOk = await (async () => {
    try {
      await db.initSchema();
      const seed = require('./seed');
      const temp = await seed.ensureAdminAccount();
      if (temp) {
        console.log('');
        console.log('==============================================================');
        console.log('  أول تشغيل: حُسوب المدير جاهز');
        console.log('  البريد: admin@nibras.local');
        console.log('  كلمة المرور المؤقتة (تُعرض مرة واحدة فقط): ' + temp);
        console.log('  سيُطلب منك تعيين كلمة مرور قوية جديدة عند أول دخول.');
        console.log('==============================================================');
      }
      console.log('PostgreSQL متصل — نبراس يعمل على http://localhost:' + PORT);
      takeBackups();
      return true;
    } catch (e) {
      console.error('تعذر الاتصال بقاعدة البيانات:', e.message);
      return false;
    }
  })();
  if (!dbOk) {
    // وضع التدهور: نبقى شغالين لخدمة الواجهة والملفات الثابتة، ونعيد محاولة
    // الاتصال بالقاعدة في الخلفية حتى تتعافى (أو يُرفع حدّ نقل البيانات في القاعدة).
    console.warn('⚠ القاعدة غير متاحة الآن — الخادم يخدم الواجهة فقط ويعيد المحاولة دوريًا.');
    const tryConn = async () => {
      try {
        await db.initSchema();
        console.log('✅ استعاد الخادم الاتصال بقاعدة البيانات.');
        try { takeBackups(); } catch (e) {}
      } catch (e) {
        setTimeout(tryConn, 30000);
      }
    };
    setTimeout(tryConn, 30000);
  }
});

process.on('SIGINT', () => { db.pool.end().then(() => process.exit(0)); });
