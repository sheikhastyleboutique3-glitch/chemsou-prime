import { h, clear, state, toast, fmt, statusBadge, EVENT_AR, STATUS, askNote, modal, confirmBox, confirmAction, debounce, beep } from './util.js';
import { get, post, patch, put, NetError, SCAN_TIMEOUT } from './api.js';
import { openScanner } from './scanner.js';
import { pushScanHandler, toLatinTracking } from './hid.js';
import { sessionBanner, sessionsListView, MOVE_TYPE } from './session.js';
import { adminHistory, opButtons, deleteOp } from './ops.js';
import { versionCard } from './update.js';
import { runExport, exportCsvFromServer, dailyReportPdf } from './exports.js';
import { saveFile } from './files.js';
import { notificationsCard, notificationPrompt } from './notify.js';
import { quickCard } from './quick.js';
import { callsCard, startCall } from './rtc.js';
import { icon } from './icons.js';
import { barcodeButton } from './labels.js';
import { scanGuard } from './scanq.js';
import { pagedList, pager } from './plist.js';
import { pushCard } from './push.js';

const stat = (label, value, cls = '', href) => h(href ? 'a' : 'div', { class: `stat ${cls}`, href }, h('div', { class: 'num' }, value ?? '—'), h('div', { class: 'lbl' }, label));
const errMsg = (e) => (e instanceof NetError ? 'لا يوجد اتصال بالخادم — لم تُسجَّل العملية' : e.message);
const mono = (t) => h('span', { class: 'mono' }, t);
const table = (head, rows, cls = '') => h('div', { class: 'tbl-wrap' }, h('table', { class: `tbl ${cls}` }, h('thead', null, h('tr', null, head.map((x) => h('th', null, x)))), h('tbody', null, rows)));

// ============ HOME ============
export async function homeView(root) {
  const holder = h('div'); root.append(holder);
  async function load() {
    const [d, banner, nprompt] = await Promise.all([get('/api/admin/dashboard'), sessionBanner({ onChange: load }), notificationPrompt()]);
    const s = d.session;
    const sessionCard = s ? h('div', { class: 'card' }, h('strong', null, `منذ فتح الجلسة Z-${String(s.number).padStart(4, '0')}`),
      h('div', { class: 'stats' }, [['أُدخل للمستودع', s.registered, '', 'registered'], ['أُسند', s.assigned, '', 'assigned'], ['تم التوصيل', s.delivered, 'good', 'delivered'], ['تم الإلغاء', s.cancelled, 'warn', 'cancelled'],
        ['مرتجع معلن', s.returnsDeclared, 'bad', 'returnsDeclared'], ['مستلم بالمستودع', s.received, 'good', 'received']].map(([l, v, c, k]) => stat(l, v, c, `#/z/${s.id}/${MOVE_TYPE[k]}`))),
      h('a', { class: 'link-line', href: `#/z/${s.id}/CARRIED_NOW` }, `مرحّل من جلسات سابقة (ما زال عند الموزعين): ${s.carriedOver}`, ' ←')) : null;
    clear(holder).append(nprompt, banner, sessionCard, h('h3', null, 'المخزون الكلي الحالي'),
      h('div', { class: 'stats' },
        stat('إجمالي الطرود', d.total, 'hl', '#/list/ALL'), stat('طرود المستودع', d.inWarehouse, '', '#/list/IN_WAREHOUSE'), stat('الطرود مع الموزعين', d.assigned, '', '#/list/ASSIGNED'),
        stat('تم التوصيل', d.delivered, 'good', '#/list/DELIVERED'), stat('تم الإلغاء', d.cancelled, 'warn', '#/list/CANCELLED'),
        stat('مرتجعات بانتظار الاستلام', d.returnPending, 'bad', '#/list/RETURN_PENDING'), stat('المرتجعات المستلمة', d.returned, 'good', '#/list/RETURNED_TO_WAREHOUSE'),
        stat('طرود غير محسومة', d.unaccounted, d.unaccounted ? 'bad' : '', '#/list/UNACCOUNTED')),
      h('p', { class: 'muted' }, `المخزون الفعلي بالمستودع: ${d.physicalWarehouse} · العهدة الفعلية عند الموزعين: ${d.withDistributors} · المجموع يطابق: ${d.total}`),
      h('div', { class: 'quick' }, [['📥', '1. إدخال للمستودع', '#/stockin'], ['🚚', '2. توزيع الطرود', '#/assign'], ['📬', '3. RECEIVER – استلام المرتجعات', '#/receiver'], ['👥', 'إدارة الموزعين', '#/distributors'], ['🔎', 'البحث والفلاتر', '#/search'], ['📊', 'الجلسات وتقارير Z', '#/reports'], ['🧾', 'سجل العمليات', '#/log'], ['🏷️', 'طباعة ملصقات', '#/labels']]
        .map(([i, t, href]) => h('a', { class: 'quick-item', href }, h('span', { class: 'qi' }, i), t))),
      h('h3', null, 'الموزعون'),
      table(['الموزع', 'في العهدة', 'غير محسوم', 'الحالة'], d.perDistributor.map((x) => h('tr', { class: 'click', onClick: () => { location.hash = `#/distributor/${x.id}`; } }, h('td', null, x.name), h('td', null, x.custody), h('td', null, x.unaccounted), h('td', null, x.active ? 'مفعّل' : 'موقوف')))));
  }
  await load();
  return { refresh: load };
}

export async function listView(root, status) {
  const all = status === 'ALL';
  const r = all ? await get('/api/admin/query?limit=5000') : await get(`/api/admin/parcels?status=${encodeURIComponent(status)}&limit=5000`);
  const box = h('div'); const total = h('span', { class: 'badge' }, all ? r.total : r.parcels.length);
  // which bulk actions make sense for the status being listed
  const FOR = { ASSIGNED: ['unassign', 'receive', 'unaccounted'], CANCELLED: ['receive', 'unaccounted'], RETURN_PENDING: ['receive', 'unaccounted'], UNACCOUNTED: ['foundWithDist', 'foundInWarehouse', 'receive'],
    IN_WAREHOUSE: ['unaccounted'], RETURNED_TO_WAREHOUSE: ['unaccounted'], DELIVERED: [], ALL: ['unassign', 'receive', 'unaccounted', 'foundWithDist', 'foundInWarehouse'] };
  const L = pagedList({ persistKey: `list${status}`, items: r.parcels, status: (p) => (all ? p.status : status), actions: [...(FOR[status] || []), 'labels'], emptyText: 'لا توجد طرود',
    text: (p) => `${p.tracking} ${p.distributor || ''}`,
    row: (p) => [h('a', { href: `#/search/${encodeURIComponent(p.tracking)}` }, mono(p.tracking)), h('span', { class: 'small muted' }, p.distributor || (all ? 'المستودع' : '—')), all ? statusBadge(p.status) : h('span', { class: 'small muted' }, p.updatedAt ? fmt(p.updatedAt) : '')],
    onDone: async () => { const n = all ? await get('/api/admin/query?limit=5000') : await get(`/api/admin/parcels?status=${encodeURIComponent(status)}&limit=5000`); L.setItems(n.parcels); total.textContent = all ? n.total : n.parcels.length; } });
  root.append(h('div', { class: 'row between' }, h('h2', null, all ? 'كل الطرود' : STATUS[status]?.[0] || status), total), L.el);
  return { refresh: async () => {} };
}

