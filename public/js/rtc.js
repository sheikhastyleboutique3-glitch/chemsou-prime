import { h, clear, state, toast } from './util.js';
import { icon } from './icons.js';
import { get, post, NetError } from './api.js';
import { notify } from './notify.js';
import { pushActive } from './push.js';

// Voice / video calls between the admin side and one distributor (WebRTC).
// The server only relays small signalling messages (live stream, targeted to the two users) and keeps the call log.
// The audio / video itself goes phone-to-phone (or through a TURN relay when a direct path is impossible).

let cur = null;            // the one call this device is in (or is being rung for)
let ringtone = null;
const BATCH_MS = 100;

const errMsg = (e) => (e instanceof NetError ? 'لا يوجد اتصال بالخادم' : e.message);

// ---------- ringtone (WebAudio, no sound file needed) ----------
function startRing(kind) {
  stopRing();
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext; if (!Ctx) return;
    const ctx = new Ctx(); const gain = ctx.createGain(); gain.gain.value = 0; gain.connect(ctx.destination);
    const osc = ctx.createOscillator(); osc.type = 'sine'; osc.connect(gain); osc.start();
    let on = true; let step = 0;
    const tick = () => {
      const t = ctx.currentTime;
      if (kind === 'in') { osc.frequency.setValueAtTime(step % 2 ? 520 : 440, t); gain.gain.setTargetAtTime(on ? 0.18 : 0, t, 0.01); }
      else { osc.frequency.setValueAtTime(425, t); gain.gain.setTargetAtTime(on ? 0.08 : 0, t, 0.01); }
      if (kind === 'in' && on) { try { navigator.vibrate?.([400, 200, 400]); } catch { /* ignore */ } }
      on = !on; step++;
    };
    tick(); const iv = setInterval(tick, kind === 'in' ? 1000 : 1500);
    ringtone = { ctx, iv, osc };
  } catch { /* no audio: the visual call screen is enough */ }
}
function stopRing() {
  if (!ringtone) return; clearInterval(ringtone.iv);
  try { ringtone.osc.stop(); ringtone.ctx.close(); } catch { /* ignore */ }
  ringtone = null; try { navigator.vibrate?.(0); } catch { /* ignore */ }
}

// ---------- media ----------
async function getMedia(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('هذا الجهاز لا يدعم المكالمات');
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: video ? { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 }, facingMode: 'user' } : false,
    });
  } catch (e) {
    if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') throw new Error(video ? 'لم يُسمح بالكاميرا أو الميكروفون. فعّلهما من إعدادات التطبيق ثم أعد المحاولة' : 'لم يُسمح بالميكروفون. فعّله من إعدادات التطبيق ثم أعد المحاولة');
    if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError') throw new Error(video ? 'لا توجد كاميرا أو ميكروفون في هذا الجهاز' : 'لا يوجد ميكروفون في هذا الجهاز');
    throw new Error('تعذّر تشغيل الميكروفون أو الكاميرا');
  }
}

