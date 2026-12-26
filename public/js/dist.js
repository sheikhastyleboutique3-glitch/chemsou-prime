import { h, clear, state, toast, fmt, statusBadge, EVENT_AR, askNote, modal, debounce, beep } from './util.js';
import { get, post, NetError, SlowError, SCAN_TIMEOUT, ApiError, enqueue, newOpKey, queued, rejected, clearRejected, onQueueChange, flushQueue, cacheParcels, cachedParcels } from './api.js';
import { openScanner } from './scanner.js';
import { pushScanHandler, toLatinTracking } from './hid.js';
import { bulk, bulkSection, addToSelection } from './bulk.js';
import { barcodeButton } from './labels.js';
import { scanGuard } from './scanq.js';
import { pagedList } from './plist.js';
import { notificationPrompt } from './notify.js';

const stat = (label, value, cls = '', href) => h(href ? 'a' : 'div', { class: `stat ${cls}`, href }, h('div', { class: 'num' }, value ?? '—'), h('div', { class: 'lbl' }, label));
const pendingKey = (tn) => queued().some((q) => q.tracking.toUpperCase() === tn.toUpperCase());

// Look a parcel up for the scanner. Online: server (authoritative). Offline: only the cached list of my own parcels.
async function lookup(tn) {
  try { return await get(`/api/my/parcels/${encodeURIComponent(tn)}`, { timeout: SCAN_TIMEOUT() }); }
  catch (e) {
    if (e instanceof NetError || e instanceof SlowError) { // no / too slow connection: my own parcels from the saved copy
      const c = cachedParcels().find((p) => p.tracking.toUpperCase() === tn.toUpperCase());
      if (c) return { tracking: c.tracking, status: c.status, statusAr: c.statusAr, events: [], offline: true, allowedActions: c.status === 'ASSIGNED' ? ['DELIVERED', 'CANCELLED', 'RETURNED'] : c.status === 'CANCELLED' ? ['RETURNED'] : [] };
      throw new Error('لا يوجد اتصال، ولا يمكن التحقق من هذا الطرد دون إنترنت');
    }
    throw e;
  }
}