// ============ DISTRIBUTORS ============
export async function distributorsView(root) {
  const holder = h('div'); root.append(holder);
  async function load() {
    const { distributors } = await get('/api/admin/distributors');
    const name = h('input', { class: 'input', placeholder: 'اسم الموزع (عربي)', required: '' });
    const user = h('input', { class: 'input mono', placeholder: 'اسم المستخدم (لاتيني)', dir: 'ltr', required: '', pattern: '[A-Za-z0-9._-]{3,32}', autocapitalize: 'off' });
    clear(holder).append(
      h('h2', null, 'إدارة الموزعين'),
      h('div', { class: 'list' }, distributors.map((d) => h('a', { class: 'list-item', href: `#/distributor/${d.id}` }, h('strong', null, d.name), h('span', { class: 'muted' }, `@${d.username}`), h('span', { class: 'badge' }, `${d.custody} في العهدة`), h('span', { class: `badge ${d.active ? 'st-delivered' : 'st-unacc'}` }, d.active ? 'مفعّل' : 'موقوف')))),
      h('h3', null, 'إضافة موزع'),
      h('form', { class: 'card', onSubmit: async (e) => {
        e.preventDefault();
        try { const r = await post('/api/admin/distributors', { name: name.value, username: user.value }); await showPassword(r.name, r.username, r.initialPassword); load(); } catch (er) { toast(errMsg(er), 'err'); }
      } }, name, user, h('button', { class: 'btn primary' }, 'إنشاء الحساب')),
      h('div', { class: 'notice' }, 'المستودع هو موقع مخزون وليس حساب موزع.'));
  }
  await load();
  return { refresh: load };
}
async function showPassword(name, username, pw) {
  await modal('بيانات الدخول (تُعرض مرة واحدة)', h('div', null, h('p', null, `الموزع: ${name}`), h('p', null, 'اسم المستخدم: ', mono(username)), h('p', null, 'كلمة المرور المؤقتة: ', h('strong', { class: 'mono pw' }, pw)), h('p', { class: 'muted' }, 'سيُطلب منه تغييرها عند أول دخول.')), [{ label: 'تم تسجيلها', value: 'ok', cls: 'primary' }]);
}

export async function distributorView(root, id) {
  const holder = h('div'); root.append(holder); let curList = null;
  async function load() {
    const [{ distributors }, { parcels }, { events }] = await Promise.all([get('/api/admin/distributors'), get(`/api/admin/distributors/${id}/parcels?status=OUTSTANDING`), get(`/api/admin/distributors/${id}/activity?limit=500`)]);
    const d = distributors.find((x) => x.id === +id); if (!d) { holder.append(h('p', null, 'غير موجود')); return; }
    clear(holder).append(
      h('div', { class: 'row between' }, h('h2', null, d.name), h('span', { class: `badge ${d.active ? 'st-delivered' : 'st-unacc'}` }, d.active ? 'مفعّل' : 'موقوف')),
      d.active ? h('div', { class: 'row gap wrap' }, h('a', { class: 'btn primary', href: `#/chat/${id}` }, icon('message-circle'), 'رسالة'), h('button', { class: 'btn', onClick: () => startCall(+id, false) }, icon('phone'), 'اتصال صوتي'), h('button', { class: 'btn', onClick: () => startCall(+id, true) }, icon('video'), 'فيديو')) : null,
      h('div', { class: 'row gap wrap' },
        h('button', { class: 'btn', onClick: async () => { const v = await promptText('تعديل الاسم', d.name); if (v) { try { await patch(`/api/admin/distributors/${id}`, { name: v }); load(); } catch (e) { toast(errMsg(e), 'err'); } } } }, 'تعديل الاسم'),
        h('button', { class: 'btn', onClick: async () => { if (await confirmBox(d.active ? 'إيقاف الحساب' : 'تفعيل الحساب', d.active ? 'سيتم إنهاء جلساته فوراً ولن يستطيع الدخول.' : 'سيستطيع الدخول مجدداً.')) { await patch(`/api/admin/distributors/${id}`, { active: !d.active }); load(); } } }, d.active ? 'إيقاف' : 'تفعيل'),
        h('button', { class: 'btn', onClick: async () => { const v = await promptText('تعديل اسم المستخدم', d.username); if (v) { try { await patch(`/api/admin/distributors/${id}`, { username: v }); toast('تم تعديل اسم المستخدم', 'ok'); load(); } catch (e) { toast(errMsg(e), 'err'); } } } }, 'تعديل اسم المستخدم'),
        h('button', { class: 'btn bad', onClick: async () => {
          if (d.custody || d.unaccounted) return toast(`لا يمكن حذف الموزع: عنده ${d.custody + d.unaccounted} طرد. استلمها أولاً.`, 'err', 5000);
          const r = await confirmAction(`حذف الموزع ${d.name}`, 'سيتم حذف الحساب وإيقاف دخوله فوراً. يبقى اسمه في سجل الطرود القديمة.', { okLabel: '🗑 حذف الموزع' });
          if (!r) return;
          try { await post(`/api/admin/distributors/${id}/delete`, {}); toast('تم حذف الموزع', 'ok'); location.hash = '#/distributors'; } catch (e) { toast(errMsg(e), 'err', 6000); } } }, '🗑 حذف الموزع'),
        h('button', { class: 'btn', onClick: async () => { if (await confirmBox('إعادة تعيين كلمة المرور', 'سيتم إنشاء كلمة مرور مؤقتة جديدة وإنهاء جلساته.')) { const r = await post(`/api/admin/distributors/${id}/reset-password`); await showPassword(d.name, d.username, r.newPassword); } } }, 'إعادة تعيين كلمة المرور')),
      h('h3', null, `الطرود في العهدة (${parcels.length})`),
      parcels.length ? (curList = pagedList({ persistKey: `dist${id}`, items: parcels, status: (p) => p.status, actions: ['unassign', 'receive', 'unaccounted', 'foundWithDist', 'labels'], onDone: load,
        row: (p) => [h('a', { href: `#/search/${encodeURIComponent(p.tracking)}` }, mono(p.tracking)), statusBadge(p.status)] })).el : h('p', { class: 'muted' }, 'لا توجد طرود في العهدة'),
      h('h3', null, 'نشاط الموزع'), h('p', { class: 'muted small' }, 'يمكن حذف أو تعديل آخر عملية على كل طرد (✏️ / 🗑). العمليات المحذوفة تظهر مشطوبة.'), eventTable(events, load));
  }
  await load();
  return { refresh: load }; // page, search and ticks are kept by persistKey
}
async function promptText(title, value = '') {
  const i = h('input', { class: 'input', value, dir: 'auto' });
  return (await modal(title, i, [{ label: 'حفظ', value: 'ok', cls: 'primary' }, { label: 'إلغاء', value: null }])) === 'ok' ? i.value.trim() : null;
}
function eventTable(events, reload) {
  if (!events.length) return h('p', { class: 'muted center' }, 'لا توجد عمليات');
  return pager(events, (page) => table(['الوقت', 'Tracking', 'العملية', 'بواسطة', 'ملاحظة', ''], page.map((e) => h('tr', { class: e.voidedAt ? 'voided' : '' }, h('td', null, fmt(e.at, true)), h('td', null, h('a', { href: `#/search/${encodeURIComponent(e.tracking)}` }, mono(e.tracking))), h('td', null, EVENT_AR[e.type] || e.type), h('td', null, e.by), h('td', { dir: 'auto' }, e.note || ''), h('td', null, opButtons(e, reload))))), { pageSize: 25 }).el;
}

