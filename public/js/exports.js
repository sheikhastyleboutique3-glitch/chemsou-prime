import { toast, fmt, STATUS } from './util.js';
import { saveFile } from './files.js';
import { buildPdf } from './pdf.js';

// Export buttons for reports: CSV (from the server) and PDF (built here). Both go through saveFile(), which works in
// Chrome (download) and in the Android app (share sheet).

const busy = new Set();
/** Runs fn once at a time per key and shows progress, so a double tap cannot start two exports. */
export async function runExport(key, label, fn) {
  if (busy.has(key)) return; busy.add(key);
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = `${label}…`; (document.querySelector('.toasts') || document.body).append(t);
  try { const ok = await fn(); if (ok) toast('تم تجهيز الملف ✓', 'ok'); }
  catch (e) { toast(`فشل التصدير: ${e?.message || e}`, 'err', 6000); }
  finally { t.remove(); busy.delete(key); }
}

export async function exportCsvFromServer(url, filename) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // blob, not text(): Response.text() silently drops the UTF-8 BOM, and without it Excel shows Arabic as garbage
  return saveFile(filename, await res.blob(), 'text/csv;charset=utf-8');
}

const stamp = () => `${fmt(new Date().toISOString())}`;
const listRows = (arr) => arr.map((x) => [x.tracking, x.distributor || '—', fmt(x.at), x.note || '']);
const LIST_HEAD = ['Tracking', 'الموزع', 'الوقت', 'ملاحظة'];

/** Daily report (by date) -> PDF */
export async function dailyReportPdf(r) {
  const t = r.totals;
  const blocks = [
    { type: 'note', text: `الحالة: ${r.closed ? 'مُغلق' : 'مفتوح'}    |    الأرقام: ${r.reconciled ? 'متطابقة' : 'غير متطابقة'}    |    المنطقة الزمنية: ${r.timezone}`, color: r.reconciled ? '#15803d' : '#b91c1c' },
    { type: 'table', head: ['الموزع', 'مسند اليوم', 'مرحّل', 'الإجمالي', 'توصيل', 'ملغى', 'مرتجع معلن', 'مرتجع مستلم', 'لم يُحدَّث', 'عهدة متبقية', 'غير محسوم'], weights: [2.2, 1.2, 1, 1.2, 1.1, 1, 1.3, 1.3, 1.2, 1.3, 1.2], size: 21, total: true,
      rows: [...r.rows.map((x) => [x.name, x.assignedToday, x.carriedIn, x.scope, x.delivered, x.cancelled, x.returnPending, x.returned, x.notUpdated, x.outstanding, x.unaccounted]),
        ['المجموع', t.assignedToday, t.carriedIn, t.scope, t.delivered, t.cancelled, t.returnPending, t.returned, t.notUpdated, t.outstanding, t.unaccounted]] },
    { type: 'note', text: `كل الطرود حتى نهاية اليوم: ${r.global.total}   —   ${Object.entries(r.global.byStatus).map(([s, c]) => `${STATUS[s]?.[0] || s}: ${c}`).join(' · ')}` },
  ];
  for (const [k, label] of [['delivered', 'تم التوصيل'], ['cancelled', 'ملغاة'], ['returnPending', 'مرتجع بانتظار الاستلام'], ['returned', 'مرتجع مستلم'], ['outstanding', 'متبقية في العهدة'], ['unaccounted', 'غير محسومة']]) {
    if (!r.lists[k].length) continue;
    blocks.push({ type: 'heading', text: `${label} (${r.lists[k].length})` }, { type: 'table', head: LIST_HEAD, weights: [3, 2, 2.4, 3], rows: listRows(r.lists[k]), maxRows: 250 });
  }
  return buildPdf({ title: `التقرير اليومي — ${r.date}`, subtitle: r.closed ? `مُغلق ${fmt(r.closedAt)}` : 'غير مُغلق بعد', blocks, footer: `تاريخ التصدير ${stamp()}` });
}

