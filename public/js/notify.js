import { h, clear, toast, state, beep, stripEmoji } from './util.js';
import { pushActive } from './push.js';

// System notifications for workflow events, with the PHONE'S DEFAULT notification sound and vibration.
// - Android APK: native notifications (Capacitor LocalNotifications) on a high-importance channel with no custom
//   sound, so Android uses the phone's default notification sound and the user's vibration settings.
// - Browser / installed website: the Notification API via the service worker (default system sound + vibrate).
// Delivered while the app is open or in the background. When the app is fully closed, nothing can arrive.

const CHANNEL = 'cp-workflow';
// Arabic count: 1 طرد, 2 طردين, 3-10 N طرود, 11+ N طرداً
const parcels = (n) => (n === 1 ? 'طرد' : n === 2 ? 'طردين' : n <= 10 ? `${n} طرود` : `${n} طرداً`);
export const EVENTS = {
  ADMIN: [['delivered', 'تم التوصيل من موزع'], ['cancelled', 'إلغاء من موزع'], ['returned', 'إعلان مرتجع من موزع'], ['chat', 'الرسائل الجديدة'], ['calls', 'المكالمات الفائتة']],
  DISTRIBUTOR: [['assigned', 'طرود جديدة مسندة إليّ'], ['unassigned', 'طرد أُعيد للمستودع'], ['corrected', 'تعديل المدير لعملية على طرد'], ['returns_received', 'استلام مرتجعاتي في المستودع'], ['chat', 'الرسائل الجديدة'], ['calls', 'المكالمات الفائتة']],
};
const native = () => (window.Capacitor?.isNativePlatform?.() && window.Capacitor.Plugins?.LocalNotifications) || null;
const prefKey = () => `cp_notify_${state.user?.id}`;
export function prefs() {
  let p = {}; try { p = JSON.parse(localStorage.getItem(prefKey()) || '{}'); } catch { /* default */ }
  for (const [k] of EVENTS[state.user?.role] || []) if (p[k] === undefined) p[k] = true;
  return p;
}
const savePrefs = (p) => { localStorage.setItem(prefKey(), JSON.stringify(p)); window.dispatchEvent(new Event('cp-prefs-changed')); };

let channelReady = false;
async function ensureChannel(ln) {
  if (channelReady) return;
  // importance 4 = high (heads-up). No "sound" field -> the phone's default notification sound.
  try { await ln.createChannel({ id: CHANNEL, name: 'Chemsou Prime', description: 'عمليات الطرود', importance: 4, visibility: 1, vibration: true, lights: true }); } catch { /* older Android: no channels */ }
  channelReady = true;
}
export async function permissionState() {
  const ln = native();
  if (ln) { try { return (await ln.checkPermissions()).display; } catch { return 'prompt'; } }
  if (!('Notification' in window)) return 'unsupported';
  return Notification.permission === 'default' ? 'prompt' : Notification.permission;
}
export async function enableNotifications() {
  const ln = native();
  if (ln) { const r = await ln.requestPermissions(); if (r.display === 'granted') await ensureChannel(ln); return r.display; }
  if (!('Notification' in window)) return 'unsupported';
  return Notification.requestPermission();
}

