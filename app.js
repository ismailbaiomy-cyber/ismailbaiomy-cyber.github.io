'use strict';

/* ============================================================
   لوحة المالك — منطق الواجهة
   تتكلم مع دالة Edge واحدة: /functions/v1/admin
   بالمفتاح العام anon + توكن جلسة المالك.
   ============================================================ */

const CFG = window.LICENSE_CONFIG || {};
const FN = () => String(CFG.SUPABASE_URL || '').replace(/\/+$/, '') + '/functions/v1';
const SESSION_KEY = 'license.owner.session';

const S = {
  session: null,
  view: 'stats',
  products: [],
  plans: [],
  customers: [],
  unread: 0,
};

class ApiError extends Error {
  constructor(message, code, status) {
    super(message || 'خطأ غير معروف');
    this.code = code;
    this.status = status;
  }
}

/* ---------------------------- أدوات ---------------------------- */

// عناصر الصفحة تُنقل من الحاوية إلى #view بعد الرسم، فالحاوية تبقى فاضية.
// لذلك لو مفيش نتيجة داخل الجذر نبحث في الصفحة كلها — من غير ده أزرار الشاشة (توليد، تصفية، حفظ)
// كانت بترمي خطأ لأن $('...', el) يرجّع null بعد النقل.
const $ = (sel, root) => (root && root.querySelector(sel)) || document.querySelector(sel);
const $$ = (sel, root) => {
  const list = root ? root.querySelectorAll(sel) : null;
  return Array.from(list && list.length ? list : document.querySelectorAll(sel));
};

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function money(cents, currency = 'EGP') {
  const v = Number(cents || 0) / 100;
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ' + currency;
}

function dt(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function codeExpiryCell(c) {
  if (!c.expires_at) return '<span class="muted">بدون انتهاء</span>';
  const d = new Date(c.expires_at);
  if (isNaN(d)) return '—';
  const expired = d.getTime() < Date.now();
  return `<span class="${expired ? 'text-danger' : ''}">${dateOnly(c.expires_at)}${expired ? ' (منتهي)' : ''}</span>`;
}

function dateOnly(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function daysLeft(iso) {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  return Math.ceil(ms / 86400000);
}

const STATUS_LABELS = {
  active: ['نشط', 'ok'], suspended: ['موقوف', 'warn'], revoked: ['ملغي', 'bad'], expired: ['منتهي', 'bad'],
  available: ['متاح', 'ok'], reserved: ['محجوز', 'info'], used: ['مستخدم', 'muted'], void: ['ملغي', 'bad'],
  pending: ['قيد المراجعة', 'warn'], approved: ['معتمد', 'ok'], rejected: ['مرفوض', 'bad'], refunded: ['مسترد', 'info'],
  blocked: ['محظور', 'bad'], archived: ['مؤرشف', 'muted'],
};

function badge(status) {
  const [label, cls] = STATUS_LABELS[status] || [status || '—', 'muted'];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 5200);
}

function failToast(e) {
  console.error(e);
  toast(e instanceof ApiError ? e.message : 'حدث خطأ غير متوقع', 'err');
}

/* رسالة ثابتة لانتهاء الجلسة — التنبيه العائم كان يختفي ويترك المستخدم أمام نموذج ميت */
let sessionBannerShown = false;

function clearSessionBanner() {
  sessionBannerShown = false;
  document.body.classList.remove('has-session-banner');
  const old = $('#session-banner');
  if (old) old.remove();
}

function showSessionBanner() {
  if (sessionBannerShown) return;
  sessionBannerShown = true;
  toast('انتهت الجلسة — سجّل الدخول من جديد', 'err');
  const bar = document.createElement('div');
  bar.id = 'session-banner';
  bar.className = 'session-banner';
  bar.setAttribute('role', 'alert');
  bar.innerHTML = '<span>انتهت الجلسة — سجّل الدخول من جديد</span><button type="button" class="btn btn-sm btn-primary" id="session-banner-btn">تسجيل الدخول</button>';
  document.body.appendChild(bar);
  document.body.classList.add('has-session-banner');
  $('#session-banner-btn').onclick = () => { clearSessionBanner(); logout(); };
}

/* ---------------------------- الجلسة ---------------------------- */

function saveSession(sess) {
  S.session = sess;
  if (sess) sessionStorage.setItem(SESSION_KEY, JSON.stringify(sess));
  else sessionStorage.removeItem(SESSION_KEY);
}

function loadSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || !s.access_token) return null;
    return s;
  } catch {
    return null;
  }
}

// رسائل الدخول بالعربي بدل رسائل Supabase الإنجليزية
function authMessage(body) {
  const code = String(body?.error_code || body?.code || body?.error || '').toLowerCase();
  if (code.includes('invalid_credentials') || code === 'invalid_grant') return 'البريد الإلكتروني أو كلمة السر غير صحيحة';
  if (code.includes('email_not_confirmed')) return 'الحساب لم يُؤكَّد بعد — أكّد البريد أو فعّل Auto Confirm من لوحة Supabase';
  if (code.includes('rate_limit') || code.includes('too_many')) return 'محاولات كثيرة في وقت قصير. استنى دقيقة وجرب تاني';
  if (code.includes('user_banned')) return 'هذا الحساب موقوف';
  return body?.error_description || body?.msg || 'تعذّر تسجيل الدخول';
}