// ============ ASSIGN (توزيع الطرود) ============
export async function assignView(root) {
  const { distributors } = await get('/api/admin/distributors');
  const active = distributors.filter((d) => d.active);
  let selected = +sessionStorage.getItem('cp_assign_dist') || null;
  if (!active.some((d) => d.id === selected)) selected = null;
  const S = { scanned: 0, assigned: 0, duplicates: 0, errors: 0, log: [] };
  const counters = []; const chipBox = h('div', { class: 'chips' });
  const mkCounters = () => { const el = h('div', { class: 'counters' }); counters.push(el); return el; };
  const distName = () => active.find((d) => d.id === selected)?.name || '—';
  const paintCounters = () => counters.forEach((el) => { clear(el).append(h('div', null, 'الموزع: ', h('strong', null, distName())), h('div', { class: 'grid4' }, stat('تم المسح', S.scanned), stat('أُسند', S.assigned, 'good'), stat('مكرر', S.duplicates, 'warn'), stat('أخطاء', S.errors, 'bad'))); });
  // the session log: pages + search, tick several rows and undo their assignment together
  const logList = pagedList({ items: S.log, key: (r) => r.tracking, status: (r) => (r.result === 'ASSIGNED' ? 'ASSIGNED' : 'X'), selectable: (r) => r.result === 'ASSIGNED', actions: ['unassign'],
    text: (r) => `${r.tracking} ${r.message || ''} ${r.result}`, emptyText: 'لا توجد عمليات بعد في هذه الجلسة',
    onDone: (results) => { const ok = new Set(results.filter((x) => x.ok).map((x) => String(x.tracking).toUpperCase())); for (const r of S.log) if (r.result === 'ASSIGNED' && ok.has(String(r.tracking).toUpperCase())) { r.result = 'UNDONE'; r.message = 'تم التراجع'; S.assigned--; } paintCounters(); paintLog(); },
    row: (r) => [h('span', { class: `mono r-${r.result}` }, r.tracking), h('span', { class: 'muted grow' }, r.message || (r.result === 'ASSIGNED' ? (r.newlyRegistered ? 'أُدخل وأُسند مباشرة' : 'أُسند') : r.result)),
      r.result === 'ASSIGNED' ? h('button', { class: 'btn small', type: 'button', onClick: async (e) => { e.preventDefault(); try { await post('/api/admin/unassign', { tracking: r.tracking }); r.result = 'UNDONE'; r.message = 'تم التراجع'; S.assigned--; paintCounters(); paintLog(); } catch (er) { toast(errMsg(er), 'err'); } } }, 'تراجع') : null] });
  const logBox = logList.el; const paintLog = () => logList.setItems(S.log);
  const paintChips = () => clear(chipBox).append(...active.map((d) => h('button', { class: `chip ${d.id === selected ? 'on' : ''}`, onClick: () => { selected = d.id; sessionStorage.setItem('cp_assign_dist', d.id); paintChips(); paintCounters(); } }, d.name)));
  const needDist = () => { if (!selected) { toast('اختر الموزع أولاً', 'warn'); return false; } return true; };

  const assignOne = scanGuard(async (code) => {
    S.scanned++;
    try {
      const r = await post('/api/admin/assign', { distributorId: selected, trackingNumbers: [code], direct: direct() }, { timeout: SCAN_TIMEOUT() });
      const it = r.results[0]; S.log.unshift(it);
      let kind = 'err', msg = it.message || '';
      if (it.result === 'ASSIGNED') { S.assigned++; kind = 'ok'; msg = it.newlyRegistered ? `أُدخل وأُسند مباشرة إلى ${distName()}` : `أُسند إلى ${distName()}`; } else if (it.result === 'DUPLICATE') { S.duplicates++; kind = 'dup'; msg = it.message || 'مكرر'; } else S.errors++;
      paintCounters(); paintLog(); return { kind, message: msg };
    } catch (e) { S.errors++; S.log.unshift({ tracking: code, result: 'ERROR', message: errMsg(e) }); paintCounters(); paintLog(); return { kind: 'err', message: errMsg(e) }; }
  });

  const manual = h('input', { class: 'input mono', placeholder: 'رقم التتبع', dir: 'ltr', autocomplete: 'off' });
  const paste = h('textarea', { class: 'input mono', rows: '5', dir: 'ltr', placeholder: 'ألصق عدة أرقام تتبع (كل رقم في سطر أو مفصولة بمسافة/فاصلة)' });
  const preview = h('div');
  const parsePaste = () => toLatinTracking(paste.value).split(/[\s,;]+/).filter(Boolean);

  // Direct mode: a parcel that was never taken into the warehouse is registered and assigned in one step
  // (history records both). When the distributor brings it back, RECEIVER puts it into warehouse stock.
  const direct = () => localStorage.getItem('cp_direct_assign') === '1';
  const modeBox = h('div');
  const paintMode = () => clear(modeBox).append(h('div', { class: 'chips' },
    h('button', { class: `chip ${direct() ? '' : 'on'}`, onClick: () => { localStorage.removeItem('cp_direct_assign'); paintMode(); } }, '📥 من المستودع فقط'),
    h('button', { class: `chip ${direct() ? 'on' : ''}`, onClick: () => { localStorage.setItem('cp_direct_assign', '1'); paintMode(); } }, '⚡ إدخال وتوزيع مباشر')),
    h('div', { class: 'notice' }, direct() ? 'التوزيع المباشر: الطرد غير المُدخل يُسجَّل ويُسند للموزع مباشرة. عند رجوعه امسحه في RECEIVER فيدخل المستودع.'
      : h('span', null, 'يمكن توزيع الطرود المُدخلة للمستودع فقط. ', h('a', { href: '#/stockin' }, '← إدخال للمستودع'))));
  paintMode();
  const banner = await sessionBanner({ compact: true, onChange: () => location.reload() });
  root.append(h('h2', null, 'توزيع الطرود'), banner, modeBox, h('h3', null, '1. اختر الموزع'), chipBox, mkCounters(),
    h('button', { class: 'btn big primary', onClick: async () => { if (!needDist()) return; await openScanner({ title: `إسناد إلى ${distName()}`, continuous: true, extra: mkCounters(), onCode: assignOne }); paintCounters(); toast(`انتهت الجلسة: أُسند ${S.assigned} طرد`, 'ok'); } }, '📷 مسح متواصل بالكاميرا'),
    h('form', { class: 'row gap', onSubmit: async (e) => { e.preventDefault(); const v = toLatinTracking(manual.value).trim(); if (!needDist() || !v) return; manual.value = ''; const r = await assignOne(v); toast(r.message, r.kind === 'ok' ? 'ok' : 'warn'); manual.value = ''; manual.focus(); } }, manual, h('button', { class: 'btn primary' }, 'إسناد')),
    h('h3', null, 'لصق قائمة'), paste,
    h('div', { class: 'row gap wrap' },
      h('button', { class: 'btn', onClick: async () => { if (!needDist()) return; const list = parsePaste(); if (!list.length) return;
        try { const r = await post('/api/admin/assign', { distributorId: selected, trackingNumbers: list, dryRun: true, direct: direct() }); showPreview(r, list); } catch (e) { toast(errMsg(e), 'err'); } } }, 'معاينة')),
    preview, h('h3', null, 'سجل الجلسة'), logBox,
    h('div', { class: 'row gap wrap' },
      h('button', { class: 'btn', onClick: () => { Object.assign(S, { scanned: 0, assigned: 0, duplicates: 0, errors: 0, log: [] }); paintCounters(); paintLog(); toast('بدأت جلسة جديدة', 'ok'); } }, 'إنهاء الجلسة وبدء جديدة'),
      h('button', { class: 'btn', onClick: () => { const list = S.log.filter((r) => r.result === 'ASSIGNED').map((r) => r.tracking); if (!list.length) return toast('لا توجد طرود مسندة في هذه الجلسة', 'warn'); sessionStorage.setItem('cp_label_queue', JSON.stringify([...new Set(list)])); location.hash = '#/labels'; } }, '🏷️ طباعة ملصقات هذه الجلسة')));

  function showPreview(r, list) {
    const bad = r.results.filter((x) => x.result !== 'WILL_ASSIGN');
    clear(preview).append(h('div', { class: 'card' }, h('strong', null, `سيتم إسناد ${r.assigned} من ${list.length} إلى ${r.distributorName}`), h('div', { class: 'muted' }, `مكرر: ${r.duplicates} · أخطاء: ${r.errors}`),
      bad.length ? h('div', { class: 'list' }, bad.map((x) => h('div', { class: 'list-item' }, mono(x.tracking), h('span', { class: 'muted' }, x.message || x.result)))) : null,
      h('button', { class: 'btn primary', disabled: r.assigned === 0, onClick: async () => { try { const f = await post('/api/admin/assign', { distributorId: selected, trackingNumbers: list, direct: direct() }); S.scanned += f.scanned; S.assigned += f.assigned; S.duplicates += f.duplicates; S.errors += f.errors; S.log.unshift(...f.results.reverse()); paintCounters(); paintLog(); clear(preview); paste.value = ''; toast(`أُسند ${f.assigned} طرد إلى ${f.distributorName}`, 'ok'); } catch (e) { toast(errMsg(e), 'err'); } } }, 'تأكيد الإسناد')));
  }
  paintChips(); paintCounters(); paintLog();
  // Bluetooth/USB scanner: each scan is assigned immediately, same as the camera
  const release = pushScanHandler(async (raw) => {
    if (!needDist()) { beep('err'); return; }
    const r = await assignOne(toLatinTracking(raw)); beep(r.kind); toast(`${raw}: ${r.message}`, r.kind === 'ok' ? 'ok' : r.kind === 'dup' ? 'warn' : 'err', 2500);
  });
  return { dispose: release };
}

