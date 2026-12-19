import { h, toast, fmt, statusBadge, EVENT_AR, STATUS, confirmWithPassword } from './util.js';
import { post, NetError } from './api.js';

// Admin delete / edit / restore of operations. The server enforces the rules (latest operation only, password, reason).
const errMsg = (e) => (e instanceof NetError ? 'لا يوجد اتصال بالخادم' : e.message);
const EDIT_TO = [['DELIVERED', '✅ تم التوصيل'], ['CANCELLED', '🚫 تم الإلغاء'], ['RETURNED', '↩️ مرتجع']];

export async function deleteOp(ev, tracking, done) {
  const r = await confirmWithPassword('حذف العملية', `سيتم حذف «${EVENT_AR[ev.type] || ev.type}» على الطرد ${tracking} وإرجاع الطرد إلى حالته السابقة. تبقى العملية ظاهرة مشطوبة في السجل ويمكن استرجاعها.`, { okLabel: '🗑 حذف' });
  if (!r) return;
  try { const x = await post(`/api/admin/events/${ev.id}/void`, r); toast(`تم الحذف. الحالة الآن: ${STATUS[x.status]?.[0] || x.status}`, 'ok'); done?.(); } catch (e) { toast(errMsg(e), 'err', 6000); }
}
export async function restoreOp(ev, tracking, done) {
  const r = await confirmWithPassword('استرجاع العملية', `سيتم استرجاع «${EVENT_AR[ev.type] || ev.type}» على الطرد ${tracking}.`, { okLabel: '↩ استرجاع', danger: false });
  if (!r) return;
  try { await post(`/api/admin/events/${ev.id}/restore`, r); toast('تم الاسترجاع', 'ok'); done?.(); } catch (e) { toast(errMsg(e), 'err', 6000); }
}
export async function editOp(ev, tracking, done) {
  let action = null;
  const note = h('textarea', { class: 'input', rows: '2', maxlength: '300', dir: 'auto', placeholder: 'ملاحظة العملية الجديدة (اختياري)', value: ev.note || '' });
  const chips = h('div', { class: 'chips' });
  const paint = () => { chips.replaceChildren(...EDIT_TO.map(([k, l]) => h('button', { type: 'button', class: `chip ${action === k ? 'on' : ''}`, onClick: () => { action = k; paint(); } }, l))); };
  paint();
  const extra = h('div', null, h('div', { class: 'muted small' }, 'العملية الصحيحة:'), chips, note);
  const r = await confirmWithPassword('تعديل العملية', `العملية الحالية «${EVENT_AR[ev.type]}» على الطرد ${tracking} ستُحذف وتُسجَّل العملية الصحيحة مكانها.`, { okLabel: '✏️ حفظ التعديل', danger: false, extra });
  if (!r) return;
  if (!action) return toast('اختر العملية الصحيحة', 'warn');
  try { await post(`/api/admin/events/${ev.id}/correct`, { ...r, action, note: note.value }); toast('تم التعديل', 'ok'); done?.(); } catch (e) { toast(errMsg(e), 'err', 6000); }
}

const EDITABLE = ['DELIVERED', 'CANCELLED', 'RETURN_DECLARED'];
/** Small action buttons for one row of an operations table (distributor activity / operations log). */
export function opButtons(ev, done) {
  if (ev.voidedAt) return h('span', { class: 'badge st-unacc', title: ev.voidReason || '' }, 'محذوفة');
  if (!ev.isLast) return null;
  return h('div', { class: 'row gap' },
    EDITABLE.includes(ev.type) ? h('button', { class: 'btn small', title: 'تعديل', onClick: () => editOp(ev, ev.tracking, done) }, '✏️') : null,
    h('button', { class: 'btn small', title: 'حذف', onClick: () => deleteOp(ev, ev.tracking, done) }, '🗑'));
}

/** Full history of one parcel for the admin, with deleted operations struck out and the allowed actions. */
export function adminHistory(d, done) {
  if (!d.history?.length) return h('p', { class: 'muted' }, 'لا توجد عمليات');
  return h('ol', { class: 'timeline' }, [...d.history].reverse().map((e) => h('li', { class: e.voidedAt ? 'voided' : '' },
    h('div', { class: 'row gap wrap' }, h('strong', { class: 'ev-title' }, EVENT_AR[e.type] || e.type), e.to ? statusBadge(e.to) : null, e.voidedAt ? h('span', { class: 'badge st-unacc' }, 'محذوفة') : null),
    h('div', { class: 'muted' }, fmt(e.at, true), ' · ', e.by, e.distributor ? ` · ${e.distributor}` : ''),
    e.note ? h('div', { class: 'note', dir: 'auto' }, '📝 ', e.note) : null,
    e.voidedAt ? h('div', { class: 'small warn-line' }, `حُذفت ${fmt(e.voidedAt)} — ${e.voidedBy}: ${e.voidReason}`) : null,
    h('div', { class: 'row gap' },
      e.id === d.editableId ? h('button', { class: 'btn small', onClick: () => editOp(e, d.tracking, done) }, '✏️ تعديل') : null,
      e.id === d.deletableId ? h('button', { class: 'btn small bad', onClick: () => deleteOp(e, d.tracking, done) }, '🗑 حذف') : null,
      e.id === d.restorableId ? h('button', { class: 'btn small', onClick: () => restoreOp(e, d.tracking, done) }, '↩ استرجاع') : null))));
}
