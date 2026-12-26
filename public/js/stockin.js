import { h, clear, toast, beep } from './util.js';
import { post, NetError, SCAN_TIMEOUT } from './api.js';
import { scanGuard } from './scanq.js';
import { openScanner } from './scanner.js';
import { pushScanHandler, toLatinTracking } from './hid.js';
import { sessionBanner } from './session.js';
import { pagedList } from './plist.js';

// Warehouse intake: every parcel is scanned into the warehouse first (IN_WAREHOUSE); only then can it be assigned.
const stat = (label, value, cls = '') => h('div', { class: `stat ${cls}` }, h('div', { class: 'num' }, value), h('div', { class: 'lbl' }, label));

export async function stockinView(root) {
  const S = { scanned: 0, added: 0, duplicates: 0, errors: 0, log: [] };
  const counters = [];
  // entry log: pages + search; tick several and take them back out (deletes the entry operation: the parcel is removed again)
  const logList = pagedList({ items: S.log, key: (r) => r.tracking, status: (r) => (r.result === 'REGISTERED' ? 'IN_WAREHOUSE' : 'X'), selectable: (r) => r.result === 'REGISTERED', actions: ['voidLast', 'labels'], expectType: 'REGISTERED', emptyText: 'لا يوجد إدخال بعد',
    override: { voidLast: { label: 'تراجع عن الإدخال', text: 'يُحذف إدخال كل طرد فيعود غير موجود في النظام (إن لم تُجرَ عليه عملية بعد الإدخال). يمكن إدخاله من جديد.' } },
    text: (r) => `${r.tracking} ${r.message || ''} ${r.result}`,
    onDone: (results) => { const ok = new Set(results.filter((x) => x.ok).map((x) => String(x.tracking).toUpperCase())); for (const r of S.log) if (r.result === 'REGISTERED' && ok.has(String(r.tracking).toUpperCase())) { r.result = 'UNDONE'; r.message = 'تم التراجع عن الإدخال'; S.added--; } paint(); },
    row: (r) => [h('span', { class: 'mono' }, r.tracking), h('span', { class: 'muted small grow' }, r.message || (r.result === 'REGISTERED' ? 'أُدخل للمستودع' : r.result))] });
  const logBox = logList.el;
  const mkCounters = () => { const el = h('div', { class: 'counters' }); counters.push(el); return el; };
  const paint = () => {
    counters.forEach((el) => clear(el).append(h('strong', null, 'إدخال للمستودع'), h('div', { class: 'grid4' }, stat('تم المسح', S.scanned), stat('أُدخل', S.added, 'good'), stat('موجود مسبقاً', S.duplicates, 'warn'), stat('أخطاء', S.errors, 'bad'))));
    logList.setItems(S.log);
  };
  const addOne = (raw) => addGuarded(toLatinTracking(raw).trim());
  const addGuarded = scanGuard(async (code) => {
    S.scanned++;
    try {
      const r = await post('/api/admin/parcels/register', { trackingNumbers: [code] }, { timeout: SCAN_TIMEOUT() });
      const it = r.results[0]; S.log.unshift(it);
      if (it.result === 'REGISTERED') { S.added++; paint(); return { kind: 'ok', message: 'أُدخل للمستودع' }; }
      if (it.result === 'DUPLICATE') { S.duplicates++; paint(); return { kind: 'dup', message: it.message || 'موجود مسبقاً' }; }
      S.errors++; paint(); return { kind: 'err', message: it.message || 'رقم تتبع غير صالح' };
    } catch (e) {
      S.errors++; const message = e instanceof NetError ? 'لا يوجد اتصال — لم يُسجَّل' : e.message;
      S.log.unshift({ tracking: code, result: 'ERROR', message }); paint(); return { kind: 'err', message };
    }
  });
  const manual = h('input', { class: 'input mono', placeholder: 'رقم التتبع', dir: 'ltr', autocomplete: 'off' });
  const paste = h('textarea', { class: 'input mono', rows: '4', dir: 'ltr', placeholder: 'ألصق عدة أرقام تتبع (سطر لكل رقم)' });
  const bannerBox = h('div');
  const loadBanner = async () => clear(bannerBox).append(await sessionBanner({ compact: true, onChange: loadBanner }));
  root.append(h('h2', null, 'إدخال الطرود للمستودع'), bannerBox,
    h('div', { class: 'notice' }, 'الخطوة الأولى: امسح كل طرد يصل إلى المستودع. بعدها يمكن توزيعه على الموزعين.'),
    mkCounters(),
    h('button', { class: 'btn big primary', onClick: async () => { await openScanner({ title: 'إدخال للمستودع', continuous: true, extra: mkCounters(), onCode: addOne }); paint(); toast(`انتهت الجلسة: أُدخل ${S.added} طرد`, 'ok'); } }, '📷 مسح متواصل بالكاميرا'),
    h('form', { class: 'row gap', onSubmit: async (e) => { e.preventDefault(); if (!manual.value.trim()) return; const v = manual.value; manual.value = ''; const r = await addOne(v); beep(r.kind); toast(r.message, r.kind === 'ok' ? 'ok' : 'warn'); manual.value = ''; manual.focus(); } }, manual, h('button', { class: 'btn primary' }, 'إدخال')),
    h('h3', null, 'لصق قائمة'), paste,
    h('button', { class: 'btn', onClick: async () => {
      const list = toLatinTracking(paste.value).split(/[\s,;]+/).filter(Boolean); if (!list.length) return;
      try {
        const r = await post('/api/admin/parcels/register', { trackingNumbers: list });
        S.scanned += list.length; S.added += r.registered; S.duplicates += r.duplicates; S.errors += r.invalid; S.log.unshift(...r.results.reverse()); paint(); paste.value = '';
        const bad = r.results.filter((x) => x.result === 'INVALID').map((x) => x.tracking);
        toast(`أُدخل ${r.registered} طرد، موجود مسبقاً ${r.duplicates}، مرفوض ${r.invalid}${bad.length ? ` (الصيغة المقبولة yal-XX00XX): ${bad.slice(0, 3).join('، ')}${bad.length > 3 ? '…' : ''}` : ''}`, r.invalid ? 'warn' : 'ok', 7000);
      } catch (e) { toast(e.message, 'err'); }
    } }, 'إدخال القائمة'),
    h('div', { class: 'row gap wrap' },
      h('a', { class: 'btn primary', href: '#/assign' }, '← الخطوة التالية: توزيع الطرود'),
      h('button', { class: 'btn', onClick: () => { const list = S.log.filter((r) => r.result === 'REGISTERED').map((r) => r.tracking); if (!list.length) return toast('لم يُدخل أي طرد بعد', 'warn'); sessionStorage.setItem('cp_label_queue', JSON.stringify([...new Set(list)])); location.hash = '#/labels'; } }, '🏷️ طباعة ملصقات المُدخلة')),
    h('h3', null, 'سجل الإدخال'), logBox);
  await loadBanner(); paint();
  return { dispose: pushScanHandler(async (raw) => { const r = await addOne(raw); beep(r.kind); toast(`${raw}: ${r.message}`, r.kind === 'ok' ? 'ok' : r.kind === 'dup' ? 'warn' : 'err', 2500); }) };
}
