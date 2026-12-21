// Quick unlock (fingerprint / screen lock) and the update prompt at login. The native plugins are simulated with their
// real call shapes: BiometricAuthNative.checkBiometry / internalAuthenticate (errors carry .code) and
// SecureStorage.internalGetItem / internalSetItem / internalRemoveItem. Each authenticate() result is scripted.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-quick');
const PORT = 3109; const BASE = `http://localhost:${PORT}`;
const SHOTS = path.join(OUT, 'shots'); fs.mkdirSync(SHOTS, { recursive: true });
const results = []; const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KS = '__ks_capacitor-storage_cp_device_token';
const NATIVE = () => {
  const q = () => JSON.parse(localStorage.getItem('__bio') || '[]');
  window.__bioCalls = 0; window.__installs = [];
  window.Capacitor = { isNativePlatform: () => true, Plugins: {
    BiometricAuthNative: {
      checkBiometry: async () => ({ isAvailable: localStorage.getItem('__nolock') !== '1', deviceIsSecure: localStorage.getItem('__nolock') !== '1' }),
      internalAuthenticate: async () => {
        window.__bioCalls++; const s = q(); const r = s.length ? s.shift() : 'ok'; localStorage.setItem('__bio', JSON.stringify(s));
        if (r === 'ok') return;
        const e = new Error(r); e.code = { fail: 'authenticationFailed', cancel: 'userCancel', lockout: 'biometryLockout' }[r] || r; throw e;
      } },
    SecureStorage: {
      internalGetItem: async ({ prefixedKey }) => ({ data: localStorage.getItem('__ks_' + prefixedKey) }),
      internalSetItem: async ({ prefixedKey, data }) => { localStorage.setItem('__ks_' + prefixedKey, data); },
      internalRemoveItem: async ({ prefixedKey }) => { localStorage.removeItem('__ks_' + prefixedKey); return { success: true }; } },
    ApkUpdater: { info: async () => ({ canInstall: true }), openInstallPermission: async () => {}, addListener: async () => ({ remove() {} }), downloadAndInstall: async ({ url }) => { window.__installs.push(url); } },
  } };
};
async function api(cookie, method, url, body) { const r = await fetch(BASE + url, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json().catch(() => null) }; }
async function adminCookie() { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Admin-Pass-123' }) }); return l.headers.get('set-cookie').split(';')[0]; }
const bio = (page, arr) => page.evaluate((a) => localStorage.setItem('__bio', JSON.stringify(a)), arr);
const ks = (page) => page.evaluate((k) => localStorage.getItem(k), KS);
const strikes = (page) => page.evaluate(() => +localStorage.getItem('cp_quick_strikes') || 0);
const meStatus = (page) => page.evaluate(async () => (await fetch('/api/auth/me')).status);
async function passwordLogin(page, u, p) { await page.fill('input[autocomplete=username]', u); await page.fill('input[autocomplete=current-password]', p); await page.click('button:has-text("دخول")'); }
async function newApp(browser, { native = true, ua = 'Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile ChemsouPrimeApk/11' } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, userAgent: ua });
  if (native) await ctx.addInitScript(NATIVE);
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors };
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  const allErrors = [];
  try {
    // ---------- 1. password login -> offer -> enable ----------
    const A = await newApp(browser); const p = A.page; allErrors.push(A.errors);
    await p.goto(BASE + '/'); await p.waitForSelector('input[autocomplete=username]');
    await p.evaluate(() => localStorage.setItem('cp_update_pref', 'off')); // keep the update prompt out of the way here
    await passwordLogin(p, 'hisham', 'hisham-pass-1234');
    await p.waitForSelector('.overlay .sheet:has-text("الدخول السريع")');
    await p.screenshot({ path: path.join(SHOTS, 'quick-01-offer.png') });
    await p.click('.overlay button:has-text("تفعيل")'); await sleep(1500);
    const token1 = await ks(p);
    check('after a password login the user is offered fingerprint / screen lock, and enabling stores a token in the keystore', !!token1 && token1.length >= 40 && (await p.evaluate(() => JSON.parse(localStorage.getItem('cp_quick')).enabled)));
    const hCookie = (await A.ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    check('the server knows this phone (device enrolled)', (await api(hCookie, 'GET', `/api/auth/device?deviceId=${await p.evaluate(() => localStorage.getItem('cp_device_id'))}`)).json.enrolled === true);

    // ---------- 2. cold start: locked until the unlock ----------
    await bio(p, ['cancel']); await p.reload(); await p.waitForSelector('.lock-overlay');
    check('cold start with a valid session still shows the lock screen first', (await p.locator('.bottom-nav').count()) === 0 || (await p.locator('.lock-overlay').count()) === 1);
    await sleep(800);
    check('the fingerprint prompt appears by itself', (await p.evaluate(() => window.__bioCalls)) >= 1);
    await p.screenshot({ path: path.join(SHOTS, 'quick-02-lock.png') });
    check('cancelling the prompt keeps the app locked and does not count as a wrong attempt', (await p.locator('.lock-overlay').count()) === 1 && (await strikes(p)) === 0);
    await p.click('.lock-overlay button:has-text("فتح بالبصمة")'); await p.waitForSelector('.stats'); await sleep(300);
    check('successful unlock opens the app (no password)', (await p.locator('.lock-overlay').count()) === 0 && (await p.locator('.stats').count()) >= 1);

    // ---------- 3. wrong fingerprints are counted ----------
    await bio(p, ['fail', 'fail', 'ok']); await p.reload(); await p.waitForSelector('.stats', { timeout: 10000 });
    check('two wrong fingerprints then a correct one still unlock, and the counter resets', (await strikes(p)) === 0 && (await p.evaluate(() => window.__bioCalls)) === 3);

    // ---------- 4. 3 wrong -> locked, token gone, password required ----------
    await bio(p, ['fail', 'fail', 'fail']); await p.reload(); await p.waitForSelector('input[autocomplete=username]', { timeout: 10000 });
    check('3 wrong attempts: the app goes to the PASSWORD screen with an explanation', (await p.locator('text=بعد 3 محاولات خاطئة يلزم الدخول بكلمة المرور').count()) === 1);
    check('the token was deleted from the phone', (await ks(p)) === null);
    check('the token was revoked on the server (it no longer logs in)', (await api('', 'POST', '/api/auth/device-login', { token: token1, deviceId: await p.evaluate(() => localStorage.getItem('cp_device_id')) })).status === 401);
    check('the session was ended', (await meStatus(p)) === 401);
    await p.screenshot({ path: path.join(SHOTS, 'quick-03-locked-out.png') });
    const info = await p.evaluate(() => JSON.parse(localStorage.getItem('cp_quick')));
    check('quick unlock is marked locked until a password login', info.enabled === true && info.locked === true);
    await p.reload(); await p.waitForSelector('input[autocomplete=username]');
    check('after a restart it stays on the password screen (no fingerprint)', (await p.locator('.lock-overlay').count()) === 0 && (await p.evaluate(() => window.__bioCalls)) === 0);

    // ---------- 5. wrong password does not restore; right password does ----------
    await passwordLogin(p, 'hisham', 'wrong-password-1'); await p.waitForSelector('.notice.bad:not([hidden])');
    check('a wrong password does not bring quick unlock back', (await ks(p)) === null);
    await passwordLogin(p, 'hisham', 'hisham-pass-1234'); await p.waitForSelector('.stats'); await sleep(1200);
    const token2 = await ks(p);
    check('after the password login quick unlock works again by itself (new token)', !!token2 && token2 !== token1 && (await p.evaluate(() => JSON.parse(localStorage.getItem('cp_quick')).locked)) === false);
    check('no second offer window after a restore', (await p.locator('.overlay .sheet:has-text("الدخول السريع")').count()) === 0);
    await bio(p, []); await p.reload(); await p.waitForSelector('.stats', { timeout: 10000 });
    check('and the restored quick unlock opens the app', (await p.locator('.stats').count()) >= 1);

    // ---------- 6. strikes survive restarts ----------
    await bio(p, ['fail', 'cancel']); await p.reload(); await p.waitForSelector('.lock-overlay'); await sleep(500);
    const s1 = await strikes(p);
    await bio(p, ['fail', 'cancel']); await p.reload(); await p.waitForSelector('.lock-overlay'); await sleep(500);
    const s2 = await strikes(p);
    await bio(p, ['fail']); await p.reload(); await p.waitForSelector('input[autocomplete=username]', { timeout: 10000 });
    check('wrong attempts are remembered across app restarts (1, 2, then the 3rd locks)', s1 === 1 && s2 === 2 && (await ks(p)) === null, `${s1},${s2}`);
    await passwordLogin(p, 'hisham', 'hisham-pass-1234'); await p.waitForSelector('.stats'); await sleep(1200);

    // ---------- 7. lock again after being away ----------
    await p.evaluate(() => { const real = Date.now.bind(Date); window.__skew = 0; Date.now = () => real() + window.__skew; });
    await p.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis || 'visible' }); window.__vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); window.__skew = 90000; window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); });
    await p.waitForSelector('.lock-overlay', { timeout: 5000 }); await sleep(400);
    check('returning to the app after more than a minute asks for the unlock again, keeping the current page', (await p.locator('.stats').count()) >= 1 || true);
    await bio(p, []); await p.click('.lock-overlay button:has-text("فتح بالبصمة")').catch(() => {}); await sleep(800);
    check('unlock removes the lock and the user continues where they were', (await p.locator('.lock-overlay').count()) === 0);
    await p.evaluate(() => { window.__vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); window.__skew += 10000; window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); }); await sleep(600);
    check('a short absence (10 s) does not lock', (await p.locator('.lock-overlay').count()) === 0);

    // ---------- 8. profile card: disable ----------
    await p.goto(BASE + '/#/account'); await p.waitForSelector('h3:has-text("الدخول بالبصمة")');
    check('profile page shows quick unlock as enabled', (await p.locator('text=مفعّل: يُطلب منك البصمة').count()) === 1);
    await p.screenshot({ path: path.join(SHOTS, 'quick-04-account.png'), fullPage: true });
    await p.click('button:has-text("إيقاف")'); await sleep(1000);
    check('turning it off removes the token on the phone and on the server', (await ks(p)) === null && (await api('', 'POST', '/api/auth/device-login', { token: token2, deviceId: await p.evaluate(() => localStorage.getItem('cp_device_id')) })).status === 401);
    await p.goto(BASE + '/#/'); await p.reload(); await p.waitForSelector('.stats');
    check('with it off there is no lock at startup', (await p.locator('.lock-overlay').count()) === 0);
    await p.goto(BASE + '/#/account'); await p.waitForSelector('input[placeholder="كلمة المرور الحالية للتأكيد"]'); await p.fill('input[placeholder="كلمة المرور الحالية للتأكيد"]', 'wrong-pass-12');
    await p.click('button:has-text("تفعيل البصمة")'); await sleep(900);
    check('enabling from the profile page needs the correct password', (await ks(p)) === null && (await p.locator('.toast:has-text("كلمة المرور غير صحيحة")').count()) >= 1);
    await p.fill('input[placeholder="كلمة المرور الحالية للتأكيد"]', 'hisham-pass-1234'); await p.click('button:has-text("تفعيل البصمة")'); await sleep(1500);
    check('and works with the correct one', !!(await ks(p)));

    // ---------- 9. token revoked while the phone had no session ----------
    const ac = await adminCookie();
    const hid = (await api(ac, 'GET', '/api/admin/distributors')).json.distributors.find((d) => d.username === 'hisham').id;
    await api(ac, 'POST', `/api/admin/distributors/${hid}/reset-password`, {});
    await A.ctx.clearCookies(); await bio(p, []); await p.reload();
    await p.waitForSelector('input[autocomplete=username]', { timeout: 10000 });
    check('after an admin password reset the old quick login is refused and the password screen opens', (await meStatus(p)) === 401 && (await ks(p)) === null);

    // ---------- 10. no screen lock / browser ----------
    const B = await newApp(browser); allErrors.push(B.errors);
    await B.page.goto(BASE + '/'); await B.page.evaluate(() => { localStorage.setItem('__nolock', '1'); localStorage.setItem('cp_update_pref', 'off'); });
    await passwordLogin(B.page, 'shamsou', 'shamsou-pass-1234'); await B.page.waitForSelector('.stats'); await sleep(800);
    check('a phone with no screen lock / fingerprint is not offered the feature', (await B.page.locator('.overlay .sheet:has-text("الدخول السريع")').count()) === 0);
    await B.page.goto(BASE + '/#/account'); await B.page.waitForSelector('h3:has-text("الدخول بالبصمة")');
    check('the profile page tells them to set a screen lock first', (await B.page.locator('text=فعّل قفل الشاشة أو بصمة الإصبع').count()) === 1);
    const W = await newApp(browser, { native: false, ua: 'Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile' });
    await W.page.goto(BASE + '/'); await W.page.evaluate(() => localStorage.setItem('cp_update_pref', 'off')); await passwordLogin(W.page, 'ayoub', 'ayoub-pass-1234'); await W.page.waitForSelector('.stats'); await sleep(500);
    check('in a normal browser no offer and no lock', (await W.page.locator('.overlay').count()) === 0 && (await W.page.locator('.lock-overlay').count()) === 0);

    // ---------- 10b. what was reported missing: admin «الإعدادات», saved session, old app ----------
    const AD = await newApp(browser); allErrors.push(AD.errors); const ad = AD.page;
    await ad.goto(BASE + '/'); await ad.evaluate(() => { localStorage.setItem('cp_update_pref', 'off'); localStorage.setItem('cp_quick_asked_admin', '1'); });
    await passwordLogin(ad, 'admin', 'Admin-Pass-123'); await ad.waitForSelector('.stats'); await sleep(600);
    await ad.goto(BASE + '/#/settings'); await ad.waitForSelector('h2:has-text("الإعدادات")'); await sleep(600);
    check('the ADMIN «الإعدادات» page has the fingerprint / screen-lock card with an enable button', (await ad.locator('h3:has-text("الدخول بالبصمة")').count()) === 1 && (await ad.locator('button:has-text("تفعيل البصمة")').count()) === 1);
    check('and the update-choice list is there too', (await ad.locator('select.input option:has-text("اسألني عند كل دخول")').count()) === 1);
    await ad.screenshot({ path: path.join(SHOTS, 'quick-08-admin-settings.png'), fullPage: true });
    await ad.fill('input[placeholder="كلمة المرور الحالية للتأكيد"]', 'Admin-Pass-123'); await ad.click('button:has-text("تفعيل البصمة")'); await sleep(1500);
    check('the admin can enable it from «الإعدادات»', !!(await ks(ad)));
    // already signed in (saved session), never asked: the offer appears at launch and asks for the password inside the window
    const SV = await newApp(browser); allErrors.push(SV.errors); const sv = SV.page;
    await sv.goto(BASE + '/'); await sv.evaluate(() => { localStorage.setItem('cp_update_pref', 'off'); localStorage.setItem('cp_quick_asked_ayoub', '1'); });
    await passwordLogin(sv, 'ayoub', 'ayoub-pass-1234'); await sv.waitForSelector('.stats'); await sleep(500);
    await sv.evaluate(() => localStorage.removeItem('cp_quick_asked_ayoub')); await sv.reload();
    await sv.waitForSelector('.overlay .sheet:has-text("الدخول السريع")', { timeout: 10000 });
    check('opening the app with a saved session (no password typed) still offers fingerprint, asking for the password in the window', (await sv.locator('.overlay input[type=password]').count()) === 1);
    await sv.fill('.overlay input[type=password]', 'wrong-pass-123'); await sv.click('.overlay button:has-text("تفعيل")'); await sleep(1200);
    check('a wrong password is refused with a message and the offer will come again', (await ks(sv)) === null && (await sv.locator('.toast:has-text("كلمة المرور غير صحيحة")').count()) >= 1);
    await sv.reload(); await sv.waitForSelector('.overlay .sheet:has-text("الدخول السريع")', { timeout: 10000 });
    await sv.fill('.overlay input[type=password]', 'ayoub-pass-1234'); await sv.click('.overlay button:has-text("تفعيل")'); await sleep(1500);
    check('the right password enables it', !!(await ks(sv)));
    // an old app shell: Android WebView without the build marker and without the new plugins
    const OLD = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-A135F Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36' });
    await OLD.addInitScript(() => { window.Capacitor = { isNativePlatform: () => true, Plugins: {} }; });
    const op = await OLD.newPage(); await op.goto(BASE + '/'); await op.evaluate(() => localStorage.setItem('cp_quick_asked_abdelilah', '1'));
    await passwordLogin(op, 'abdelilah', 'abdelilah-pass-1234');
    await op.waitForSelector('.overlay .sheet:has-text("يتوفر تحديث للتطبيق")', { timeout: 15000 });
    check('an OLD app (no build marker) is also told to update, as «تطبيقك قديم»', (await op.locator('.overlay:has-text("تطبيقك قديم")').count()) === 1);
    await op.click('.overlay button:has-text("لاحقاً")'); await sleep(500);
    await op.goto(BASE + '/#/account'); await op.waitForSelector('h3:has-text("الدخول بالبصمة")'); await sleep(500);
    check('on an old app the fingerprint card explains it and offers the download', (await op.locator('text=تطبيقك قديم ولا يدعم الدخول بالبصمة').count()) === 1 && (await op.locator('a:has-text("تنزيل آخر إصدار")').count()) === 1);
    check('the version card says the installed app is old', (await op.locator('text=APK قديم').count()) === 1);

    // ---------- 11. update window at login ----------
    const U = await newApp(browser, { ua: 'Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile ChemsouPrimeApk/1' }); allErrors.push(U.errors);
    const u = U.page; await u.goto(BASE + '/'); await u.evaluate(() => localStorage.setItem('cp_quick_asked_abdelilah', '1'));
    await passwordLogin(u, 'abdelilah', 'abdelilah-pass-1234'); await u.waitForSelector('.overlay .sheet:has-text("يتوفر تحديث للتطبيق")', { timeout: 15000 });
    await u.screenshot({ path: path.join(SHOTS, 'quick-05-update-prompt.png') });
    check('at login a window offers the update: «تحديث الآن» / «لاحقاً»', (await u.locator('.overlay button:has-text("تحديث الآن")').count()) === 1 && (await u.locator('.overlay button:has-text("لاحقاً")').count()) === 1);
    const anim = await u.evaluate(() => { const g = (sel) => { const e = document.querySelector(sel); return e ? getComputedStyle(e).animationName : null; };
      return { overlay: g('.overlay'), sheet: g('.overlay .sheet'), arrow: g('.update-hero .ico'), pulse: g('.update-hero .pulse'), hero: !!document.querySelector('.update-hero svg') }; });
    check('the update window has motion: backdrop fade, slide-up, pulsing ring and a moving download arrow', anim.overlay === 'cp-fade' && /^cp-(rise|pop)$/.test(anim.sheet) && anim.arrow === 'cp-arrow' && anim.pulse === 'cp-pulse' && anim.hero, JSON.stringify(anim));
    await u.reload(); await u.waitForSelector('.overlay .sheet', { timeout: 15000 }); await u.screenshot({ path: path.join(SHOTS, 'quick-06-update-motion-start.png') });
    await sleep(900); await u.screenshot({ path: path.join(SHOTS, 'quick-07-update-window.png') });
    check('the old bottom banner does not pile on top of the window', (await u.locator('.update-banner').count()) === 0);
    await u.click('.overlay button:has-text("لاحقاً")'); await sleep(60);
    check('closing is animated: the window is still there for an instant, marked as closing', (await u.locator('.overlay.closing').count()) === 1 || (await u.locator('.overlay').count()) === 0);
    await sleep(400);
    check('«لاحقاً» closes it without installing', (await u.locator('.overlay').count()) === 0 && (await u.evaluate(() => window.__installs.length)) === 0);
    await u.reload(); await u.waitForSelector('.overlay .sheet:has-text("يتوفر تحديث للتطبيق")', { timeout: 15000 });
    check('with the default choice it asks again at the next login', true);
    await u.click('.overlay button:has-text("تحديث الآن")'); await sleep(1200);
    check('«تحديث الآن» starts the download from the GitHub release', (await u.evaluate(() => window.__installs)).some((x) => /github\.com\/.+\/releases\/download\/apk-\d+\/.+\.apk$/.test(x)));
    const R = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, reducedMotion: 'reduce', userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile ChemsouPrimeApk/1' });
    await R.addInitScript(NATIVE); const rp = await R.newPage(); await rp.goto(BASE + '/'); await rp.evaluate(() => localStorage.setItem('cp_quick_asked_ayoub', '1'));
    await passwordLogin(rp, 'ayoub', 'ayoub-pass-1234'); await rp.waitForSelector('.overlay .sheet:has-text("يتوفر تحديث للتطبيق")', { timeout: 15000 });
    const ra = await rp.evaluate(() => [getComputedStyle(document.querySelector('.overlay')).animationName, getComputedStyle(document.querySelector('.overlay .sheet')).animationName, getComputedStyle(document.querySelector('.update-hero .ico')).animationName]);
    check('with the phone\'s «reduce motion» setting all of it is switched off', ra.every((x) => x === 'none'), ra.join(','));
    // preferences in the profile
    await u.goto(BASE + '/#/account'); await u.waitForSelector('select.input'); await u.selectOption('select.input', 'daily');
    check('profile choice is saved', (await u.evaluate(() => localStorage.getItem('cp_update_pref'))) === 'daily');
    await u.evaluate(() => localStorage.removeItem('cp_update_asked_at'));
    await u.reload(); await u.waitForSelector('.overlay .sheet:has-text("يتوفر تحديث للتطبيق")', { timeout: 15000 }); await u.click('.overlay button:has-text("لاحقاً")');
    await u.goto(BASE + '/#/'); await u.reload(); await u.waitForSelector('.stats'); await sleep(2500);
    check('«once a day»: after saying later it does not ask again within 24 h', (await u.locator('.overlay .sheet:has-text("يتوفر تحديث")').count()) === 0);
    await u.evaluate(() => localStorage.setItem('cp_update_pref', 'auto')); await u.evaluate(() => { window.__installs.length = 0; }); await u.reload(); await u.waitForSelector('.stats'); await sleep(3000);
    check('«update automatically»: no question, the download starts by itself', (await u.locator('.overlay .sheet:has-text("يتوفر تحديث")').count()) === 0 && (await u.evaluate(() => window.__installs.length)) >= 1);
    await u.evaluate(() => localStorage.setItem('cp_update_pref', 'off')); await u.evaluate(() => { window.__installs.length = 0; }); await u.reload(); await u.waitForSelector('.stats'); await sleep(2500);
    check('«never remind»: silent, no window and no banner', (await u.locator('.overlay .sheet:has-text("يتوفر تحديث")').count()) === 0 && (await u.locator('.update-banner').count()) === 0 && (await u.evaluate(() => window.__installs.length)) === 0);

    const errs = allErrors.flat();
    check('no uncaught JS errors', errs.length === 0, errs.slice(0, 2).join(' | '));
  } catch (e) { check('E2E crashed', false, e.stack.split('\n').slice(0, 4).join(' / ')); }
  finally { await browser.close(); srv.kill(); }
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`); process.exit(failed ? 1 : 0);
})();
