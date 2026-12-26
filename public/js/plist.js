import { h, clear, toast, modal, confirmAction, statusBadge, debounce, state } from './util.js';
import { icon } from './icons.js';
import { post, NetError } from './api.js';

// Long lists of parcels: pages (25 / 50 / 100 / 200 per page), a search box inside the list, and a selection that keeps
// working across pages with bulk actions on everything selected (instead of one parcel at a time).

const SIZES = [25, 50, 100, 200];
const pageSizePref = () => { const n = +localStorage.getItem('cp_page_size'); return SIZES.includes(n) ? n : 50; };

// ---------- bulk actions ----------
const WH = ['IN_WAREHOUSE', 'RETURNED_TO_WAREHOUSE'];
/** ok(status): can this action be applied to a parcel in that status (same rules as the server, used to skip early). */
export const ACTIONS = {
  unassign: { label: 'تراجع عن الإسناد', ico: 'undo-2', ok: (s) => s === 'ASSIGNED', text: 'سيعود كل طرد إلى المستودع ويُلغى إسناده.' },
  receive: { label: 'استلام بالمستودع', ico: 'package-check', ok: (s) => ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING', 'UNACCOUNTED'].includes(s), text: 'يُسجَّل كل طرد مستلماً في المستودع.', cls: 'good' },
  unaccounted: { label: 'تحديد كغير محسوم', ico: 'triangle-alert', ok: (s) => ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING', ...WH].includes(s), text: 'يُحدَّد كل طرد كغير محسوم.', note: 'ملاحظة اختيارية' },
  foundWithDist: { label: 'وُجد مع الموزع', ico: 'check', ok: (s) => s === 'UNACCOUNTED', api: 'resolve', opts: { to: 'ASSIGNED' }, text: 'يعود كل طرد إلى عهدة موزعه.', note: 'ملاحظة اختيارية' },
  foundInWarehouse: { label: 'وُجد في المستودع', ico: 'warehouse', ok: (s) => s === 'UNACCOUNTED', api: 'resolve', opts: { to: 'WAREHOUSE' }, text: 'يعود كل طرد إلى المستودع.', note: 'ملاحظة اختيارية' },
  voidLast: { label: 'حذف آخر عملية', ico: 'trash-2', ok: () => true, api: 'void', danger: true, text: 'تُحذف آخر عملية على كل طرد وتعود حالته إلى ما قبلها. تبقى العملية ظاهرة مشطوبة في السجل ويمكن استرجاعها.' },
  labels: { label: 'ملصقات', ico: 'tag', local: true, ok: () => true },
};
const errMsg = (e) => (e instanceof NetError ? 'لا يوجد اتصال بالخادم' : e.message);

function progressBox(total) {
  const bar = h('div', { class: 'prog-fill' }); const txt = h('div', { class: 'muted' }, `0 / ${total}`);
  const ov = h('div', { class: 'overlay', role: 'status' }, h('div', { class: 'sheet' }, h('h3', null, 'جارٍ التنفيذ…'), h('div', { class: 'prog' }, bar), txt, h('p', { class: 'muted small' }, 'لا تغلق الصفحة حتى ينتهي.')));
  document.body.append(ov);
  return { set: (n) => { bar.style.width = `${total ? (n / total) * 100 : 100}%`; txt.textContent = `${n} / ${total}`; }, close: () => ov.remove() };
}
/** Run one bulk action on tracking numbers, 100 per request. Returns the per-parcel results. */
export async function runBulk(key, keys, extra = {}) {
  const a = ACTIONS[key]; const results = []; const pb = progressBox(keys.length);
  try {
    for (let i = 0; i < keys.length; i += 100) {
      const part = keys.slice(i, i + 100);
      try { results.push(...(await post('/api/admin/bulk', { action: a.api || key, trackingNumbers: part, ...(a.opts || {}), ...extra })).results); }
      catch (e) { for (const t of part) results.push({ tracking: t, ok: false, message: errMsg(e) }); if (e instanceof NetError) { for (const t of keys.slice(i + 100)) results.push({ tracking: t, ok: false, message: 'لم يُنفَّذ: انقطع الاتصال' }); break; } }
      pb.set(Math.min(keys.length, i + 100));
    }
  } finally { pb.close(); }
  return results;
}
async function showResult(label, results) {
  const ok = results.filter((r) => r.ok).length; const bad = results.filter((r) => !r.ok);
  if (!bad.length) { toast(`تم: ${label} — ${ok} طرد`, 'ok', 4000); return; }
  const groups = new Map(); for (const r of bad) { const k = r.message || 'فشل'; (groups.get(k) || groups.set(k, []).get(k)).push(r.tracking); }
  await modal(`${label}: نجح ${ok} وفشل ${bad.length}`, h('div', null, h('p', { class: 'muted' }, 'الطرود التي فشلت لم تتغير. الأسباب:'),
    ...[...groups].map(([m, list]) => h('div', { class: 'card' }, h('strong', null, `${m} (${list.length})`), h('div', { class: 'mono small', dir: 'ltr' }, list.slice(0, 12).join('، ') + (list.length > 12 ? ' …' : ''))))),
  [{ label: 'تمام', value: 'ok', cls: 'primary' }]);
}

// ---------- pager only (tables / custom lists) ----------
/** Splits `items` into pages and calls render(pageItems) to draw each page. Returns { el, setItems, page }. */
export function pager(items, render, { pageSize = pageSizePref(), onPage, startPage = 0 } = {}) {
  let list = items; let size = pageSize; let page = startPage;
  const body = h('div'); const bar = h('div', { class: 'pager noprint' });
  const pages = () => Math.max(1, Math.ceil(list.length / size));
  function draw() {
    page = Math.min(page, pages() - 1);
    clear(body).append(render(list.slice(page * size, page * size + size), page * size));
    clear(bar);
    if (list.length <= SIZES[0] && size >= list.length) { bar.hidden = true; onPage?.(); return; }
    bar.hidden = false;
    const n = pages(); const go = (p) => { page = Math.max(0, Math.min(n - 1, p)); draw(); bar.scrollIntoView?.({ block: 'nearest' }); };
    const nums = []; const add = (p) => nums.push(h('button', { type: 'button', class: `pg ${p === page ? 'on' : ''}`, onClick: () => go(p), 'aria-label': `صفحة ${p + 1}`, 'aria-current': p === page ? 'page' : null }, String(p + 1)));
    const win = new Set([0, n - 1, page - 1, page, page + 1]); let prev = -1;
    for (const p of [...win].filter((x) => x >= 0 && x < n).sort((a, b) => a - b)) { if (prev >= 0 && p - prev > 1) nums.push(h('span', { class: 'pg-gap' }, '…')); add(p); prev = p; }
    const sizeSel = h('select', { class: 'input pg-size', 'aria-label': 'عدد الطرود في الصفحة', onChange: (e) => { size = +e.target.value; localStorage.setItem('cp_page_size', size); page = 0; draw(); } }, SIZES.map((s) => h('option', { value: s, selected: s === size }, `${s} / صفحة`)));
    bar.append(h('div', { class: 'row gap wrap pg-row' },
      h('button', { type: 'button', class: 'btn small', disabled: page === 0, onClick: () => go(page - 1) }, icon('arrow-right'), 'السابق'), h('div', { class: 'pg-nums' }, nums),
      h('button', { type: 'button', class: 'btn small', disabled: page >= n - 1, onClick: () => go(page + 1) }, 'التالي', icon('arrow-left'))),
    h('div', { class: 'row between pg-info muted small' }, h('span', null, `${page * size + 1}–${Math.min(list.length, page * size + size)} من ${list.length}`), sizeSel));
    onPage?.();
  }
  draw();
  return { el: h('div', null, body, bar), setItems(x) { list = x; draw(); }, get page() { return page; }, current: () => list.slice(page * size, page * size + size) };
}

// A screen that reloads itself (a live update arrives) must not throw the user back to page 1 or lose the ticks: the page, the
// search text and the selection of a list with a `persistKey` are kept until the user leaves the screen (resetPersist).
const KEPT = new Map();
export const resetPersist = () => KEPT.clear();

// ---------- the list with search, pages and selection ----------
/**
 * opts: { items, key(item)=tracking, status(item), row(item) -> Node|Node[], text(item) -> search text,
 *         actions: ['unassign', ...] | [], selectable(item)=true, onDone(results), emptyText, extraBar }
 */
export function pagedList(opts) {
  const key = opts.key || ((i) => i.tracking); const status = opts.status || ((i) => i.status);
  const text = opts.text || ((i) => `${i.tracking} ${i.distributor || ''}`);
  const actions = (opts.actions || []).map((k) => [k, ACTIONS[k] && { ...ACTIONS[k], ...(opts.override?.[k] || {}) }]).filter(([, a]) => a); // override: { key: { label, text } } for this list
  const selectable = opts.selectable || (() => true);
  const kept = opts.persistKey ? KEPT.get(opts.persistKey) : null;
  let all = opts.items; let q = kept?.q || ''; let view = q ? all.filter((i) => (opts.text || ((x) => `${x.tracking} ${x.distributor || ''}`))(i).toLowerCase().includes(q)) : all;
  const sel = new Set(kept ? kept.sel.filter((k) => all.some((i) => (opts.key || ((x) => x.tracking))(i) === k)) : []); const byKey = new Map(all.map((i) => [key(i), i]));
  const count = h('span', { class: 'plist-count muted' });
  const search = h('input', { class: 'input plist-search', type: 'search', dir: 'auto', value: kept?.q || '', placeholder: 'بحث داخل القائمة…', 'aria-label': 'بحث داخل القائمة', onInput: debounce((e) => { q = e.target.value.trim().toLowerCase(); filter(); }, 200) });
  const selBar = h('div', { class: 'sel-bar', hidden: '' }); let root = null;
  const checks = new Map();
  let P;
  const rowOf = (item) => {
    const k = key(item); const can = actions.length && selectable(item);
    const cb = can ? h('input', { type: 'checkbox', checked: sel.has(k), 'aria-label': `تحديد ${k}`, onChange: (e) => { if (e.target.checked) sel.add(k); else sel.delete(k); paintSel(); } }) : null;
    if (cb) checks.set(k, cb);
    const content = opts.row(item); const nodes = Array.isArray(content) ? content : [content];
    return h(can ? 'label' : 'div', { class: `list-item sel-row ${cb || !actions.length ? '' : 'nosel'} ${sel.has(k) ? 'sel' : ''}` }, cb, ...nodes);
  };
  const renderPage = (rows) => (rows.length ? h('div', { class: 'list' }, rows.map(rowOf)) : h('p', { class: 'muted center' }, q ? 'لا توجد نتائج مطابقة' : (opts.emptyText || 'لا توجد طرود')));
  const remember = () => { if (opts.persistKey) KEPT.set(opts.persistKey, { page: P ? P.page : (kept?.page || 0), q, sel: [...sel] }); };
  P = pager(view, (rows) => { checks.clear(); return renderPage(rows); }, { onPage: () => { paintSel(); remember(); }, startPage: kept?.page || 0 });
  function filter() { view = q ? all.filter((i) => text(i).toLowerCase().includes(q)) : all; P.setItems(view); paintCount(); }
  const paintCount = () => { count.textContent = q ? `${view.length} من ${all.length}` : `${all.length} طرد`; };
  const selectables = (list) => list.filter(selectable).map(key);
  function paintSel() {
    remember();
    for (const [k, cb] of checks) { cb.checked = sel.has(k); cb.closest('.sel-row')?.classList.toggle('sel', cb.checked); }
    clear(selBar); selBar.hidden = !sel.size; root?.classList.toggle('has-sel', !!sel.size); if (!sel.size) return;
    const items = [...sel].map((k) => byKey.get(k)).filter(Boolean);
    selBar.append(h('div', { class: 'sel-info' }, h('strong', null, `${sel.size} محدد`), h('button', { type: 'button', class: 'btn small', onClick: () => { sel.clear(); paintSel(); } }, 'إلغاء التحديد')),
      h('div', { class: 'row gap wrap sel-actions' }, actions.map(([k, a]) => {
        const n = a.local ? items.length : items.filter((i) => a.ok(status(i))).length;
        return h('button', { type: 'button', class: `btn small ${a.danger ? 'bad' : a.cls || ''}`, disabled: !n, onClick: () => runAction(k, items) }, icon(a.ico), `${a.label} (${n})`);
      })));
  }
  async function runAction(k, items) {
    const a = actions.find(([x]) => x === k)[1];
    if (a.local) { sessionStorage.setItem('cp_label_queue', JSON.stringify(items.map(key))); location.hash = '#/labels'; return; }
    const ok = items.filter((i) => a.ok(status(i))); const skipped = items.length - ok.length;
    if (!ok.length) return toast('هذا الإجراء لا ينطبق على الطرود المحددة', 'warn');
    let note = null; const noteIn = a.note ? h('input', { class: 'input', dir: 'auto', maxlength: '300', placeholder: a.note }) : null;
    const c = await confirmAction(`${a.label}: ${ok.length} طرد`, `${a.text || ''}${skipped ? ` (${skipped} من المحدد لا ينطبق عليه وسيُتجاهل)` : ''}`, { okLabel: `${a.label} (${ok.length})`, danger: !!a.danger || k === 'unassign', extra: noteIn });
    if (!c) return; if (noteIn) note = noteIn.value.trim() || null;
    const results = await runBulk(k, ok.map(key), { ...(note ? { note } : {}), ...(opts.expectType && a.api === 'void' ? { expectType: opts.expectType } : {}) });
    const done = new Set(results.filter((r) => r.ok).map((r) => String(r.tracking).toUpperCase())); for (const s of [...sel]) if (done.has(s.toUpperCase())) sel.delete(s);
    await showResult(a.label, results);
    await opts.onDone?.(results, k);
  }
  const selectAllRow = actions.length ? h('div', { class: 'row gap wrap sel-tools noprint' },
    h('button', { type: 'button', class: 'btn small', onClick: () => { const pageKeys = selectables(P.current()); const allOn = pageKeys.every((k) => sel.has(k)); for (const k of pageKeys) { if (allOn) sel.delete(k); else sel.add(k); } paintSel(); } }, icon('list-checks'), 'تحديد الصفحة'),
    h('button', { type: 'button', class: 'btn small', onClick: () => { const ks = selectables(view); const allOn = ks.every((k) => sel.has(k)); for (const k of ks) { if (allOn) sel.delete(k); else sel.add(k); } paintSel(); } }, icon('check'), 'تحديد الكل'),
  ) : null;
  paintCount();
  root = h('div', { class: 'plist' }, h('div', { class: 'row gap plist-head' }, search, count), selectAllRow, P.el, selBar, opts.extra || null);
  const el = root;
  return {
    el,
    setItems(items) { all = items; byKey.clear(); for (const i of all) byKey.set(key(i), i); for (const k of [...sel]) if (!byKey.has(k)) sel.delete(k); filter(); },
    get selected() { return [...sel]; },
  };
}
export const statusCell = (p) => statusBadge(p.status);
