import { h, clear, toast, fmt, confirmBox, confirmAction, STATUS } from './util.js';
import { get, post, NetError } from './api.js';
import { runExport, exportCsvFromServer, zReportPdf } from './exports.js';
import { saveFile } from './files.js';
import { pagedList, pager } from './plist.js';

// Daily work session (Z report). The admin opens one session per working day; warehouse intake, assignment and
// RECEIVER require it. Closing produces a permanent, numbered Z report.

const TYPE_AR = { REGISTERED: 'أُدخل للمستودع', ASSIGNED: 'أُسند للموزعين', UNASSIGNED: 'تراجع عن إسناد', DELIVERED: 'تم التوصيل', CANCELLED: 'تم الإلغاء', RETURN_DECLARED: 'مرتجع معلن',
  RECEIVED_AT_WAREHOUSE: 'مستلم بالمستودع', MARKED_UNACCOUNTED: 'تحديد غير محسوم', UNACCOUNTED_RESOLVED: 'معالجة غير محسوم', CARRIED: 'مرحّل من جلسات سابقة (عند الموزعين وقت الفتح)', CARRIED_NOW: 'مرحّل وما زال عند الموزعين' };
export const MOVE_TYPE = { registered: 'REGISTERED', assigned: 'ASSIGNED', unassigned: 'UNASSIGNED', delivered: 'DELIVERED', cancelled: 'CANCELLED', returnsDeclared: 'RETURN_DECLARED', received: 'RECEIVED_AT_WAREHOUSE', markedUnaccounted: 'MARKED_UNACCOUNTED', resolved: 'UNACCOUNTED_RESOLVED' };
/** The parcels behind one counter of a session (opened from the home screen or the Z report). */
export async function sessionListView(root, id, type) {
  const r = await get(`/api/admin/sessions/${id}/parcels?type=${encodeURIComponent(type)}`);
  root.append(h('div', { class: 'row between' }, h('h2', null, TYPE_AR[type] || type), h('span', { class: 'badge' }, r.total)),
    h('div', { class: 'muted' }, `الجلسة ${zNo(r.session.number)}${r.session.open ? ' (مفتوحة)' : ''}`),
    pagedList({ items: [...new Map(r.parcels.map((p) => [p.tracking, p])).values()], status: (p) => p.status, text: (p) => `${p.tracking} ${p.distributor || ''} ${p.note || ''}`, emptyText: 'لا توجد طرود',
      actions: ['unassign', 'receive', 'unaccounted', 'foundWithDist', 'foundInWarehouse', 'labels'],
      onDone: () => { clear(root); return sessionListView(root, id, type); },
      row: (p) => [h('a', { class: 'col', href: `#/search/${encodeURIComponent(p.tracking)}` },
        h('div', { class: 'row between' }, h('span', { class: 'mono' }, p.tracking), h('span', { class: 'badge' }, STATUS[p.status]?.[0] || p.status)),
        h('div', { class: 'muted small' }, [p.distributor, p.at ? fmt(p.at) : null, p.by && p.by !== p.distributor ? `بواسطة ${p.by}` : null].filter(Boolean).join(' · ')),
        p.note ? h('div', { class: 'note', dir: 'auto' }, p.note) : null)] }).el);
}
const zNo = (n) => `Z-${String(n).padStart(4, '0')}`;
const errMsg = (e) => (e instanceof NetError ? 'لا يوجد اتصال بالخادم' : e.message);

