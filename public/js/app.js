import { h, clear, state, toast, debounce, EVENT_AR, $ } from './util.js';
import { get, post, NetError, setUnauthorizedHandler, onConnectivity, onRealtime, startRealtime, stopRealtime, flushQueue, queued, onQueueChange, wipeLocalUserData } from './api.js';
import * as D from './dist.js';
import * as A from './admin.js';
import { labelsView } from './labels.js';
import { resetScanHandlers, holdScans } from './hid.js';
import { resetPersist } from './plist.js';
import { startUpdateChecks, checkForUpdate, versionCard, promptUpdateAtLogin } from './update.js';
import { quickInfo, lockScreen, watchRelock, quickCard, restoreAfterPassword, offerQuick } from './quick.js';
import { stockinView } from './stockin.js';
import { handleRealtimeForNotifications, notificationsCard } from './notify.js';
import { chatHeaderButton, refreshUnread, chatListView, chatThreadView } from './chat.js';
import { initCalls, onCallEvent, endActiveCall, checkPendingCall } from './rtc.js';
import { initPush, stopPush, pushCard } from './push.js';
import { zReportView, sessionListView } from './session.js';

const app = $('#app');
let view = null; // current view handle {refresh, dispose}

function applyTheme() {
  const t = state.theme;
  document.documentElement.dataset.theme = t === 'auto' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : t;
}
function cycleTheme() {
  state.theme = { auto: 'dark', dark: 'light', light: 'auto' }[state.theme]; localStorage.setItem('cp_theme', state.theme); applyTheme();
  toast({ auto: 'السمة: تلقائي', dark: 'السمة: داكن', light: 'السمة: فاتح' }[state.theme]);
}
applyTheme();

// ---------------- login ----------------
function loginScreen() {
  stopRealtime(); clear(app);
  const u = h('input', { class: 'input', placeholder: 'اسم المستخدم', autocomplete: 'username', autocapitalize: 'off', dir: 'ltr', required: '' });
  const p = h('input', { class: 'input', type: 'password', placeholder: 'كلمة المرور', autocomplete: 'current-password', dir: 'ltr', required: '' });
  const err = h('div', { class: 'notice bad', hidden: '' });
  app.append(h('div', { class: 'login' }, h('img', { src: '/icons/icon.svg', alt: '', class: 'logo' }), h('h1', null, 'Chemsou Prime'), h('p', { class: 'muted' }, 'إدارة توزيع الطرود والمستودع'),
    h('form', { class: 'card', onSubmit: async (e) => {
      e.preventDefault(); err.hidden = true;
      try {
        const pw = p.value; const r = await post('/api/auth/login', { username: u.value.trim(), password: pw });
        const back = await restoreAfterPassword(r.user, pw); // locked out earlier: the password brings quick unlock back
        await enter(r.user, { password: back ? null : pw }); if (back) toast('عاد الدخول بالبصمة / قفل الشاشة للعمل', 'ok');
      }
      catch (ex) { err.textContent = ex.message; err.hidden = false; }
    } }, u, p, err, h('button', { class: 'btn big primary' }, 'دخول'))));
  if (quickInfo().locked) err.after?.call(err, h('div', { class: 'notice warn' }, 'بعد 3 محاولات خاطئة يلزم الدخول بكلمة المرور. بعدها يعود الدخول بالبصمة تلقائياً.'));
}

async function enter(user, { password = null } = {}) {
  state.user = user; state.timezone = user.timezone || state.timezone;
  if (user.mustChangePassword) return forcePassword();
  shell(); startRealtime(); initCalls(); refreshUnread(); initPush(); checkPendingCall();
  if (user.role === 'DISTRIBUTOR') flushQueue();
  route();
  // after login / unlock: first the update window, then (once) the offer to use the fingerprint instead of the password
  promptUpdateAtLogin().finally(() => { if (!user.mustChangePassword) offerQuick(user, password); });
}
function forcePassword() {
  clear(app).append(h('div', { class: 'login' }, h('h2', null, 'يجب تغيير كلمة المرور'), h('p', { class: 'muted' }, 'هذه كلمة مرور مؤقتة. اختر كلمة مرور جديدة للمتابعة.'), A.passwordForm(),
    h('button', { class: 'btn', onClick: logout }, 'تسجيل الخروج')));
  document.addEventListener('cp-pw-changed', () => enter(state.user), { once: true });
}
async function logout() { endActiveCall(); await stopPush(); try { await post('/api/auth/logout'); } catch { /* offline: cookie cleared server-side on expiry */ } state.user = null; stopRealtime(); wipeLocalUserData(); loginScreen(); }
setUnauthorizedHandler(() => { if (state.user) { state.user = null; stopRealtime(); toast('انتهت الجلسة، يرجى تسجيل الدخول', 'warn'); loginScreen(); } });

