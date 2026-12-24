import { h, clear, toast, modal } from './util.js';
import { icon } from './icons.js';
import { saveFile } from './files.js';
import { ApiError, NetError } from './api.js';

// Chat extras: emoji panel, voice messages (record / play), attachments (photo from camera or gallery, files).
// Files go to the server as raw bytes; the server checks the real type from the bytes and keeps them in the database.

const txt = (s) => document.createTextNode(s); // real emoji, never turned into line icons (h() does that for UI labels)

// ---------- emoji ----------
const EMOJI = {
  '😀': '😀 😃 😄 😁 😆 😅 😂 🤣 😊 🙂 😉 😍 😘 😎 🤔 😐 😴 😢 😭 😡 😱 🤗 🙏 😇 🥲 😬 🙄 🤐 🤒 🥳',
  '👍': '👍 👎 👌 ✌️ 🤝 👏 🙌 💪 👋 ✋ 👀 👉 👈 ☝️ 🤞 ✍️',
  '📦': '📦 🚚 🛵 🏍️ 🚗 📍 🗺️ 🏠 🏢 🏬 📱 📞 💰 💵 🧾 📝 ✅ ❌ ⚠️ ⏰ ⏳ 🔒 🔑 📷',
  '❤️': '❤️ 💙 💚 💛 🧡 💜 🖤 💯 🔥 ⭐ ✨ 🎉 🌙 ☀️ 🌧️ ☕ 🍞 🕌 🤲',
};
export function emojiPanel(onPick) {
  let cat = Object.keys(EMOJI)[0];
  const grid = h('div', { class: 'emoji-grid' });
  const tabs = h('div', { class: 'emoji-tabs' });
  const paint = () => {
    clear(tabs).append(...Object.keys(EMOJI).map((k) => h('button', { type: 'button', class: `emoji-tab ${k === cat ? 'on' : ''}`, 'aria-label': 'فئة', onClick: () => { cat = k; paint(); } }, txt(k))));
    clear(grid).append(...EMOJI[cat].split(' ').map((e) => h('button', { type: 'button', class: 'emoji-btn', 'aria-label': e, onClick: () => onPick(e) }, txt(e))));
  };
  paint();
  return h('div', { class: 'emoji-panel', hidden: '' }, tabs, grid);
}
/** Insert text at the cursor of a textarea. */
export function insertAtCursor(el, s) {
  // the caret is remembered while typing: tapping an emoji takes the focus away, and some phones reset the selection then
  const focused = document.activeElement === el;
  const len = el.value.length;
  let a = focused ? el.selectionStart : el._caret?.[0]; let b = focused ? el.selectionEnd : el._caret?.[1];
  if (a == null || a > len) a = len; if (b == null || b > len || b < a) b = a;
  el.value = el.value.slice(0, a) + s + el.value.slice(b);
  el._caret = [a + s.length, a + s.length];
  el.dispatchEvent(new Event('input'));
}
/** Keep track of the caret of a textarea (see insertAtCursor). */
export function trackCaret(el) {
  const keep = () => { el._caret = [el.selectionStart, el.selectionEnd]; };
  for (const ev of ['keyup', 'click', 'select', 'input', 'blur']) el.addEventListener(ev, (e) => { if (!(ev === 'input' && !e.isTrusted)) keep(); });
  el._caret = [el.value.length, el.value.length];
}

