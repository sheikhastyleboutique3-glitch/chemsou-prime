import { h, clear, state, toast, modal, beep } from './util.js';
import { post, NetError, ApiError } from './api.js';
import { isApk, isLegacyApk } from './update.js';

// Quick unlock: fingerprint (or the phone's screen lock) instead of the password, and a lock in front of the app.
//  - Only inside the Android app (native BiometricAuthNative + SecureStorage plugins). Not offered in the browser.
//  - After a password login the user may turn it on. The server gives this phone a secret token; it is kept in the
//    Android Keystore (SecureStorage) and only used after the fingerprint / screen-lock prompt succeeds.
//  - The app asks for the unlock when it is opened and when it comes back after being away for a minute.
//  - 3 failed attempts: the token is deleted (on the phone and on the server) and the PASSWORD is required again.
//    After that password login, quick unlock is switched on again by itself.
// Android decides what happens INSIDE its own fingerprint / PIN prompt; the app counts each failed fingerprint
// result, so 3 wrong fingerprints = lock. PIN attempts follow Android's own limit.

const P = () => window.Capacitor?.Plugins || {};
export const quickSupported = () => !!(window.Capacitor?.isNativePlatform?.() && P().BiometricAuthNative && P().SecureStorage);
const MAX_STRIKES = 3;
const KEY = 'capacitor-storage_cp_device_token';
const RELOCK_AFTER_MS = 60 * 1000;