let nextId = Math.floor(Date.now() / 1000) % 100000;
/** Show one system notification (if the user allowed it). url = screen to open when tapped. */
export async function notify(title, body, { url = '#/', tag, id, silentUpdate = false } = {}) {
  title = stripEmoji(title); body = stripEmoji(body); // the system shows the app icon; emoji look unprofessional there
  if (!silentUpdate) { try { navigator.vibrate?.([200, 100, 200]); } catch { /* ignore */ } }
  const ln = native();
  if ((await permissionState()) !== 'granted') { toast(`${title} — ${body}`, 'info', 5000); beep('ok'); return false; } // not allowed: in-app notice instead
  if (ln) {
    await ensureChannel(ln);
    await ln.schedule({ notifications: [{ id: id || ++nextId, title, body, channelId: CHANNEL, extra: { url }, autoCancel: true }] }); // same id = updated in place
    return true;
  }
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  const opts = { body, tag: tag || `cp-${nextId++}`, renotify: !silentUpdate, vibrate: [200, 100, 200], icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', lang: 'ar', dir: 'rtl', data: { url } };
  const reg = await navigator.serviceWorker?.getRegistration?.();
  if (reg) await reg.showNotification(title, opts); else new Notification(title, opts);
  return true;
}
// Tapping a native notification opens the screen it refers to.
native()?.addListener?.('localNotificationActionPerformed', (a) => { const u = a?.notification?.extra?.url; if (u) location.hash = u; });

// Fast grouping: the FIRST event of a burst is shown immediately; further events of the same distributor and type within
// 15 s update that same notification in place (same id / tag) with the new count, instead of piling up.
const groups = new Map();
function groupedNow(key, item, build) {
  const now = Date.now();
  let g = groups.get(key);
  if (!g || now - g.at > 15000) { g = { items: [], id: ++nextId }; groups.set(key, g); }
  g.at = now; g.items.push(item);
  const [t, b, url] = build(g.items);
  notify(t, b, { url, tag: key, id: g.id, silentUpdate: g.items.length > 1 });
}

/** Called for every realtime event; decides what this user is notified about. */
export function handleRealtimeForNotifications(e) {
  const u = state.user; if (!u) return;
  if (pushActive() && document.visibilityState !== 'visible') return; // in the background Firebase delivers it (no duplicate)
  const p = prefs();
  if (e.type === 'chat') {
    if (e.fromUserId === u.id) return;
    const isAdmin = u.role === 'ADMIN'; const url = isAdmin ? `#/chat/${e.distributorId}` : '#/chat';
    if (isAdmin && e.fromRole === 'ADMIN') return; // another admin wrote: shared inbox, no alert
    if (document.visibilityState === 'visible' && location.hash === url) return; // the conversation is open on screen
    if (e.call) { if (/فائتة/.test(e.text) && p.calls) notify('مكالمة فائتة', `${e.fromName}`, { url, tag: `chat|${e.distributorId}` }); return; }
    if (p.chat) notify(e.fromName, e.text, { url, tag: `chat|${e.distributorId}` });
    return;
  }
  if (u.role === 'ADMIN') {
    const map = { DELIVERED: ['delivered', 'تم توصيل', '✅'], CANCELLED: ['cancelled', 'تم إلغاء', '🚫'], RETURN_DECLARED: ['returned', 'مرتجع معلن:', '↩️'] };
    if (e.type === 'parcel' && map[e.action]) {
      const [k, verb, icon] = map[e.action]; if (!p[k]) return;
      groupedNow(`${k}|${e.distributorName}`, e.tracking, (items) => [
        `${icon} ${e.distributorName}: ${verb} ${parcels(items.length)}`,
        items.slice(0, 6).join('، ') + (items.length > 6 ? '…' : ''),
        items.length === 1 ? `#/search/${encodeURIComponent(items[0])}` : '#/log',
      ]);
    }
    return;
  }
  if (e.type === 'assigned' && e.count && p.assigned) notify('📦 طرود جديدة', `أُسند إليك ${parcels(e.count)}`, { url: '#/' });
  if (e.type === 'unassigned' && p.unassigned) notify('↩️ طرد أُعيد للمستودع', `الطرد ${e.tracking} لم يعد في عهدتك`, { url: '#/' });
  if (e.type === 'parcel' && e.action === 'CORRECTED' && p.corrected) notify('✏️ تعديل من المدير', `عدّل المدير عملية على الطرد ${e.tracking}`, { url: `#/p/${encodeURIComponent(e.tracking)}` });
  if (e.type === 'returns_received' && p.returns_received) notify('🏬 تم استلام مرتجعاتك', `استلم المستودع ${parcels(e.count)} منك`, { url: '#/history' });
}

/** Settings card: enable, choose events, send a test. */
export function notificationsCard() {
  const body = h('div');
  const render = async () => {
    const perm = await permissionState(); const p = prefs();
    clear(body).append(
      perm === 'granted' ? h('div', { class: 'notice' }, '✓ الإشعارات مفعّلة بصوت الهاتف الافتراضي والاهتزاز.')
        : perm === 'unsupported' ? h('div', { class: 'notice warn' }, 'هذا المتصفح لا يدعم الإشعارات. استعمل تطبيق Chemsou Prime (APK).')
          : h('button', { class: 'btn primary', onClick: async () => { const r = await enableNotifications(); if (r !== 'granted') toast('لم يُسمح بالإشعارات. فعّلها من إعدادات الهاتف ← التطبيقات ← Chemsou Prime ← الإشعارات.', 'warn', 7000); render(); } }, '🔔 تفعيل الإشعارات'),
      ...(EVENTS[state.user.role] || []).map(([k, label]) => h('label', { class: 'row gap' }, h('input', { type: 'checkbox', checked: p[k], onChange: (e) => { const q = prefs(); q[k] = e.target.checked; savePrefs(q); } }), label)),
      perm === 'granted' ? h('button', { class: 'btn', onClick: async () => { await notify('🔔 تجربة', 'هكذا تظهر إشعارات Chemsou Prime', { url: location.hash }); toast('تم إرسال إشعار تجريبي', 'ok'); } }, 'إرسال إشعار تجريبي') : null,
      h('p', { class: 'muted small' }, 'تصل الإشعارات والتطبيق مفتوح أو في الخلفية. إذا أُغلق التطبيق كلياً لا تصل حتى تفتحه.'));
  };
  render();
  return h('div', { class: 'card' }, h('h3', null, 'الإشعارات'), body);
}

/** One-time prompt on the home screen until notifications are enabled or dismissed. */
export async function notificationPrompt() {
  if (localStorage.getItem(`${prefKey()}_asked`) || (await permissionState()) !== 'prompt') return null;
  const box = h('div', { class: 'notice' }, h('strong', null, '🔔 فعّل الإشعارات '), 'لتصلك تنبيهات العمل بصوت الهاتف. ',
    h('div', { class: 'row gap' },
      h('button', { class: 'btn small primary', onClick: async () => { await enableNotifications(); localStorage.setItem(`${prefKey()}_asked`, '1'); box.remove(); } }, 'تفعيل'),
      h('button', { class: 'btn small', onClick: () => { localStorage.setItem(`${prefKey()}_asked`, '1'); box.remove(); } }, 'لاحقاً')));
  return box;
}
