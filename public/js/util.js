import { icon, EMOJI_ICON } from './icons.js';

// Small DOM helpers. All dynamic text goes through textContent (no innerHTML => no XSS from tracking numbers or notes).
export const state = { user: null, timezone: 'Africa/Algiers', online: navigator.onLine, theme: localStorage.getItem('cp_theme') || 'auto' };

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    if (k instanceof Node) el.append(k); else appendText(el, String(k));
  }
  return el;
}
// Text with emoji markers: each known emoji becomes the matching line icon (one consistent, professional icon set).
const EMOJI_RE = new RegExp(`(${Object.keys(EMOJI_ICON).map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\ufe0f?\\s?`, 'gu');
function appendText(el, text) {
  let last = 0;
  for (const m of text.matchAll(EMOJI_RE)) {
    if (m.index > last) el.append(document.createTextNode(text.slice(last, m.index)));
    el.append(icon(EMOJI_ICON[m[1]]));
    last = m.index + m[0].length;
  }
  if (last < text.length) el.append(document.createTextNode(text.slice(last)));
}
/** Plain text without emoji markers (system notifications, document titles). */
export const stripEmoji = (s) => String(s ?? '').replace(EMOJI_RE, '').replace(/\s{2,}/g, ' ').trim();
export const $ = (sel, root = document) => root.querySelector(sel);
// Empties an element. The returned element's append() skips null / false (native append would print "null").
export const clear = (el) => {
  while (el.firstChild) el.removeChild(el.firstChild);
  if (!el.__safeAppend) { const nat = el.append.bind(el); el.append = (...kids) => nat(...kids.flat(Infinity).filter((k) => k != null && k !== false)); el.__safeAppend = true; }
  return el;
};

export const STATUS = {
  IN_WAREHOUSE: ['موجود في المستودع', 'st-wh'], ASSIGNED: ['مسند (قيد التوصيل)', 'st-assigned'], DELIVERED: ['تم التوصيل', 'st-delivered'],
  CANCELLED: ['تم الإلغاء', 'st-cancelled'], RETURN_PENDING: ['مرتجع بانتظار الاستلام', 'st-retpend'],
  RETURNED_TO_WAREHOUSE: ['مرتجع مستلم بالمستودع', 'st-returned'], UNACCOUNTED: ['غير محسوم', 'st-unacc'],
};
export const statusBadge = (s) => h('span', { class: `badge ${STATUS[s]?.[1] || ''}` }, STATUS[s]?.[0] || s);

export const EVENT_AR = {
  REGISTERED: 'تسجيل في المستودع', ASSIGNED: 'إسناد إلى موزع', UNASSIGNED: 'تراجع عن الإسناد', DELIVERED: 'تم التوصيل', CANCELLED: 'تم الإلغاء',
  RETURN_DECLARED: 'إعلان مرتجع', RECEIVED_AT_WAREHOUSE: 'استلام فعلي بالمستودع', MARKED_UNACCOUNTED: 'تحديد كغير محسوم', UNACCOUNTED_RESOLVED: 'معالجة طرد غير محسوم',
};

export function fmt(iso, withSeconds = false) {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: state.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: withSeconds ? '2-digit' : undefined, hourCycle: 'h23' }).format(new Date(iso));
  } catch { return iso; }
}

// ---- toasts ----
let toastBox;
export function toast(msg, kind = 'info', ms = 3200) {
  if (!toastBox) { toastBox = h('div', { class: 'toasts', 'aria-live': 'polite' }); document.body.append(toastBox); }
  const t = h('div', { class: `toast ${kind}` }, msg);
  toastBox.append(t);
  setTimeout(() => t.remove(), ms);
}

// ---- Android / browser back key closes the top dialog or scanner instead of leaving the page ----
// One extra history entry ("guard") sits on top while dialogs are open. Closing a dialog by its own button never calls
// history.back() (fast open/close sequences would otherwise race and navigate away); the leftover guard is reused by the
// next dialog, or skipped automatically the next time the user presses back.
const backTraps = []; let guardHash = null; let guardIdle = false;
function ensureGuard() { if (guardHash === null) { history.pushState({ cpGuard: true }, ''); guardHash = location.hash; } guardIdle = false; }
window.addEventListener('popstate', () => {
  const sameHash = guardHash !== null && location.hash === guardHash;
  guardHash = null;
  if (!sameHash) { guardIdle = false; return; } // real page navigation
  const t = backTraps.pop();
  if (t) { t.close(); if (backTraps.length) ensureGuard(); return; }
  if (guardIdle) { guardIdle = false; history.back(); } // the press only removed a leftover guard: do the real back now
});
/** Call when a dialog opens; returns release() to call when it closes by itself. */
export function trapBack(close) {
  const t = { close };
  backTraps.push(t); ensureGuard();
  return () => { const i = backTraps.indexOf(t); if (i >= 0) backTraps.splice(i, 1); if (!backTraps.length && guardHash !== null) guardIdle = true; };
}