// ---------------- shell ----------------
const NAV = {
  ADMIN: [['🏠', 'الرئيسية', '#/'], ['📥', 'إدخال', '#/stockin'], ['🚚', 'توزيع', '#/assign'], ['📬', 'RECEIVER', '#/receiver'], ['👥', 'الموزعون', '#/distributors'], ['🔎', 'البحث', '#/search'], ['📊', 'التقارير', '#/reports'], ['⚙️', 'الإعدادات', '#/settings']],
  DISTRIBUTOR: [['📦', 'طرودي', '#/'], ['📷', 'سكان', '#/scan'], ['🧾', 'السجل', '#/history'], ['👤', 'حسابي', '#/account']],
};
let main, banner, backBtn;
// Where "back" goes when there is no previous page inside the app (e.g. the app was opened on a deep link).
function parentOf(hash) {
  const [a] = hash.split('/');
  const [, id, sub] = hash.split('/');
  if (a === 'chat' && id) return '#/chat';
  if (a === 'z' && sub) return `#/z/${id}`;
  return { p: '#/', distributor: '#/distributors', z: '#/reports', search: hash.includes('/') ? '#/search' : '#/', list: '#/', mine: '#/' }[a] || '#/';
}
const visited = [location.hash || '#/']; // pages visited inside the app since it was opened
function goBack() { if (visited.length > 1) history.back(); else location.hash = parentOf(location.hash.replace(/^#\/?/, '')); }
function shell() {
  banner = h('div', { class: 'offline-banner', hidden: '' }, 'أنت غير متصل بالإنترنت');
  main = h('main', { class: 'main' });
  const nav = h('nav', { class: 'bottom-nav' }, NAV[state.user.role].map(([i, l, href]) => h('a', { href, 'data-href': href }, h('span', { class: 'ni' }, i), h('span', { class: 'nl' }, l))));
  clear(app).append(
    h('header', { class: 'top' }, h('div', { class: 'brand' }, (backBtn = h('button', { class: 'back-btn', type: 'button', hidden: '', 'aria-label': 'رجوع', onClick: goBack }, '→ رجوع')), h('img', { src: '/icons/icon.svg', alt: '' }), h('strong', null, 'Chemsou Prime')),
      h('div', { class: 'row gap' }, h('span', { class: 'muted who' }, state.user.displayName), chatHeaderButton(), h('button', { class: 'icon-btn', title: 'السمة', onClick: cycleTheme }, '🌓'), h('button', { class: 'icon-btn', title: 'خروج', 'aria-label': 'خروج', onClick: logout }, '⎋'))),
    banner, main, nav);
  paintBanner();
}
function paintBanner() {
  if (!banner) return; const q = state.user?.role === 'DISTRIBUTOR' ? queued().length : 0;
  banner.hidden = state.online && !q;
  banner.textContent = !state.online ? `أنت غير متصل بالإنترنت${q ? ` — ${q} عملية بانتظار المزامنة (غير محفوظة بعد)` : ''}` : `⏳ ${q} عملية بانتظار المزامنة`;
}
onConnectivity(paintBanner); onQueueChange(paintBanner);

// ---------------- router ----------------
const ROUTES = {
  ADMIN: [[/^$/, A.homeView], [/^distributors$/, A.distributorsView], [/^distributor\/(\d+)$/, A.distributorView], [/^assign$/, A.assignView], [/^receiver$/, A.receiverView],
    [/^search(?:\/(.+))?$/, A.searchView], [/^reports$/, A.reportsView], [/^log$/, A.logView], [/^settings$/, A.settingsView], [/^list\/([A-Z_]+)$/, A.listView], [/^labels$/, labelsView], [/^chat$/, chatListView], [/^chat\/(\d+)$/, chatThreadView], [/^stockin$/, stockinView], [/^z\/(\d+)$/, zReportView], [/^z\/(\d+)\/([A-Z_]+)$/, sessionListView]],
  DISTRIBUTOR: [[/^$/, D.homeView], [/^scan$/, D.scanView], [/^p\/(.+)$/, D.parcelView], [/^history$/, D.historyView], [/^account$/, accountView], [/^chat$/, chatThreadView], [/^mine\/(\w+)$/, D.mineView]],
};
async function accountView(root) {
  root.append(h('h2', null, 'حسابي'), h('div', { class: 'card' }, h('div', null, 'الاسم: ', h('strong', null, state.user.displayName)), h('div', null, 'اسم المستخدم: ', h('span', { class: 'mono' }, state.user.username))), A.passwordForm(),
    quickCard(), notificationsCard(), pushCard(), versionCard(), A.scannerTestCard(), h('button', { class: 'btn', onClick: cycleTheme }, '🌓 تغيير السمة'), h('button', { class: 'btn bad', onClick: logout }, 'تسجيل الخروج'));
}

async function route() {
  if (!state.user || state.user.mustChangePassword) return;
  view?.dispose?.(); view = null; resetScanHandlers(); holdScans(true); resetPersist();
  const hash = location.hash.replace(/^#\/?/, '');
  if (backBtn) { backBtn.hidden = hash === ''; backBtn.closest('.top')?.classList.toggle('has-back', hash !== ''); }
  const routes = ROUTES[state.user.role];
  let m, fn;
  for (const [re, f] of routes) { if ((m = re.exec(hash))) { fn = f; break; } }
  document.querySelectorAll('.bottom-nav a').forEach((a) => a.classList.toggle('on', a.dataset.href === (hash ? '#/' + hash.split('/')[0] : '#/')));
  clear(main);
  if (!fn) { location.hash = '#/'; return; }
  const content = clear(h('div')); main.append(content); // clear() makes append() skip empty values
  try { view = (await fn(content, ...m.slice(1).map((x) => (x === undefined ? undefined : decodeURIComponent(x))))) || null; }
  catch (e) { content.append(h('div', { class: 'notice bad' }, e.message), h('button', { class: 'btn', onClick: route }, 'إعادة المحاولة')); }
  finally { holdScans(false); }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', () => {
  const hsh = location.hash || '#/';
  if (visited.length > 1 && visited[visited.length - 2] === hsh) visited.pop(); else if (visited[visited.length - 1] !== hsh) visited.push(hsh);
  route();
});

// ---------------- realtime ----------------
// Refresh the visible screen without disturbing the user: skipped while a dialog/scanner is open or a field is focused.
function canRefresh() {
  if (document.visibilityState !== 'visible' || document.querySelector('.overlay, .scanner-overlay')) return false;
  const a = document.activeElement; return !(a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT'));
}
const refresh = debounce(() => { if (canRefresh()) view?.refresh?.()?.catch?.(() => {}); }, 400);
// Fallback when the live connection drops silently (mobile networks): refresh every 60 s and when the app comes back to the foreground.
setInterval(() => { if (state.user) refresh(); }, 60 * 1000);
document.addEventListener('visibilitychange', () => { if (state.user && document.visibilityState === 'visible') refresh(); });
onRealtime((e) => {
  if (e.type === 'reconnected') checkForUpdate(); // a deploy restarts the server, which reconnects the live stream
  if (!state.user) return;
  if (e.type === 'call') { onCallEvent(e); return; }
  if (e.type === 'chat' || e.type === 'chat_read') { refreshUnread(); if (e.type === 'chat') handleRealtimeForNotifications(e); return; }
  handleRealtimeForNotifications(e); // system notification with the phone's sound + vibration (or in-app notice)
  if (e.type === 'received' && state.user.role === 'ADMIN') { /* refresh only */ }
  refresh();
});

// ---------------- boot ----------------
(async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
  startUpdateChecks();
  let me = null; try { me = (await get('/api/auth/me')).user; } catch (e) { void (e instanceof NetError); }
  // Quick unlock on: the app is locked in front of everything (even with a valid session) until fingerprint / screen lock.
  const q = quickInfo();
  if (q.enabled && !q.locked) {
    const r = await lockScreen(me);
    if (r.user) return enter(r.user);
    return loginScreen();
  }
  if (me) return enter(me);
  loginScreen();
})();
// Coming back to the app after a minute away asks for the unlock again.
watchRelock(() => !!state.user, (r) => { if (r.user) return; state.user = null; stopRealtime(); loginScreen(); });
