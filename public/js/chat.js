import { h, clear, state, toast, beep } from './util.js';
import { icon } from './icons.js';
import { get, post, NetError, onRealtime } from './api.js';
import { startCall } from './rtc.js';

// Chat between the admin side and one distributor. The server decides which thread a user may open (a distributor
// only ever gets his own). Messages are plain text, never edited or deleted; calls are logged in the thread.

const tf = () => new Intl.DateTimeFormat('en-GB', { timeZone: state.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const df = () => new Intl.DateTimeFormat('en-CA', { timeZone: state.timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
const timeOf = (iso) => tf().format(new Date(iso));
function dayLabel(iso) {
  const d = df().format(new Date(iso)); const today = df().format(new Date()); const yest = df().format(new Date(Date.now() - 864e5));
  return d === today ? 'اليوم' : d === yest ? 'أمس' : d;
}
const errMsg = (e) => (e instanceof NetError ? 'لا يوجد اتصال بالخادم' : e.message);

// ---- header button with the unread counter ----
let badge = null;
export function chatHeaderButton() {
  badge = h('span', { class: 'badge-dot', hidden: '' });
  return h('a', { class: 'icon-btn chat-btn', href: '#/chat', title: 'الرسائل', 'aria-label': 'الرسائل' }, icon('message-circle'), badge);
}
export async function refreshUnread() {
  if (!badge || !state.user) return;
  try { const { total } = await get('/api/chat/unread'); badge.textContent = total > 99 ? '99+' : String(total); badge.hidden = total === 0; } catch { /* offline: keep the last value */ }
}

// ---- admin: list of conversations ----
export async function chatListView(root) {
  const box = h('div', { class: 'list' }); root.append(h('h2', null, 'الرسائل'), box);
  async function load() {
    const { threads } = await get('/api/chat/threads');
    clear(box).append(...threads.map((t) => h('a', { class: 'list-item thread', href: `#/chat/${t.distributorId}` },
      h('div', { class: 'avatar' }, [...t.name][0] || '؟'),
      h('div', { class: 'grow col-min' }, h('div', { class: 'row between' }, h('strong', null, t.name), t.last ? h('span', { class: 'muted small' }, dayLabel(t.last.at) === 'اليوم' ? timeOf(t.last.at) : dayLabel(t.last.at)) : null),
        h('div', { class: 'muted small clip', dir: 'auto' }, t.last ? (t.last.kind === 'call' ? '📞 ' : t.last.fromRole === state.user.role ? 'أنت: ' : '') + t.last.body : 'لا توجد رسائل بعد')),
      t.unread ? h('span', { class: 'badge-count' }, t.unread) : null)));
    refreshUnread();
  }
  await load();
  const off = onRealtime((e) => { if (e.type === 'chat' || e.type === 'chat_read' || e.type === 'distributors') load().catch(() => {}); });
  return { refresh: load, dispose: off };
}

// ---- one conversation ----
export async function chatThreadView(root, rawId) {
  const isAdmin = state.user.role === 'ADMIN';
  const did = isAdmin ? +rawId : state.user.distributorId;
  const threads = (await get('/api/chat/threads')).threads; const peer = threads.find((t) => t.distributorId === did)?.name || 'المحادثة';
  const list = h('div', { class: 'msgs', 'aria-live': 'polite' });
  const more = h('button', { class: 'btn small', hidden: '' }, 'عرض الرسائل الأقدم');
  const input = h('textarea', { class: 'input msg-input', rows: '1', maxlength: '2000', dir: 'auto', placeholder: 'اكتب رسالة…', 'aria-label': 'الرسالة' });
  const sendBtn = h('button', { class: 'btn primary send-btn', type: 'button', 'aria-label': 'إرسال' }, icon('send'));
  root.append(h('div', { class: 'chat-wrap' },
    h('div', { class: 'chat-head' }, h('div', { class: 'avatar' }, [...peer][0]), h('strong', { class: 'grow' }, peer),
      h('button', { class: 'icon-btn', title: 'اتصال صوتي', 'aria-label': 'اتصال صوتي', onClick: () => startCall(isAdmin ? did : null, false) }, icon('phone')),
      h('button', { class: 'icon-btn', title: 'مكالمة فيديو', 'aria-label': 'مكالمة فيديو', onClick: () => startCall(isAdmin ? did : null, true) }, icon('video'))),
    list, h('div', { class: 'composer' }, input, sendBtn)));

  const byId = new Map(); let lastId = 0; let firstId = 0; let lastDay = null;
  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 140;
  const toBottom = () => { list.scrollTop = list.scrollHeight; };
  function node(m) {
    if (m.kind === 'call') {
      const bad = m.meta?.result !== 'answered';
      return h('div', { class: `msg-call ${bad ? 'bad' : ''}` }, icon(bad ? 'phone-missed' : m.meta?.video ? 'video' : 'phone'), h('span', null, `${m.fromRole === state.user.role ? 'أنت: ' : `${m.fromName}: `}${m.body}`), h('span', { class: 'muted small' }, timeOf(m.at)));
    }
    const mine = m.fromUserId === state.user.id || (isAdmin && m.fromRole === 'ADMIN') || (!isAdmin && m.fromRole === 'DISTRIBUTOR');
    return h('div', { class: `msg ${mine ? 'mine' : 'theirs'}` }, isAdmin && m.fromRole === 'ADMIN' && m.fromUserId !== state.user.id ? h('div', { class: 'who' }, m.fromName) : null,
      h('div', { class: 'txt', dir: 'auto' }, m.body), h('div', { class: 'meta' }, timeOf(m.at), mine ? h('span', { class: `tick ${m.readAt ? 'read' : ''}`, 'aria-label': m.readAt ? 'تمت القراءة' : 'أُرسلت' }, icon(m.readAt ? 'check-check' : 'check')) : null));
  }
  function add(msgs, { prepend = false } = {}) {
    const stick = nearBottom();
    const frag = document.createDocumentFragment();
    let prevDay = prepend ? null : lastDay;
    for (const m of msgs) {
      if (byId.has(m.id)) { const old = byId.get(m.id); if (old.readAt !== m.readAt) { old.readAt = m.readAt; old.el?.replaceWith(old.el = node(old)); } continue; }
      const d = dayLabel(m.at);
      if (d !== prevDay) { frag.append(h('div', { class: 'day-sep' }, h('span', null, d))); prevDay = d; }
      const el = node(m); byId.set(m.id, { ...m, el }); frag.append(el);
      lastId = Math.max(lastId, m.id); firstId = firstId ? Math.min(firstId, m.id) : m.id;
    }
    if (prepend) { const h0 = list.scrollHeight; list.prepend(frag); list.scrollTop += list.scrollHeight - h0; } else { lastDay = prevDay ?? lastDay; list.append(frag); if (stick) toBottom(); }
  }
  async function loadFirst() {
    const r = await get(`/api/chat/${did}/messages?limit=50`);
    add(r.messages); more.hidden = !r.hasMore; if (r.hasMore) list.prepend(more); toBottom();
  }
  more.addEventListener('click', async () => {
    try { const r = await get(`/api/chat/${did}/messages?limit=50&before=${firstId}`); add(r.messages, { prepend: true }); more.hidden = !r.hasMore; if (r.hasMore) list.prepend(more); else more.remove(); } catch (e) { toast(errMsg(e), 'err'); }
  });
  async function fetchNew() {
    try { const r = await get(`/api/chat/${did}/messages?after=${lastId}&limit=100`); if (r.messages.length) { add(r.messages); markRead(); } } catch { /* the next event retries */ }
  }
  let reading = false;
  async function markRead() {
    if (reading || document.visibilityState !== 'visible') return; reading = true;
    try { await post(`/api/chat/${did}/read`, {}); refreshUnread(); } catch { /* ignore */ } finally { reading = false; }
  }
  // sending: shown at once as «sending», replaced by the saved message; a failed one can be tapped to retry
  async function send(text, pendingEl) {
    const el = pendingEl || h('div', { class: 'msg mine pending' }, h('div', { class: 'txt', dir: 'auto' }, text), h('div', { class: 'meta' }, 'جارٍ الإرسال…'));
    if (!pendingEl) { list.append(el); toBottom(); }
    el.classList.remove('failed'); el.querySelector('.meta').textContent = 'جارٍ الإرسال…'; el.onclick = null;
    try {
      const m = await post(`/api/chat/${did}/messages`, { body: text });
      el.remove(); add([m]); toBottom();
    } catch (e) {
      el.classList.add('failed'); el.querySelector('.meta').textContent = `${errMsg(e)} — اضغط لإعادة المحاولة`; el.onclick = () => send(text, el);
    }
  }
  const submit = () => { const t = input.value.trim(); if (!t) return; input.value = ''; input.style.height = ''; input.focus(); send(t); };
  sendBtn.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } });
  input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 120)}px`; });

  await loadFirst(); markRead();
  const off = onRealtime((e) => {
    if (e.type === 'reconnected') { fetchNew(); return; }
    if ((e.type === 'chat' || e.type === 'chat_read') && e.distributorId === did) {
      if (e.type === 'chat_read') { get(`/api/chat/${did}/messages?limit=50`).then((r) => add(r.messages)).catch(() => {}); return; } // the other side read: update the ticks
      fetchNew(); if (e.fromUserId !== state.user.id && document.visibilityState === 'visible') beep('ok');
    }
  });
  const onVis = () => { if (document.visibilityState === 'visible') { fetchNew(); markRead(); } };
  document.addEventListener('visibilitychange', onVis);
  return { dispose: () => { off(); document.removeEventListener('visibilitychange', onVis); } };
}
