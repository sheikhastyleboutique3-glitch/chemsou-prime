import { h, clear, toast, beep, statusBadge, askNote, confirmBox, STATUS, trapBack } from './util.js';
import { scanGuard } from './scanq.js';
import { get, post, NetError, SlowError, SCAN_TIMEOUT, ApiError, enqueue, newOpKey, queued, cachedParcels } from './api.js';
import { openScanner } from './scanner.js';
import { toLatinTracking } from './hid.js';

// Distributor multi-select: pick several parcels (select all / scan one after another / type them), then apply one action
// to all of them. Each parcel is still sent as its own request, so the server validates ownership and status one by one.

const KEY = 'cp_bulk';
export const ACTS = {
  DELIVERED: { label: '✅ تم التوصيل', past: 'تم التوصيل', cls: 'good', from: ['ASSIGNED'] },
  CANCELLED: { label: '🚫 تم الإلغاء', past: 'تم الإلغاء', cls: 'warn', from: ['ASSIGNED'] },
  RETURNED: { label: '↩️ مرتجع / استرجاع', past: 'مرتجع', cls: 'bad', from: ['ASSIGNED', 'CANCELLED'] },
};
const selectable = (st) => st === 'ASSIGNED' || st === 'CANCELLED';

export const bulk = { on: false, sel: new Map(), filter: '' }; // tracking -> status
try { const s = JSON.parse(sessionStorage.getItem(KEY) || 'null'); if (s) { bulk.on = !!s.on; bulk.sel = new Map(s.sel); } } catch { /* ignore */ }
const listeners = new Set();
export const onBulkChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
function changed() { sessionStorage.setItem(KEY, JSON.stringify({ on: bulk.on, sel: [...bulk.sel] })); listeners.forEach((f) => f()); }
export function setBulkMode(on) { bulk.on = on; if (!on) bulk.sel.clear(); changed(); }

/** Add one tracking number to the selection after checking it on the server (or the offline cache). */
export const addToSelection = scanGuard((raw) => addToSelectionNow(raw));
async function addToSelectionNow(raw) {
  let tn = toLatinTracking(raw).trim();
  if (!tn) return { kind: 'err', message: 'رقم فارغ' };
  if ([...bulk.sel.keys()].some((k) => k.toUpperCase() === tn.toUpperCase())) return { kind: 'dup', message: 'محدد مسبقاً' };
  if (queued().some((q) => q.tracking.toUpperCase() === tn.toUpperCase())) return { kind: 'err', message: 'عليه عملية بانتظار المزامنة' };
  let status;
  try { const r = await get(`/api/my/parcels/${encodeURIComponent(tn)}`, { timeout: SCAN_TIMEOUT() }); status = r.status; tn = r.tracking || tn; } // keep the spelling stored on the server
  catch (e) {
    if (e instanceof NetError || e instanceof SlowError) { status = cachedParcels().find((p) => p.tracking.toUpperCase() === tn.toUpperCase())?.status; if (!status) return { kind: 'err', message: 'لا يوجد اتصال ولا يمكن التحقق من هذا الطرد' }; }
    else if (e instanceof ApiError && e.code === 'NOT_YOURS') return { kind: 'err', message: 'هذا الطرد غير مسند إليك' };
    else if (e instanceof ApiError && e.code === 'UNKNOWN_TRACKING') return { kind: 'err', message: 'رقم تتبع غير معروف' };
    else return { kind: 'err', message: e.message };
  }
  if (!selectable(status)) return { kind: 'err', message: `لا يمكن اختياره: ${STATUS[status]?.[0] || status}` };
  bulk.sel.set(tn, status); changed();
  return { kind: 'ok', message: `تم التحديد (${bulk.sel.size})` };
}

const liveCount = () => { const el = h('div', { class: 'counters' }); const paint = () => clear(el).append(h('strong', null, `المحدد: ${bulk.sel.size} طرد`)); paint(); const off = onBulkChange(paint); el.dispose = off; return el; };

export async function scanToSelect() {
  const c = liveCount();
  await openScanner({ title: 'مسح لتحديد عدة طرود', continuous: true, extra: c, onCode: addToSelection });
  c.dispose();
}

