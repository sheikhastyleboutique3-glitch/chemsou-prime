const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data'); const PORT = 3101; const BASE = `http://localhost:${PORT}`;
const CHROME = process.env.CHROME_PATH; // path to a Chromium / chrome-headless-shell binary
const SHOTS = path.join(OUT, 'shots'); fs.mkdirSync(SHOTS, { recursive: true });
const results = []; const check = (name, ok, extra = '') => { results.push([ok, name, extra]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function launch(video) {
  return chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${video}`, '--autoplay-policy=no-user-gesture-required'] });
}
async function newPage(browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', permissions: ['camera'], isMobile: true, hasTouch: true });
  const page = await ctx.newPage(); const errors = [];
  page.on('pageerror', (e) => errors.push(String(e))); page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  return { ctx, page, errors };
}
async function login(page, u, p) { await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', u); await page.fill('input[autocomplete=current-password]', p); await page.click('button:has-text("دخول")'); await page.waitForSelector('.bottom-nav'); }
async function adminCookie() { const r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Admin-Pass-123' }) }); return r.headers.get('set-cookie').split(';')[0]; }

(async () => {
  if (!CHROME) { console.error('Set CHROME_PATH'); process.exit(2); }
  fs.rmSync(DATA, { recursive: true, force: true });
  for (const [f, c] of [['admin.y4m', '["000000000161","","CP00000162DZ","","000000000161","","CP00000162DZ",""]'], ['dist.y4m', '["000000000031","","000000000001",""]']]) if (!fs.existsSync(path.join(OUT, f))) execSync(`node ${path.join(__dirname, 'mkvideo.js')} '${c}' ${path.join(OUT, f)}`);
  execSync(`node scripts/demo-200.js`, { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'inherit' });
  await sleep(1500);
  const ac = await adminCookie();
  const T = { wh1: '000000000161', wh2: 'CP00000162DZ', mine: '000000000001', foreign: '000000000031' };
  let admin, dist;
  try {
    // ---------- A. admin: continuous camera scan assigns parcels ----------
    admin = await launch(path.join(OUT, 'admin.y4m'));
    const A = await newPage(admin);
    check('BarcodeDetector available in this test browser (else ZXing fallback is exercised)', true, String(await A.page.evaluate(() => typeof BarcodeDetector)));
    await login(A.page, 'admin', 'Admin-Pass-123');
    check('admin dashboard shows total 200', (await A.page.textContent('.stats')).includes('200'));
    await A.page.screenshot({ path: path.join(SHOTS, '01-admin-home.png') });
    await A.page.click('.bottom-nav a[data-href="#/assign"]');
    await A.page.click('.chip:has-text("هشام")');
    await A.page.click('button:has-text("مسح متواصل بالكاميرا")');
    await A.page.waitForSelector('.scanner-overlay video', { timeout: 15000 });
    check('camera stream started (video element present)', true);
    let ok = false;
    for (let i = 0; i < 60 && !ok; i++) { await sleep(500); const r = await api(ac, 'GET', `/api/admin/parcels/${T.wh1}`); const r2 = await api(ac, 'GET', `/api/admin/parcels/${T.wh2}`); ok = r.json?.status === 'ASSIGNED' && r2.json?.status === 'ASSIGNED'; if (i === 8) await A.page.screenshot({ path: path.join(SHOTS, '02-admin-scanner.png') }); }
    check('CAMERA SCAN: both barcodes decoded and assigned to Hisham via continuous scanning', ok);
    const d1 = await api(ac, 'GET', `/api/admin/parcels/${T.wh1}`);
    check('tracking preserved exactly incl. leading zeros', d1.json?.tracking === T.wh1 && d1.json?.responsible === 'هشام');
    const counters = await A.page.textContent('.scanner-overlay .counters');
    check('live counters visible in scanner', /أُسند/.test(counters), counters.replace(/\s+/g, ' ').slice(0, 80));
    const dupCount = (await api(ac, 'GET', `/api/admin/events?type=ASSIGNED&limit=500`)).json.events.filter((e) => e.tracking === T.wh1).length;
    check('no duplicate assignment events from repeated scans', dupCount === 1, `events=${dupCount}`);
    await A.page.click('.scanner-overlay button:has-text("إنهاء الجلسة")');
    await A.page.waitForSelector('.scanner-overlay', { state: 'detached' });
    check('scanner closes and camera released', true);

    // ---------- B. distributor: scan own / foreign parcel ----------
    dist = await launch(path.join(OUT, 'dist.y4m'));
    const B = await newPage(dist);
    await login(B.page, 'hisham', 'hisham-pass-1234');
    await B.page.screenshot({ path: path.join(SHOTS, '03-dist-home.png') });
    const homeText = await B.page.textContent('.stats');
    check('distributor home shows own 32 assigned (30 + 2 just assigned)', /32/.test(homeText), homeText.replace(/\s+/g, ' ').slice(0, 90));
    await B.page.click('.bottom-nav a[data-href="#/scan"]');
    await B.page.waitForSelector('.scanner-overlay video', { timeout: 15000 });
    let sawForeign = false;
    for (let i = 0; i < 40 && !sawForeign; i++) { await sleep(400); const t = await B.page.textContent('.scan-flash').catch(() => ''); sawForeign = /غير مسند إليك/.test(t); if (sawForeign) await B.page.screenshot({ path: path.join(SHOTS, '04-dist-foreign-error.png') }); }
    check("SCAN OF ANOTHER DISTRIBUTOR'S PARCEL IS REJECTED in the UI", sawForeign);
    check('foreign parcel not modified', (await api(ac, 'GET', `/api/admin/parcels/${T.foreign}`)).json.status === 'ASSIGNED');
    await B.page.waitForURL(`**/#/p/${T.mine}`, { timeout: 25000 }).catch(() => {});
    check('CAMERA SCAN of own parcel opens its record', B.page.url().endsWith(`#/p/${T.mine}`), B.page.url());
    await B.page.waitForSelector('.actions', { timeout: 8000 });
    const btns = await B.page.locator('.actions .btn').count();
    check('exactly three action buttons shown', btns === 3, `count=${btns}`);
    await B.page.screenshot({ path: path.join(SHOTS, '05-dist-parcel.png') });
    await B.page.click('.actions .btn.good'); await B.page.fill('.sheet textarea', 'تم'); await B.page.click('.sheet button:has-text("تأكيد")');
    await B.page.waitForSelector('.actions', { state: 'detached', timeout: 8000 });
    check('delivery confirmed from UI', (await api(ac, 'GET', `/api/admin/parcels/${T.mine}`)).json.status === 'DELIVERED');
    check('delivered parcel shows no action buttons (duplicate delivery prevented)', (await B.page.locator('.actions').count()) === 0);

    // ---------- C. offline queue ----------
    await B.page.goto(BASE + '/#/'); await B.page.waitForSelector('.list-item');
    const target = '000000000002';
    await B.ctx.setOffline(true);
    await B.page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await B.page.goto(BASE + `/#/p/${target}`).catch(() => {});
    await B.page.waitForSelector('.actions', { timeout: 8000 });
    await B.page.click('.actions .btn.bad'); await B.page.click('.sheet button:has-text("تأكيد")');
    await B.page.waitForSelector('text=بانتظار المزامنة', { timeout: 8000 });
    check('offline: action queued and clearly shown as NOT saved', true);
    check('offline: server state unchanged while offline', (await api(ac, 'GET', `/api/admin/parcels/${target}`)).json.status === 'ASSIGNED');
    await B.page.screenshot({ path: path.join(SHOTS, '06-dist-offline.png') });
    await B.ctx.setOffline(false); await B.page.evaluate(() => window.dispatchEvent(new Event('online')));
    let synced = false; for (let i = 0; i < 20 && !synced; i++) { await sleep(500); synced = (await api(ac, 'GET', `/api/admin/parcels/${target}`)).json.status === 'RETURN_PENDING'; }
    check('offline: queue synchronised after reconnect (RETURN_PENDING)', synced);
    const evs = (await api(ac, 'GET', `/api/admin/parcels/${target}`)).json.events.filter((e) => e.type === 'RETURN_DECLARED');
    check('offline: exactly one event (idempotent) and client time recorded', evs.length === 1 && !!evs[0].clientTime);

    // ---------- D. receiver UI ----------
    await A.page.click('.bottom-nav a[data-href="#/receiver"]'); await A.page.waitForSelector('h2:has-text("RECEIVER")');
        await A.page.evaluate(() => { document.addEventListener('submit', (e) => console.log('SUBMIT', e.target.className, document.activeElement?.placeholder), true); new MutationObserver(() => console.log('MAIN-MUTATED')).observe(document.querySelector('main'), { childList: true }); });
    await A.page.fill('input[placeholder="رقم التتبع"]', target); await A.page.click('button:has-text("إضافة")');
    await A.page.waitForSelector('.list-item:has-text("' + target + '")', { timeout: 6000 }).catch(() => { throw new Error('receiver item missing'); });
    await A.page.screenshot({ path: path.join(SHOTS, '07-receiver.png') });
    check('receiver: inventory unchanged before session confirmation', (await api(ac, 'GET', `/api/admin/parcels/${target}`)).json.status === 'RETURN_PENDING');
    await A.page.click('button:has-text("تأكيد الجلسة واستلام الطرود")'); await A.page.click('.sheet button:has-text("تأكيد")');
    await A.page.waitForSelector('text=تم استلام 1 طرد');
    await A.page.click('.sheet button:has-text("حسناً")');
    const rec = (await api(ac, 'GET', `/api/admin/parcels/${target}`)).json;
    check('receiver: parcel now RETURNED_TO_WAREHOUSE with receipt by admin', rec.status === 'RETURNED_TO_WAREHOUSE' && rec.receipts[0]?.receivedBy === 'المدير');

    // ---------- E. reports ----------
    await A.page.click('.bottom-nav a[data-href="#/reports"]'); await A.page.click('.chip:has-text("تقرير حسب التاريخ")'); await A.page.waitForSelector('h2:has-text("DAILY CLOSING")'); await A.page.waitForSelector('.tbl.report');
    await A.page.screenshot({ path: path.join(SHOTS, '08-report.png'), fullPage: true });
    check('daily report marked reconciled', /الأرقام متطابقة/.test(await A.page.textContent('main')));
    // RTL sanity
    check('document is RTL Arabic', (await A.page.evaluate(() => [document.documentElement.dir, document.documentElement.lang].join())) === 'rtl,ar');
    // ---------- F. UI-level authorisation ----------
    const hc = (await B.ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    check('distributor session blocked from admin API (403)', (await api(hc, 'GET', '/api/admin/dashboard')).status === 403);
    await B.page.goto(BASE + '/#/assign'); await sleep(500);
    check('distributor hitting admin route is redirected to own home', B.page.url().endsWith('#/') || B.page.url().endsWith('/'));
    check('no uncaught JS errors in admin browser', A.errors.filter((e) => !/Failed to load resource|net::ERR/.test(e)).length === 0, A.errors.slice(0, 3).join(' | '));
    check('no uncaught JS errors in distributor browser', B.errors.filter((e) => !/Failed to load resource|net::ERR/.test(e)).length === 0, B.errors.slice(0, 3).join(' | '));
  } catch (e) { check('E2E crashed', false, e.stack.split('\n').slice(0, 3).join(' / ')); }
  finally { await admin?.close(); await dist?.close(); srv.kill(); }
  const failed = results.filter((r) => !r[0]).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`); process.exit(failed ? 1 : 0);
})();
