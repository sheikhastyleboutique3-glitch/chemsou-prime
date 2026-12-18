import { h } from './util.js';

// Automatic updates.
// 1) Web app: the server reports its deployed version. When it changes, the page reloads itself as soon as it is safe
//    (no scanner / dialog open, nothing being typed). Unsaved offline actions and the RECEIVER list live in localStorage,
//    so a reload never loses them.
// 2) Android APK: the APK identifies its build number in the user agent ("ChemsouPrimeApk/N"). If a newer APK has been
//    published on GitHub Releases, a banner offers the download.

let current = null, pendingReload = false, banner = null;
const apkBuild = () => +((/ChemsouPrimeApk\/(\d+)/.exec(navigator.userAgent) || [])[1] || 0);
export const isApk = () => apkBuild() > 0;

function busy() {
  if (document.querySelector('.scanner-overlay, .overlay')) return true;
  const a = document.activeElement;
  return !!(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && a.value);
}
function showBanner(node) {
  banner?.remove();
  banner = node; document.body.append(node);
}
function reloadWhenSafe() {
  pendingReload = true;
  if (!busy()) { location.reload(); return; }
  showBanner(h('div', { class: 'update-banner' }, 'يتوفر تحديث للتطبيق ', h('button', { class: 'btn small primary', onClick: () => location.reload() }, 'تحديث الآن')));
}

export async function checkForUpdate() {
  let v;
  try { const r = await fetch(`/api/version?t=${Date.now()}`, { cache: 'no-store', credentials: 'same-origin' }); if (!r.ok) return; v = await r.json(); } catch { return; }
  if (current === null) current = v.version;
  else if (v.version !== current) reloadWhenSafe();
  const mine = apkBuild();
  if (mine && v.apk && v.apk.build > mine && localStorage.getItem('cp_apk_dismiss') !== String(v.apk.build) && !pendingReload) {
    showBanner(h('div', { class: 'update-banner' },
      h('div', null, h('strong', null, `إصدار جديد من التطبيق (#${v.apk.build})`), h('div', { class: 'small' }, 'حمّل الملف وثبّته فوق التطبيق الحالي.')),
      h('div', { class: 'row gap' }, h('a', { class: 'btn small primary', href: v.apk.url, target: '_blank', rel: 'noopener' }, 'تحميل'),
        h('button', { class: 'btn small', onClick: () => { localStorage.setItem('cp_apk_dismiss', String(v.apk.build)); banner?.remove(); } }, 'لاحقاً'))));
  }
}

export function startUpdateChecks() {
  checkForUpdate();
  setInterval(checkForUpdate, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
  // a pending reload happens as soon as the user closes the scanner / dialog
  setInterval(() => { if (pendingReload && !busy()) location.reload(); }, 3000);
}