// ============ RECEIVER ============
const RKEY = 'cp_receiver_review'; const DKEY = 'cp_receiver_done';
// RECEIVER: the admin's scan IS the physical receipt. A normal scan is received at once (no distributor declaration
// and no extra confirmation needed). Only unusual parcels (another distributor than the one expected, or unaccounted)
// wait in a review list for an explicit «استلام».
export async function receiverView(root) {
  const { distributors } = await get('/api/admin/distributors');
  const load = (k) => { try { return JSON.parse(sessionStorage.getItem(k) || localStorage.getItem(k) || '[]'); } catch { return []; } };
  let expected = ''; let review = load(RKEY); let done = load(DKEY);
  const save = () => { localStorage.setItem(RKEY, JSON.stringify(review)); sessionStorage.setItem(DKEY, JSON.stringify(done.slice(0, 500))); };
  const counters = []; const reviewBox = h('div');
  // received list: pages + search; tick several and undo their receipt together
  const doneList = pagedList({ items: done, status: () => 'RETURNED_TO_WAREHOUSE', actions: ['voidLast'], expectType: 'RECEIVED_AT_WAREHOUSE', emptyText: 'لم يُستلم أي طرد بعد',
    override: { voidLast: { label: 'تراجع عن الاستلام', text: 'يعود كل طرد إلى حالته قبل الاستلام (عند موزعه). تبقى العملية ظاهرة مشطوبة في السجل.' } },
    text: (it) => `${it.tracking} ${it.distributorName || ''}`,
    onDone: (results) => { const ok = new Set(results.filter((x) => x.ok).map((x) => String(x.tracking).toUpperCase())); done = done.filter((i) => !ok.has(i.tracking.toUpperCase())); save(); paint(); },
    row: (it) => [mono(it.tracking), h('span', { class: 'small grow' }, it.distributorName || '—'), h('span', { class: 'muted small' }, fmt(it.at)),
      h('button', { class: 'btn small', type: 'button', title: 'تراجع عن الاستلام', onClick: (e) => { e.preventDefault(); undo(it); } }, '↩')] });
  const doneBox = doneList.el;
  const mkCounters = () => { const el = h('div', { class: 'counters' }); counters.push(el); return el; };
  const noteIn = h('input', { class: 'input', placeholder: 'ملاحظة (اختياري) للطرود الممسوحة الآن', dir: 'auto', maxlength: '300' });
  const paint = () => {
    const by = {}; done.forEach((i) => { by[i.distributorName || '—'] = (by[i.distributorName || '—'] || 0) + 1; });
    counters.forEach((el) => clear(el).append(h('strong', null, 'RECEIVER'), h('div', { class: 'grid4' }, stat('استُلم', done.length, 'good'), Object.assign(stat('بحاجة مراجعة', review.length, review.length ? 'bad' : ''), { onclick: () => { document.querySelector('.scanner-overlay') ? null : reviewBox.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, style: review.length ? 'cursor:pointer' : '' })),
      h('div', { class: 'muted' }, Object.entries(by).map(([n, c]) => `${n}: ${c}`).join(' · ') || 'لم يُستلم أي طرد بعد')));
    clear(reviewBox).append(review.length ? [h('h3', null, `بحاجة مراجعة (${review.length})`), h('div', { class: 'list' }, review.map((it) => h('div', { class: 'list-item col review' },
      h('div', { class: 'row between' }, mono(it.tracking), h('span', null, it.distributorName || '—'), statusBadge(it.previousStatus)),
      it.warnings.map((w) => h('div', { class: 'warn-line' }, '⚠ ', w)),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn small good', onClick: async () => { const r = await receive(it, true); beep(r.kind); toast(`${it.tracking}: ${r.message}`, r.kind === 'ok' ? 'ok' : 'err', 5000); } }, '✔ استلام'),
        h('button', { class: 'btn small', onClick: () => { review = review.filter((x) => x.tracking !== it.tracking); save(); paint(); } }, '✕ إزالة')))))] : null);
    doneList.setItems(done);
  };
  async function receive(it, confirmed) {
    try {
      const r = await post('/api/admin/receive/commit', { items: [{ tracking: it.tracking, confirmed, note: noteIn.value, expectedDistributorId: it.expectedDistributorId }] }, { timeout: SCAN_TIMEOUT() });
      const res = r.results[0];
      if (res.result !== 'RECEIVED') return { kind: 'err', message: res.message || res.result };
      review = review.filter((x) => x.tracking !== it.tracking);
      done.unshift({ tracking: it.tracking, distributorName: it.distributorName, at: new Date().toISOString() }); save(); paint();
      return { kind: 'ok', message: `${it.distributorName || ''} · استُلم في المستودع` };
    } catch (e) { return { kind: 'err', message: errMsg(e) }; }
  }
  // Unusual parcel (unaccounted / other distributor): one explicit tap to receive it. Inside the camera scanner it waits in
  // the review list instead, so continuous scanning is not interrupted.
  async function askReceive(it) {
    if (document.querySelector('.scanner-overlay')) return null;
    const v = await modal('استلام طرد يحتاج مراجعة', h('div', null, h('div', { class: 'mono big-tn' }, it.tracking), h('div', null, 'الموزع: ', h('strong', null, it.distributorName || '—'), ' · ', statusBadge(it.previousStatus)),
      it.warnings.map((w) => h('div', { class: 'warn-line' }, '⚠ ', w)), h('p', { class: 'muted' }, 'هل الطرد بين يديك الآن؟ استلامه يُرجعه إلى المستودع.')),
    [{ label: '✔ استلام في المستودع', value: 'ok', cls: 'primary' }, { label: 'لاحقاً', value: null }]);
    return v === 'ok' ? receive(it, true) : null;
  }
  async function undo(it) {
    const d = await get(`/api/admin/parcels/${encodeURIComponent(it.tracking)}`);
    const last = d.history.find((e) => e.id === d.deletableId);
    if (!last || last.type !== 'RECEIVED_AT_WAREHOUSE') return toast('لا يمكن التراجع: تغيّرت حالة الطرد بعد الاستلام', 'err');
    await deleteOp(last, it.tracking, () => { done = done.filter((x) => x.tracking !== it.tracking); save(); paint(); });
  }
  const onCode = scanGuard(async (code) => {
    if (done.some((i) => i.tracking.toUpperCase() === code.toUpperCase())) return { kind: 'dup', message: 'استُلم مسبقاً' };
    const inReview = review.find((i) => i.tracking.toUpperCase() === code.toUpperCase());
    if (inReview) return (await askReceive(inReview)) || { kind: 'dup', message: 'في قائمة المراجعة — اضغط «✔ استلام» فيها', again: true };
    try {
      const r = await post('/api/admin/receive/check', { tracking: code, expectedDistributorId: expected || undefined }, { timeout: SCAN_TIMEOUT() });
      if (!r.ok) return { kind: r.code === 'ALREADY_RECEIVED' ? 'dup' : 'err', message: r.message };
      const it = { tracking: r.tracking, distributorName: r.distributorName, previousStatus: r.previousStatus, warnings: r.warnings, expectedDistributorId: expected ? +expected : null };
      if (r.requiresConfirm) { review.unshift(it); save(); paint(); return (await askReceive(it)) || { kind: 'err', message: `يحتاج مراجعة: ${r.warnings.join(' | ')} — اضغط «✔ استلام» في قائمة المراجعة` }; }
      return receive(it, false);
    } catch (e) { return { kind: 'err', message: errMsg(e) }; }
  });
  const manual = h('input', { class: 'input mono', placeholder: 'رقم التتبع', dir: 'ltr', autocomplete: 'off' });
  const banner = await sessionBanner({ compact: true, onChange: () => location.reload() });
  root.append(h('h2', null, 'RECEIVER – استلام المرتجعات'), banner,
    h('div', { class: 'notice' }, 'امسح الطرد عند وصوله: يُستلم في المستودع فوراً، دون حاجة لإعلان من الموزع.'),
    h('label', null, 'الموزع المتوقع (اختياري، لتنبيهك إذا كان الطرد لموزع آخر)'),
    h('select', { class: 'input', onChange: (e) => { expected = e.target.value; } }, h('option', { value: '' }, 'أي موزع'), distributors.map((d) => h('option', { value: d.id }, d.name))),
    noteIn, mkCounters(),
    h('button', { class: 'btn big primary', onClick: async () => { await openScanner({ title: 'RECEIVER', continuous: true, extra: mkCounters(), onCode }); paint(); } }, '📷 مسح متواصل بالكاميرا'),
    h('form', { class: 'row gap', onSubmit: async (e) => { e.preventDefault(); const v = toLatinTracking(manual.value).trim(); if (!v) return; manual.value = ''; const r = await onCode(v); beep(r.kind); toast(`${v}: ${r.message}`, r.kind === 'ok' ? 'ok' : 'warn', 4000); manual.value = ''; manual.focus(); } }, manual, h('button', { class: 'btn primary' }, 'استلام')),
    reviewBox, h('h3', null, 'استُلم الآن'), doneBox);
  paint();
  const release = pushScanHandler(async (raw) => { const r = await onCode(toLatinTracking(raw)); beep(r.kind); toast(`${raw}: ${r.message}`, r.kind === 'ok' ? 'ok' : r.kind === 'dup' ? 'warn' : 'err', 3000); });
  return { dispose: release };
}

