/* NIBRAS Girls bulk teacher accounts UI. Credentials are displayed only to the signed-in school manager. */
(function () {
  'use strict';

  function batchEsc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  function friendlyReason(reason) {
    const labels = {
      administrative_excluded: 'إدارية مستبعدة من المعلمات',
      not_teacher_role: 'السجل مصنف لغير المعلمات',
      teacher_exists: 'المعلمة موجودة مسبقًا؛ لم يُغيّر الحساب',
      invalid_password_policy: 'كلمة المرور لا تطابق سياسة النظام (8 رموز على الأقل وبها حرف إنجليزي)',
      invalid_username: 'اسم المستخدم غير صالح؛ استخدم 3–32 حرفًا/رقمًا أو . _ -',
      username_exists: 'اسم المستخدم مستخدم؛ لم يُنشأ الحساب',
      creation_failed: 'تعذر إنشاء الحساب؛ راجع السجل وحاول لاحقًا',
      missing_name: 'الاسم فارغ'
    };
    return labels[reason] || reason || 'غير معروف';
  }

  window.downloadTeacherBatchCredentials = function () {
    const creds = Array.isArray(window.__teacherBatchLastCredentials) ? window.__teacherBatchLastCredentials : [];
    if (!creds.length) { alert('لا توجد بيانات دخول ناجحة لتصديرها.'); return; }
    if (!window.XLSX || !XLSX.utils) { alert('مكتبة Excel غير متاحة. البيانات ظاهرة أمامك ويمكن نسخها.'); return; }
    const rows = creds.map(function (item) {
      return {
        'الاسم': item.name,
        'اسم المستخدم': item.username,
        'الرقم السري الأولي': item.password,
        'البريد الإلكتروني': item.email || '',
        'القسم': 'البنات',
        'ملاحظة': 'يُطلب من المعلمة تغيير كلمة المرور عند أول دخول'
      };
    });
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'بيانات دخول المعلمات');
    XLSX.writeFile(wb, 'بيانات_دخول_معلمات_البنات.xlsx');
  };

  window.importTeachersBatchJson = async function (evt) {
    const input = evt && evt.target;
    const file = input && input.files && input.files[0];
    if (!file) return;

    try {
      if (typeof __serverEnabled !== 'function' || !__serverEnabled()) {
        alert('إضافة المعلمات دفعة واحدة تتطلب اتصال نبراس بالخادم.');
        return;
      }
      const actor = typeof currentUser === 'function' ? currentUser() : null;
      if (!actor || (actor.role !== 'ADMIN' && actor.role !== 'AGENT')) {
        alert('هذه الأداة متاحة للمديرة والوكيلة فقط.');
        return;
      }

      let rows;
      if (/\.(xlsx|xls)$/i.test(file.name)) {
        if (!window.XLSX || !XLSX.utils) {
          alert('مكتبة Excel غير متاحة في الصفحة. استخدم ملف JSON بدلًا منها.');
          return;
        }
        const workbook = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' });
        const sheetName = workbook.Sheets['المعلمات'] ? 'المعلمات' :
          (workbook.Sheets['المعلمون'] ? 'المعلمون' :
          (workbook.SheetNames.find(function (name) { return /المعلمات|المعلمون|teachers/i.test(name); }) || workbook.SheetNames[0]));
        const sheet = sheetName && workbook.Sheets[sheetName];
        rows = sheet ? XLSX.utils.sheet_to_json(sheet, { defval: '' }) : [];
      } else {
        const parsed = JSON.parse(await file.text());
        rows = Array.isArray(parsed) ? parsed : (parsed && (parsed.teachers || parsed.rows));
      }
      if (!Array.isArray(rows) || !rows.length) {
        alert('لم أجد قائمة معلمات داخل الملف. اختر ملف JSON يحتوي على teachers أو ملف Excel يحتوي على ورقة «المعلمات».');
        return;
      }
      if (rows.length > 200) {
        alert('الحد الأقصى في الدفعة الواحدة 200 سجل.');
        return;
      }
      const ready = rows.filter(function (row) {
        return row && typeof row === 'object' && String(row.name || row.fullName || row['الاسم'] || row['الاسم الكامل'] || row['اسم'] || '').trim();
      }).length;
      if (!ready) {
        alert('لم أجد أي سجل يحتوي على اسم.');
        return;
      }
      const okay = confirm(
        'الملف: ' + file.name + '\n' +
        'عدد السجلات: ' + rows.length + '\n' +
        'السجلات التي تحتوي على أسماء: ' + ready + '\n\n' +
        'ستُنشأ الحسابات في قاعدة نبراس للبنات، مع أسماء المستخدمين وكلمات المرور الموجودة في الملف.\n' +
        'سيُستبعد الإداريات، وستُتجاوز حسابات المعلمات الموجودة مسبقًا دون تعديلها.\n' +
        'لن يُحذف أي حساب سابق. هل تريدين المتابعة؟'
      );
      if (!okay) return;

      const button = document.querySelector('button[onclick*="teacherBatchJsonInput"]');
      if (button) { button.disabled = true; button.dataset.oldText = button.textContent; button.textContent = '⏳ جارٍ إنشاء الحسابات…'; }
      const r = await __api('POST', 'admin/bulk-create-teachers', { teachers: rows });
      if (r.status === 401) { __handleAuthError(r); return; }
      if (r.status === 404 || (r.j && r.j.error === 'not_found')) {
        alert('الخادم الحالي لا يحتوي على مسار إضافة المعلمات الجماعية. لم تُنفّذ هذه الدفعة.');
        return;
      }
      if (!r.ok || !r.j || !r.j.ok) {
        const reason = r.j && r.j.error;
        const friendly = reason === 'forbidden' ? 'ليست لديك صلاحية تنفيذ العملية.'
          : reason === 'rate_limited' ? 'تم استخدام الأداة عدة مرات مؤخرًا. انتظر 15 دقيقة ثم حاول مرة أخرى.'
          : reason === 'invalid_batch_size' ? 'عدد السجلات غير مقبول.'
          : 'تعذر تنفيذ الإضافة: ' + (reason || ('HTTP ' + r.status));
        alert(friendly + '\nلم تُحذف أي حسابات سابقة.');
        return;
      }

      const result = r.j;
      const creds = result.results.filter(function (item) { return item.status === 'created'; });
      window.__teacherBatchLastCredentials = creds;
      try { await __refreshSchool(getActiveSchool()); } catch (_) {}
      try { renderApp(); } catch (_) {}

      const statusLabel = function (item) {
        if (item.status === 'created') return '<span style="color:#047857;font-weight:700">تم الإنشاء</span>';
        if (item.status === 'skipped') return '<span style="color:#b45309;font-weight:700">تم التجاوز</span>';
        return '<span style="color:#dc2626;font-weight:700">لم يُنشأ</span>';
      };
      const details = result.results.map(function (item) {
        const reasonHtml = item.status === 'created' ? '' :
          '<div style="font-size:11px;color:#64748b;margin-top:3px">' + batchEsc(friendlyReason(item.reason)) + '</div>';
        return '<tr>' +
          '<td>' + batchEsc(item.name || '—') + '</td>' +
          '<td>' + statusLabel(item) + reasonHtml + '</td>' +
          '<td style="direction:ltr;text-align:left">' + batchEsc(item.username || '—') + '</td>' +
          '<td style="direction:ltr;text-align:left">' + batchEsc(item.status === 'created' ? item.password : '—') + '</td>' +
        '</tr>';
      }).join('');
      const html = '<div class="card mb" style="border:1px solid #f9a8d4;background:#fdf2f8">' +
        '<h3 style="margin:0 0 10px;color:#be185d">نتيجة إضافة المعلمات</h3>' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px">' +
          '<span class="badge" style="background:#dcfce7;color:#166534">أُنشئ: ' + result.created + '</span>' +
          '<span class="badge" style="background:#fef3c7;color:#92400e">تجاوز: ' + result.skipped + '</span>' +
          '<span class="badge" style="background:#fee2e2;color:#991b1b">لم يُنشأ: ' + result.failed + '</span>' +
        '</div>' +
        (creds.length ? '<p style="margin:0 0 10px;color:#92400e">احتفظي بملف بيانات الدخول في مكان آمن وبلّغي كل معلمة ببياناتها فقط. سيُطلب من المعلمة تغيير كلمة المرور عند أول دخول.</p>' : '') +
        (creds.length ? '<button class="btn-primary" onclick="downloadTeacherBatchCredentials()">⬇ تنزيل بيانات دخول المعلمات Excel</button>' : '') +
        '<div style="overflow:auto;max-height:420px;margin-top:12px"><table class="data-table"><thead><tr><th>الاسم</th><th>الحالة والتفاصيل</th><th>اسم المستخدم الفعلي</th><th>الرقم السري</th></tr></thead><tbody>' + details + '</tbody></table></div>' +
        '</div>';
      window.__teacherBatchReportHtml = html;
      setTimeout(function () {
        const box = document.getElementById('importTeacherResult');
        if (box) box.innerHTML = window.__teacherBatchReportHtml || html;
      }, 0);
    } catch (error) {
      alert('تعذر قراءة الملف أو إكمال الإضافة: ' + String(error && error.message || error));
    } finally {
      if (input) input.value = '';
      const button = document.querySelector('button[onclick*="teacherBatchJsonInput"]');
      if (button) { button.disabled = false; button.textContent = button.dataset.oldText || '📥 إضافة المعلمات دفعة واحدة'; }
    }
  };
})();