export async function scanFlow() {
  await openScanner({
    title: 'سكان الطرد', continuous: false,
    onCode: openCode,
  });
}
// Shared by the camera and by Bluetooth/USB scanners: verify the code, then open the parcel.
const openCode = scanGuard(async (code) => {
      try { await lookup(code); location.hash = `#/p/${encodeURIComponent(code)}`; return { kind: 'ok', message: 'تم العثور على الطرد', again: true }; }
      catch (e) {
        if (e instanceof ApiError && e.code === 'UNKNOWN_TRACKING') return { kind: 'err', message: 'UNKNOWN TRACKING NUMBER\nرقم تتبع غير معروف' };
        if (e instanceof ApiError && e.code === 'NOT_YOURS') return { kind: 'err', message: 'هذا الطرد غير مسند إليك' };
        return { kind: 'err', message: e.message };
      }
});
function hidOpen() {
  return pushScanHandler(async (raw) => {
    if (bulk.on && location.hash.replace(/^#\/?/, '') === '') { // multi-select mode: a scan adds the parcel to the selection
      const r = await addToSelection(raw); beep(r.kind); toast(`${toLatinTracking(raw)}: ${r.message}`, r.kind === 'ok' ? 'ok' : 'warn', 2500); return;
    }
    const r = await openCode(toLatinTracking(raw));
    beep(r.kind); if (r.kind !== 'ok') toast(`${raw}: ${r.message.split('\n').pop()}`, 'err', 4000);
  });
}

function searchBox() {
  const input = h('input', { class: 'input mono', placeholder: 'بحث برقم التتبع', dir: 'ltr', autocomplete: 'off' });
  const res = h('div');
  const run = debounce(async () => {
    const q = toLatinTracking(input.value).trim(); clear(res); if (q.length < 2) return;
    try {
      const { parcels } = await get(`/api/my/parcels?status=OUTSTANDING&q=${encodeURIComponent(q)}`);
      const all = parcels.length ? parcels : (await get(`/api/my/parcels?q=${encodeURIComponent(q)}`)).parcels;
      res.append(parcelList(all, 'لا توجد نتائج ضمن طرودك'));
    } catch (e) { res.append(h('p', { class: 'muted' }, e.message)); }
  }, 300);
  input.addEventListener('input', run);
  return h('form', { onSubmit: (e) => { e.preventDefault(); const v = toLatinTracking(input.value).trim(); if (v) location.hash = `#/p/${encodeURIComponent(v)}`; } }, h('div', { class: 'row gap' }, input, h('button', { class: 'btn primary' }, 'فتح')), res);
}
function parcelList(list, empty) {
  return pagedList({ items: list, emptyText: empty, actions: [], text: (p) => p.tracking,
    row: (p) => [h('a', { href: `#/p/${encodeURIComponent(p.tracking)}` }, h('span', { class: 'mono' }, p.tracking)), pendingKey(p.tracking) ? h('span', { class: 'badge st-retpend' }, 'بانتظار المزامنة') : statusBadge(p.status)] }).el;
}

export async function homeView(root) {
  const holder = h('div'); root.append(holder);
  async function load() {
    const nodes = [];
    try {
      const [s, list] = await Promise.all([get('/api/my/summary'), get('/api/my/parcels?status=OUTSTANDING')]);
      cacheParcels(list.parcels);
      nodes.push(
        h('div', { class: 'stats' }, stat('إجمالي الطرود المسندة', s.assigned, '', '#/mine/assigned'), stat('تم التوصيل', s.delivered, 'good', '#/mine/delivered'), stat('تم الإلغاء', s.cancelled, 'warn', '#/mine/cancelled'),
          stat('مرتجع بانتظار المستودع', s.returnPending, 'bad', '#/mine/returnPending'), stat('المتبقية في عهدتي', s.outstanding, 'hl', '#/mine/outstanding')),
        s.unaccounted ? h('div', { class: 'notice bad' }, `يوجد ${s.unaccounted} طرد غير محسوم. يرجى مراجعة المدير.`) : null,
        h('button', { class: 'btn big primary scan-cta', onClick: scanFlow }, '📷 سكان الطرد', h('small', null, 'SCAN BARCODE')),
        searchBox(),
        bulkSection(list.parcels, load));
    } catch (e) {
      const cached = cachedParcels();
      nodes.push(h('div', { class: 'notice warn' }, e instanceof NetError ? 'أنت غير متصل. يتم عرض آخر نسخة محفوظة من طرودك.' : e.message),
        h('button', { class: 'btn big primary scan-cta', onClick: scanFlow }, '📷 سكان الطرد'), searchBox(), bulkSection(cached, load));
    }
    const q = queued(), rj = rejected();
    if (q.length) nodes.unshift(h('div', { class: 'notice warn' }, `⏳ ${q.length} عملية بانتظار المزامنة (غير محفوظة في الخادم بعد). `, h('button', { class: 'btn small', onClick: flushQueue }, 'مزامنة الآن')));
    if (rj.length) nodes.unshift(h('div', { class: 'notice bad' }, h('strong', null, 'عمليات رفضها الخادم عند المزامنة:'),
      rj.map((x) => h('div', null, h('span', { class: 'mono' }, x.tracking), ' — ', x.reason)), h('button', { class: 'btn small', onClick: () => { clearRejected(); load(); } }, 'تم الاطلاع')));
    const np = await notificationPrompt(); if (np) nodes.unshift(np);
    clear(holder).append(...nodes.filter(Boolean));
  }
  const offHid = hidOpen(); // before the first load, so a scan made while the screen is loading still counts
  await load();
  const off = onQueueChange(load);
  return { refresh: load, dispose: () => { off(); offHid(); } };
}

export async function scanView(root) {
  root.append(h('div', { class: 'center' }, h('button', { class: 'btn big primary scan-cta', onClick: scanFlow }, '📷 سكان الطرد'), h('div', { class: 'spacer' }), searchBox()));
  const offHid = hidOpen();
  scanFlow().then(() => { if (location.hash === '#/scan') location.hash = '#/'; });
  return { dispose: offHid };
}

export async function parcelView(root, tn) {
  const holder = h('div'); root.append(holder);
  async function load() {
    clear(holder);
    let p;
    try { p = await lookup(tn); }
    catch (e) {
      holder.append(h('div', { class: 'notice bad' }, e.code === 'UNKNOWN_TRACKING' ? 'UNKNOWN TRACKING NUMBER — رقم تتبع غير معروف' : e.message), h('a', { class: 'btn', href: '#/' }, 'رجوع'));
      return;
    }
    const pending = queued().find((q) => q.tracking.toUpperCase() === tn.toUpperCase());
    const act = async (action, label, cls) => {
      const note = await askNote(label); if (note === undefined) return;
      const body = { action, note, opKey: newOpKey() };
      try {
        const r = await post(`/api/my/parcels/${encodeURIComponent(tn)}/action`, body);
        toast('تم الحفظ ✓', 'ok'); p = r; load();
      } catch (e) {
        if (e instanceof NetError) { enqueue({ ...body, tracking: tn }); toast('لا يوجد اتصال: العملية محفوظة على الجهاز فقط وبانتظار المزامنة', 'warn', 5000); load(); }
        else { toast(e.message, 'err', 4500); load(); }
      }
    };
    const acts = p.allowedActions || [];
    holder.append(
      h('div', { class: 'card' },
        h('div', { class: 'mono big-tn' }, p.tracking), h('div', { class: 'row gap' }, statusBadge(p.status), p.offline ? h('span', { class: 'badge' }, 'نسخة محفوظة') : null),
        h('div', { class: 'muted' }, 'تاريخ الإسناد: ', fmt(p.assignedAt)), h('div', { class: 'row gap wrap' }, barcodeButton(p.tracking, 'btn small'))),
      pending ? h('div', { class: 'notice warn' }, `⏳ عملية "${actionLabel(pending.action)}" بانتظار المزامنة وغير محفوظة في الخادم بعد.`) : null,
      !pending && acts.length ? h('div', { class: 'actions' },
        acts.includes('DELIVERED') ? h('button', { class: 'btn big good', onClick: () => act('DELIVERED', 'تم التوصيل — ملاحظة اختيارية') }, '✅ تم التوصيل', h('small', null, 'DELIVERED')) : null,
        acts.includes('CANCELLED') ? h('button', { class: 'btn big warn', onClick: () => act('CANCELLED', 'تم الإلغاء — ملاحظة اختيارية') }, '🚫 تم الإلغاء', h('small', null, 'CANCELLED')) : null,
        acts.includes('RETURNED') ? h('button', { class: 'btn big bad', onClick: () => act('RETURNED', 'مرتجع / استرجاع — ملاحظة اختيارية') }, '↩️ مرتجع / استرجاع', h('small', null, 'RETURNED')) : null)
        : (!pending ? h('div', { class: 'notice' }, p.status === 'DELIVERED' ? 'تم توصيل هذا الطرد مسبقاً. لا يمكن تعديله.' : explain(p.status)) : null),
      p.status === 'CANCELLED' || p.status === 'RETURN_PENDING' ? h('div', { class: 'notice' }, 'الطرد ما زال في عهدتك حتى يستلمه المدير فعلياً في المستودع.') : null,
      h('h3', null, 'السجل'), timeline(p.events), h('a', { class: 'btn', href: '#/' }, 'رجوع'));
  }
  await load();
  return { refresh: load, dispose: hidOpen() };
}
const actionLabel = (a) => ({ DELIVERED: 'تم التوصيل', CANCELLED: 'تم الإلغاء', RETURNED: 'مرتجع' }[a] || a);
const explain = (s) => ({ RETURNED_TO_WAREHOUSE: 'تم استلام هذا الطرد في المستودع.', RETURN_PENDING: 'تم الإعلان عن إرجاعه، بانتظار استلام المدير.', UNACCOUNTED: 'طرد غير محسوم. راجع المدير.', IN_WAREHOUSE: 'الطرد في المستودع.' }[s] || '');

export function timeline(events) {
  if (!events?.length) return h('p', { class: 'muted' }, 'لا توجد عمليات');
  return h('ol', { class: 'timeline' }, [...events].reverse().map((e) => h('li', null,
    h('div', null, h('strong', null, EVENT_AR[e.type] || e.type), ' ', e.to ? statusBadge(e.to) : null),
    h('div', { class: 'muted' }, fmt(e.at, true), ' · ', e.by),
    e.note ? h('div', { class: 'note', dir: 'auto' }, '📝 ', e.note) : null)));
}

const KIND_AR = { assigned: 'إجمالي الطرود المسندة', delivered: 'تم التوصيل', cancelled: 'تم الإلغاء', returnPending: 'مرتجع بانتظار المستودع', outstanding: 'المتبقية في عهدتي', returned: 'مرتجع مستلم', notUpdated: 'لم يُحدَّث' };
/** The parcels behind one number of the distributor's home screen. */
export async function mineView(root, kind) {
  const r = await get(`/api/my/summary/${encodeURIComponent(kind)}`);
  root.append(h('div', { class: 'row between' }, h('h2', null, KIND_AR[kind] || kind), h('span', { class: 'badge' }, r.total)),
    pagedList({ items: r.parcels, actions: [], emptyText: 'لا توجد طرود', text: (p) => `${p.tracking} ${p.note || ''}`,
      row: (p) => [h('a', { class: 'col', href: `#/p/${encodeURIComponent(p.tracking)}` }, h('div', { class: 'row between' }, h('span', { class: 'mono' }, p.tracking), statusBadge(p.status)),
        p.at ? h('div', { class: 'muted small' }, fmt(p.at)) : null, p.note ? h('div', { class: 'note', dir: 'auto' }, p.note) : null)] }).el);
}

export async function historyView(root) {
  const { events } = await get('/api/my/history?limit=500');
  root.append(h('h2', null, 'سجل العمليات'), pagedList({ items: events, key: (e) => `${e.tracking}|${e.at}|${e.type}`, actions: [], emptyText: 'لا توجد عمليات بعد', text: (e) => `${e.tracking} ${EVENT_AR[e.type] || e.type} ${e.note || ''}`,
    row: (e) => [h('a', { class: 'col', href: `#/p/${encodeURIComponent(e.tracking)}` }, h('div', { class: 'row between' }, h('span', { class: 'mono' }, e.tracking), h('strong', null, EVENT_AR[e.type] || e.type)),
      h('div', { class: 'muted' }, fmt(e.at, true), ' · ', e.by), e.note ? h('div', { class: 'note', dir: 'auto' }, e.note) : null)] }).el);
}
export { modal };