const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || 'null') ?? d; } catch { return d; } };
export const deviceId = () => { let d = localStorage.getItem('cp_device_id'); if (!d) { d = (crypto.randomUUID?.() || `d-${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9-]/g, ''); localStorage.setItem('cp_device_id', d); } return d; };
export const quickInfo = () => read('cp_quick', { enabled: false, locked: false });
const setInfo = (o) => localStorage.setItem('cp_quick', JSON.stringify({ ...quickInfo(), ...o }));
const strikes = () => +localStorage.getItem('cp_quick_strikes') || 0;
const setStrikes = (n) => localStorage.setItem('cp_quick_strikes', String(n));

async function readToken() { try { return (await P().SecureStorage.internalGetItem({ prefixedKey: KEY, sync: false }))?.data || null; } catch { return null; } }
async function writeToken(t) { await P().SecureStorage.internalSetItem({ prefixedKey: KEY, data: t, sync: false, access: 0 }); }
async function dropToken() { try { await P().SecureStorage.internalRemoveItem({ prefixedKey: KEY, sync: false }); } catch { /* already gone */ } }

/** { ok, reason } — usable when the phone has a fingerprint or a screen lock set. */
export async function quickAvailable() {
  if (!quickSupported()) return { ok: false, reason: 'unsupported' };
  try {
    const b = await P().BiometricAuthNative.checkBiometry();
    if (b.isAvailable || b.deviceIsSecure) return { ok: true };
    return { ok: false, reason: 'nolock' };
  } catch { return { ok: false, reason: 'error' }; }
}

const CANCELS = ['userCancel', 'systemCancel', 'appCancel', 'userFallback', 'notInteractive'];
const UNAVAILABLE = ['biometryNotAvailable', 'biometryNotEnrolled', 'passcodeNotSet', 'noDeviceCredential'];
/** Shows the fingerprint / screen-lock prompt. Resolves 'ok' | 'cancel' | 'locked' (3 strikes) | 'unavailable'.
 *  countStrikes=false is used while turning the feature on (a wrong finger there must not lock anything). */
export async function authenticate({ countStrikes = true, onStrike } = {}) {
  for (;;) {
    try {
      await P().BiometricAuthNative.internalAuthenticate({ reason: 'افتح Chemsou Prime', androidTitle: 'Chemsou Prime', androidSubtitle: 'بصمة الإصبع أو قفل الشاشة', cancelTitle: 'إلغاء', allowDeviceCredential: true, androidConfirmationRequired: false });
      if (countStrikes) setStrikes(0);
      return 'ok';
    } catch (e) {
      const code = e?.code || '';
      if (CANCELS.includes(code)) return 'cancel';
      if (UNAVAILABLE.includes(code)) return 'unavailable';
      if (!countStrikes) return 'cancel';
      const n = code === 'biometryLockout' ? MAX_STRIKES : strikes() + 1; setStrikes(n); onStrike?.(n);
      if (n >= MAX_STRIKES) return 'locked';
      beep('err'); toast(`لم يتم التعرّف (${n} من ${MAX_STRIKES}). حاول مرة أخرى.`, 'warn', 2500);
    }
  }
}

/** Turn quick unlock on for the logged-in user. password = the one they just typed (checked again by the server). */
export async function enableQuick(user, password) {
  const av = await quickAvailable();
  if (!av.ok) throw new Error(av.reason === 'nolock' ? 'فعّل قفل الشاشة أو البصمة في إعدادات الهاتف أولاً.' : 'هذه الميزة متاحة داخل تطبيق الأندرويد فقط.');
  const res = await authenticate({ countStrikes: false });
  if (res !== 'ok') throw new Error('لم يتم التأكد من البصمة أو قفل الشاشة.');
  const { token } = await post('/api/auth/device/enroll', { password, deviceId: deviceId(), label: navigator.userAgent.slice(0, 50) });
  await writeToken(token);
  setStrikes(0); setInfo({ enabled: true, locked: false, username: user.username, name: user.displayName });
}
export async function disableQuick() {
  const token = await readToken();
  if (token) { try { await post('/api/auth/device/forget', { token, deviceId: deviceId() }); } catch { /* offline: server token expires by itself */ } }
  await dropToken(); setStrikes(0); setInfo({ enabled: false, locked: false });
}
async function lockOut() { // 3 wrong attempts
  const token = await readToken();
  if (token) { try { await post('/api/auth/device/forget', { token, deviceId: deviceId() }); } catch { /* ignore */ } }
  await dropToken(); setInfo({ enabled: true, locked: true }); setStrikes(0);
  try { await post('/api/auth/logout'); } catch { /* ignore */ }
}
/** After a normal password login: if quick unlock was locked out for this same user, turn it back on silently. */
export async function restoreAfterPassword(user, password) {
  const i = quickInfo();
  if (!i.enabled || !i.locked || String(i.username).toLowerCase() !== String(user.username).toLowerCase() || !(await quickAvailable()).ok) return false;
  try { const { token } = await post('/api/auth/device/enroll', { password, deviceId: deviceId(), label: navigator.userAgent.slice(0, 50) }); await writeToken(token); setInfo({ locked: false }); setStrikes(0); return true; }
  catch { return false; }
}
/** Offer to enable it right after a password login (once per user and phone). */
export async function offerQuick(user, password) {
  const i = quickInfo();
  if (!quickSupported() || i.enabled || localStorage.getItem(`cp_quick_asked_${user.username}`) || !(await quickAvailable()).ok) return;
  localStorage.setItem(`cp_quick_asked_${user.username}`, '1');
  // password known (just typed): one tap. Already signed in from a saved session: ask for the password inside the window.
  const pw = password ? null : h('input', { class: 'input', type: 'password', autocomplete: 'current-password', placeholder: 'كلمة المرور الحالية للتأكيد', dir: 'ltr' });
  const r = await modal('الدخول السريع', h('div', null, h('p', null, 'هل تريد فتح التطبيق ببصمة الإصبع أو بقفل الشاشة بدلاً من كلمة المرور؟ يمكنك تغيير ذلك لاحقاً من «حسابي» أو «الإعدادات».'), pw),
    [{ label: 'تفعيل', value: 'ok', cls: 'primary' }, { label: 'لاحقاً', value: null }]);
  if (r !== 'ok') return;
  const used = password || pw?.value;
  if (!used) { toast('أدخل كلمة المرور لتفعيل الميزة', 'warn'); localStorage.removeItem(`cp_quick_asked_${user.username}`); return; }
  try { await enableQuick(user, used); toast('تم تفعيل الدخول بالبصمة / قفل الشاشة', 'ok'); }
  catch (e) { toast(e.message, 'err', 6000); localStorage.removeItem(`cp_quick_asked_${user.username}`); }
}

// ---- the lock screen (boot and coming back to the app) ----
let overlay = null;
export const isLocked = () => !!overlay;
/**
 * Returns the logged-in user after a successful unlock, or null when the password must be used.
 * me: user object when a valid session already exists, else null (a device-login is then performed).
 */
export async function lockScreen(me) {
  const info = quickInfo();
  if (!quickSupported() || !info.enabled || info.locked) return { user: me, usePassword: !me, locked: !!info.locked };
  if (overlay) return new Promise(() => {}); // already showing
  return new Promise((resolve) => {
    const status = h('div', { class: 'muted' }, '');
    const btn = h('button', { class: 'btn big primary', onClick: () => attempt() }, '🔓 فتح بالبصمة أو قفل الشاشة');
    const pw = h('button', { class: 'btn', onClick: () => finish({ user: null, usePassword: true }) }, 'الدخول بكلمة المرور');
    overlay = h('div', { class: 'lock-overlay' }, h('div', { class: 'login' }, h('img', { src: '/icons/icon.svg', alt: '', class: 'logo' }), h('h1', null, 'Chemsou Prime'),
      h('p', { class: 'muted' }, info.name ? `مرحباً ${info.name}` : 'التطبيق مقفل'), btn, status, pw));
    document.body.append(overlay);
    let busy = false;
    const finish = (r) => { overlay?.remove(); overlay = null; resolve(r); };
    async function attempt() {
      if (busy) return; busy = true; status.textContent = '';
      try {
        const res = await authenticate({ onStrike: (n) => { status.textContent = `محاولات خاطئة: ${n} من ${MAX_STRIKES}`; } });
        if (res === 'ok') {
          if (me) return finish({ user: me });
          const token = await readToken();
          if (!token) { await disableQuick(); return finish({ user: null, usePassword: true }); }
          try { const r = await post('/api/auth/device-login', { token, deviceId: deviceId() }); return finish({ user: r.user }); }
          catch (e) {
            if (e instanceof NetError) { status.textContent = 'لا يوجد اتصال بالخادم. حاول لاحقاً أو ادخل بكلمة المرور.'; return; }
            await dropToken(); setInfo({ enabled: true, locked: true }); return finish({ user: null, usePassword: true, expired: true });
          }
        }
        if (res === 'locked') { await lockOut(); return finish({ user: null, usePassword: true, locked: true }); }
        if (res === 'unavailable') { status.textContent = 'لم يعد قفل الشاشة أو البصمة مفعّلاً على الهاتف. ادخل بكلمة المرور.'; return; }
        // cancelled: stay on the lock screen
      } finally { busy = false; }
    }
    setTimeout(attempt, 250); // prompt appears by itself
  });
}

/** Lock again when the app comes back after being away for a minute. cb(result) receives the unlock result. */
export function watchRelock(isLoggedIn, onResult) {
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    if (!hiddenAt || Date.now() - hiddenAt < RELOCK_AFTER_MS || !isLoggedIn() || isLocked()) return;
    hiddenAt = 0;
    const r = await lockScreen(state.user);
    onResult(r);
  });
}

/** «حسابي» / «الإعدادات»: switch quick unlock on / off. */
export function quickCard(afterChange) {
  const body = h('div');
  const render = async () => {
    const i = quickInfo(); const av = await quickAvailable();
    clear(body);
    if (!quickSupported()) {
      body.append(h('div', { class: 'notice warn' }, isApk() ? (isLegacyApk() ? 'تطبيقك قديم ولا يدعم الدخول بالبصمة. نزّل آخر إصدار وثبّته فوق القديم.' : 'تطبيقك لا يحتوي هذه الميزة بعد. حدّث التطبيق إلى آخر إصدار.') : 'الدخول بالبصمة أو قفل الشاشة متاح داخل تطبيق الأندرويد فقط.'),
        isApk() ? h('a', { class: 'btn primary', href: 'https://github.com/sheikhastyleboutique3-glitch/chemsou-prime/releases/latest', target: '_blank', rel: 'noopener' }, '⬇ تنزيل آخر إصدار') : null);
      return;
    }
    if (i.enabled && !i.locked) {
      body.append(h('div', { class: 'notice' }, '✓ مفعّل: يُطلب منك البصمة أو قفل الشاشة عند فتح التطبيق. بعد 3 محاولات خاطئة تلزم كلمة المرور.'),
        h('button', { class: 'btn', onClick: async () => { await disableQuick(); toast('تم إيقاف الدخول السريع', 'ok'); render(); } }, 'إيقاف'));
    } else {
      if (i.locked) body.append(h('div', { class: 'notice warn' }, 'تم تعطيله بعد محاولات خاطئة. سيعود تلقائياً عند دخولك القادم بكلمة المرور.'));
      if (!av.ok) body.append(h('div', { class: 'notice warn' }, 'فعّل قفل الشاشة أو بصمة الإصبع من إعدادات الهاتف أولاً.'));
      const pw = h('input', { class: 'input', type: 'password', placeholder: 'كلمة المرور الحالية للتأكيد', autocomplete: 'current-password', dir: 'ltr' });
      body.append(pw, h('button', { class: 'btn primary', disabled: !av.ok, onClick: async () => {
        if (!pw.value) return toast('أدخل كلمة المرور', 'warn');
        try { await enableQuick(state.user, pw.value); toast('تم التفعيل', 'ok'); afterChange?.(); render(); } catch (e) { toast(e instanceof ApiError ? e.message : e.message, 'err', 6000); }
      } }, '🔓 تفعيل البصمة / قفل الشاشة'));
    }
  };
  render();
  return h('div', { class: 'card' }, h('h3', null, 'الدخول بالبصمة أو قفل الشاشة'), body);
}