// ============ SEARCH ============
export async function searchView(root, tn) {
  const out = h('div'); const sug = h('div');
  const input = h('input', { class: 'input mono', placeholder: 'أدخل أو امسح رقم التتبع', dir: 'ltr', autocomplete: 'off', value: tn || '' });
  const show = async (t) => {
    clear(sug);
    try { const d = await get(`/api/admin/parcels/${encodeURIComponent(t)}`); clear(out).append(parcelCard(d, () => show(t))); }
    catch (e) { clear(out).append(h('div', { class: 'notice bad' }, e.code === 'UNKNOWN_TRACKING' ? 'رقم تتبع غير معروف' : errMsg(e))); }
  };
  const suggest = debounce(async () => { const q = input.value.trim(); clear(sug); if (q.length < 3) return; try { const { results } = await get(`/api/admin/search?q=${encodeURIComponent(q)}`); sug.append(h('div', { class: 'list' }, results.map((r) => h('a', { class: 'list-item', href: `#/search/${encodeURIComponent(r.tracking)}` }, mono(r.tracking), r.distributor || '', statusBadge(r.status))))); } catch { /* ignore */ } }, 300);
  input.addEventListener('input', suggest);
  root.append(h('h2', null, 'البحث عن Tracking'),
    h('form', { class: 'row gap', onSubmit: (e) => { e.preventDefault(); const v = toLatinTracking(input.value).trim(); if (v) location.hash = `#/search/${encodeURIComponent(v)}`; } }, input, h('button', { class: 'btn primary' }, 'بحث'),
      h('button', { class: 'btn', type: 'button', onClick: () => openScanner({ title: 'بحث', continuous: false, onCode: async (c) => { location.hash = `#/search/${encodeURIComponent(c)}`; return { kind: 'ok', message: 'تم' }; } }) }, '📷')),
    sug, out, filtersPanel());
  if (tn) await show(tn);
  return { dispose: pushScanHandler((raw) => { location.hash = `#/search/${encodeURIComponent(toLatinTracking(raw))}`; }) };
}
// Advanced search with filters (status, distributor / warehouse, date range, text) + count, CSV and labels.
function filtersPanel() {
  const F = (() => { try { return JSON.parse(sessionStorage.getItem('cp_filters') || '{}'); } catch { return {}; } })();
  F.status = F.status || []; F.dateField = F.dateField || 'updated';
  const res = h('div'); let offset = 0; let lastQs = '';
  const distSel = h('select', { class: 'input' }, h('option', { value: '' }, 'كل الموزعين والمستودع'), h('option', { value: '0' }, 'المستودع (بدون موزع)'));
  get('/api/admin/distributors').then(({ distributors }) => { for (const d of distributors) distSel.append(h('option', { value: d.id, selected: String(F.distributorId) === String(d.id) }, d.name)); if (F.distributorId === '0') distSel.value = '0'; });
  const chips = h('div', { class: 'chips' });
  const paintChips = () => clear(chips).append(...Object.keys(STATUS).map((st) => h('button', { type: 'button', class: `chip ${F.status.includes(st) ? 'on' : ''}`, onClick: () => { F.status = F.status.includes(st) ? F.status.filter((x) => x !== st) : [...F.status, st]; paintChips(); } }, STATUS[st][0])));
  const dateField = h('select', { class: 'input' }, [['updated', 'آخر تحديث'], ['registered', 'تاريخ الإدخال للمستودع'], ['assigned', 'تاريخ الإسناد']].map(([v, l]) => h('option', { value: v, selected: F.dateField === v }, l)));
  const from = h('input', { type: 'date', class: 'input', value: F.from || '' }); const to = h('input', { type: 'date', class: 'input', value: F.to || '' });
  const q = h('input', { class: 'input mono', dir: 'ltr', placeholder: 'جزء من رقم التتبع', value: F.q || '' });
  const qs = (limit, off) => { const p = new URLSearchParams(); if (F.status.length) p.set('status', F.status.join(',')); if (distSel.value !== '') p.set('distributorId', distSel.value); p.set('dateField', dateField.value); if (from.value) p.set('from', from.value); if (to.value) p.set('to', to.value); if (q.value.trim()) p.set('q', toLatinTracking(q.value).trim()); p.set('limit', limit); p.set('offset', off); return p.toString(); };
  let resList = null;
  async function run() {
    Object.assign(F, { distributorId: distSel.value, dateField: dateField.value, from: from.value, to: to.value, q: q.value }); sessionStorage.setItem('cp_filters', JSON.stringify(F));
    clear(res); resList = null;
    try {
      lastQs = qs(5000, 0);
      const r = await get(`/api/admin/query?${lastQs}`);
      resList = pagedList({ items: r.parcels, status: (p) => p.status, actions: ['unassign', 'receive', 'unaccounted', 'foundWithDist', 'foundInWarehouse', 'labels'], emptyText: 'لا توجد نتائج', text: (p) => `${p.tracking} ${p.distributor || ''}`,
        row: (p) => [h('a', { href: `#/search/${encodeURIComponent(p.tracking)}` }, mono(p.tracking)), h('span', { class: 'small muted' }, p.distributor || 'المستودع'), statusBadge(p.status)], onDone: () => run() });
      res.append(h('div', { class: 'row between wrap' }, h('strong', { class: 'result-count' }, `النتائج: ${r.total} طرد${r.total > r.parcels.length ? ` (يُعرض أول ${r.parcels.length})` : ''}`),
        h('div', { class: 'row gap' },
          h('button', { class: 'btn small', onClick: () => runExport('pcsv', 'تجهيز CSV', async () => { const all = (await get(`/api/admin/query?${lastQs}`)).parcels; const cell = (v) => { let x = String(v ?? ''); if (/^[=+\-@]/.test(x)) x = `'${x}`; return `"${x.replace(/"/g, '""')}"`; }; return saveFile('parcels.csv', '\ufeff' + [['Tracking', 'الحالة', 'الموزع', 'تاريخ الإدخال', 'تاريخ الإسناد', 'آخر تحديث'].map(cell).join(','), ...all.map((p) => [p.tracking, p.statusAr, p.distributor || 'المستودع', p.registeredAt, p.assignedAt || '', p.updatedAt].map(cell).join(','))].join('\r\n'), 'text/csv;charset=utf-8'); }) }, '⬇ CSV'),
          h('button', { class: 'btn small', onClick: async () => { const all = (await get(`/api/admin/query?${lastQs}`)).parcels; sessionStorage.setItem('cp_label_queue', JSON.stringify(all.map((p) => p.tracking))); location.hash = '#/labels'; } }, '🏷️ ملصقات'))),
        resList.el);
    } catch (e) { res.append(h('div', { class: 'notice bad' }, errMsg(e))); }
  }
  paintChips();
  return h('div', { class: 'card filters' }, h('h3', null, 'بحث متقدم بالفلاتر'),
    h('label', { class: 'muted small' }, 'الحالة (اختر واحدة أو أكثر)'), chips,
    h('label', { class: 'muted small' }, 'الموزع'), distSel,
    h('label', { class: 'muted small' }, 'التاريخ'), dateField, h('div', { class: 'row gap' }, h('span', { class: 'small' }, 'من'), from, h('span', { class: 'small' }, 'إلى'), to), q,
    h('div', { class: 'row gap' }, h('button', { class: 'btn primary', onClick: () => run() }, '🔎 بحث'),
      h('button', { class: 'btn', onClick: () => { F.status = []; distSel.value = ''; from.value = ''; to.value = ''; q.value = ''; dateField.value = 'updated'; paintChips(); clear(res); sessionStorage.removeItem('cp_filters'); } }, 'مسح الفلاتر')),
    res);
}