/** The "my parcels" section with multi-select controls. */
const FILTERS = [['', 'الكل'], ['ASSIGNED', 'لم يُحدَّث'], ['CANCELLED', 'ملغى'], ['RETURN_PENDING', 'مرتجع بانتظار المستودع'], ['UNACCOUNTED', 'غير محسوم']];
export function bulkSection(allParcels, reload) {
  const wrap = h('div');
  const paint = () => {
    const parcels = bulk.filter ? allParcels.filter((p) => p.status === bulk.filter) : allParcels;
    const filterChips = h('div', { class: 'chips' }, FILTERS.map(([v, l]) => {
      const n = v ? allParcels.filter((p) => p.status === v).length : allParcels.length;
      return h('button', { type: 'button', class: `chip ${bulk.filter === v ? 'on' : ''}`, onClick: () => { bulk.filter = v; changed(); } }, `${l} (${n})`);
    }));
    const pickable = parcels.filter((p) => selectable(p.status) && !queued().some((q) => q.tracking === p.tracking));
    const manual = h('input', { class: 'input mono', placeholder: 'أدخل رقم التتبع يدوياً', dir: 'ltr', autocomplete: 'off' });
    const tools = bulk.on ? h('div', { class: 'bulk-tools' },
      h('div', { class: 'row gap wrap' },
        h('button', { class: 'btn', onClick: () => { for (const p of pickable) bulk.sel.set(p.tracking, p.status); changed(); toast(`تم اختيار ${pickable.length} طرد`, 'ok'); } }, `☑ اختيار الكل (${pickable.length})`),
        h('button', { class: 'btn', onClick: () => { bulk.sel.clear(); changed(); } }, 'إلغاء التحديد'),
        h('button', { class: 'btn primary', onClick: scanToSelect }, '📷 مسح لتحديد عدة طرود'),
        h('button', { class: 'btn', onClick: () => setBulkMode(false) }, 'إنهاء التحديد المتعدد')),
      h('form', { class: 'row gap', onSubmit: async (e) => { e.preventDefault(); const v = manual.value; if (!v.trim()) return; const r = await addToSelection(v); beep(r.kind); toast(`${toLatinTracking(v).trim()}: ${r.message}`, r.kind === 'ok' ? 'ok' : 'warn'); manual.value = ''; manual.focus(); } },
        manual, h('button', { class: 'btn primary' }, 'إضافة')),
      h('p', { class: 'muted small' }, 'يمكنك أيضاً المسح بقارئ البلوتوث مباشرة لإضافة الطرد إلى التحديد.'))
      : h('button', { class: 'btn', onClick: () => setBulkMode(true) }, '☑ تحديد عدة طرود');
    const list = !parcels.length ? h('p', { class: 'muted center' }, 'لا توجد طرود متبقية 🎉')
      : h('div', { class: 'list' }, parcels.map((p) => {
        const pending = queued().some((q) => q.tracking === p.tracking);
        const badge = pending ? h('span', { class: 'badge st-retpend' }, 'بانتظار المزامنة') : statusBadge(p.status);
        if (!bulk.on) return h('a', { class: 'list-item', href: `#/p/${encodeURIComponent(p.tracking)}` }, h('span', { class: 'mono' }, p.tracking), badge);
        const ok = selectable(p.status) && !pending;
        const cb = h('input', { type: 'checkbox', checked: bulk.sel.has(p.tracking), disabled: !ok, onChange: (e) => { if (e.target.checked) bulk.sel.set(p.tracking, p.status); else bulk.sel.delete(p.tracking); changed(); } });
        return h('label', { class: `list-item ${bulk.sel.has(p.tracking) ? 'sel' : ''} ${ok ? '' : 'disabled'}` }, cb, h('span', { class: 'mono grow' }, p.tracking), badge);
      }));
    const n = bulk.sel.size;
    const bar = bulk.on && n ? h('div', { class: 'bulk-bar' }, h('strong', null, `تم اختيار ${n} طرد`),
      h('button', { class: 'btn primary', onClick: () => { if (n === 1) location.hash = `#/p/${encodeURIComponent([...bulk.sel.keys()][0])}`; else openBulkWindow(reload); } }, n === 1 ? 'فتح الطرد' : 'تنفيذ إجراء')) : null;
    clear(wrap).append(h('div', { class: 'row between' }, h('h3', null, 'الطرود في عهدتي'), tools.tagName === 'BUTTON' ? tools : null), tools.tagName === 'BUTTON' ? null : tools, filterChips, list, bar);
  };
  paint();
  const off = onBulkChange(paint);
  new MutationObserver((_, mo) => { if (!wrap.isConnected) { off(); mo.disconnect(); } }).observe(document.body, { childList: true, subtree: true });
  return wrap;
}