/** Z report (session) -> PDF */
export async function zReportPdf(s) {
  const z = s.z; const no = `Z-${String(z.number).padStart(4, '0')}`;
  const M = [['registered', 'إدخال للمستودع'], ['assigned', 'إسناد للموزعين'], ['unassigned', 'تراجع عن إسناد'], ['delivered', 'تم التوصيل'], ['cancelled', 'تم الإلغاء'], ['returnsDeclared', 'مرتجع معلن'], ['received', 'استلام بالمستودع'], ['markedUnaccounted', 'تحديد غير محسوم'], ['resolved', 'معالجة غير محسوم']];
  const I = [['total', 'إجمالي الطرود'], ['warehouse', 'في المستودع'], ['withDistributors', 'مع الموزعين'], ['delivered', 'تم التوصيل (تراكمي)'], ['unaccounted', 'غير محسوم']];
  const D = z.perDistributor; const sum = (k) => D.reduce((a, d) => a + d[k], 0);
  const blocks = [
    { type: 'note', text: `يوم العمل: ${z.businessDate}    |    الأرقام: ${z.reconciled ? 'متطابقة' : 'غير متطابقة'}${s.modified ? '    |    مُعدَّل بعد الإغلاق' : ''}`, color: z.reconciled ? '#15803d' : '#b91c1c' },
    { type: 'note', text: `فتح: ${fmt(z.openedAt, true)} — ${z.openedBy}` },
    { type: 'note', text: s.provisional ? 'الجلسة ما زالت مفتوحة (تقرير مؤقت)' : `إغلاق: ${fmt(z.closedAt, true)} — ${z.closedBy}` },
    { type: 'heading', text: 'حركات الجلسة' }, { type: 'table', head: ['الحركة', 'العدد'], weights: [4, 1], rows: [...M.map(([k, l]) => [l, z.movements[k]]), ['مرحّل من جلسات سابقة', z.carriedOver]] },
    { type: 'heading', text: 'المخزون' }, { type: 'table', head: ['', 'الافتتاح', 'الإغلاق'], weights: [3, 1.2, 1.2], rows: I.map(([k, l]) => [l, z.opening[k], z.closing[k]]) },
    { type: 'heading', text: 'حسب الموزع' },
    D.length ? { type: 'table', head: ['الموزع', 'عهدة الافتتاح', 'أُسند', 'توصيل', 'ملغى', 'مرتجع معلن', 'مستلم', 'عهدة الإغلاق', 'غير محسوم'], weights: [2.2, 1.4, 1, 1, 1, 1.3, 1, 1.4, 1.2], size: 22, total: true,
      rows: [...D.map((d) => [d.name, d.openingCustody, d.assigned, d.delivered, d.cancelled, d.returnsDeclared, d.received, d.closingCustody, d.unaccounted]),
        ['المجموع', ...['openingCustody', 'assigned', 'delivered', 'cancelled', 'returnsDeclared', 'received', 'closingCustody', 'unaccounted'].map(sum)]] } : { type: 'note', text: 'لا توجد حركة للموزعين' },
    { type: 'heading', text: 'المطابقة حسب الحالة (افتتاح + داخل − خارج = إغلاق)' },
    { type: 'table', head: ['الحالة', 'افتتاح', 'داخل', 'خارج', 'إغلاق', 'المطابقة'], weights: [3, 1, 1, 1, 1, 1.2], rows: Object.entries(z.flow).map(([st, f]) => [STATUS[st]?.[0] || st, f.opening, f.in, f.out, f.closing, f.ok ? 'سليم' : 'خطأ']) },
  ];
  if (z.outstanding.length) blocks.push({ type: 'heading', text: `الطرود المتبقية ${s.provisional ? 'حالياً' : 'عند الإغلاق'} (${z.outstanding.length})` },
    { type: 'table', head: ['Tracking', 'الموزع', 'الحالة'], weights: [3, 2.2, 2.6], rows: z.outstanding.map((o) => [o.tracking, o.distributor, STATUS[o.status]?.[0] || o.status]), maxRows: 400 });
  return buildPdf({ title: `تقرير ${no}`, subtitle: `يوم العمل ${z.businessDate}`, blocks, footer: `تاريخ التصدير ${stamp()}` });
}