function parcelCard(d, reload) {
  const row = (l, v) => h('div', { class: 'kv' }, h('span', { class: 'muted' }, l), h('span', null, v ?? '—'));
  const act = async (fn) => { try { await fn(); reload(); } catch (e) { toast(errMsg(e), 'err'); } };
  if (d.removed) return h('div', null, h('div', { class: 'card' }, h('div', { class: 'mono big-tn' }, d.tracking), h('div', { class: 'notice bad' }, 'هذا الطرد محذوف من النظام (حُذفت كل عملياته). لإرجاعه: استرجع آخر عملية محذوفة، أو أدخله للمستودع من جديد.')),
    h('h3', null, 'السجل الكامل'), adminHistory(d, reload));
  return h('div', null, h('div', { class: 'card' }, h('div', { class: 'mono big-tn' }, d.tracking), statusBadge(d.status),
    row('المسؤول الحالي', d.responsible), row('آخر موزع', d.lastDistributor), row('الموقع الحالي', { WAREHOUSE: 'المستودع', DISTRIBUTOR: 'عهدة الموزع', CUSTOMER: 'سُلّم للزبون', UNKNOWN: 'غير معروف' }[d.custody]),
    row('تاريخ التسجيل', fmt(d.registeredAt)), row('تاريخ الإسناد', fmt(d.assignedAt)), row('تاريخ التوصيل', fmt(d.deliveredAt)), row('تاريخ الإلغاء', fmt(d.cancelledAt)), row('تاريخ إعلان المرتجع', fmt(d.returnDeclaredAt)), row('تاريخ الاستلام الفعلي', fmt(d.receivedAt))),
    h('div', { class: 'row gap wrap' },
      barcodeButton(d.tracking, 'btn primary'),
      h('button', { class: 'btn', onClick: () => { sessionStorage.setItem('cp_label_queue', JSON.stringify([d.tracking])); location.hash = '#/labels'; } }, '🏷️ طباعة ملصق'),
      d.status === 'ASSIGNED' ? h('button', { class: 'btn', onClick: async () => { if (await confirmBox('تراجع عن الإسناد', 'سيعود الطرد إلى المستودع.')) act(() => post('/api/admin/unassign', { tracking: d.tracking })); } }, 'تراجع عن الإسناد') : null,
      ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING', 'IN_WAREHOUSE', 'RETURNED_TO_WAREHOUSE'].includes(d.status) ? h('button', { class: 'btn bad', onClick: async () => { const n = await askNote('تحديد كغير محسوم'); if (n !== undefined) act(() => post('/api/admin/unaccounted', { trackingNumbers: [d.tracking], note: n })); } }, 'تحديد كغير محسوم') : null,
      d.status === 'UNACCOUNTED' ? [h('button', { class: 'btn', onClick: async () => { const n = await askNote('وُجد مع الموزع'); if (n !== undefined) act(() => post('/api/admin/unaccounted/resolve', { tracking: d.tracking, to: 'ASSIGNED', note: n })); } }, 'إعادته لعهدة الموزع'),
        h('button', { class: 'btn', onClick: async () => { const n = await askNote('وُجد في المستودع'); if (n !== undefined) act(() => post('/api/admin/unaccounted/resolve', { tracking: d.tracking, to: 'WAREHOUSE', note: n })); } }, 'إعادته للمستودع')] : null),
    h('h3', null, 'السجل الزمني الكامل'), h('p', { class: 'muted small' }, 'يمكن تعديل أو حذف آخر عملية فقط. لحذف عملية أقدم احذف ما بعدها أولاً.'), adminHistory(d, reload),
    d.receipts.length ? [h('h3', null, 'إيصالات الاستلام'), ...d.receipts.map((r) => h('div', { class: 'card' }, row('استلمه', r.receivedBy), row('الوقت', fmt(r.receivedAt, true)), row('الموزع السابق', r.previousDistributor), row('الحالة السابقة', STATUS[r.previousStatus]?.[0]), row('الدفعة', mono(r.batchId)), row('ملاحظة', r.note)))] : null);
}

