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
export function modal(title, body, actions = []) {
  return new Promise((resolve) => {
    let release = () => {};
    const close = (v) => { release(); ov.remove(); resolve(v); };
    const ov = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', onClick: (e) => { if (e.target === ov) close(null); } },
      h('div', { class: 'sheet' }, h('h3', null, title), h('div', { class: 'sheet-body' }, body),
        h('div', { class: 'row gap' }, actions.map((a) => h('button', { class: `btn ${a.cls || ''}`, onClick: () => close(a.value) }, a.label)))));
    document.body.append(ov);
    release = trapBack(() => { release = () => {}; ov.remove(); resolve(null); });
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
// Confirmation for destructive admin actions: reason (optional) + admin password. Resolves {reason, password} or null.
export function confirmWithPassword(title, text, { needReason = true, okLabel = 'تأكيد', danger = true, extra = null } = {}) {
  return new Promise((resolve) => {
    const reason = needReason ? h('textarea', { class: 'input', rows: '2', maxlength: '300', dir: 'auto', placeholder: 'السبب (إلزامي)' }) : null;
    const pw = h('input', { class: 'input', type: 'password', autocomplete: 'current-password', placeholder: 'كلمة مرور المدير', dir: 'ltr' });
    const err = h('div', { class: 'notice bad', hidden: '' });
    let release = () => {};
    const close = (v) => { release(); ov.remove(); resolve(v); };
    const ok = h('button', { class: `btn ${danger ? 'bad' : 'primary'}`, type: 'submit' }, okLabel);
    const ov = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true' },
      h('form', { class: 'sheet', onSubmit: (e) => {
        e.preventDefault();
        if (reason && reason.value.trim().length < 2) { err.textContent = 'اكتب السبب'; err.hidden = false; reason.focus(); return; }
        if (!pw.value) { err.textContent = 'أدخل كلمة مرور المدير'; err.hidden = false; pw.focus(); return; }
        close({ reason: reason ? reason.value.trim() : null, password: pw.value });
      } }, h('h3', null, title), text ? h('p', null, text) : null, extra, reason, pw, err,
        h('div', { class: 'row gap' }, ok, h('button', { class: 'btn', type: 'button', onClick: () => close(null) }, 'إلغاء'))));
    document.body.append(ov); (reason || pw).focus();
    release = trapBack(() => { release = () => {}; ov.remove(); resolve(null); });
  });
}
export const confirmBox = async (title, text, okLabel = 'تأكيد') => (await modal(title, h('p', null, text), [{ label: okLabel, value: 'ok', cls: 'primary' }, { label: 'إلغاء', value: null }])) === 'ok';

// ---- feedback: sound + vibration ----
let audio;
export function beep(kind = 'ok') {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const seq = kind === 'ok' ? [[880, 0.09]] : kind === 'dup' ? [[520, 0.08], [520, 0.08]] : [[220, 0.18], [180, 0.2]];
    let t = audio.currentTime;
    for (const [f, d] of seq) {
      const o = audio.createOscillator(); const g = audio.createGain();
      o.frequency.value = f; o.type = 'square'; g.gain.value = 0.08; o.connect(g); g.connect(audio.destination); o.start(t); o.stop(t + d); t += d + 0.05;
    }
  } catch { /* audio unavailable */ }
  try { navigator.vibrate?.(kind === 'ok' ? 60 : kind === 'dup' ? [40, 40, 40] : [200, 80, 200]); } catch { /* ignore */ }
}

export function download(filename, text, mime = 'text/csv;charset=utf-8') {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: mime })), download: filename });
  document.body.append(a); a.click(); a.remove();
}
export const debounce = (fn, ms = 250) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