export async function openSessionFlow() {
  if (!(await confirmBox('فتح جلسة اليوم', 'سيتم تسجيل المخزون الحالي كرصيد افتتاحي للجلسة.', 'فتح الجلسة'))) return null;
  try { const s = await post('/api/admin/session/open'); toast(`تم فتح الجلسة ${zNo(s.number)}`, 'ok'); return s; } catch (e) { toast(errMsg(e), 'err'); return null; }
}
export async function closeSessionFlow(s) {
  if (!(await confirmBox(`إغلاق الجلسة ${zNo(s.number)}`, 'سيتم إصدار تقرير Z نهائي لا يمكن تعديله. لن يمكن إدخال أو توزيع أو استلام طرود حتى تفتح جلسة جديدة.', 'إغلاق وإصدار تقرير Z'))) return;
  try { const r = await post('/api/admin/session/close'); toast(`تم إغلاق ${zNo(r.number)}`, 'ok'); location.hash = `#/z/${r.id}`; } catch (e) { toast(errMsg(e), 'err'); }
}

/** Banner for the admin home screen (and a compact version for operation pages). */
export async function sessionBanner({ compact = false, onChange } = {}) {
  const { session: s } = await get('/api/admin/session');
  if (!s) {
    return h('div', { class: 'session-banner closed' }, h('div', null, h('strong', null, 'لا توجد جلسة مفتوحة'), h('div', { class: 'small' }, 'افتح جلسة اليوم لتتمكن من إدخال الطرود وتوزيعها واستلام المرتجعات.')),
      h('button', { class: 'btn primary', onClick: async () => { if (await openSessionFlow()) onChange?.(); } }, '▶ فتح جلسة اليوم'));
  }
  const stale = s.businessDate !== (await get('/api/admin/reports')).today;
  return h('div', { class: `session-banner open ${stale ? 'stale' : ''}` },
    h('div', null, h('strong', null, `الجلسة ${zNo(s.number)} مفتوحة`), h('div', { class: 'small' }, `منذ ${fmt(s.openedAt)} — ${s.openedBy}`),
      stale ? h('div', { class: 'small' }, '⚠️ هذه الجلسة من يوم سابق. أغلقها وافتح جلسة اليوم.') : null),
    compact ? null : h('div', { class: 'row gap' }, h('a', { class: 'btn', href: `#/z/${s.id}` }, 'تقرير مؤقت'), h('button', { class: 'btn bad', onClick: () => closeSessionFlow(s) }, '■ إغلاق الجلسة')));
}

export async function sessionsListView(root) {
  const showHidden = sessionStorage.getItem('cp_show_hidden') === '1';
  const { sessions } = await get(`/api/admin/sessions${showHidden ? '?hidden=1' : ''}`);
  root.append(h('label', { class: 'row gap muted small' }, h('input', { type: 'checkbox', checked: showHidden, onChange: (e) => { sessionStorage.setItem('cp_show_hidden', e.target.checked ? '1' : '0'); location.reload(); } }), 'إظهار الجلسات المخفية'));
  root.append(sessions.length ? pager(sessions, (page) => h('div', { class: 'list' }, page.map((s) => h('a', { class: `list-item ${s.hidden ? 'voided' : ''}`, href: `#/z/${s.id}` },
    h('strong', { class: 'mono' }, zNo(s.number)), h('span', null, s.businessDate),
    h('span', { class: 'muted small' }, `${fmt(s.openedAt)} ← ${s.closedAt ? fmt(s.closedAt) : 'مفتوحة'}`),
    s.hidden ? h('span', { class: 'badge' }, 'مخفية') : null,
    s.open ? h('span', { class: 'badge st-assigned' }, 'مفتوحة') : h('span', { class: `badge ${s.reconciled ? 'st-delivered' : 'st-unacc'}` }, s.reconciled ? 'مطابق ✓' : 'غير مطابق')))), { pageSize: 25 }).el : h('p', { class: 'muted center' }, 'لا توجد جلسات بعد'));
}

