/* NIBRAS Girls bulk student creation tool.
   Student credentials are loaded from a local JSON file; they are NOT bundled into this public script. */
(function () {
  'use strict';

  const BTN_ID = 'nibras-bulk-students-open';
  const MODAL_ID = 'nibras-bulk-students-modal';
  const ENDPOINT = '/api/auth/admin/bulk-create-students';
  const ALLOWED_ROLES = new Set(['ADMIN', 'DIRECTOR', 'AGENT', 'DEPUTY', 'VICE_PRINCIPAL', 'SCHOOL_ADMIN']);

  function normalize(value) {
    return String(value == null ? '' : value)
      .normalize('NFKC')
      .replace(/[ـ]/g, '')
      .replace(/[أإآ]/g, 'ا')
      .replace(/ى/g, 'ي')
      .replace(/ة/g, 'ه')
      .toLowerCase()
      .replace(/[\s\-–—_]+/g, ' ')
      .trim();
  }

  function activeSchool() {
    try {
      return typeof getActiveSchool === 'function' ? String(getActiveSchool() || '').toUpperCase() : 'GIRLS';
    } catch (_) {
      return 'GIRLS';
    }
  }

  function canShow() {
    if (activeSchool() && activeSchool() !== 'GIRLS') return false;
    try {
      if (typeof currentUser === 'function') {
        const user = currentUser();
        const role = String(user && (user.role || user.type || user.userRole) || '').toUpperCase();
        if (role && !ALLOWED_ROLES.has(role)) return false;
      }
    } catch (_) {}
    return true;
  }

  function isStudentsPage() {
    const text = document.body ? (document.body.innerText || '') : '';
    return /(طالبات|طلاب)/.test(text) && /استيراد\s*Excel/i.test(text) && /حذف الكل/.test(text);
  }

  function styleButton(button) {
    button.type = 'button';
    button.textContent = '👩‍🎓 إضافة طالبات دفعة واحدة';
    button.setAttribute('aria-label', 'إضافة طالبات البنات دفعة واحدة');
    button.style.cssText = [
      'background:#be185d',
      'color:#fff',
      'border:0',
      'border-radius:9px',
      'padding:10px 14px',
      'margin:4px',
      'font-size:14px',
      'font-weight:700',
      'cursor:pointer',
      'box-shadow:0 2px 8px #0002',
      'position:relative',
      'z-index:1000'
    ].join(';');
    button.addEventListener('click', openModal);
  }

  function mountButton() {
    const existing = document.getElementById(BTN_ID);
    if (!isStudentsPage() || !canShow()) {
      if (existing) existing.remove();
      return;
    }
    if (existing && existing.isConnected) return;
    if (existing) existing.remove();

    const button = document.createElement('button');
    button.id = BTN_ID;
    styleButton(button);

    const deleteButton = Array.from(document.querySelectorAll('button,a,[role="button"]'))
      .find(el => /حذف الكل/.test(String(el.innerText || el.textContent || '')));
    if (deleteButton && deleteButton.parentElement) {
      deleteButton.insertAdjacentElement('afterend', button);
    } else {
      button.style.position = 'fixed';
      button.style.bottom = '22px';
      button.style.right = '22px';
      button.style.zIndex = '99999';
      document.body.appendChild(button);
    }
  }

  function makeModal() {
    const existing = document.getElementById(MODAL_ID);
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = MODAL_ID;
    overlay.dir = 'rtl';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.58);z-index:1000000;display:flex;align-items:center;justify-content:center;padding:14px;font-family:Arial,sans-serif;';

    overlay.innerHTML = `
      <section style="background:#fff;color:#0f172a;width:min(920px,100%);max-height:92vh;overflow:auto;border-radius:16px;padding:20px;box-shadow:0 20px 70px #0004;border:1px solid #fce7f3;">
        <div style="display:flex;align-items:center;gap:12px;justify-content:space-between;">
          <h2 style="margin:0;font-size:21px;color:#be185d;">إضافة طالبات البنات دفعة واحدة</h2>
          <button type="button" data-action="close" style="border:0;background:#fdf2f8;color:#be185d;border-radius:8px;padding:8px 12px;cursor:pointer;">إغلاق ✕</button>
        </div>
        <p style="margin:10px 0;color:#475569;line-height:1.8;">اختر ملف JSON الذي جهزته الإدارة محليًا. لا تُرفع كلمات المرور إلى GitHub؛ تُرسل فقط إلى الخادم بعد تأكيدك، ويجب أن تكون صلاحيتك إدارية.</p>
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:12px 0;">
          <input id="nibras-bulk-file" type="file" accept=".json,application/json" style="max-width:100%;padding:8px;border:1px solid #f9a8d4;border-radius:8px;">
          <button type="button" data-action="analyze" style="background:#be185d;color:white;border:0;border-radius:8px;padding:10px 14px;font-weight:700;cursor:pointer;">فحص الملف والفصول</button>
          <button type="button" data-action="import" disabled style="background:#15803d;color:white;border:0;border-radius:8px;padding:10px 14px;font-weight:700;cursor:pointer;opacity:.5;">بدء الإضافة</button>
        </div>
        <div id="nibras-bulk-summary" style="background:#fdf2f8;border:1px solid #fce7f3;border-radius:10px;padding:12px;white-space:pre-wrap;line-height:1.8;">اختر ملف بيانات الطالبات ثم اضغط «فحص الملف والفصول».</div>
        <div id="nibras-bulk-details" style="margin-top:12px;max-height:42vh;overflow:auto;"></div>
        <p style="font-size:12px;color:#64748b;margin-top:12px;">الحسابات الموجودة مسبقًا تُتجاوز. لا يحذف هذا الإجراء أي طالبة أو بيانات سابقة. يُسجّل نجاح أو فشل كل صف في تقرير العملية.</p>
      </section>`;
    overlay.addEventListener('click', event => {
      if (event.target === overlay || (event.target.closest && event.target.closest('[data-action="close"]'))) overlay.remove();
    });
    document.body.appendChild(overlay);
    return overlay;
  }

  function openModal() {
    if (!canShow()) {
      alert('الأداة متاحة لإدارة قسم البنات فقط.');
      return;
    }
    const overlay = makeModal();
    const input = overlay.querySelector('#nibras-bulk-file');
    const summary = overlay.querySelector('#nibras-bulk-summary');
    const details = overlay.querySelector('#nibras-bulk-details');
    const analyzeButton = overlay.querySelector('[data-action="analyze"]');
    const importButton = overlay.querySelector('[data-action="import"]');
    const state = { rows: [], ready: [], skipped: [], errors: [], analyzed: false, busy: false };

    function setSummary(value) { summary.textContent = value; }
    function renderRows(rows) {
      details.textContent = '';
      if (!rows.length) return;
      const table = document.createElement('table');
      table.style.cssText = 'border-collapse:collapse;width:100%;font-size:13px;';
      const thead = document.createElement('thead');
      thead.innerHTML = '<tr><th style="padding:7px;border:1px solid #fce7f3;background:#fdf2f8;">الاسم</th><th style="padding:7px;border:1px solid #fce7f3;background:#fdf2f8;">الصف</th><th style="padding:7px;border:1px solid #fce7f3;background:#fdf2f8;">الحالة</th><th style="padding:7px;border:1px solid #fce7f3;background:#fdf2f8;">التفصيل</th></tr>';
      table.appendChild(thead);
      const tbody = document.createElement('tbody');
      rows.forEach(row => {
        const tr = document.createElement('tr');
        [row.name || '', row.grade || '', row.statusLabel || '', row.reason || ''].forEach(value => {
          const td = document.createElement('td');
          td.textContent = String(value);
          td.style.cssText = 'padding:7px;border:1px solid #e2e8f0;vertical-align:top;';
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      details.appendChild(table);
    }

    async function analyze() {
      if (state.busy) return;
      const file = input.files && input.files[0];
      if (!file) {
        setSummary('اختر ملف JSON أولًا.');
        return;
      }
      let payload;
      try {
        payload = JSON.parse(await file.text());
      } catch (_) {
        setSummary('تعذر قراءة الملف. تأكد أنه ملف JSON سليم.');
        return;
      }
      const rows = Array.isArray(payload) ? payload : payload && payload.students;
      if (!Array.isArray(rows) || !rows.length || rows.length > 200) {
        setSummary('الملف يجب أن يحتوي على قائمة students من 1 إلى 200 طالبة.');
        return;
      }
      if (payload && !Array.isArray(payload) && payload.school && String(payload.school).toUpperCase() !== 'GIRLS') {
        setSummary('هذا الملف ليس مخصصًا لقسم البنات. لم يُرسل أي شيء.');
        return;
      }
      if (typeof loadDB !== 'function') {
        setSummary('تعذر قراءة بيانات نبراس الحالية. حدّث الصفحة ثم أعد المحاولة.');
        return;
      }

      let db;
      try { db = loadDB() || {}; } catch (_) { db = {}; }
      const grades = Array.isArray(db.grades) ? db.grades : [];
      const classes = Array.isArray(db.classes) ? db.classes : [];
      const students = Array.isArray(db.students) ? db.students : [];
      const users = Array.isArray(db.users) ? db.users : [];

      state.rows = [];
      state.ready = [];
      state.skipped = [];
      state.errors = [];

      rows.forEach((raw, index) => {
        const row = Object.assign({}, raw);
        row.name = String(row.name || row.fullName || '').trim();
        row.grade = String(row.grade || '').trim();
        row.username = String(row.username || '').trim().toLowerCase();
        row.password = String(row.password || '');
        row.studentNo = String(row.studentNo || ('NBRAS-GIRLS-1448-' + String(index + 1).padStart(3, '0'))).trim();
        row.className = String(row.className || 'أ').trim();

        if (!row.name || !row.grade || !row.username || !row.password || !row.studentNo) {
          row.status = 'error'; row.statusLabel = 'خطأ'; row.reason = 'بيانات مطلوبة ناقصة';
          state.errors.push(row); state.rows.push(row); return;
        }
        if (!/^[a-z0-9._-]{3,40}$/.test(row.username)) {
          row.status = 'error'; row.statusLabel = 'خطأ'; row.reason = 'اسم المستخدم يجب أن يكون إنجليزيًا';
          state.errors.push(row); state.rows.push(row); return;
        }
        if (!/^(?=.*[A-Za-z]).{8,72}$/.test(row.password)) {
          row.status = 'error'; row.statusLabel = 'خطأ'; row.reason = 'الرقم السري يجب أن يكون 8 رموز على الأقل ويحتوي على حرف إنجليزي';
          state.errors.push(row); state.rows.push(row); return;
        }

        const grade = grades.find(g => normalize(g.name || g.gradeName || g.title) === normalize(row.grade));
        const cls = classes.find(c => {
          const sectionName = normalize(c.name || c.className || c.section || c.label);
          const sameSection = sectionName === normalize(row.className);
          const gradeIdMatch = grade && String(c.gradeId || c.grade_id || '') === String(grade.id);
          const gradeNameMatch = normalize(c.gradeName || c.grade || '') === normalize(row.grade);
          const displayMatch = [c.displayName, c.fullName, c.label].some(v => normalize(v) === normalize(row.grade + ' - ' + row.className));
          return sameSection && (gradeIdMatch || gradeNameMatch) || displayMatch;
        });
        if (!grade || !cls || !cls.id) {
          row.status = 'error'; row.statusLabel = 'الفصل غير موجود'; row.reason = 'لم يُعثر على الصف/الفصل «' + row.grade + ' - ' + row.className + '» في نبراس';
          state.errors.push(row); state.rows.push(row); return;
        }
        row.classId = String(cls.id);

        const existingStudent = students.find(s => {
          const sameName = normalize(s.fullName || s.name || s.studentName) === normalize(row.name);
          const sameClass = String(s.classId || '') === row.classId;
          return sameName && sameClass;
        });
        if (existingStudent) {
          row.status = 'skip'; row.statusLabel = 'متجاوز'; row.reason = 'الطالبة موجودة مسبقًا';
          state.skipped.push(row); state.rows.push(row); return;
        }
        const sameStudentNo = students.find(s => String(s.studentNo || '') === row.studentNo);
        if (sameStudentNo) {
          row.status = 'skip'; row.statusLabel = 'متجاوز'; row.reason = 'رقم الطالبة مستخدم لسجل موجود';
          state.skipped.push(row); state.rows.push(row); return;
        }
        const userExists = users.find(u => normalize(u.username) === normalize(row.username));
        if (userExists) {
          row.status = 'skip'; row.statusLabel = 'متجاوز'; row.reason = 'اسم المستخدم موجود مسبقًا';
          state.skipped.push(row); state.rows.push(row); return;
        }
        row.status = 'ready'; row.statusLabel = 'جاهز'; row.reason = 'سيُنشأ حساب الطالبة وسجلها';
        state.ready.push(row); state.rows.push(row);
      });

      state.analyzed = true;
      importButton.disabled = state.ready.length === 0;
      importButton.style.opacity = importButton.disabled ? '.5' : '1';
      analyzeButton.disabled = false;
      setSummary(
        'عدد السجلات في الملف: ' + rows.length +
        '\nجاهز للإضافة: ' + state.ready.length +
        '\nسيُتجاوز: ' + state.skipped.length +
        '\nتحتاج مراجعة: ' + state.errors.length +
        '\n\nلم تُرسل أي بيانات إلى الخادم بعد. اضغط «بدء الإضافة» عند التأكد.'
      );
      renderRows(state.rows.slice(0, 200));
    }

    async function startImport() {
      if (state.busy || !state.analyzed || state.ready.length === 0) return;
      if (!confirm('سيُرسل ' + state.ready.length + ' طالبة إلى قسم البنات لإنشاء السجلات والحسابات. لن تُحذف أي بيانات. هل تريد المتابعة؟')) return;
      state.busy = true;
      importButton.disabled = true;
      analyzeButton.disabled = true;
      input.disabled = true;
      setSummary('جارٍ الإضافة الآمنة… لا تغلق الصفحة حتى تظهر النتيجة.');
      try {
        const response = await fetch(ENDPOINT, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({
            students: state.ready.map(r => ({
              name: r.name,
              grade: r.grade,
              className: r.className,
              classId: r.classId,
              studentNo: r.studentNo,
              username: r.username,
              password: r.password,
              guardianPhone: String(r.guardianPhone || '')
            }))
          })
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload || !Array.isArray(payload.results)) {
          const msg = response.status === 401 ? 'انتهت الجلسة؛ سجّل الدخول مجددًا.' :
            response.status === 403 ? 'الحساب الحالي لا يملك صلاحية إضافة الطالبات.' :
            response.status === 429 ? 'تم تجاوز حد الطلبات؛ انتظر ثم أعد المحاولة.' :
            (payload && payload.error) || 'تعذر تنفيذ الإضافة.';
          setSummary('لم تكتمل العملية: ' + msg + '\nلم يُحذف أي سجل سابق.');
          return;
        }
        const results = payload.results.map(r => ({
          name: r.name || '',
          grade: r.grade || '',
          statusLabel: r.status === 'created' ? 'تمت الإضافة' : r.status === 'skipped' ? 'متجاوز' : 'فشل',
          reason: r.reason || ''
        }));
        const created = Number(payload.created || 0);
        const skipped = Number(payload.skipped || 0);
        const failed = Number(payload.failed || 0);
        setSummary('انتهت العملية.\nتمت الإضافة: ' + created + '\nتم التجاوز: ' + skipped + '\nفشل: ' + failed + '\n\nراجع التفاصيل أدناه.');
        renderRows(results);
        try {
          if (typeof __refreshSchool === 'function') await __refreshSchool('GIRLS');
          if (typeof renderApp === 'function') renderApp();
        } catch (_) {}
      } catch (_) {
        setSummary('تعذر الاتصال بالخادم. لا تُعد العملية قبل تحديث الصفحة وفحص قائمة الطالبات؛ فقد تكون بعض السجلات حُفظت بالفعل.');
      } finally {
        state.busy = false;
        analyzeButton.disabled = false;
        input.disabled = false;
        importButton.disabled = true;
        importButton.style.opacity = '.5';
      }
    }

    analyzeButton.addEventListener('click', analyze);
    importButton.addEventListener('click', startImport);
  }

  function start() {
    mountButton();
    const observer = new MutationObserver(() => mountButton());
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('hashchange', mountButton);
    setInterval(mountButton, 1500);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
