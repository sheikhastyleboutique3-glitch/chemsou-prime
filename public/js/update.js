import { h, clear, toast, modal } from './util.js';
import { icon } from './icons.js';

// Automatic updates.
// 1) Web app: the server reports its deployed version. When it changes, the page reloads itself as soon as it is safe
//    (no scanner / dialog open, nothing being typed). Unsaved offline actions and the RECEIVER list live in localStorage,
//    so a reload never loses them.
// 2) Android APK: the APK identifies its build number in the user agent ("ChemsouPrimeApk/N"). If a newer APK has been
//    published on GitHub Releases, a banner offers the download.

let current = null, pendingReload = false, banner = null;
// APK #5 and newer put "ChemsouPrimeApk/N" in the user agent. Older shells have no marker but are an Android WebView ("; wv)"):
// they are treated as build 1 so they are also told to update.
const marked = () => +((/ChemsouPrimeApk\/(\d+)/.exec(navigator.userAgent) || [])[1] || 0);
const legacyShell = () => !marked() && /; wv\)/.test(navigator.userAgent) && /Android/.test(navigator.userAgent);
const apkBuild = () => marked() || (legacyShell() ? 1 : 0);
export const isApk = () => apkBuild() > 0;
export const isLegacyApk = () => legacyShell();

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