// ============ REPORTS ============
export async function reportsView(root) {
  const tab = sessionStorage.getItem('cp_reports_tab') || 'z';
  const box = h('div');
  const setTab = (t) => { sessionStorage.setItem('cp_reports_tab', t); clear(root); reportsView(root); };
  root.append(h('div', { class: 'chips noprint' }, h('button', { class: `chip ${tab === 'z' ? 'on' : ''}`, onClick: () => setTab('z') }, 'الجلسات وتقارير Z'), h('button', { class: `chip ${tab === 'day' ? 'on' : ''}`, onClick: () => setTab('day') }, 'تقرير حسب التاريخ')), box);
  if (tab === 'z') { box.append(h('h2', null, 'الجلسات اليومية – تقارير Z'), await sessionBanner({ onChange: () => setTab('z') })); await sessionsListView(box); return; }
  return dailyReportView(box);
}
async function dailyReportView(root) {
  const holder = h('div'); root.append(holder);
  let date = sessionStorage.getItem('cp_report_date') || null; let tab = 'delivered';
  const { today, closings } = await get('/api/admin/reports'); date = date || today;
  async function load() {
    const r = await get(`/api/admin/reports/${date}`);
    const t = r.totals;
    const names = { delivered: 'تم التوصيل', cancelled: 'ملغاة', returnPending: 'مرتجع بانتظار الاستلام', returned: 'مرتجع مستلم', outstanding: 'متبقية في العهدة', unaccounted: 'غير محسومة' };
    const dateIn = h('input', { type: 'date', class: 'input', value: date, onChange: (e) => { if (e.target.value) { date = e.target.value; sessionStorage.setItem('cp_report_date', date); load(); } } });
    clear(holder).append(
      h('h2', null, 'التقرير اليومي – DAILY CLOSING'),
      h('div', { class: 'row gap wrap' }, dateIn, h('span', { class: `badge ${r.closed ? 'st-delivered' : 'st-assigned'}` }, r.closed ? `مُغلق ${fmt(r.closedAt)}` : 'مفتوح'), h('span', { class: `badge ${r.reconciled ? 'st-delivered' : 'st-unacc'}` }, r.reconciled ? 'الأرقام متطابقة ✓' : 'الأرقام غير متطابقة ✗'), h('span', { class: 'muted' }, r.timezone)),
      table(['الموزع', 'مسند اليوم', 'مرحّل', 'الإجمالي', 'تم التوصيل', 'ملغى', 'مرتجع بانتظار الاستلام', 'مرتجع مستلم', 'لم يُحدَّث', 'العهدة المتبقية', 'غير محسوم'],
        [...r.rows, { name: 'المجموع', ...t }].map((x, i, a) => h('tr', { class: i === a.length - 1 ? 'total' : '' }, [x.name, x.assignedToday, x.carriedIn, x.scope, x.delivered, x.cancelled, x.returnPending, x.returned, x.notUpdated, x.outstanding, x.unaccounted].map((v) => h('td', null, v)))), 'report'),
      h('p', { class: 'muted' }, 'العهدة المتبقية = لم يُحدَّث + ملغى + مرتجع بانتظار الاستلام. الإجمالي = توصيل + مرتجع مستلم + عهدة متبقية + غير محسوم. الطرود المنتهية قبل هذا اليوم لا تُحتسب.'),
      h('div', { class: 'card' }, h('strong', null, `كل الطرود حتى نهاية اليوم: ${r.global.total}`), h('div', { class: 'muted' }, Object.entries(r.global.byStatus).map(([s, c]) => `${STATUS[s]?.[0] || s}: ${c}`).join(' · '))),
      h('div', { class: 'chips noprint' }, Object.entries(names).map(([k, n]) => h('button', { class: `chip ${tab === k ? 'on' : ''}`, onClick: () => { tab = k; load(); } }, `${n} (${r.lists[k].length})`))),
      r.lists[tab].length ? table(['Tracking', 'الموزع', 'الوقت', 'ملاحظة'], r.lists[tab].map((x) => h('tr', null, h('td', null, h('a', { href: `#/search/${encodeURIComponent(x.tracking)}` }, mono(x.tracking))), h('td', null, x.distributor), h('td', null, fmt(x.at)), h('td', { dir: 'auto' }, x.note || '')))) : h('p', { class: 'muted center' }, 'لا توجد طرود'),
      h('div', { class: 'row gap wrap noprint' },
        r.closed ? null : h('button', { class: 'btn primary', onClick: async () => { if (await confirmBox('إغلاق اليوم', `سيتم حفظ لقطة نهائية لتقرير ${date}. لا يتم تعديل أي سجل عمليات.`, 'إغلاق')) { try { await post(`/api/admin/reports/${date}/close`); toast('تم إغلاق اليوم', 'ok'); location.reload(); } catch (e) { toast(errMsg(e), 'err'); } } } }, 'إغلاق اليوم'),
        h('button', { class: 'btn', onClick: () => runExport(`dcsv${date}`, 'تجهيز CSV', () => exportCsvFromServer(`/api/admin/reports/${date}/csv`, `daily-closing-${date}.csv`)) }, '⬇ CSV'),
        h('button', { class: 'btn', onClick: () => runExport(`dpdf${date}`, 'تجهيز PDF', async () => saveFile(`daily-closing-${date}.pdf`, await dailyReportPdf(r), 'application/pdf')) }, '📄 PDF')),
      h('h3', { class: 'noprint' }, 'الأيام المُغلقة'), h('div', { class: 'chips noprint' }, closings.length ? closings.map((c) => h('button', { class: `chip ${c.date === date ? 'on' : ''}`, onClick: () => { date = c.date; sessionStorage.setItem('cp_report_date', date); load(); } }, c.date)) : h('span', { class: 'muted' }, 'لا يوجد')));
  }
  await load();
  return { refresh: load };
}