async function login(email, password) {  const res = await fetch(`${String(CFG.SUPABASE_URL).replace(/\/+$/, '')}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: CFG.SUPABASE_ANON_KEY },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(authMessage(body), 'login_failed', res.status);
  }
  saveSession({
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_at: Date.now() + (Number(body.expires_in || 3600) * 1000),
    email,
  });
}

async function refreshSession() {
  const s = S.session;
  if (!s?.refresh_token) throw new ApiError('انتهت الجلسة، سجّل الدخول من جديد', 'session_expired', 401);
  const res = await fetch(`${String(CFG.SUPABASE_URL).replace(/\/+$/, '')}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: CFG.SUPABASE_ANON_KEY },
    body: JSON.stringify({ refresh_token: s.refresh_token }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError('انتهت الجلسة، سجّل الدخول من جديد', 'session_expired', 401);
  saveSession({
    access_token: body.access_token,
    refresh_token: body.refresh_token || s.refresh_token,
    expires_at: Date.now() + (Number(body.expires_in || 3600) * 1000),
    email: s.email,
  });
}

function logout() {
  clearSessionBanner();
  saveSession(null);
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
}

/* ---------------------------- الاتصال ---------------------------- */

async function callAdmin(action, params = {}, retry = true) {
  if (!S.session) { showSessionBanner(); throw new ApiError('غير مسجل الدخول', 'no_session', 401); }
  if (S.session.expires_at && Date.now() > S.session.expires_at - 60000 && retry) {
    try { await refreshSession(); } catch (e) { showSessionBanner(); throw e; }
  }
  const res = await fetch(`${FN()}/admin`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: CFG.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${S.session.access_token}`,
    },
    body: JSON.stringify({ action, ...params }),
  });

  if (res.status === 401) {
    if (retry) {
      try { await refreshSession(); }
      catch (e) { showSessionBanner(); throw new ApiError('انتهت الجلسة — سجّل الدخول من جديد', 'session_expired', 401); }
      return callAdmin(action, params, false);
    }
    showSessionBanner();
    throw new ApiError('انتهت الجلسة — سجّل الدخول من جديد', 'session_expired', 401);
  }

  const body = await res.json().catch(() => ({ ok: false, message: 'رد غير صالح من الخادم' }));
  if (!res.ok || !body.ok) {
    throw new ApiError(body.message || body.error || 'فشل الطلب', body.error, res.status);
  }
  return body;
}

/* ---------------------------- النافذة ---------------------------- */

function openModal({ title, body, footer = '', wide = false, onMount }) {
  const m = $('#modal');
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = body;
  $('#modal-foot').innerHTML = footer;
  $('.modal-box', m).style.width = wide ? 'min(980px, 100%)' : 'min(760px, 100%)';
  m.classList.remove('hidden');
  if (onMount) onMount(m);
}

function closeModal() {
  $('#modal').classList.add('hidden');
  $('#modal-body').innerHTML = '';
  $('#modal-foot').innerHTML = '';
}

/* ---------------------------- التوجيه ---------------------------- */

const TITLES = {
  stats: 'الإحصائيات',
  licenses: 'التراخيص',
  customers: 'العملاء',
  codes: 'أكواد التفعيل',
  devices: 'الأجهزة',
  payments: 'المدفوعات',
  notifications: 'التنبيهات',
  audit: 'سجل العمليات',
  settings: 'الإعدادات',
};

const VIEWS = {};

// رقم تسلسلي لكل عرض: يمنع عرضًا قديمًا (لسه بيحمّل) إنه يكتب فوق عرض أحدث اختاره المستخدم
let renderSeq = 0;

async function render() {
  const seq = ++renderSeq;
  const view = $('#view');
  $('#view-title').textContent = TITLES[S.view] || '';
  $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.nav === S.view));
  view.innerHTML = '<div class="empty"><span class="spinner"></span></div>';
  const holder = document.createElement('div');
  try {
    const fn = VIEWS[S.view];
    if (!fn) throw new Error('view not found');
    await fn(holder);
    if (seq !== renderSeq) return; // المستخدم اختار تبويبًا آخر — اتجاهل النتيجة القديمة
    view.innerHTML = '';
    while (holder.firstChild) view.appendChild(holder.firstChild);
  } catch (e) {
    if (seq !== renderSeq) return;
    failToast(e);
    view.innerHTML = `<div class="empty">تعذّر تحميل الصفحة: ${esc(e.message)}</div>`;
  }
}

function go(view) {
  S.view = view;
  render();
}

/* ---------------------------- تحميل الكتالوج ---------------------------- */

async function loadCatalog(force = false) {
  if (!force && S.products.length && S.plans.length) return;
  const [prod, plans] = await Promise.all([
    callAdmin('products.list'),
    callAdmin('plans.list'),
  ]);
  S.products = prod.data || [];
  S.plans = plans.data || [];
}

function productName(id) {
  return S.products.find((p) => p.id === id)?.name_ar || '—';
}

function plansFor(productId) {
  return S.plans.filter((p) => p.product_id === productId);
}

async function loadCustomersLite(force = false) {
  if (!force && S.customers.length) return;
  const res = await callAdmin('customers.list', { limit: 200 });
  S.customers = res.data || [];
}

/* ============================================================
   الإحصائيات
   ============================================================ */
VIEWS.stats = async (el) => {
  const [statsRes, notifRes] = await Promise.all([
    callAdmin('stats', { expiring_days: 7 }),
    callAdmin('notifications.list', { unread_only: true, limit: 1 }),
  ]);
  const d = statsRes.data || {};
  const t = d.totals || {};
  S.unread = notifRes.unread_count || 0;
  updateNotifBadge();

  const maxBar = Math.max(1, ...(d.activations_14d || []).map((x) => Number(x.count)));

  el.innerHTML = `
    <div class="grid cols-4" style="margin-bottom:18px">
      ${kpi('العملاء', t.customers ?? 0, 'إجمالي المسجلين')}
      ${kpi('تراخيص نشطة', t.licenses_active ?? 0, `من ${t.licenses_total ?? 0} ترخيصًا`)}
      ${kpi('تنتهي خلال ٧ أيام', d.expiring_soon ?? 0, 'تحتاج متابعة', 'gold')}
      ${kpi('أكواد متاحة', t.codes_available ?? 0, `${t.codes_used ?? 0} مستخدم`)}
    </div>

    <div class="grid cols-4" style="margin-bottom:18px">
      ${kpi('الإيرادات المعتمدة', money(t.revenue_approved_cents, t.currency), 'كل الفترات')}
      ${kpi('إيرادات هذا الشهر', money(t.revenue_this_month_cents, t.currency), 'الشهر الحالي')}
      ${kpi('دفعات معلقة', t.payments_pending ?? 0, 'بانتظار الاعتماد')}
      ${kpi('أجهزة مربوطة', t.devices_active ?? 0, `${t.licenses_trial ?? 0} ترخيصًا تجريبيًا`)}
    </div>

    <div class="grid cols-2" style="margin-bottom:18px">
      <div class="card">
        <h3>التفعيلات في ١٤ يومًا</h3>
        <div class="bars">
          ${(d.activations_14d || []).map((x) => `
            <div class="bar" style="height:${Math.max(3, (Number(x.count) / maxBar) * 100)}%">
              <b>${x.count ? esc(x.count) : ''}</b>
              <span>${esc(String(x.day).slice(5))}</span>
            </div>`).join('')}
        </div>
        <div style="height:22px"></div>
      </div>
      <div class="card">
        <h3>التراخيص حسب المنتج</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>المنتج</th><th>نشط</th><th>الإجمالي</th></tr></thead>
            <tbody>
              ${(d.by_product || []).map((p) => `
                <tr><td>${esc(p.name)}</td><td>${esc(p.active)}</td><td class="muted">${esc(p.total)}</td></tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="grid cols-2">
      <div class="card">
        <h3>تراخيص قاربت على الانتهاء</h3>
        ${(d.expiring_list || []).length ? `
        <div class="table-wrap">
          <table>
            <thead><tr><th>العميل</th><th>المنتج</th><th>ينتهي</th><th>متبقي</th></tr></thead>
            <tbody>
              ${d.expiring_list.map((x) => `
                <tr>
                  <td>${esc(x.customer_name || '—')}<div class="small muted mono" style="direction:ltr;text-align:left">${esc(x.phone || '')}</div></td>
                  <td>${esc(x.product_name)}</td>
                  <td class="nowrap">${dateOnly(x.expires_at)}</td>
                  <td>${x.days_left <= 2 ? `<span class="badge bad">${x.days_left} يوم</span>` : `<span class="badge warn">${x.days_left} يوم</span>`}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>` : '<div class="empty">لا توجد تراخيص قاربت على الانتهاء</div>'}
      </div>
      <div class="card">
        <h3>آخر العمليات</h3>
        ${(d.recent_activity || []).length ? `
        <div class="table-wrap">
          <table>
            <tbody>
              ${d.recent_activity.map((a) => `
                <tr>
                  <td><span class="badge ${a.severity === 'critical' ? 'bad' : a.severity === 'warning' ? 'warn' : 'muted'}">${esc(a.action)}</span></td>
                  <td class="small muted nowrap">${dt(a.created_at)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>` : '<div class="empty">لا توجد عمليات بعد</div>'}
      </div>
    </div>
  `;
};

function kpi(label, value, foot, cls = '') {
  return `<div class="card kpi">
    <div class="label">${esc(label)}</div>
    <div class="value ${cls}">${esc(value)}</div>
    <div class="foot">${esc(foot || '')}</div>
  </div>`;
}

function updateNotifBadge() {
  const b = $('#notif-badge');
  if (!b) return;
  if (S.unread > 0) { b.textContent = S.unread > 99 ? '99+' : String(S.unread); b.classList.remove('hidden'); }
  else b.classList.add('hidden');
}

/* ============================================================
   العملاء
   ============================================================ */
VIEWS.customers = async (el) => {
  const q = S._custQuery || '';
  const res = await callAdmin('customers.list', { q, limit: 100 });
  const rows = res.data || [];

  el.innerHTML = `
    <div class="toolbar">
      <input type="search" id="cust-search" placeholder="بحث بالاسم أو الهاتف أو البريد…" value="${esc(q)}" />
      <button class="btn" data-act="cust.search">بحث</button>
      <div style="flex:1"></div>
      <button class="btn btn-primary" data-act="cust.new">+ عميل جديد</button>
    </div>

    <div class="card">
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>الاسم</th><th>الهاتف</th><th>البريد</th><th>المصدر</th><th>الحالة</th><th>تاريخ الإضافة</th><th></th></tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map((c) => `
              <tr>
                <td>${esc(c.full_name)}</td>
                <td class="mono" style="direction:ltr;text-align:left">${esc(c.phone || '—')}</td>
                <td class="small muted" style="direction:ltr;text-align:left">${esc(c.email || '—')}</td>
                <td class="small muted">${c.source === 'activation' ? 'تفعيل ذاتي' : c.source === 'manual' ? 'يدوي' : esc(c.source)}</td>
                <td>${badge(c.status)}</td>
                <td class="small muted nowrap">${dateOnly(c.created_at)}</td>
                <td class="nowrap">
                  <button class="btn btn-sm" data-act="cust.view" data-id="${esc(c.id)}">عرض</button>
                  <button class="btn btn-sm btn-ghost" data-act="cust.edit" data-id="${esc(c.id)}">تعديل</button>
                </td>
              </tr>`).join('') : '<tr><td colspan="7"><div class="empty">لا يوجد عملاء</div></td></tr>'}
          </tbody>
        </table>
      </div>
      <div class="small muted" style="margin-top:10px">إجمالي النتائج: ${esc(res.total ?? rows.length)}</div>
    </div>
  `;

  const search = () => { S._custQuery = $('#cust-search').value.trim(); render(); };
  $('[data-act="cust.search"]', el).onclick = search;
  $('#cust-search', el).onkeydown = (e) => { if (e.key === 'Enter') search(); };

  $$('[data-act="cust.view"]', el).forEach((b) => b.onclick = () => showCustomer(b.dataset.id));
  $$('[data-act="cust.edit"]', el).forEach((b) => b.onclick = () => editCustomer(b.dataset.id));
  $('[data-act="cust.new"]', el).onclick = () => editCustomer(null);
};

async function showCustomer(id) {
  const res = await callAdmin('customers.get', { id });
  const d = res.data;
  const c = d.customer;
  openModal({
    title: 'بيانات العميل',
    wide: true,
    body: `
      <div class="grid cols-3" style="margin-bottom:16px">
        <div><div class="small muted">الاسم</div><div>${esc(c.full_name)}</div></div>
        <div><div class="small muted">الهاتف</div><div class="mono" style="direction:ltr">${esc(c.phone || '—')}</div></div>
        <div><div class="small muted">البريد</div><div class="small mono" style="direction:ltr">${esc(c.email || '—')}</div></div>
      </div>
      ${c.notes ? `<div class="small muted" style="margin-bottom:14px">ملاحظات: ${esc(c.notes)}</div>` : ''}

      <h3 style="font-size:14px;margin:18px 0 8px">التراخيص (${d.licenses.length})</h3>
      ${d.licenses.length ? `<div class="table-wrap"><table>
        <thead><tr><th>المنتج</th><th>الخطة</th><th>الحالة</th><th>ينتهي</th><th></th></tr></thead>
        <tbody>${d.licenses.map((l) => `
          <tr>
            <td>${esc(l.products?.name_ar || '—')}</td>
            <td>${esc(l.plans?.name_ar || '—')}</td>
            <td>${badge(l.status)}</td>
            <td class="nowrap">${l.expires_at ? dateOnly(l.expires_at) : 'مدى الحياة'}</td>
            <td><button class="btn btn-sm" data-lic="${esc(l.id)}">إدارة</button></td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">لا تراخيص</div>'}

      <h3 style="font-size:14px;margin:18px 0 8px">المدفوعات (${d.payments.length})</h3>
      ${d.payments.length ? `<div class="table-wrap"><table>
        <thead><tr><th>التاريخ</th><th>المبلغ</th><th>الطريقة</th><th>الحالة</th><th>الإيصال</th></tr></thead>
        <tbody>${d.payments.map((p) => `
          <tr><td class="nowrap">${dateOnly(p.created_at)}</td><td>${money(p.amount_cents, p.currency)}</td>
          <td class="small muted">${esc(p.method)}</td><td>${badge(p.status)}</td><td class="small mono">${esc(p.receipt_number || '—')}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">لا مدفوعات</div>'}
    `,
    footer: `<button class="btn" onclick="document.getElementById('modal-close').click()">إغلاق</button>`,
    onMount: (m) => {
      $$('[data-lic]', m).forEach((b) => b.onclick = () => { closeModal(); showLicense(b.dataset.lic); });
    },
  });
}

async function editCustomer(id) {
  let c = { full_name: '', phone: '', email: '', notes: '', status: 'active' };
  if (id) {
    const res = await callAdmin('customers.get', { id });
    c = res.data.customer;
  }
  openModal({
    title: id ? 'تعديل عميل' : 'عميل جديد',
    body: `
      <div class="field"><label>الاسم *</label><input id="f-name" value="${esc(c.full_name || '')}" /></div>
      <div class="field"><label>الهاتف</label><input id="f-phone" dir="ltr" value="${esc(c.phone || '')}" /></div>
      <div class="field"><label>البريد الإلكتروني</label><input id="f-email" dir="ltr" value="${esc(c.email || '')}" /></div>
      ${id ? `<div class="field"><label>الحالة</label>
        <select id="f-status">
          <option value="active" ${c.status === 'active' ? 'selected' : ''}>نشط</option>
          <option value="blocked" ${c.status === 'blocked' ? 'selected' : ''}>محظور</option>
          <option value="archived" ${c.status === 'archived' ? 'selected' : ''}>مؤرشف</option>
        </select></div>` : ''}
      <div class="field"><label>ملاحظات</label><textarea id="f-notes" rows="3">${esc(c.notes || '')}</textarea></div>
    `,
    footer: `<button class="btn btn-primary" id="f-save">حفظ</button>
             <button class="btn" onclick="document.getElementById('modal-close').click()">إلغاء</button>`,
    onMount: (m) => {
      $('#f-save', m).onclick = async () => {
        const payload = {
          full_name: $('#f-name', m).value.trim(),
          phone: $('#f-phone', m).value.trim() || null,
          email: $('#f-email', m).value.trim() || null,
          notes: $('#f-notes', m).value.trim() || null,
        };
        if (!payload.full_name) return toast('اسم العميل مطلوب', 'err');
        if (id) payload.status = $('#f-status', m).value;
        try {
          await callAdmin(id ? 'customers.update' : 'customers.create', id ? { id, ...payload } : payload);
          closeModal();
          toast('تم الحفظ', 'ok');
          S.customers = [];
          render();
        } catch (e) { failToast(e); }
      };
    },
  });
}

/* ============================================================
   التراخيص
   ============================================================ */
VIEWS.licenses = async (el) => {
  await loadCatalog();
  const f = S._licFilters || { q: '', status: '', product_id: '' };
  const res = await callAdmin('licenses.list', { q: f.q, status: f.status, product_id: f.product_id, limit: 100 });
  const rows = res.data || [];

  el.innerHTML = `
    <div class="toolbar">
      <input type="search" id="lic-q" placeholder="بحث بالعميل أو المنتج…" value="${esc(f.q)}" />
      <select id="lic-status">
        <option value="">كل الحالات</option>
        ${['active', 'expired', 'suspended', 'revoked'].map((s) => `<option value="${s}" ${f.status === s ? 'selected' : ''}>${STATUS_LABELS[s][0]}</option>`).join('')}
      </select>
      <select id="lic-product">
        <option value="">كل المنتجات</option>
        ${S.products.map((p) => `<option value="${esc(p.id)}" ${f.product_id === p.id ? 'selected' : ''}>${esc(p.name_ar)}</option>`).join('')}
      </select>
      <button class="btn" data-act="lic.filter">تصفية</button>
    </div>

    <div class="card">
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>العميل</th><th>المنتج</th><th>الخطة</th><th>الحالة</th><th>الجهاز</th><th>ينتهي</th><th>متبقي</th><th></th></tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map((l) => {
              const dl = l.days_left;
              const dev = (l.devices || []).find((d) => d.is_active);
              return `
              <tr>
                <td>${esc(l.customers?.full_name || '—')}
                  <div class="small muted mono" style="direction:ltr;text-align:left">${esc(l.customers?.phone || '')}</div></td>
                <td>${esc(l.products?.name_ar || '—')} ${l.is_trial ? '<span class="badge gold">تجريبي</span>' : ''}</td>
                <td class="small">${esc(l.plans?.name_ar || '—')}</td>
                <td>${badge(l.status)}</td>
                <td class="small muted">${dev ? esc(dev.device_label || 'جهاز') : '<span class="badge bad">غير مربوط</span>'}</td>
                <td class="nowrap small">${l.expires_at ? dateOnly(l.expires_at) : 'مدى الحياة'}</td>
                <td class="nowrap">${dl === null ? '—' : dl < 0 ? '<span class="badge bad">منتهي</span>' : dl <= 7 ? `<span class="badge warn">${dl} يوم</span>` : `<span class="small muted">${dl} يوم</span>`}</td>
                <td class="nowrap"><button class="btn btn-sm" data-act="lic.view" data-id="${esc(l.id)}">إدارة</button></td>
              </tr>`;
            }).join('') : '<tr><td colspan="8"><div class="empty">لا توجد تراخيص</div></td></tr>'}
          </tbody>
        </table>
      </div>
      <div class="small muted" style="margin-top:10px">إجمالي: ${esc(res.total ?? rows.length)}</div>
    </div>
  `;

  $('[data-act="lic.filter"]', el).onclick = () => {
    S._licFilters = { q: $('#lic-q').value.trim(), status: $('#lic-status').value, product_id: $('#lic-product').value };
    render();
  };
  $('#lic-q', el).onkeydown = (e) => { if (e.key === 'Enter') $('[data-act="lic.filter"]', el).click(); };
  $$('[data-act="lic.view"]', el).forEach((b) => b.onclick = () => showLicense(b.dataset.id));
};

async function showLicense(id) {
  const res = await callAdmin('licenses.get', { id });
  const { license: l, devices, subscriptions, payments, audit } = res.data;
  const active = devices.find((d) => d.is_active);

  openModal({
    title: `ترخيص — ${l.products?.name_ar || ''}`,
    wide: true,
    body: `
      <div class="grid cols-4" style="margin-bottom:14px">
        <div><div class="small muted">العميل</div><div>${esc(l.customers?.full_name || '—')}</div></div>
        <div><div class="small muted">الخطة</div><div>${esc(l.plans?.name_ar || '—')}</div></div>
        <div><div class="small muted">الحالة</div><div>${badge(l.status)}</div></div>
        <div><div class="small muted">ينتهي</div><div>${l.expires_at ? dateOnly(l.expires_at) : 'مدى الحياة'}</div></div>
      </div>
      <div class="grid cols-4" style="margin-bottom:16px">
        <div><div class="small muted">بدأ في</div><div class="small">${dt(l.activated_at)}</div></div>
        <div><div class="small muted">آخر تحقق</div><div class="small">${dt(l.last_check_at)}</div></div>
        <div><div class="small muted">المعرّف</div><div class="small mono" style="direction:ltr;font-size:11px">${esc(l.id)}</div></div>
        <div><div class="small muted">تجريبي</div><div>${l.is_trial ? 'نعم' : 'لا'}</div></div>
      </div>

      <h3 style="font-size:14px;margin:16px 0 8px">الأجهزة</h3>
      ${devices.length ? `<div class="table-wrap"><table>
        <thead><tr><th>الجهاز</th><th>النظام</th><th>الإصدار</th><th>أول ظهور</th><th>آخر ظهور</th><th>الحالة</th></tr></thead>
        <tbody>${devices.map((d) => `
          <tr>
            <td>${esc(d.device_label || 'جهاز')}<div class="small muted mono" style="direction:ltr;font-size:10px">${esc(String(d.device_fingerprint).slice(0, 16))}…</div></td>
            <td class="small muted">${esc(d.os_version || '—')}</td>
            <td class="small muted">${esc(d.app_version || '—')}</td>
            <td class="small nowrap">${dateOnly(d.first_seen_at)}</td>
            <td class="small nowrap">${dt(d.last_seen_at)}</td>
            <td>${d.is_active ? '<span class="badge ok">فعّال</span>' : '<span class="badge muted">ملغى</span>'}</td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">لا أجهزة مربوطة</div>'}

      <h3 style="font-size:14px;margin:16px 0 8px">فترات الاشتراك</h3>
      ${subscriptions.length ? `<div class="table-wrap"><table>
        <thead><tr><th>الخطة</th><th>من</th><th>إلى</th><th>الحالة</th></tr></thead>
        <tbody>${subscriptions.map((s) => `
          <tr><td class="small">${esc(s.plans?.name_ar || '—')}</td><td class="small nowrap">${dateOnly(s.starts_at)}</td>
          <td class="small nowrap">${s.ends_at ? dateOnly(s.ends_at) : 'مدى الحياة'}</td><td>${badge(s.status)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">لا فترات</div>'}

      <h3 style="font-size:14px;margin:16px 0 8px">المدفوعات</h3>
      ${payments.length ? `<div class="table-wrap"><table>
        <thead><tr><th>التاريخ</th><th>المبلغ</th><th>الحالة</th><th>الإيصال</th></tr></thead>
        <tbody>${payments.map((p) => `
          <tr><td class="small nowrap">${dateOnly(p.created_at)}</td><td>${money(p.amount_cents, p.currency)}</td>
          <td>${badge(p.status)}</td><td class="small mono">${esc(p.receipt_number || '—')}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">لا مدفوعات</div>'}

      <h3 style="font-size:14px;margin:16px 0 8px">آخر العمليات على الترخيص</h3>
      <div class="table-wrap"><table><tbody>
        ${(audit || []).map((a) => `<tr><td class="small">${esc(a.action)}</td><td class="small muted nowrap">${dt(a.created_at)}</td></tr>`).join('') || '<tr><td class="muted">لا يوجد</td></tr>'}
      </tbody></table></div>
    `,
    footer: `
      ${l.status === 'active'
        ? `<button class="btn btn-danger" data-l="suspend">إيقاف مؤقت</button>`
        : `<button class="btn btn-ok" data-l="activate">إعادة التفعيل</button>`}
      <button class="btn" data-l="extend">تمديد</button>
      <button class="btn" data-l="reset">تغيير الجهاز</button>
      <button class="btn btn-ghost" data-l="unbind">إلغاء ربط الجهاز</button>
      <button class="btn btn-danger" data-l="revoke">إلغاء الترخيص</button>
      <button class="btn btn-ghost" style="margin-inline-start:auto" onclick="document.getElementById('modal-close').click()">إغلاق</button>
    `,
    onMount: (m) => {
      const run = async (fn) => { try { await fn(); } catch (e) { failToast(e); } };
      $('[data-l="suspend"]', m)?.addEventListener('click', () => run(async () => {
        await callAdmin('licenses.set_status', { id, status: 'suspended', reason: 'إيقاف من اللوحة' });
        toast('تم الإيقاف', 'ok'); closeModal(); render();
      }));
      $('[data-l="activate"]', m)?.addEventListener('click', () => run(async () => {
        await callAdmin('licenses.set_status', { id, status: 'active' });
        toast('تمت إعادة التفعيل', 'ok'); closeModal(); render();
      }));
      $('[data-l="revoke"]', m)?.addEventListener('click', () => run(async () => {
        if (!confirm('إلغاء الترخيص نهائيًا؟ لن يعمل التطبيق على الجهاز.')) return;
        await callAdmin('licenses.set_status', { id, status: 'revoked', reason: 'إلغاء نهائي' });
        toast('تم الإلغاء', 'ok'); closeModal(); render();
      }));
      $('[data-l="unbind"]', m)?.addEventListener('click', () => run(async () => {
        if (!confirm('إلغاء ربط الجهاز الحالي؟ سيتوقف التطبيق حتى يُربط جهاز جديد.')) return;
        const r = await callAdmin('licenses.unbind', { id, reason: 'owner_unbind' });
        toast(`تم إلغاء ربط ${r.data.devices_unbound} جهاز`, 'ok'); closeModal(); render();
      }));
      $('[data-l="extend"]', m)?.addEventListener('click', () => extendLicense(l));
      $('[data-l="reset"]', m)?.addEventListener('click', () => run(async () => {
        const r = await callAdmin('licenses.reset_device', { id, ttl_hours: 24 });
        openModal({
          title: 'كود تغيير الجهاز',
          body: `
            <p class="small muted">سلّم هذا الكود للعميل. يدخله في التطبيق على الجهاز الجديد خلال ٢٤ ساعة.
            يُستخدم مرة واحدة، وبعد استخدامه يتوقف الجهاز القديم فورًا.</p>
            <div style="text-align:center;font-size:34px;letter-spacing:10px;font-family:monospace;color:var(--gold-light);margin:22px 0" class="mono">
              ${esc(r.data.reset_code)}
            </div>
            <div class="small muted center">ينتهي في: ${dt(r.data.expires_at)}</div>
          `,
          footer: `<button class="btn btn-primary" onclick="navigator.clipboard.writeText('${esc(r.data.reset_code)}').then(()=>this.textContent='تم النسخ')">نسخ الكود</button>
                   <button class="btn" onclick="document.getElementById('modal-close').click()">إغلاق</button>`,
        });
      }));
    },
  });
}

async function extendLicense(l) {
  await loadCatalog();
  const plans = plansFor(l.product_id);
  openModal({
    title: 'تمديد الترخيص',
    body: `
      <div class="field"><label>الخطة</label>
        <select id="x-plan">${plans.map((p) => `<option value="${esc(p.id)}" ${p.id === l.plan_id ? 'selected' : ''}>${esc(p.name_ar)}${p.duration_days ? ` — ${p.duration_days} يوم` : ' — مدى الحياة'}</option>`).join('')}</select>
      </div>
      <div class="field"><label>ملاحظة (اختياري)</label><input id="x-note" /></div>
      <p class="small muted">التمديد يبدأ من تاريخ الانتهاء الحالي إن كان في المستقبل، أو من اليوم إن كان منتهيًا.</p>
    `,
    footer: `<button class="btn btn-primary" id="x-save">تمديد</button>
             <button class="btn" onclick="document.getElementById('modal-close').click()">إلغاء</button>`,
    onMount: (m) => {
      $('#x-save', m).onclick = async () => {
        try {
          const r = await callAdmin('licenses.extend', { id: l.id, plan_id: $('#x-plan', m).value, note: $('#x-note', m).value.trim() || null });
          toast(`تم التمديد حتى ${dateOnly(r.data.expires_at)}`, 'ok');
          closeModal();
          render();
        } catch (e) { failToast(e); }
      };
    },
  });
}

/* ============================================================
   أكواد التفعيل
   ============================================================ */
VIEWS.codes = async (el) => {
  await loadCatalog();
  const statusFilter = S._codeStatus || '';
  const [batches, codes] = await Promise.all([
    callAdmin('codes.batches'),
    callAdmin('codes.list', { status: statusFilter, limit: 100 }),
  ]);

  el.innerHTML = `
    <div class="grid cols-2" style="margin-bottom:18px">
      <div class="card">
        <h3>توليد دفعة أكواد</h3>
        <div class="field"><label>المنتج</label>
          <select id="g-product">${S.products.map((p) => `<option value="${esc(p.id)}">${esc(p.name_ar)}${p.kind === 'bundle' ? ' (باقة)' : ''}</option>`).join('')}</select>
        </div>
        <div class="field"><label>الخطة</label><select id="g-plan"></select></div>
        <div class="grid cols-2" style="gap:10px">
          <div class="field"><label>عدد الأكواد (١ – ٥٠٠)</label><input id="g-count" type="number" min="1" max="500" value="1" /></div>
          <div class="field"><label>صلاحية الكود (اختياري)</label><input id="g-expiry" type="date" />
            <div class="small muted" style="margin-top:4px">اتركها فاضية لو الكود من غير تاريخ انتهاء</div></div>
        </div>
        <div class="field"><label>اسم الدفعة</label><input id="g-label" placeholder="مثال: دفعة ديسمبر" /></div>
        <button class="btn btn-primary" id="g-go" style="width:100%">توليد</button>
        <p class="small muted" style="margin:10px 0 0">الأكواد تُعرض مرة واحدة فقط وتُحفظ مبصومة. احفظها أو نزّلها قبل الإغلاق.</p>
      </div>

      <div class="card" id="g-result">
        <h3>النتيجة</h3>
        <div class="empty">لم تُولّد أكواد في هذه الجلسة بعد</div>
      </div>
    </div>

    <div class="card" style="margin-bottom:18px">
      <h3>الدفعات</h3>
      <div id="batches-list">${batchesListHtml(batches)}</div>
    </div>

    <div class="card">
      <h3>الأكواد</h3>
      <div class="toolbar" style="margin-bottom:12px">
        <select id="c-status">
          <option value="">كل الحالات</option>
          ${['available', 'reserved', 'used', 'void'].map((s) => `<option value="${s}" ${statusFilter === s ? 'selected' : ''}>${STATUS_LABELS[s][0]}</option>`).join('')}
        </select>
        <button class="btn" id="c-filter">تصفية</button>
      </div>
      <div id="codes-list">${codesListHtml(codes)}</div>
    </div>
  `;

  const prodSel = $('#g-product', el);
  const planSel = $('#g-plan', el);
  const goBtn = $('#g-go', el);
  const syncGo = () => { goBtn.disabled = !planSel.value; };

  const fillPlans = () => {
    const list = plansFor(prodSel.value);
    planSel.innerHTML = '<option value="">— اختر الخطة —</option>' + list.map((p) => `<option value="${esc(p.id)}">${esc(p.name_ar)}${p.duration_days ? ` (${p.duration_days} يوم)` : ''}</option>`).join('');
    // الافتراضي: الخطة السنوية المفعّلة إن وُجدت، وإلا تبقى «اختر الخطة» والزر معطّل
    const yearly = list.find((p) => p.code === 'yearly' && p.is_active !== false);
    planSel.value = yearly ? yearly.id : '';
    syncGo();
  };
  fillPlans();
  prodSel.onchange = fillPlans;
  planSel.onchange = syncGo;

  const bindBatchButtons = () => $$('[data-batch]', el).forEach((b) => b.onclick = () => { S._codeBatch = b.dataset.batch; showBatch(b.dataset.batch); });
  const bindVoidButtons = () => $$('[data-void]', el).forEach((b) => b.onclick = async () => {
    if (!confirm('إلغاء هذا الكود؟')) return;
    try { await callAdmin('codes.void', { id: b.dataset.void, reason: 'إلغاء من اللوحة' }); toast('تم الإلغاء', 'ok'); render(); }
    catch (e) { failToast(e); }
  });
  bindBatchButtons();
  bindVoidButtons();

  // بعد التوليد: نحدّث جدولي الدفعات والأكواد بدل ما يفضلوا على بيانات قديمة
  const refreshLists = async () => {
    const [b, c] = await Promise.all([
      callAdmin('codes.batches'),
      callAdmin('codes.list', { status: S._codeStatus || '', limit: 100 }),
    ]);
    const bl = $('#batches-list', el);
    if (bl) { bl.innerHTML = batchesListHtml(b); bindBatchButtons(); }
    const cl = $('#codes-list', el);
    if (cl) { cl.innerHTML = codesListHtml(c); bindVoidButtons(); }
  };

  goBtn.onclick = async () => {
    if (!planSel.value) { toast('اختر الخطة الأول', 'err'); planSel.focus(); return; }
    const expiryInput = $('#g-expiry', el).value;
    if (expiryInput) {
      const chosen = new Date(expiryInput + 'T23:59:59');
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (isNaN(chosen) || chosen < today) {
        toast('تاريخ الصلاحية لازم يكون النهاردة أو بعده', 'err');
        $('#g-expiry', el).focus();
        return;
      }
    }
    goBtn.disabled = true;
    try {
      const res = await callAdmin('codes.generate', {
        product_id: prodSel.value,
        plan_id: planSel.value,
        count: Number($('#g-count', el).value) || 1,
        batch_label: $('#g-label', el).value.trim() || undefined,
        expires_at: expiryInput ? new Date(expiryInput + 'T23:59:59').toISOString() : undefined,
      });
      showGeneratedCodes(res.data);
      toast(`تم توليد ${res.data.created} كودًا`, 'ok');
      $('#g-result', el)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      try { await refreshLists(); } catch (e) { failToast(e); }
    } catch (e) { failToast(e); }
    finally { syncGo(); }
  };

  $('#c-filter', el).onclick = () => { S._codeStatus = $('#c-status', el).value; render(); };
};

function batchesListHtml(batches) {
  if (!batches.data.length) return '<div class="empty">لا دفعات</div>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>الدفعة</th><th>المنتج</th><th>الخطة</th><th>الإجمالي</th><th>متاح</th><th>مستخدم</th><th>ملغي</th><th>التاريخ</th><th></th></tr></thead>
    <tbody>${batches.data.map((b) => `
      <tr>
        <td>${esc(b.batch_label || '—')}</td>
        <td>${esc(b.product_name || '—')}</td>
        <td class="small">${esc(b.plan_name || '—')}</td>
        <td>${esc(b.total)}</td>
        <td><span class="badge ok">${esc(b.available ?? 0)}</span></td>
        <td><span class="badge muted">${esc(b.used ?? 0)}</span></td>
        <td>${esc(b.void ?? 0)}</td>
        <td class="small nowrap">${dateOnly(b.created_at)}</td>
        <td><button class="btn btn-sm" data-batch="${esc(b.batch_id)}">عرض</button></td>
      </tr>`).join('')}</tbody></table></div>`;
}

function codesListHtml(codes) {
  if (!codes.data.length) return '<div class="empty">لا أكواد</div>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>الكود</th><th>المنتج</th><th>الخطة</th><th>الحالة</th><th>تاريخ الانتهاء</th><th>العميل</th><th>الاستخدام</th><th>الدفعة</th><th></th></tr></thead>
    <tbody>${codes.data.map((c) => `
      <tr>
        <td class="mono" style="direction:ltr;text-align:left">${esc(c.code_display)}</td>
        <td class="small">${esc(c.product_name || '—')}</td>
        <td class="small muted">${esc(c.plan_name || '—')}</td>
        <td>${badge(c.status)}</td>
        <td class="small nowrap">${codeExpiryCell(c)}</td>
        <td class="small">${esc(c.customer_name || '—')}</td>
        <td class="small muted nowrap">${c.used_at ? dt(c.used_at) : '—'}</td>
        <td class="small muted">${esc(c.batch_label || '—')}</td>
        <td>${c.status === 'available' || c.status === 'reserved' ? `<button class="btn btn-sm btn-danger" data-void="${esc(c.id)}">إلغاء</button>` : ''}</td>
      </tr>`).join('')}</tbody></table></div>
    <div class="small muted" style="margin-top:10px">إجمالي: ${esc(codes.total ?? codes.data.length)}</div>`;
}

function showGeneratedCodes(d) {
  const box = $('#g-result');
  if (!box) return;
  box.innerHTML = `
    <h3>تم توليد ${d.created} كودًا</h3>
    <div class="small muted" style="margin-bottom:10px">${esc(d.plan_name || '')} — ${esc(d.batch_label)}</div>
    <div class="codes-out" id="codes-out">${d.codes.map((c) => `<code>${esc(c)}</code>`).join('')}</div>
    <div class="toolbar" style="margin-top:12px">
      <button class="btn btn-primary" id="codes-copy">نسخ الكل</button>
      <button class="btn" id="codes-csv">تنزيل CSV</button>
    </div>
    <p class="small" style="color:var(--warn);margin:8px 0 0">هذه الأكواد لن تظهر مرة أخرى. احفظها الآن.</p>
  `;
  $('#codes-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(d.codes.join('\n')); toast('تم نسخ الأكواد', 'ok'); }
    catch { toast('تعذّر النسخ، حدّد النص يدويًا', 'err'); }
  };
  $('#codes-csv').onclick = () => {
    const rows = [['code', 'product', 'plan', 'batch', 'expires_at']]
      .concat(d.codes.map((c) => [c, d.product_id, d.plan_name, d.batch_label, d.expires_at || '']));
    const csv = '\ufeff' + rows.map((r) => r.map((x) => `"${String(x).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `codes-${d.batch_label || d.batch_id}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
}

async function showBatch(batchId) {
  const res = await callAdmin('codes.list', { batch_id: batchId, limit: 200 });
  openModal({
    title: 'أكواد الدفعة',
    wide: true,
    body: `
      <p class="small muted">الكود الكامل لا يمكن استرجاعه — تُحفظ البصمة فقط. هذا ما تراه للدعم:</p>
      <div class="table-wrap"><table>
        <thead><tr><th>الكود</th><th>الحالة</th><th>العميل</th><th>الاستخدام</th></tr></thead>
        <tbody>${res.data.map((c) => `
          <tr><td class="mono" style="direction:ltr;text-align:left">${esc(c.code_display)}</td>
          <td>${badge(c.status)}</td><td class="small">${esc(c.customer_name || '—')}</td>
          <td class="small muted nowrap">${c.used_at ? dt(c.used_at) : '—'}</td></tr>`).join('')}</tbody></table></div>
    `,
    footer: `<button class="btn" onclick="document.getElementById('modal-close').click()">إغلاق</button>`,
  });
}

/* ============================================================
   الأجهزة
   ============================================================ */
VIEWS.devices = async (el) => {
  const res = await callAdmin('devices.list', { limit: 150 });
  const rows = res.data || [];

  el.innerHTML = `
    <div class="card">
      <h3>الأجهزة المربوطة</h3>
      ${rows.length ? `<div class="table-wrap"><table>
        <thead><tr><th>الجهاز</th><th>العميل</th><th>المنتج</th><th>الإصدار</th><th>أول ظهور</th><th>آخر ظهور</th><th>الحالة</th><th></th></tr></thead>
        <tbody>${rows.map((d) => `
          <tr>
            <td>${esc(d.device_label || 'جهاز')}
              <div class="small muted mono" style="direction:ltr;text-align:left;font-size:10px">${esc(String(d.device_fingerprint).slice(0, 20))}…</div></td>
            <td class="small">${esc(d.licenses?.customers?.full_name || '—')}
              <div class="small muted mono" style="direction:ltr;text-align:left">${esc(d.licenses?.customers?.phone || '')}</div></td>
            <td class="small">${esc(d.licenses?.products?.name_ar || '—')}</td>
            <td class="small muted">${esc(d.app_version || '—')}</td>
            <td class="small nowrap">${dateOnly(d.first_seen_at)}</td>
            <td class="small nowrap">${dt(d.last_seen_at)}</td>
            <td>${d.is_active ? '<span class="badge ok">فعّال</span>' : '<span class="badge muted">ملغى</span>'}</td>
            <td>${d.is_active ? `<button class="btn btn-sm btn-ghost" data-unbind="${esc(d.license_id)}">إلغاء الربط</button>` : ''}</td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">لا أجهزة</div>'}
    </div>
  `;

  $$('[data-unbind]', el).forEach((b) => b.onclick = async () => {
    if (!confirm('إلغاء ربط هذا الجهاز؟')) return;
    try { await callAdmin('licenses.unbind', { id: b.dataset.unbind, reason: 'owner_unbind' }); toast('تم إلغاء الربط', 'ok'); render(); }
    catch (e) { failToast(e); }
  });
};

/* ============================================================
   المدفوعات
   ============================================================ */
const METHODS = { cash: 'نقدي', transfer: 'تحويل بنكي', wallet: 'محفظة إلكترونية', card_portal: 'بورتال دفع', other: 'أخرى' };

VIEWS.payments = async (el) => {
  const statusFilter = S._payStatus || '';
  const res = await callAdmin('payments.list', { status: statusFilter, limit: 100 });
  const rows = res.data || [];
  const sum = res.summary || {};

  el.innerHTML = `
    <div class="grid cols-3" style="margin-bottom:18px">
      ${kpi('إجمالي المعتمد', money(sum.revenue_cents), `${sum.approved_count ?? 0} عملية`, 'gold')}
      ${kpi('بانتظار الاعتماد', sum.pending_count ?? 0, 'تحتاج مراجعة')}
      ${kpi('عدد العمليات المعروضة', rows.length, 'حسب التصفية')}
    </div>

    <div class="toolbar">
      <select id="p-status">
        <option value="">كل الحالات</option>
        ${['pending', 'approved', 'rejected', 'refunded'].map((s) => `<option value="${s}" ${statusFilter === s ? 'selected' : ''}>${STATUS_LABELS[s][0]}</option>`).join('')}
      </select>
      <button class="btn" id="p-filter">تصفية</button>
      <div style="flex:1"></div>
      <button class="btn btn-primary" id="p-new">+ تسجيل دفعة</button>
    </div>

    <div class="card">
      <div class="table-wrap"><table>
        <thead><tr><th>التاريخ</th><th>العميل</th><th>المبلغ</th><th>الطريقة</th><th>المرجع</th><th>الحالة</th><th>الإيصال</th><th></th></tr></thead>
        <tbody>
          ${rows.length ? rows.map((p) => `
            <tr>
              <td class="small nowrap">${dateOnly(p.created_at)}</td>
              <td class="small">${esc(p.customers?.full_name || '—')}</td>
              <td class="nowrap">${money(p.amount_cents, p.currency)}</td>
              <td class="small muted">${esc(METHODS[p.method] || p.method)}</td>
              <td class="small muted mono" style="direction:ltr;text-align:left">${esc(p.reference || '—')}</td>
              <td>${badge(p.status)}</td>
              <td class="small mono">${esc(p.receipt_number || '—')}</td>
              <td class="nowrap">
                ${p.status === 'pending' ? `
                  <button class="btn btn-sm btn-ok" data-approve="${esc(p.id)}">اعتماد</button>
                  <button class="btn btn-sm btn-danger" data-reject="${esc(p.id)}">رفض</button>` : ''}
                ${p.status === 'approved' ? `<button class="btn btn-sm" data-receipt="${esc(p.id)}">إيصال</button>` : ''}
              </td>
            </tr>`).join('') : '<tr><td colspan="8"><div class="empty">لا مدفوعات</div></td></tr>'}
        </tbody>
      </table></div>
    </div>
  `;

  $('#p-filter', el).onclick = () => { S._payStatus = $('#p-status', el).value; render(); };
  $('#p-new', el).onclick = newPayment;
  $$('[data-approve]', el).forEach((b) => b.onclick = () => approvePayment(b.dataset.approve));
  $$('[data-reject]', el).forEach((b) => b.onclick = async () => {
    const reason = prompt('سبب الرفض؟') || '';
    try { await callAdmin('payments.reject', { id: b.dataset.reject, reason }); toast('تم الرفض', 'ok'); render(); }
    catch (e) { failToast(e); }
  });
  $$('[data-receipt]', el).forEach((b) => b.onclick = () => showReceipt(b.dataset.receipt));
};

async function newPayment() {
  await loadCustomersLite(true);
  openModal({
    title: 'تسجيل دفعة',
    body: `
      <div class="field"><label>العميل</label>
        <select id="n-customer">
          <option value="">— بدون عميل —</option>
          ${S.customers.map((c) => `<option value="${esc(c.id)}">${esc(c.full_name)}${c.phone ? ' — ' + esc(c.phone) : ''}</option>`).join('')}
        </select>
      </div>
      <div class="grid cols-2" style="gap:10px">
        <div class="field"><label>المبلغ (جنيه)</label><input id="n-amount" type="number" min="1" step="0.01" placeholder="299" /></div>
        <div class="field"><label>طريقة الدفع</label>
          <select id="n-method">
            ${Object.entries(METHODS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="field"><label>مرجع العملية (اختياري)</label><input id="n-ref" dir="ltr" placeholder="رقم التحويل أو المحفظة" /></div>
      <div class="field"><label>ملاحظات</label><input id="n-notes" /></div>
      <p class="small muted">تُسجَّل العملية كـ«قيد المراجعة». لا تُعد مدفوعة إلا بعد اعتمادها.</p>
    `,
    footer: `<button class="btn btn-primary" id="n-save">حفظ</button>
             <button class="btn" onclick="document.getElementById('modal-close').click()">إلغاء</button>`,
    onMount: (m) => {
      $('#n-save', m).onclick = async () => {
        const amount = Math.round(Number($('#n-amount', m).value) * 100);
        if (!(amount > 0)) return toast('أدخل مبلغًا صحيحًا', 'err');
        try {
          await callAdmin('payments.create', {
            customer_id: $('#n-customer', m).value || null,
            amount_cents: amount,
            method: $('#n-method', m).value,
            reference: $('#n-ref', m).value.trim() || null,
            notes: $('#n-notes', m).value.trim() || null,
          });
          closeModal(); toast('تم تسجيل الدفعة', 'ok'); render();
        } catch (e) { failToast(e); }
      };
    },
  });
}

async function approvePayment(id) {
  const list = await callAdmin('payments.list', { limit: 200 });
  const p = (list.data || []).find((x) => x.id === id);
  if (!p) return toast('العملية غير موجودة', 'err');

  await loadCatalog();
  let codes = [];
  if (p.customer_id) {
    const c = await callAdmin('codes.list', { customer_id: p.customer_id, status: 'available', limit: 50 });
    codes = c.data || [];
  }
  const plans = p.license_id ? plansFor(p.licenses?.product_id) : [];

  openModal({
    title: 'اعتماد الدفعة',
    body: `
      <div class="grid cols-3" style="margin-bottom:16px">
        <div><div class="small muted">المبلغ</div><div>${money(p.amount_cents, p.currency)}</div></div>
        <div><div class="small muted">العميل</div><div>${esc(p.customers?.full_name || '—')}</div></div>
        <div><div class="small muted">الطريقة</div><div>${esc(METHODS[p.method] || p.method)}</div></div>
      </div>
      <div class="field"><label>رقم الإيصال</label><input id="a-receipt" class="mono" dir="ltr" value="${esc(p.receipt_number || '')}" placeholder="يُولَّد تلقائيًا إن تُرك فارغًا" /></div>
      ${plans.length ? `
        <div class="field"><label>تمديد الترخيص (اختياري)</label>
          <select id="a-plan"><option value="">— بدون تمديد —</option>
            ${plans.map((x) => `<option value="${esc(x.id)}">${esc(x.name_ar)}</option>`).join('')}
          </select>
        </div>` : ''}
      ${codes.length ? `
        <div class="field"><label>أكواد تُسلَّم للعميل</label>
          <div style="max-height:160px;overflow:auto;border:1px solid var(--line);border-radius:10px;padding:8px">
            ${codes.map((c) => `<label style="display:block;padding:4px 0"><input type="checkbox" value="${esc(c.id)}" class="a-code" /> <span class="mono">${esc(c.code_display)}</span> <span class="small muted">${esc(c.product_name || '')}</span></label>`).join('')}
          </div>
        </div>` : ''}
      <p class="small muted">بعد الاعتماد تصبح العملية «معتمد» ولا يمكن التراجع عنها من الواجهة.</p>
    `,
    footer: `<button class="btn btn-primary" id="a-go">اعتماد</button>
             <button class="btn" onclick="document.getElementById('modal-close').click()">إلغاء</button>`,
    onMount: (m) => {
      $('#a-go', m).onclick = async () => {
        const codeIds = $$('.a-code', m).filter((x) => x.checked).map((x) => x.value);
        try {
          const r = await callAdmin('payments.approve', {
            id,
            receipt_number: $('#a-receipt', m).value.trim() || null,
            plan_id: $('#a-plan', m)?.value || null,
            code_ids: codeIds,
          });
          toast('تم اعتماد الدفعة', 'ok');
          closeModal();
          if (r.data.extension?.expires_at) toast('تم التمديد حتى ' + dateOnly(r.data.extension.expires_at), 'ok');
          render();
        } catch (e) { failToast(e); }
      };
    },
  });
}

async function showReceipt(id) {
  const res = await callAdmin('payments.receipt', { id });
  const r = res.data;
  const html = `
    <div class="receipt" id="receipt-doc">
      <div class="rhead">
        <div>
          <h2>${esc(CFG.SYSTEM_NAME || 'إيصال دفع')}</h2>
          <div class="small">إيصال رقم: ${esc(r.receipt_number)}</div>
        </div>
        <div style="text-align:left">
          <div class="small">التاريخ: ${dateOnly(r.issued_at)}</div>
          <div class="small">الحالة: ${esc(STATUS_LABELS[r.status]?.[0] || r.status)}</div>
        </div>
      </div>
      <table>
        <tbody>
          <tr><th style="width:140px">العميل</th><td>${esc(r.customer?.name || '—')}${r.customer?.phone ? ' — ' + esc(r.customer.phone) : ''}</td></tr>
          ${r.item ? `<tr><th>المنتج</th><td>${esc(r.item.product || '—')}</td></tr>
          <tr><th>الخطة</th><td>${esc(r.item.plan || '—')}</td></tr>` : ''}
          <tr><th>طريقة الدفع</th><td>${esc(METHODS[r.method] || r.method)}${r.reference ? ' — ' + esc(r.reference) : ''}</td></tr>
          ${r.notes ? `<tr><th>ملاحظات</th><td>${esc(r.notes)}</td></tr>` : ''}
        </tbody>
      </table>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:18px">
        <div>الإجمالي</div>
        <div class="total">${money(r.amount_cents, r.currency)}</div>
      </div>
      <div class="foot"><span>شكرًا لتعاملكم</span><span>${esc(r.receipt_number)}</span></div>
    </div>
  `;
  openModal({
    title: 'الإيصال',
    body: html,
    footer: `<button class="btn btn-primary" id="r-print">طباعة</button>
             <button class="btn" onclick="document.getElementById('modal-close').click()">إغلاق</button>`,
    onMount: () => {
      $('#r-print').onclick = () => {
        $('#print-area').innerHTML = $('#receipt-doc').outerHTML;
        window.print();
        setTimeout(() => { $('#print-area').innerHTML = ''; }, 500);
      };
    },
  });
}

/* ============================================================
   التنبيهات
   ============================================================ */
VIEWS.notifications = async (el) => {
  const res = await callAdmin('notifications.list', { limit: 100 });
  S.unread = res.unread_count || 0;
  updateNotifBadge();

  el.innerHTML = `
    <div class="toolbar">
      <button class="btn" id="n-scan">فحص قرب الانتهاء الآن</button>
      <button class="btn btn-ghost" id="n-readall">تعليم الكل كمقروء</button>
      <div style="flex:1"></div>
      <span class="small muted">غير مقروء: ${esc(S.unread)}</span>
    </div>
    <div class="card">
      ${res.data.length ? `<div class="table-wrap"><table>
        <thead><tr><th>النوع</th><th>العنوان</th><th>التفاصيل</th><th>العميل</th><th>التاريخ</th><th></th></tr></thead>
        <tbody>${res.data.map((n) => `
          <tr style="${n.is_read ? 'opacity:.6' : ''}">
            <td>${badge(n.severity === 'critical' ? 'revoked' : n.severity === 'warning' ? 'pending' : 'approved')}</td>
            <td class="small">${esc(n.title)}</td>
            <td class="small muted">${esc(n.body || '')}</td>
            <td class="small">${esc(n.customers?.full_name || '—')}</td>
            <td class="small muted nowrap">${dt(n.created_at)}</td>
            <td>${n.is_read ? '' : `<button class="btn btn-sm btn-ghost" data-read="${esc(n.id)}">تم</button>`}</td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">لا تنبيهات</div>'}
    </div>
  `;

  $('#n-scan', el).onclick = async () => {
    try {
      const r = await callAdmin('notifications.scan', { days: 7 });
      toast(`تنبيهات جديدة: ${(r.data.expiring_created || 0) + (r.data.expired_created || 0)}`, 'ok');
      render();
    } catch (e) { failToast(e); }
  };
  $('#n-readall', el).onclick = async () => { try { await callAdmin('notifications.read_all'); render(); } catch (e) { failToast(e); } };
  $$('[data-read]', el).forEach((b) => b.onclick = async () => {
    try { await callAdmin('notifications.read', { id: b.dataset.read }); render(); } catch (e) { failToast(e); }
  });
};

/* ============================================================
   سجل العمليات
   ============================================================ */
VIEWS.audit = async (el) => {
  // التصفية هنا في الصفحة على السطور المحمّلة — لا تُرسل للخادم
  const q = (S._auditAction || '').trim().toLowerCase();
  const res = await callAdmin('audit.list', { limit: 150 });
  const all = res.data || [];
  const rows = q ? all.filter((a) => String(a.action || '').toLowerCase().includes(q)) : all;
  el.innerHTML = `
    <div class="toolbar">
      <input type="search" id="a-action" placeholder="تصفية باسم العملية (مثال: license_activated)" value="${esc(S._auditAction || '')}" />
      <button class="btn" id="a-filter">تصفية</button>
    </div>
    <div class="card">
      <div class="table-wrap"><table>
        <thead><tr><th>الوقت</th><th>العملية</th><th>الكيان</th><th>الفاعل</th><th>الخطورة</th><th>IP</th></tr></thead>
        <tbody>
          ${rows.map((a) => `
            <tr>
              <td class="small nowrap">${dt(a.created_at)}</td>
              <td class="small mono" style="direction:ltr;text-align:left">${esc(a.action)}</td>
              <td class="small muted">${esc(a.entity || '')} ${a.entity_id ? `<span class="mono" style="font-size:10px">${esc(String(a.entity_id).slice(0, 8))}…</span>` : ''}</td>
              <td class="small muted">${esc(a.actor_type)}</td>
              <td>${badge(a.severity === 'critical' ? 'revoked' : a.severity === 'warning' ? 'pending' : 'approved')}</td>
              <td class="small muted mono">${esc(a.ip || '—')}</td>
            </tr>`).join('') || '<tr><td colspan="6"><div class="empty">لا سجلات</div></td></tr>'}
        </tbody>
      </table></div>
      <div class="small muted" style="margin-top:10px">إجمالي: ${esc(rows.length)}${q ? ` (من ${esc(all.length)})` : ''}</div>
    </div>
  `;
  // تفريغ الخانة يرجّع كل السطور
  $('#a-filter', el).onclick = () => { S._auditAction = $('#a-action', el).value.trim(); render(); };
};

/* ============================================================
   الإعدادات: الأسعار وإعدادات المنظومة
   ============================================================ */
VIEWS.settings = async (el) => {
  await loadCatalog(true);
  const settings = await callAdmin('settings.get');
  const byKey = Object.fromEntries((settings.data || []).map((s) => [s.key, s.value]));

  el.innerHTML = `
    <div class="card" style="margin-bottom:18px">
      <h3>أسعار المنتجات</h3>
      <p class="small muted" style="margin:-6px 0 14px">لا توجد أي أسعار داخل كود التطبيقات. الأسعار هنا فقط، والتطبيق يقرأها من الخادم.</p>
      ${S.products.map((p) => `
        <div style="margin-bottom:18px">
          <div style="font-weight:600;margin-bottom:6px">${esc(p.name_ar)} ${p.kind === 'bundle' ? '<span class="badge gold">باقة</span>' : ''}</div>
          <div class="table-wrap"><table>
            <thead><tr><th>الخطة</th><th>المدة</th><th>السعر (جنيه)</th><th>مفعّلة</th><th></th></tr></thead>
            <tbody>
              ${plansFor(p.id).map((pl) => `
                <tr>
                  <td class="small">${esc(pl.name_ar)}</td>
                  <td class="small muted">${pl.is_lifetime ? 'مدى الحياة' : (pl.duration_days + ' يوم')}</td>
                  <td><input type="number" min="0" step="0.01" style="width:120px;background:var(--navy-900);border:1px solid var(--line);border-radius:8px;padding:6px 8px"
                        value="${(Number(pl.price_cents) / 100).toFixed(2)}" data-price="${esc(pl.id)}" /></td>
                  <td><input type="checkbox" data-active="${esc(pl.id)}" ${pl.is_active ? 'checked' : ''} /></td>
                  <td><button class="btn btn-sm" data-save="${esc(pl.id)}">حفظ</button></td>
                </tr>`).join('')}
            </tbody>
          </table></div>
        </div>`).join('')}
    </div>

    <div class="card">
      <h3>إعدادات المنظومة</h3>
      <div class="grid cols-2">
        ${settingRow('trial_days', 'مدة التجربة (أيام)', byKey.trial_days ?? 7)}
        ${settingRow('offline_grace_hours', 'سماح العمل بدون إنترنت (ساعات)', byKey.offline_grace_hours ?? 72)}
        ${settingRow('token_ttl_hours', 'صلاحية توكن الترخيص (ساعات)', byKey.token_ttl_hours ?? 72)}
        ${settingRow('expiring_soon_days', 'تنبيه قبل الانتهاء بـ (أيام)', byKey.expiring_soon_days ?? 7)}
        ${settingRow('currency', 'العملة', byKey.currency ?? 'EGP')}
      </div>
      <button class="btn btn-primary" id="s-save">حفظ الإعدادات</button>
      <p class="small muted" style="margin-top:12px">تغيير مدة التجربة لا يغيّر الخطط القائمة؛ الخطط لها مدة ثابتة في جدول الخطط.</p>
    </div>
  `;

  $$('[data-save]', el).forEach((b) => b.onclick = async () => {
    const id = b.dataset.save;
    const price = Math.round(Number($(`[data-price="${id}"]`, el).value) * 100);
    const active = $(`[data-active="${id}"]`, el).checked;
    try {
      await callAdmin('plans.update', { id, price_cents: price, is_active: active });
      toast('تم حفظ السعر', 'ok');
      S.plans = [];
      await loadCatalog(true);
    } catch (e) { failToast(e); }
  });

  $('#s-save', el).onclick = async () => {
    try {
      for (const key of ['trial_days', 'offline_grace_hours', 'token_ttl_hours', 'expiring_soon_days']) {
        const input = $(`[data-setting="${key}"]`, el);
        if (input) await callAdmin('settings.set', { key, value: Number(input.value) });
      }
      const cur = $('[data-setting="currency"]', el);
      if (cur) await callAdmin('settings.set', { key: 'currency', value: cur.value.trim() || 'EGP' });
      toast('تم حفظ الإعدادات', 'ok');
    } catch (e) { failToast(e); }
  };
};

function settingRow(key, label, value) {
  const isText = key === 'currency';
  return `<div class="field">
    <label>${esc(label)}</label>
    <input data-setting="${esc(key)}" ${isText ? '' : 'type="number" min="1"'} value="${esc(value)}" />
  </div>`;
}

/* ============================================================
   التشغيل
   ============================================================ */
function showApp() {
  clearSessionBanner();
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#owner-email').textContent = S.session?.email || '';
  $('#brand-title').textContent = CFG.SYSTEM_NAME || 'منظومة الترخيص';
  go('stats');
}

function showLogin() {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  $('#login-title').textContent = CFG.SYSTEM_NAME || 'منظومة ترخيص التطبيقات';
  setTimeout(() => $('#login-email')?.focus(), 50);
}

function boot() {
  $$('.nav-item').forEach((n) => n.addEventListener('click', () => go(n.dataset.nav)));
  $('#logout-btn').addEventListener('click', logout);
  $('#refresh-btn').addEventListener('click', () => render());
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#login-btn');
    btn.disabled = true;
    btn.textContent = 'جارٍ الدخول…';
    try {
      await login($('#login-email').value.trim(), $('#login-password').value);
      $('#login-password').value = '';
      showApp();
    } catch (err) {
      failToast(err);
    } finally {
      btn.disabled = false;
      btn.textContent = 'دخول';
    }
  });

  if (!CFG.SUPABASE_URL || CFG.SUPABASE_URL.includes('YOUR-PROJECT')) {
    showLogin();
    toast('لم تُضبط بيانات الاتصال بعد: عدّل dashboard/config.js', 'err');
    return;
  }

  S.session = loadSession();
  if (S.session) showApp();
  else showLogin();
}

document.addEventListener('DOMContentLoaded', boot);
