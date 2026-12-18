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
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}
export const $ = (sel, root = document) => root.querySelector(sel);
export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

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

// ---- dialogs ----
export function modal(title, body, actions = []) {
  return new Promise((resolve) => {
    const close = (v) => { ov.remove(); resolve(v); };
    const ov = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', onClick: (e) => { if (e.target === ov) close(null); } },
      h('div', { class: 'sheet' }, h('h3', null, title), h('div', { class: 'sheet-body' }, body),
        h('div', { class: 'row gap' }, actions.map((a) => h('button', { class: `btn ${a.cls || ''}`, onClick: () => close(a.value) }, a.label)))));
    document.body.append(ov);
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