// ============ LOG ============
export async function logView(root) {
  const f = { type: '', distributorId: '', date: '', q: '' };
  const { distributors } = await get('/api/admin/distributors');
  const out = h('div');
  async function load() {
    const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v)); qs.set('limit', '500');
    const { events } = await get(`/api/admin/events?${qs}`);
    clear(out).append(eventTable(events, load));
  }
  const sel = (key, opts, ph) => h('select', { class: 'input', onChange: (e) => { f[key] = e.target.value; load(); } }, h('option', { value: '' }, ph), opts.map(([v, l]) => h('option', { value: v }, l)));
  root.append(h('h2', null, 'سجل العمليات'), h('div', { class: 'row gap wrap' },
    sel('distributorId', distributors.map((d) => [d.id, d.name]), 'كل الموزعين'), sel('type', Object.entries(EVENT_AR), 'كل العمليات'),
    h('input', { type: 'date', class: 'input', onChange: (e) => { f.date = e.target.value; load(); } }),
    h('input', { class: 'input mono', placeholder: 'Tracking', dir: 'ltr', onInput: debounce((e) => { f.q = e.target.value.trim(); load(); }, 300) })), out);
  await load();
  return { refresh: load };
}

// ============ SETTINGS ============
export async function settingsView(root) {
  const { timezone } = await get('/api/admin/settings');
  const zones = ['Africa/Algiers', 'Africa/Casablanca', 'Africa/Tunis', 'Africa/Cairo', 'Asia/Riyadh', 'Asia/Dubai', 'Asia/Baghdad', 'Europe/Paris', 'UTC'];
  if (!zones.includes(timezone)) zones.unshift(timezone);
  const custom = h('input', { class: 'input mono', dir: 'ltr', placeholder: 'مثال: Africa/Tripoli', value: '' });
  const audit = h('div');
  const saveTz = async (v) => { try { await put('/api/admin/settings', { timezone: v }); state.timezone = v; toast('تم حفظ المنطقة الزمنية', 'ok'); } catch (e) { toast(errMsg(e), 'err'); } };
  root.append(h('h2', null, 'الإعدادات'), h('h3', null, 'المنطقة الزمنية'),
    h('select', { class: 'input', onChange: (e) => saveTz(e.target.value) }, zones.map((z) => h('option', { value: z, selected: z === timezone }, z))),
    h('div', { class: 'row gap' }, custom, h('button', { class: 'btn', onClick: () => custom.value && saveTz(custom.value.trim()) }, 'تطبيق')),
    h('div', { class: 'muted' }, 'تؤثر على عرض الأوقات وحدود اليوم في التقارير.'),
    quickCard(), notificationsCard(), callsCard(), pushCard(), versionCard(), scannerTestCard(), passwordForm(), h('h3', null, 'سجل التدقيق'),
    h('button', { class: 'btn', onClick: async () => { const { entries } = await get('/api/admin/audit?limit=150'); clear(audit).append(table(['الوقت', 'المستخدم', 'الإجراء', 'تفاصيل'], entries.map((e) => h('tr', null, h('td', null, fmt(e.timestamp, true)), h('td', null, e.user || '—'), h('td', null, e.action), h('td', { dir: 'ltr', class: 'mono small' }, e.details))))); } }, 'عرض آخر 150 إجراء'), audit);
}
// Pair the Bluetooth scanner with the phone (Android Settings > Bluetooth), set it to keyboard/HID mode, then test here.
export function scannerTestCard() {
  const out = h('div', { class: 'mono big-tn' }, '—');
  const box = h('div', { class: 'card' }, h('h3', null, 'اختبار قارئ البلوتوث / USB'),
    h('p', { class: 'muted' }, 'اربط القارئ بالهاتف من إعدادات البلوتوث في أندرويد (وضع لوحة المفاتيح HID)، ثم امسح أي باركود أو QR هنا دون الضغط على أي حقل.'), out);
  const release = pushScanHandler((raw) => { out.textContent = toLatinTracking(raw); beep('ok'); });
  new MutationObserver((_, mo) => { if (!box.isConnected) { release(); mo.disconnect(); } }).observe(document.body, { childList: true, subtree: true });
  return box;
}

export function passwordForm() {
  const o = h('input', { type: 'password', class: 'input', placeholder: 'كلمة المرور الحالية', autocomplete: 'current-password', required: '' });
  const n = h('input', { type: 'password', class: 'input', placeholder: 'كلمة المرور الجديدة (8 أحرف على الأقل)', autocomplete: 'new-password', minlength: '8', required: '' });
  return h('form', { class: 'card', onSubmit: async (e) => { e.preventDefault(); try { await post('/api/auth/change-password', { oldPassword: o.value, newPassword: n.value }); toast('تم تغيير كلمة المرور', 'ok'); o.value = n.value = ''; state.user.mustChangePassword = false; document.dispatchEvent(new Event('cp-pw-changed')); } catch (er) { toast(errMsg(er), 'err'); } } },
    h('h3', null, 'تغيير كلمة المرور'), o, n, h('button', { class: 'btn primary' }, 'حفظ'));
}
