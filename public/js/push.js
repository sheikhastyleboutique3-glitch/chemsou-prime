import { h, state } from './util.js';
import { get, post } from './api.js';
import { prefs } from './notify.js';
import { checkPendingCall } from './rtc.js';

// Push notifications (Firebase) for the Android app: alerts and call ringing while the app is closed or in the background.
// The server holds this phone's token and sends: incoming calls (ringing channel), chat, and parcel events.
// While the app is open and visible nothing is pushed to the screen: the app itself shows those live.

const plugin = () => (window.Capacitor?.isNativePlatform?.() && window.Capacitor.Plugins?.PushNotifications) || null;
const KEY = 'cp_push_token';
let active = false; let listening = false;
/** True when this phone is registered for push, so background alerts come from Firebase (not from the live connection). */
export const pushActive = () => active;

async function sendToken() {
  const token = localStorage.getItem(KEY); if (!token || !state.user) return;
  try { await post('/api/push/register', { token, prefs: prefs() }); active = true; } catch { /* retried at the next start / settings change */ }
}
export async function initPush() {
  const p = plugin(); if (!p) return;
  try {
    if (!listening) {
      listening = true;
      await p.addListener('registration', (t) => { localStorage.setItem(KEY, t.value); sendToken(); });
      await p.addListener('registrationError', () => { active = false; });
      await p.addListener('pushNotificationActionPerformed', (a) => { const u = a?.notification?.data?.url; if (u && state.user) location.hash = u; checkPendingCall(); });
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.user) checkPendingCall(); });
      window.addEventListener('cp-prefs-changed', sendToken);
    }
    // the ringing channel: loud, vibrating, with the app's own ring sound (res/raw/ring.wav, added by the APK build)
    await p.createChannel({ id: 'cp-calls', name: 'المكالمات', description: 'رنين المكالمات الواردة', importance: 5, visibility: 1, sound: 'ring.wav', vibration: true, lights: true }).catch(() => {});
    let perm = await p.checkPermissions(); if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') perm = await p.requestPermissions();
    if (perm.receive !== 'granted') return;
    if ((await get('/api/push/status')).enabled === false) return; // server has no Firebase key yet: nothing to register for
    await p.register(); // the token arrives in the 'registration' listener (also when it is unchanged)
    if (localStorage.getItem(KEY)) sendToken();
  } catch { /* push is optional: the live connection still works while the app is open */ }
}
export async function stopPush() {
  const token = localStorage.getItem(KEY); active = false;
  if (token && state.user) { try { await post('/api/push/unregister', { token }); } catch { /* the server drops dead tokens by itself */ } }
}

/** Settings card: is Firebase push set up on the server, and is THIS phone registered. */
export function pushCard() {
  const body = h('div', { class: 'muted' }, 'جارٍ الفحص…'); const card = h('div', { class: 'card' }, h('h3', null, 'إشعارات الرنين والرسائل والتطبيق مغلق'), body);
  get('/api/push/status').then(({ enabled }) => {
    const native = !!plugin();
    body.replaceChildren(!enabled
      ? h('div', { class: 'notice warn' }, 'غير مفعّلة على الخادم بعد. أضف FCM_SERVICE_ACCOUNT في Render (مفتاح حساب الخدمة من Firebase).')
      : !native ? h('div', { class: 'notice' }, 'مفعّلة على الخادم. تعمل على تطبيق أندرويد (APK) فقط، وليس على المتصفح.')
        : h('div', { class: `notice ${active ? 'ok' : 'warn'}` }, active ? 'مفعّلة على هذا الهاتف: سيرنّ ويصله التنبيه والتطبيق مغلق.' : 'مفعّلة على الخادم لكن هذا الهاتف غير مسجّل بعد. تأكد من السماح بالإشعارات للتطبيق، ومن أن النسخة المثبّتة مبنية بملف Firebase، ثم أعد فتح التطبيق.'));
  }).catch(() => { body.textContent = 'تعذّر الفحص'; });
  return card;
}