let latest = null;
async function fetchVersion(fresh = false) {
  const r = await fetch(`/api/version?t=${Date.now()}${fresh ? '&fresh=1' : ''}`, { cache: 'no-store', credentials: 'same-origin' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  latest = await r.json(); return latest;
}
// ---- what to do when a newer APK exists (chosen in «حسابي»): ask at every login / remind once a day / update by itself / stay silent ----
export const UPDATE_PREFS = [['ask', 'اسألني عند كل دخول (الآن أو لاحقاً)'], ['daily', 'ذكّرني مرة في اليوم'], ['auto', 'حدّث تلقائياً عند الدخول'], ['off', 'لا تنبّهني']];
export const updatePref = () => { const p = localStorage.getItem('cp_update_pref'); return UPDATE_PREFS.some(([k]) => k === p) ? p : 'ask'; };
let promptedThisLaunch = false; let launchBuild = null; // newest APK build known when the app was opened
/** Called right after a login / unlock. Shows the "update now or later" window for a newer APK. */
export async function promptUpdateAtLogin() {
  if (promptedThisLaunch || !apkBuild()) return; promptedThisLaunch = true;
  let v; try { v = await fetchVersion(true); } catch { return; }
  const pref = updatePref(); launchBuild = Math.max(apkBuild(), v.apk?.build || 0); if (pref === 'off') return;
  const mine = apkBuild();
  if (!v.apk || v.apk.build <= mine) return;
  if (pref === 'daily' && Date.now() - (+localStorage.getItem('cp_update_asked_at') || 0) < 24 * 3600 * 1000) return;
  if (pref === 'auto') { toast('جارٍ تحديث التطبيق تلقائياً…', 'info', 3000); return installApk(v.apk); }
  localStorage.setItem('cp_update_asked_at', String(Date.now()));
  const r = await modal('يتوفر تحديث للتطبيق', h('div', { class: 'update-body' },
    h('div', { class: 'update-hero' }, h('span', { class: 'pulse' }), icon('download')),
    h('p', { class: 'update-ver' }, `الإصدار الجديد #${v.apk.build}`, h('span', { class: 'muted' }, legacyShell() ? ' (تطبيقك قديم)' : ` (أنت على #${mine})`)),
    h('p', { class: 'muted small' }, 'التحديث يحمّل الملف ثم تظهر شاشة التثبيت من أندرويد. يمكنك تغيير هذا التنبيه من «حسابي».')),
    [{ label: 'تحديث الآن', value: 'now', cls: 'primary' }, { label: 'لاحقاً', value: 'later' }], { cls: 'update-window' });
  if (r === 'now') await installApk(v.apk);
}

export async function checkForUpdate() {
  let v;
  try { v = await fetchVersion(); } catch { return; }
  if (current === null) current = v.version;
  else if (v.version !== current) reloadWhenSafe();
  const mine = apkBuild();
  // the login window ("now / later") already told the user: no second banner on top of it during the same launch
  if (mine && v.apk && v.apk.build > mine && updatePref() !== 'off' && launchBuild !== null && v.apk.build > launchBuild && !document.querySelector('.overlay') && localStorage.getItem('cp_apk_dismiss') !== String(v.apk.build) && !pendingReload) {
    showBanner(h('div', { class: 'update-banner' },
      h('div', null, h('strong', null, `إصدار جديد من التطبيق (#${v.apk.build})`), h('div', { class: 'small' }, 'اضغط «تحديث» ثم «تثبيت» في شاشة أندرويد.')),
      h('div', { class: 'row gap' }, h('button', { class: 'btn small primary', onClick: () => installApk(v.apk) }, 'تحديث'),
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

// ---- APK update from inside the app ----
const updater = () => window.Capacitor?.Plugins?.ApkUpdater || null; // present from APK #6 on
export async function installApk(apk) {
  const u = updater();
  if (!u) { location.href = apk.url; return; } // older APK or browser: the system downloads the file, then tap it to install
  try {
    const info = await u.info();
    if (!info.canInstall) {
      toast('اسمح للتطبيق بتثبيت التحديثات (مرة واحدة فقط)، ثم ارجع واضغط «تحديث» مرة أخرى.', 'warn', 7000);
      await u.openInstallPermission(); return;
    }
    const bar = h('div', { class: 'progress' }, h('div', { class: 'progress-fill', style: 'width:0%' }));
    const label = h('div', null, 'جارٍ تحميل التحديث… 0%');
    const ov = h('div', { class: 'overlay' }, h('div', { class: 'sheet' }, h('h3', null, `تحديث التطبيق إلى #${apk.build}`), label, bar, h('p', { class: 'muted small' }, 'بعد التحميل ستظهر شاشة التثبيت من أندرويد: اضغط «تثبيت». تبقى مسجلاً بعد التحديث.')));
    document.body.append(ov);
    const handle = await u.addListener('progress', (e) => { bar.firstChild.style.width = `${e.percent}%`; label.textContent = `جارٍ تحميل التحديث… ${e.percent}%`; });
    try { await u.downloadAndInstall({ url: apk.url }); label.textContent = 'اكتمل التحميل. اضغط «تثبيت» في شاشة أندرويد.'; setTimeout(() => ov.remove(), 4000); }
    catch (e) { ov.remove(); if (e.code === 'NEEDS_PERMISSION') { await u.openInstallPermission(); toast('اسمح بالتثبيت ثم حاول مرة أخرى', 'warn', 6000); } else toast(e.message || 'فشل التحديث', 'err', 6000); }
    finally { handle?.remove?.(); }
  } catch (e) { toast(e.message || 'فشل التحديث', 'err', 6000); }
}

/** Card for «حسابي» / «الإعدادات»: installed version, latest available, check button. */
export function versionCard() {
  const body = h('div');
  const render = (v, checking = false) => {
    const mine = apkBuild();
    const newer = mine && v?.apk && v.apk.build > mine;
    clear(body).append(
      h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'التطبيق المثبت'), h('span', null, legacyShell() ? 'APK قديم (قبل #5)' : mine ? `APK #${mine}` : 'الموقع (المتصفح)')),
      h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'إصدار الخادم'), h('span', { class: 'mono' }, v?.version || '—')),
      mine ? h('div', { class: 'kv' }, h('span', { class: 'muted' }, 'آخر APK متاح'), h('span', null, v?.apk ? `#${v.apk.build}` : '—')) : null,
      newer ? h('button', { class: 'btn big primary', onClick: () => installApk(v.apk) }, `⬇ تحديث إلى #${v.apk.build}`)
        : h('p', { class: 'muted' }, mine ? 'التطبيق محدّث ✓ (الشاشات والميزات تتحدّث تلقائياً من الخادم)' : 'الموقع يتحدّث تلقائياً.'),
      h('label', { class: 'muted small' }, 'عند وجود تحديث جديد:'),
      h('select', { class: 'input', onChange: (e) => { localStorage.setItem('cp_update_pref', e.target.value); toast('تم الحفظ', 'ok'); } }, UPDATE_PREFS.map(([k, l]) => h('option', { value: k, selected: updatePref() === k }, l))),
      h('button', { class: 'btn', disabled: checking, onClick: async () => { render(v, true); try { const nv = await fetchVersion(true); render(nv); toast(nv.apk && mine && nv.apk.build > mine ? 'يتوفر تحديث' : 'لا يوجد تحديث جديد', 'ok'); } catch { render(v); toast('تعذر الاتصال بالخادم', 'err'); } } }, checking ? 'جارٍ التحقق…' : '🔄 التحقق من التحديثات'));
  };
  render(latest); if (!latest) fetchVersion().then(render).catch(() => {});
  return h('div', { class: 'card' }, h('h3', null, 'الإصدار والتحديثات'), body);
}