// ---------- upload ----------
export async function uploadFile(did, blob, { kind, name = '', caption = '', duration } = {}) {
  const qs = new URLSearchParams({ kind, name, caption }); if (duration != null) qs.set('duration', String(Math.round(duration)));
  let res;
  try { res = await fetch(`/api/chat/${did}/files?${qs}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', 'X-CP-Upload': '1' }, body: blob }); }
  catch { throw new NetError(); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, j.error?.code || j.code, j.error?.message || j.message || (res.status === 413 ? 'الملف كبير جداً' : 'تعذّر الإرسال'));
  return j;
}

// Photos are shrunk on the phone before sending (max 1600 px, JPEG): faster on mobile data, less space on the server.
export async function shrinkImage(file) {
  if (file.type === 'image/gif' && file.size <= 3 * 1024 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(file));
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
    const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
    return out && out.size < file.size ? out : file;
  } catch { return file; } // unknown format: let the server decide
}

/** Ask what to attach; returns { kind, file } or null. */
export async function pickAttachment() {
  const choice = await modal('إرفاق', h('div', { class: 'attach-menu' },
    h('p', { class: 'muted small' }, 'الصور حتى 3 ميغابايت (تُصغَّر تلقائياً)، والملفات حتى 8 ميغابايت: PDF، Word، Excel، نص.')),
  [{ label: '📷 الكاميرا', value: 'camera', cls: 'primary' }, { label: 'صورة من المعرض', value: 'gallery' }, { label: 'ملف', value: 'file' }, { label: 'إلغاء', value: null }], { cls: 'attach-sheet' });
  if (!choice) return null;
  const inp = h('input', { type: 'file', hidden: '' });
  if (choice === 'camera') { inp.accept = 'image/*'; inp.setAttribute('capture', 'environment'); }
  else if (choice === 'gallery') inp.accept = 'image/*';
  else inp.accept = '.pdf,.doc,.docx,.xls,.xlsx,.txt,.csv,application/pdf';
  document.body.append(inp);
  const file = await new Promise((res) => { inp.onchange = () => res(inp.files?.[0] || null); inp.addEventListener('cancel', () => res(null)); inp.click(); });
  inp.remove();
  if (!file) return null;
  return { kind: choice === 'file' && !/^image\//.test(file.type) ? 'file' : 'image', file };
}

// ---------- voice recording ----------
const recMime = () => ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm'].find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
export const canRecord = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
const MAX_REC_S = 300;
/** Start recording. Returns a handle: { stop() -> Promise<{blob, duration}>, cancel(), seconds() }. */
export async function startRecording(onTick) {
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
  catch (e) { throw new Error(e?.name === 'NotAllowedError' ? 'لم يُسمح بالميكروفون. فعّله من إعدادات التطبيق' : 'تعذّر تشغيل الميكروفون'); }
  const mime = recMime(); const rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
  const chunks = []; rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
  const t0 = Date.now(); const secs = () => Math.floor((Date.now() - t0) / 1000);
  let auto; const iv = setInterval(() => { onTick?.(secs()); if (secs() >= MAX_REC_S) auto?.(); }, 250);
  const done = new Promise((res) => { rec.onstop = () => res(); });
  const cleanup = () => { clearInterval(iv); stream.getTracks().forEach((t) => t.stop()); };
  rec.start(250);
  const handle = {
    seconds: secs,
    async stop() { const d = (Date.now() - t0) / 1000; if (rec.state !== 'inactive') rec.stop(); await done; cleanup(); return { blob: new Blob(chunks, { type: rec.mimeType || mime || 'audio/webm' }), duration: d }; },
    cancel() { try { if (rec.state !== 'inactive') rec.stop(); } catch { /* ignore */ } cleanup(); },
  };
  auto = () => handle.onLimit?.();
  return handle;
}
export const fmtSec = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// ---------- showing attachments in the thread ----------
const fileUrl = (id) => `/api/chat/files/${id}`;
const human = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
async function download(meta) {
  try {
    const r = await fetch(fileUrl(meta.fileId), { credentials: 'same-origin' }); if (!r.ok) throw new Error();
    await saveFile(meta.name || 'file', await r.blob(), meta.mime);
  } catch { toast('تعذّر تنزيل الملف', 'err'); }
}
function viewImage(meta) {
  const ov = h('div', { class: 'img-viewer', role: 'dialog', 'aria-label': 'صورة', onClick: (e) => { if (e.target === ov) ov.remove(); } },
    h('img', { src: fileUrl(meta.fileId), alt: '' }),
    h('div', { class: 'img-viewer-bar' }, h('button', { class: 'btn', type: 'button', onClick: () => download(meta) }, icon('download'), 'حفظ'), h('button', { class: 'btn', type: 'button', onClick: () => ov.remove() }, '✕ إغلاق')));
  document.body.append(ov);
}
let playing = null; // one voice message at a time
function voicePlayer(meta) {
  const total = meta.duration || 0;
  const audio = new Audio(); audio.preload = 'none';
  const btn = h('button', { class: 'voice-play', type: 'button', 'aria-label': 'تشغيل' }, icon('play'));
  const bar = h('div', { class: 'voice-bar' }, h('div', { class: 'voice-fill' }));
  const time = h('span', { class: 'voice-time' }, fmtSec(total));
  const setIcon = (n) => btn.replaceChildren(icon(n));
  audio.addEventListener('timeupdate', () => {
    const d = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : total;
    bar.firstChild.style.width = `${d ? Math.min(100, (audio.currentTime / d) * 100) : 0}%`; time.textContent = fmtSec(audio.currentTime);
  });
  audio.addEventListener('ended', () => { setIcon('play'); bar.firstChild.style.width = '0%'; time.textContent = fmtSec(total); if (playing === audio) playing = null; });
  audio.addEventListener('pause', () => setIcon('play'));
  audio.addEventListener('play', () => setIcon('pause'));
  audio.addEventListener('error', () => { if (audio.src) toast('تعذّر تشغيل الرسالة الصوتية', 'err'); setIcon('play'); });
  btn.addEventListener('click', () => {
    if (!audio.src) audio.src = fileUrl(meta.fileId);
    if (audio.paused) { if (playing && playing !== audio) playing.pause(); playing = audio; audio.play().catch(() => toast('تعذّر تشغيل الرسالة الصوتية', 'err')); } else audio.pause();
  });
  return h('div', { class: 'voice' }, btn, bar, time);
}
/** Body of a bubble for image / voice / file messages. */
export function mediaBody(m) {
  const meta = m.meta || {};
  if (m.kind === 'image') {
    return h('div', { class: 'msg-media' }, h('img', { class: 'msg-img', src: fileUrl(meta.fileId), alt: 'صورة', loading: 'lazy', onClick: () => viewImage(meta) }),
      meta.caption ? h('div', { class: 'txt', dir: 'auto' }, txt(meta.caption)) : null);
  }
  if (m.kind === 'voice') return voicePlayer(meta);
  return h('button', { class: 'msg-file', type: 'button', onClick: () => download(meta) }, icon('file-text'), h('span', { class: 'grow col-min' }, h('span', { class: 'clip', dir: 'auto' }, txt(meta.name || 'ملف')), h('span', { class: 'small muted' }, human(meta.size || 0))), icon('download'));
}
export { txt };