// ---------- UI ----------
function overlay() {
  const c = cur;
  const remoteVideo = h('video', { class: 'call-remote', autoplay: '', playsinline: '' });
  const localVideo = h('video', { class: 'call-local', autoplay: '', playsinline: '', muted: '' }); localVideo.muted = true;
  const remoteAudio = h('audio', { autoplay: '' });
  const title = h('div', { class: 'call-name' }, c.peerName || '');
  const status = h('div', { class: 'call-status', 'aria-live': 'polite' }, '');
  const controls = h('div', { class: 'call-controls' });
  const root = h('div', { class: `call-overlay ${c.video ? 'video' : 'audio'}`, role: 'dialog', 'aria-label': 'مكالمة' },
    remoteVideo, remoteAudio, localVideo,
    h('div', { class: 'call-top' }, h('div', { class: 'avatar big' }, [...(c.peerName || '؟')][0]), title, status), controls);
  document.body.append(root);
  Object.assign(c, { ui: { root, remoteVideo, localVideo, remoteAudio, status, controls, title } });
}
const btn = (ic, label, onClick, cls = '') => h('button', { class: `call-btn ${cls}`, type: 'button', title: label, 'aria-label': label, onClick }, icon(ic));
function paintControls() {
  const c = cur; if (!c?.ui) return; const ctl = c.ui.controls; clear(ctl);
  if (c.phase === 'incoming') {
    ctl.append(btn('phone-off', 'رفض', () => declineIncoming(), 'bad'), btn(c.video ? 'video' : 'phone', 'رد', () => acceptIncoming(), 'ok'));
  } else if (c.phase === 'calling') {
    ctl.append(btn('phone-off', 'إلغاء', () => endActiveCall(), 'bad'));
  } else {
    const a = c.local?.getAudioTracks()[0]; const v = c.local?.getVideoTracks()[0];
    ctl.append(btn(a?.enabled === false ? 'mic-off' : 'mic', 'كتم الميكروفون', () => { if (a) a.enabled = !a.enabled; paintControls(); }, a?.enabled === false ? 'off' : ''));
    if (c.video) {
      ctl.append(btn(v?.enabled === false ? 'video-off' : 'video', 'الكاميرا', () => { if (v) v.enabled = !v.enabled; paintControls(); }, v?.enabled === false ? 'off' : ''),
        btn('switch-camera', 'تبديل الكاميرا', switchCamera));
    }
    ctl.append(btn('phone-off', 'إنهاء', () => endActiveCall(), 'bad'));
  }
}
function setStatus(t) { if (cur?.ui) cur.ui.status.textContent = t; }
function startTimer() {
  const c = cur; c.connectedAt = Date.now(); c.phase = 'active'; stopRing(); paintControls();
  c.ui.root.classList.add('connected');
  c.timerIv = setInterval(() => { const s = Math.floor((Date.now() - c.connectedAt) / 1000); setStatus(`${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`); }, 500);
  setStatus('00:00');
  try { navigator.wakeLock?.request('screen').then((l) => { c.wake = l; }).catch(() => {}); } catch { /* ignore */ }
}
async function switchCamera() {
  const c = cur; if (!c?.local || !c.pc) return;
  const old = c.local.getVideoTracks()[0]; if (!old) return;
  const next = c.facing === 'environment' ? 'user' : 'environment';
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: next }, width: { ideal: 640 }, height: { ideal: 480 } } });
    const nt = s.getVideoTracks()[0];
    const sender = c.pc.getSenders().find((x) => x.track?.kind === 'video'); await sender?.replaceTrack(nt);
    c.local.removeTrack(old); old.stop(); c.local.addTrack(nt); c.facing = next; paintControls();
    c.ui.localVideo.srcObject = c.local; c.ui.root.classList.add('has-local');
  } catch { toast('تعذّر تبديل الكاميرا', 'warn'); }
}

// ---------- peer connection ----------
async function makePc() {
  const c = cur;
  let cfg = { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] };
  try { cfg = await get('/api/rtc/config'); } catch { /* use STUN only */ }
  if (cur !== c) return null;
  const pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
  c.pc = pc; c.pendingIce = []; c.iceBuf = [];
  for (const t of c.local.getTracks()) pc.addTrack(t, c.local);
  pc.ontrack = (ev) => {
    const stream = ev.streams[0] || new MediaStream([ev.track]);
    c.remote = stream; c.ui.remoteAudio.srcObject = stream; if (c.video) c.ui.remoteVideo.srcObject = stream;
    c.ui.remoteAudio.play?.().catch(() => {}); c.ui.remoteVideo.play?.().catch(() => {});
  };
  const flush = () => { c.iceFlush = null; const list = c.iceBuf.splice(0); if (list.length) post(`/api/calls/${c.id}/signal`, { type: 'ice', data: { candidates: list } }).catch(() => {}); };
  pc.onicecandidate = (ev) => {
    if (ev.candidate) c.iceBuf.push(ev.candidate.toJSON());
    if (!ev.candidate) { clearTimeout(c.iceFlush); flush(); } else if (!c.iceFlush) c.iceFlush = setTimeout(flush, BATCH_MS);
  };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === 'connected') { clearTimeout(c.dropTimer); if (c.phase !== 'active') startTimer(); else setStatus(''); }
    else if (s === 'disconnected') { setStatus('الاتصال ضعيف…'); clearTimeout(c.dropTimer); c.dropTimer = setTimeout(() => { if (cur === c && pc.connectionState !== 'connected') failCall('انقطع الاتصال'); }, 10000); }
    else if (s === 'failed') failCall('تعذّر ربط المكالمة. قد تحتاج شبكتك إلى خادم TURN (راجع الإعدادات)');
  };
  return pc;
}
function failCall(msg) { toast(msg, 'err', 6000); endActiveCall(); }
async function addIce(c, data) {
  const list = data?.candidates || (data?.candidate ? [data] : []);
  for (const cand of list) {
    if (!c.pc?.remoteDescription) { c.pendingIce.push(cand); continue; }
    try { await c.pc.addIceCandidate(cand); } catch { /* stale candidate */ }
  }
}
async function drainIce(c) { const q = c.pendingIce.splice(0); for (const x of q) { try { await c.pc.addIceCandidate(x); } catch { /* ignore */ } } }