// ---- dialogs ----
export function modal(title, body, actions = [], { cls = '' } = {}) {
  return new Promise((resolve) => {
    let release = () => {};
    // the window fades / slides out for a moment before it is removed; the answer is delivered at once
    const leave = () => { ov.classList.add('closing'); setTimeout(() => ov.remove(), 180); };
    const close = (v) => { release(); leave(); resolve(v); };
    const ov = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', onClick: (e) => { if (e.target === ov) close(null); } },
      h('div', { class: `sheet ${cls}`.trim() }, h('h3', null, title), h('div', { class: 'sheet-body' }, body),
        h('div', { class: 'row gap' }, actions.map((a) => h('button', { class: `btn ${a.cls || ''}`, onClick: () => close(a.value) }, a.label)))));
    document.body.append(ov);
    release = trapBack(() => { release = () => {}; leave(); resolve(null); });
    ov.querySelector('input,textarea,button')?.focus?.();
  });
}
export async function askNote(title, placeholder = 'ملاحظة اختيارية') {
  const ta = h('textarea', { class: 'input', rows: '3', maxlength: '300', placeholder, dir: 'auto' });
  const chips = ['تعذر التسليم', 'الزبون رفض الاستلام', 'طلب تأجيل التوصيل', 'الطرد تالف', 'سبب آخر'];
  const body = h('div', null, h('div', { class: 'chips' }, chips.map((c) => h('button', { type: 'button', class: 'chip', onClick: () => { ta.value = c; } }, c))), ta);
  const r = await modal(title, body, [{ label: 'تأكيد', value: 'ok', cls: 'primary' }, { label: 'رجوع', value: null }]);
  return r === 'ok' ? ta.value.trim() : undefined; // undefined = cancelled, '' = no note
}
// Confirmation for admin actions (delete / restore / edit / hide): one window with a coloured confirm button and a
// cancel button, no password. Resolves {} (confirmed) or null (cancelled). `extra` = optional content (e.g. choices).
export async function confirmAction(title, text, { okLabel = 'تأكيد', danger = true, extra = null } = {}) {
  const v = await modal(title, h('div', { class: 'confirm-body' }, text ? h('p', null, text) : null, extra),
    [{ label: okLabel, value: 'ok', cls: `confirm-ok ${danger ? 'bad' : 'good'}` }, { label: 'إلغاء', value: null, cls: 'confirm-cancel' }], { cls: 'confirm-sheet' });
  return v === 'ok' ? {} : null;
}
export const confirmBox = async (title, text, okLabel = 'تأكيد') => (await modal(title, h('p', null, text), [{ label: okLabel, value: 'ok', cls: 'confirm-ok primary' }, { label: 'إلغاء', value: null, cls: 'confirm-cancel' }], { cls: 'confirm-sheet' })) === 'ok';

// ---- feedback: sound + vibration ----
// One AudioContext for the app. Phones suspend it (screen off, app in background, no touch yet); sounds scheduled while
// it is suspended would all play later at once. So: unlock it on the first touch / key, resume it when the app comes back,
// and DROP a sound that cannot start within 0.3 s instead of playing it late.
let audio = null;
const AC = () => window.AudioContext || window.webkitAudioContext;
function audioCtx() {
  try { if (!audio || audio.state === 'closed') audio = new (AC())(); } catch { audio = null; }
  if (audio && audio.state !== 'running') audio.resume?.().catch(() => {});
  return audio;
}
const unlock = () => { const a = audioCtx(); if (!a) return; try { const b = a.createBuffer(1, 1, 22050); const s = a.createBufferSource(); s.buffer = b; s.connect(a.destination); s.start(0); } catch { /* ignore */ } };
for (const ev of ['pointerdown', 'touchstart', 'keydown']) window.addEventListener(ev, unlock, { capture: true, passive: true });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && audio) audioCtx(); });
const TONES = { ok: [[880, 0.09]], dup: [[520, 0.07], [520, 0.07]], err: [[220, 0.16], [180, 0.18]], tick: [[1400, 0.025]] };
const VIB = { ok: 60, dup: [40, 40, 40], err: [200, 80, 200], tick: 15 };
function play(a, seq) {
  let t = a.currentTime + 0.005;
  for (const [f, d] of seq) {
    const o = a.createOscillator(); const g = a.createGain();
    o.frequency.value = f; o.type = 'square';
    g.gain.setValueAtTime(0.08, t); g.gain.setValueAtTime(0.08, t + d - 0.01); g.gain.linearRampToValueAtTime(0, t + d);
    o.connect(g); g.connect(a.destination); o.start(t); o.stop(t + d + 0.01); t += d + 0.05;
  }
}
/** kind: 'ok' | 'dup' | 'err' | 'tick' (scan received, waiting for the server). */
export const _audio = () => audio; // tests only
export function beep(kind = 'ok') {
  const seq = TONES[kind] || TONES.err; const at = Date.now();
  const log = (played) => { if (window.__cpBeeps) window.__cpBeeps.push({ kind, played }); };
  try {
    const a = audioCtx();
    if (!a) log(false);
    else if (a.state === 'running') { play(a, seq); log(true); }
    else a.resume().then(() => { if (Date.now() - at <= 300 && a.state === 'running') { play(a, seq); log(true); } else log(false); }).catch(() => log(false));
  } catch { log(false); }
  try { navigator.vibrate?.(VIB[kind] ?? VIB.err); } catch { /* ignore */ }
}

export const debounce = (fn, ms = 250) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
