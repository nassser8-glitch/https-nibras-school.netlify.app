'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

function extractFunction(src, name) {
  const re = new RegExp(`function\\s+${name}\\s*\\(`);
  const m = re.exec(src);
  assert.ok(m, `Function ${name} not found`);
  let idx = src.indexOf('{', m.index);
  let depth = 0;
  for (let i = idx; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

test('1) schoolWeekInfo لا تستدعي setAcademicStart تلقائياً عند غياب الإعدادات ولا تعيد رقم الأسبوع إلى 1', () => {
  const fnThisMonday = extractFunction(HTML, 'thisMonday');
  const fnSchoolWeekInfo = extractFunction(HTML, 'schoolWeekInfo');
  assert.equal(fnSchoolWeekInfo.includes('setAcademicStart('), false, 'schoolWeekInfo must never auto-overwrite academicStart');

  let setCalls = 0;
  const ctx = {
    Date,
    Math,
    __schoolSettingsCache: {},
    getActiveSchool: () => 'GIRLS',
    getAcademicStart: () => null,
    setAcademicStart: () => { setCalls++; },
    localDateKey: (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    parseLocalDate: (s) => {
      const [y, m, d] = s.split('-').map(Number);
      return new Date(y, m - 1, d, 0, 0, 0, 0);
    }
  };
  vm.createContext(ctx);
  vm.runInContext(`${fnThisMonday}\n${fnSchoolWeekInfo}`, ctx);

  // Override Date to Thursday 2026-12-10T18:45:00
  const RealDate = Date;
  ctx.Date = class extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(2026, 11, 10, 18, 45, 0);
      else super(...args);
    }
    static UTC(...args) { return RealDate.UTC(...args); }
  };

  const info = ctx.schoolWeekInfo();
  assert.equal(setCalls, 0, 'must not call setAcademicStart when academicStart is null');
  assert.equal(info.kind, 'week');
  assert.equal(info.label, 'الأسبوع 14', 'fallback to 2026-09-07 must yield الأسبوع 14 on 2026-12-10, not الأسبوع 1');
});

test('2) احتساب رقم الأسبوع: الإثنين إلى الجمعة مع بقاء السبت والأحد ضمن الأسبوع المنتهي وثبات التوقيت', () => {
  const fnThisMonday = extractFunction(HTML, 'thisMonday');
  const fnSchoolWeekInfo = extractFunction(HTML, 'schoolWeekInfo');

  function evalForDate(y, m, d, hh = 12, mm = 0) {
    const RealDate = Date;
    const ctx = {
      Date: class extends RealDate {
        constructor(...args) {
          if (args.length === 0) super(y, m - 1, d, hh, mm, 0);
          else super(...args);
        }
        static UTC(...args) { return RealDate.UTC(...args); }
      },
      Math,
      __schoolSettingsCache: { GIRLS: { academicStart: '2026-09-07' } },
      getActiveSchool: () => 'GIRLS',
      getAcademicStart: () => new RealDate(2026, 8, 7, 0, 0, 0, 0),
      setAcademicStart: () => { throw new Error('must not be called'); },
      localDateKey: (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`,
      parseLocalDate: (s) => {
        const [yy, mo, dd] = s.split('-').map(Number);
        return new RealDate(yy, mo - 1, dd, 0, 0, 0, 0);
      }
    };
    vm.createContext(ctx);
    vm.runInContext(`${fnThisMonday}\n${fnSchoolWeekInfo}`, ctx);
    return ctx.schoolWeekInfo();
  }

  assert.equal(evalForDate(2026, 9, 7, 0, 5).label, 'الأسبوع 1');
  assert.equal(evalForDate(2026, 12, 10, 0, 1).label, 'الأسبوع 14');
  assert.equal(evalForDate(2026, 12, 10, 23, 59).label, 'الأسبوع 14');
  assert.equal(evalForDate(2026, 12, 11, 15, 0).label, 'الأسبوع 14'); // Friday
  assert.equal(evalForDate(2026, 12, 12, 15, 0).label, 'الأسبوع 14'); // Saturday stays in week 14
  assert.equal(evalForDate(2026, 12, 13, 15, 0).label, 'الأسبوع 14'); // Sunday stays in week 14
  assert.equal(evalForDate(2026, 12, 14, 7, 0).label, 'الأسبوع 15');  // Monday advances to week 15
});

test('3) مزامنة إعدادات المدرسة: syncPullAll تجبر التحديث و__getSchoolSettings تحفظ academicStart محلياً بشكل مستقل لكل قسم', () => {
  const fnGetSettings = extractFunction(HTML, '__getSchoolSettings');
  const fnSyncPullAll = extractFunction(HTML, 'syncPullAll');
  const fnSetAcademicStart = extractFunction(HTML, 'setAcademicStart');

  assert.ok(fnSyncPullAll.includes('__getSchoolSettings(s, true)'), 'syncPullAll must force-refresh school settings');
  assert.ok(fnSetAcademicStart.includes('__getSchoolSettings(school, true)'), 'setAcademicStart must update cache');
  assert.ok(fnGetSettings.includes('_academic_start_v1'), '__getSchoolSettings must sync academicStart to localStorage per school');
});

test('4) الخادم server.js: مسار GET /api/settings/:school و PUT /api/settings/:school يحفظان الإعدادات ويدمجانها دون مسحها', () => {
  const getIdx = SERVER.indexOf("app.get('/api/settings/:school'");
  const putIdx = SERVER.indexOf("app.put('/api/settings/:school'");
  assert.ok(getIdx !== -1 && putIdx !== -1, 'Settings endpoints must exist');
  const getBlock = SERVER.slice(getIdx, putIdx);
  const putBlock = SERVER.slice(putIdx, putIdx + 1200);

  assert.ok(getBlock.includes('academicStart') && getBlock.includes('pointsStartFrom'), 'GET settings must provide academicStart fallback');
  assert.ok(putBlock.includes('getSchoolSettings') && putBlock.includes('Object.assign'), 'PUT settings must merge with existing settings');
});