async function handleSignal(c, sig) {
  if (!c.pc) { c.queued.push(sig); return; }
  try {
    if (sig.type === 'offer') {
      await c.pc.setRemoteDescription(sig.data); await drainIce(c);
      const ans = await c.pc.createAnswer(); await c.pc.setLocalDescription(ans);
      await post(`/api/calls/${c.id}/signal`, { type: 'answer', data: { type: ans.type, sdp: ans.sdp } });
    } else if (sig.type === 'answer') { await c.pc.setRemoteDescription(sig.data); await drainIce(c); }
    else if (sig.type === 'ice') await addIce(c, sig.data);
  } catch (e) { if (cur === c) failCall('تعذّر ربط المكالمة'); }
}

// ---------- start / answer ----------
function release(c) {
  if (!c) return;
  clearInterval(c.timerIv); clearTimeout(c.dropTimer); clearTimeout(c.iceFlush); clearTimeout(c.ringTimer);
  try { c.wake?.release?.(); } catch { /* ignore */ }
  try { c.pc?.close(); } catch { /* ignore */ }
  c.local?.getTracks().forEach((t) => t.stop());
  c.ui?.root.remove();
  if (cur === c) cur = null;
  stopRing();
  document.body.classList.remove('in-call');
}

/** Outgoing call. Admin passes the distributor id; a distributor passes null (he always calls the admin side). */
export async function startCall(distributorId, video) {
  if (cur) { toast('أنت في مكالمة بالفعل', 'warn'); return; }
  if (!state.online) { toast('المكالمات تحتاج اتصالاً بالإنترنت', 'warn'); return; }
  const c = { id: null, role: 'caller', video: !!video, phase: 'calling', peerName: null, queued: [], pendingIce: [], iceBuf: [], facing: 'user' };
  cur = c;
  try { c.local = await getMedia(video); } catch (e) { cur = null; toast(e.message, 'err', 6000); return; }
  try {
    if (state.user.role === 'ADMIN') { try { c.peerName = (await get('/api/chat/threads')).threads.find((t) => t.distributorId === +distributorId)?.name; } catch { /* name is cosmetic */ } }
    else c.peerName = 'الإدارة';
    const r = await post('/api/calls', { distributorId: distributorId ?? undefined, video: !!video });
    if (cur !== c) { post(`/api/calls/${r.callId}/end`, {}).catch(() => {}); return; }
    if (r.busy) { release(c); toast('الطرف الآخر في مكالمة أخرى الآن', 'warn', 5000); return; }
    c.id = r.callId;
  } catch (e) { release(c); toast(errMsg(e), 'err', 6000); return; }
  overlay(); document.body.classList.add('in-call');
  c.ui.localVideo.srcObject = c.local; c.ui.root.classList.add('has-local'); setStatus('يرنّ…'); paintControls(); startRing('out');
}

function showIncoming(e) {
  const c = { id: e.callId, role: 'callee', video: !!e.video, phase: 'incoming', peerName: e.fromName, distributorId: e.distributorId, queued: [], pendingIce: [], iceBuf: [], facing: 'user' };
  cur = c; overlay(); document.body.classList.add('in-call');
  setStatus(e.video ? 'مكالمة فيديو واردة…' : 'مكالمة صوتية واردة…'); paintControls(); startRing('in');
  if (!pushActive() || document.visibilityState === 'visible') notify(`مكالمة ${e.video ? 'فيديو' : 'صوتية'} من ${e.fromName}`, 'اضغط للرد', { url: state.user.role === 'ADMIN' ? `#/chat/${e.distributorId}` : '#/chat', tag: `call|${e.callId}` });
  c.ringTimer = setTimeout(() => { if (cur === c && c.phase === 'incoming') release(c); }, 60000);
}
async function declineIncoming() {
  const c = cur; if (!c || c.phase !== 'incoming') return;
  post(`/api/calls/${c.id}/answer`, { accept: false }).catch(() => {}); release(c);
}
async function acceptIncoming() {
  const c = cur; if (!c || c.phase !== 'incoming') return;
  stopRing(); setStatus('جارٍ الاتصال…'); c.phase = 'connecting'; paintControls();
  try { c.local = await getMedia(c.video); } catch (e) { toast(e.message, 'err', 6000); post(`/api/calls/${c.id}/answer`, { accept: false }).catch(() => {}); release(c); return; }
  c.ui.localVideo.srcObject = c.local; c.ui.root.classList.add('has-local');
  try { await post(`/api/calls/${c.id}/answer`, { accept: true }); }
  catch (e) { toast(e.status === 404 ? 'انتهت المكالمة' : errMsg(e), 'warn'); release(c); return; }
  if (cur !== c) return;
  if (!(await makePc())) return;
  const q = c.queued.splice(0); for (const s of q) await handleSignal(c, s);
}