/** Window shown when more than one parcel is selected: count, review list, and the three actions. */
export function openBulkWindow(reload) {
  const ov = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true' });
  let release = () => {};
  const close = () => { release(); ov.remove(); offChange(); };
  const body = h('div', { class: 'sheet' });
  ov.append(body); ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
  const paint = () => {
    const items = [...bulk.sel];
    clear(body).append(
      h('h3', null, 'تنفيذ إجراء على عدة طرود'),
      h('div', { class: 'bulk-count' }, h('div', { class: 'num' }, items.length), h('div', { class: 'lbl' }, 'عدد الطرود المحددة')),
      h('div', { class: 'list bulk-review' }, items.map(([tn, st]) => h('label', { class: 'list-item' },
        h('input', { type: 'checkbox', checked: true, onChange: () => { bulk.sel.delete(tn); changed(); } }), h('span', { class: 'mono grow' }, tn), statusBadge(st)))),
      h('div', { class: 'actions' }, Object.entries(ACTS).map(([key, a]) => {
        const eligible = items.filter(([, st]) => a.from.includes(st)).map(([tn]) => tn);
        return h('button', { class: `btn big ${a.cls}`, disabled: !eligible.length, onClick: () => runBulk(key, eligible, close, reload) }, `${a.label} (${eligible.length})`);
      })),
      h('button', { class: 'btn', onClick: close }, 'رجوع'));
    if (!items.length) close();
  };
  const offChange = onBulkChange(paint);
  paint(); document.body.append(ov);
  release = trapBack(() => { release = () => {}; ov.remove(); offChange(); });
}

async function runBulk(action, list, closeWindow, reload) {
  const a = ACTS[action];
  const note = await askNote(`${a.past} — ${list.length} طرد — ملاحظة اختيارية للجميع`); if (note === undefined) return;
  if (!(await confirmBox('تأكيد', `سيتم تسجيل ${list.length} طرد كـ «${a.past}».`))) return;
  closeWindow();
  const res = { ok: [], queued: [], failed: [] };
  let offline = false;
  const progress = h('div', { class: 'toast' }); document.body.append(progress);
  for (const [i, tn] of list.entries()) {
    progress.textContent = `جارٍ الحفظ ${i + 1} من ${list.length}…`;
    const body = { action, note, opKey: newOpKey() };
    if (offline) { enqueue({ ...body, tracking: tn }); res.queued.push(tn); continue; }
    try { await post(`/api/my/parcels/${encodeURIComponent(tn)}/action`, body); res.ok.push(tn); }
    catch (e) {
      if (e instanceof NetError) { offline = true; enqueue({ ...body, tracking: tn }); res.queued.push(tn); }
      else res.failed.push([tn, e.message]);
    }
  }
  progress.remove();
  for (const tn of [...res.ok, ...res.queued]) bulk.sel.delete(tn);
  if (!bulk.sel.size) bulk.on = false;
  changed();
  beep(res.failed.length ? 'err' : 'ok');
  const ov = h('div', { class: 'overlay' }, h('div', { class: 'sheet' },
    h('h3', null, 'النتيجة'),
    h('p', null, h('strong', null, `تم حفظ ${res.ok.length} طرد كـ «${a.past}»`)),
    res.queued.length ? h('div', { class: 'notice warn' }, `⏳ ${res.queued.length} طرد محفوظ على الجهاز فقط وبانتظار المزامنة (لا يوجد اتصال).`) : null,
    res.failed.length ? h('div', { class: 'notice bad' }, h('strong', null, `${res.failed.length} طرد لم يُحفظ:`), res.failed.map(([tn, m]) => h('div', null, h('span', { class: 'mono' }, tn), ' — ', m))) : null,
    h('button', { class: 'btn primary', onClick: () => ov.remove() }, 'حسناً')));
  document.body.append(ov);
  reload?.();
}