export async function zReportView(root, id) {
  const s = await get(`/api/admin/sessions/${id}`); const z = s.z;
  const tbl = (head, rows, cls = '') => h('div', { class: 'tbl-wrap' }, h('table', { class: `tbl ${cls}` }, h('thead', null, h('tr', null, head.map((x) => h('th', null, x)))), h('tbody', null, rows)));
  const M = [['registered', 'إدخال للمستودع'], ['assigned', 'إسناد للموزعين'], ['unassigned', 'تراجع عن إسناد'], ['delivered', 'تم التوصيل'], ['cancelled', 'تم الإلغاء'],
    ['returnsDeclared', 'مرتجع معلن'], ['received', 'استلام بالمستودع (RECEIVER)'], ['markedUnaccounted', 'تحديد غير محسوم'], ['resolved', 'معالجة غير محسوم']];
  const I = [['total', 'إجمالي الطرود'], ['warehouse', 'في المستودع'], ['withDistributors', 'مع الموزعين'], ['delivered', 'تم التوصيل (تراكمي)'], ['unaccounted', 'غير محسوم']];
  const byDist = {}; for (const o of z.outstanding) (byDist[o.distributor] = byDist[o.distributor] || []).push(o);
  root.append(
    h('div', { class: 'z-head' }, h('h2', null, `تقرير ${zNo(z.number)}`), h('div', null, `يوم العمل: ${z.businessDate}`),
      h('div', { class: 'muted' }, `فتح: ${fmt(z.openedAt, true)} — ${z.openedBy}`),
      h('div', { class: 'muted' }, s.provisional ? 'الجلسة ما زالت مفتوحة — هذا تقرير مؤقت حتى الآن' : `إغلاق: ${fmt(z.closedAt, true)} — ${z.closedBy}`),
      h('span', { class: `badge ${z.reconciled ? 'st-delivered' : 'st-unacc'}` }, z.reconciled ? 'الأرقام متطابقة ✓' : 'الأرقام غير متطابقة ✗'),
      s.modified ? h('div', { class: 'notice warn' }, h('strong', null, 'مُعدَّل: '), 'حُذفت أو عُدّلت عمليات من هذه الجلسة بعد إغلاقها. الأرقام أدناه محدّثة. عند الإغلاق كان: ',
        `توصيل ${s.original.movements.delivered}، إسناد ${s.original.movements.assigned}، إدخال ${s.original.movements.registered}، استلام ${s.original.movements.received}، المستودع ${s.original.closing.warehouse}، مع الموزعين ${s.original.closing.withDistributors}.`) : null,
      s.hidden ? h('div', { class: 'notice' }, `هذه الجلسة مخفية — السبب: ${s.hiddenReason}`) : null),
    h('h3', null, 'حركات الجلسة'), h('p', { class: 'muted small noprint' }, 'اضغط على أي سطر لعرض طروده.'),
    tbl(['الحركة', 'العدد'], [...M.map(([k, l]) => h('tr', { class: 'click', onClick: () => { location.hash = `#/z/${id}/${MOVE_TYPE[k]}`; } }, h('td', null, l), h('td', null, z.movements[k]))),
      h('tr', { class: 'click', onClick: () => { location.hash = `#/z/${id}/CARRIED`; } }, h('td', null, 'مرحّل من جلسات سابقة'), h('td', null, z.carriedOver))], 'report'),
    h('h3', null, 'المخزون'), tbl(['', 'الافتتاح', 'الإغلاق'], I.map(([k, l]) => h('tr', null, h('td', null, l), h('td', null, z.opening[k]), h('td', null, z.closing[k]))), 'report'),
    h('h3', null, 'حسب الموزع'),
    z.perDistributor.length ? tbl(['الموزع', 'عهدة الافتتاح', 'أُسند', 'تم التوصيل', 'ملغى', 'مرتجع معلن', 'مستلم', 'عهدة الإغلاق', 'غير محسوم'],
      z.perDistributor.map((d) => h('tr', null, [d.name, d.openingCustody, d.assigned, d.delivered, d.cancelled, d.returnsDeclared, d.received, d.closingCustody, d.unaccounted].map((v) => h('td', null, v))))
        .concat([h('tr', { class: 'total' }, ['المجموع', ...['openingCustody', 'assigned', 'delivered', 'cancelled', 'returnsDeclared', 'received', 'closingCustody', 'unaccounted'].map((k) => z.perDistributor.reduce((a, d) => a + d[k], 0))].map((v) => h('td', null, v)))]), 'report')
      : h('p', { class: 'muted' }, 'لا توجد حركة للموزعين'),
    h('details', { class: 'card' }, h('summary', null, 'المطابقة حسب الحالة (افتتاح + داخل − خارج = إغلاق)'),
      tbl(['الحالة', 'افتتاح', 'داخل', 'خارج', 'إغلاق', ''], Object.entries(z.flow).map(([st, f]) => h('tr', null, h('td', null, STATUS[st]?.[0] || st), h('td', null, f.opening), h('td', null, f.in), h('td', null, f.out), h('td', null, f.closing), h('td', null, f.ok ? '✓' : '✗'))), 'report')),
    h('h3', null, `الطرود المتبقية عند ${s.provisional ? 'هذه اللحظة' : 'الإغلاق'} (${z.outstanding.length})`),
    ...Object.entries(byDist).map(([name, list]) => h('details', { class: 'card' }, h('summary', null, `${name}: ${list.length}`),
      h('div', { class: 'list' }, list.map((o) => h('a', { class: 'list-item', href: `#/search/${encodeURIComponent(o.tracking)}` }, h('span', { class: 'mono' }, o.tracking), h('span', { class: 'small' }, STATUS[o.status]?.[0])))))),
    h('div', { class: 'row gap wrap noprint' },
      h('button', { class: 'btn', onClick: () => runExport(`zcsv${id}`, 'تجهيز CSV', () => exportCsvFromServer(`/api/admin/sessions/${id}/csv`, `${zNo(z.number)}.csv`)) }, '⬇ CSV'),
      h('button', { class: 'btn', onClick: () => runExport(`zpdf${id}`, 'تجهيز PDF', async () => saveFile(`${zNo(z.number)}.pdf`, await zReportPdf(s), 'application/pdf')) }, '📄 PDF'),
      s.provisional ? h('button', { class: 'btn bad', onClick: () => closeSessionFlow(s) }, '■ إغلاق الجلسة وإصدار التقرير النهائي') : null,
      !s.provisional && !s.hidden ? h('button', { class: 'btn', onClick: async () => { const r = await confirmAction(`إخفاء ${zNo(z.number)}`, 'تختفي الجلسة من القائمة وتبقى محفوظة، ويمكن إظهارها لاحقاً.', { okLabel: 'إخفاء' }); if (!r) return; try { await post(`/api/admin/sessions/${id}/hide`, r); toast('تم الإخفاء', 'ok'); location.hash = '#/reports'; } catch (e) { toast(errMsg(e), 'err', 6000); } } }, '🙈 إخفاء الجلسة') : null,
      s.hidden ? h('button', { class: 'btn', onClick: async () => { const r = await confirmAction(`إظهار ${zNo(z.number)}`, null, { okLabel: 'إظهار', danger: false }); if (!r) return; try { await post(`/api/admin/sessions/${id}/unhide`, r); toast('تم الإظهار', 'ok'); location.reload(); } catch (e) { toast(errMsg(e), 'err', 6000); } } }, '👁 إظهار الجلسة') : null,
      h('button', { class: 'btn bad', onClick: async () => { const r = await confirmAction(`حذف ${zNo(z.number)} نهائياً`, 'يمكن حذف الجلسة نهائياً فقط إذا لم تكن فيها أي عملية (مثلاً فُتحت بالخطأ). جلسة فيها عمليات يمكن إخفاؤها فقط.', { okLabel: '🗑 حذف نهائي' }); if (!r) return; try { await post(`/api/admin/sessions/${id}/delete`, {}); toast('تم حذف الجلسة', 'ok'); location.hash = '#/reports'; } catch (e) { toast(errMsg(e), 'err', 7000); } } }, '🗑 حذف الجلسة'),
      h('a', { class: 'btn', href: '#/reports' }, 'كل الجلسات')));
}