/** A call may be ringing that we missed live (app was closed / asleep): ask the server and show it. */
export async function checkPendingCall() {
  if (cur || !state.user) return;
  try { const { call } = await get('/api/calls/pending'); if (call && !cur) showIncoming(call); } catch { /* offline */ }
}
export async function endActiveCall() {
  const c = cur; if (!c) return;
  const id = c.id; release(c); if (id) post(`/api/calls/${id}/end`, {}).catch(() => {});
}

// ---------- realtime events (type 'call') ----------
export async function onCallEvent(e) {
  const c = cur;
  if (e.event === 'incoming') {
    if (cur) { post(`/api/calls/${e.callId}/answer`, { accept: false }).catch(() => {}); return; } // one call at a time
    showIncoming(e); return;
  }
  if (!c || c.id !== e.callId) return;
  if (e.event === 'accepted') {
    c.peerName = e.calleeName || c.peerName; if (c.ui) c.ui.title.textContent = c.peerName || ''; stopRing(); setStatus('جارٍ الاتصال…'); c.phase = 'connecting'; paintControls();
    const pc = await makePc(); if (!pc || cur !== c) return;
    try { const off = await pc.createOffer(); await pc.setLocalDescription(off); await post(`/api/calls/${c.id}/signal`, { type: 'offer', data: { type: off.type, sdp: off.sdp } }); }
    catch { if (cur === c) failCall('تعذّر بدء المكالمة'); }
    const q = c.queued.splice(0); for (const s of q) await handleSignal(c, s);
  } else if (e.event === 'signal') await handleSignal(c, e.signal);
  else if (e.event === 'answered_elsewhere') { release(c); toast('تم الرد على المكالمة من جهاز آخر', 'info'); }
  else if (e.event === 'ended') {
    const mine = c.role === 'caller'; const r = e.result;
    release(c);
    if (r === 'declined' && mine) toast('تم رفض المكالمة', 'warn');
    else if (r === 'missed' && mine) toast('لم يتم الرد على المكالمة', 'warn');
    else if (r === 'answered') toast('انتهت المكالمة', 'info');
  }
}
export function initCalls() {
  if (initCalls.done) return; initCalls.done = true;
  // closing the page while in a call: tell the server so the other side is not left ringing / hanging
  window.addEventListener('pagehide', () => { if (cur?.id) { try { navigator.sendBeacon(`/api/calls/${cur.id}/end`, new Blob(['{}'], { type: 'application/json' })); } catch { /* ignore */ } } });
  if (localStorage.getItem('cp_debug') === '1') window.__cpCall = { get cur() { return cur; }, stats: async () => (cur?.pc ? [...(await cur.pc.getStats()).values()] : []) };
}
export const inCall = () => !!cur;

// ---------- admin Settings card ----------
export function callsCard() {
  const body = h('div', { class: 'muted' }, 'جارٍ الفحص…');
  const card = h('div', { class: 'card' }, h('h3', null, 'المكالمات'), body);
  get('/api/rtc/config').then((r) => {
    clear(body).append(r.turn
      ? h('div', { class: 'notice ok' }, 'خادم التتابع (TURN) مفعّل: المكالمات تعمل على معظم الشبكات.')
      : h('div', { class: 'notice warn' }, 'خادم التتابع (TURN) غير مضبوط. المكالمات تعمل غالباً بين الهواتف، لكنها قد تفشل على بعض شبكات الجوال. لتفعيله أنشئ حساباً مجانياً في Cloudflare أو Metered وأضف المفاتيح في Render: ',
        h('span', { class: 'mono', dir: 'ltr' }, 'CF_TURN_KEY_ID + CF_TURN_API_TOKEN'), ' أو ', h('span', { class: 'mono', dir: 'ltr' }, 'METERED_APP + METERED_API_KEY')));
  }).catch((e) => { clear(body).append(errMsg(e)); });
  return card;
}
