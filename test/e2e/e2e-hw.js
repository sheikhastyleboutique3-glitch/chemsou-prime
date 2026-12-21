// Browser checks for: Bluetooth/USB keyboard-mode scanners, label rendering, Bluetooth ESC/POS printing (simulated
// printer that records the bytes), automatic reload after a server update, and the APK update banner.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-hw');
const PORT = 3102; const BASE = `http://localhost:${PORT}`;
const CHROME = process.env.CHROME_PATH;
const SHOTS = path.join(OUT, 'shots'); fs.mkdirSync(SHOTS, { recursive: true });
const results = []; const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let srv;
const startServer = () => { srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' }); return sleep(2500); };
async function api(method, url, body) {
  const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Admin-Pass-123' }) });
  const cookie = l.headers.get('set-cookie').split(';')[0];
  const r = await fetch(BASE + url, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
async function login(page, u, p) { await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', u); await page.fill('input[autocomplete=current-password]', p); await page.click('button:has-text("دخول")'); await page.waitForSelector('.bottom-nav'); }
// Simulate a keyboard-mode scanner: every character as a fast keydown on the document (nothing focused), then Enter.
async function hidScan(page, text, layout = 'us') {
  await page.evaluate(({ text, layout }) => {
    document.activeElement?.blur?.();
    const AR = { q: 'ض', w: 'ص', e: 'ث', r: 'ق', t: 'ف', y: 'غ', u: 'ع', i: 'ه', o: 'خ', p: 'ح', a: 'ش', s: 'س', d: 'ي', f: 'ب', g: 'ل', h: 'ا', j: 'ت', k: 'ن', l: 'م', z: 'ئ', x: 'ء', c: 'ؤ', v: 'ر', b: 'لا', n: 'ى', m: 'ة' };
    for (const ch of text) {
      const isL = /[a-z]/i.test(ch), isD = /\d/.test(ch);
      const code = isL ? `Key${ch.toUpperCase()}` : isD ? `Digit${ch}` : ch === '-' ? 'Minus' : '';
      const shift = isL && ch === ch.toUpperCase();
      let key = ch;
      if (layout === 'ar' && isL) key = shift ? '}' : AR[ch.toLowerCase()];   // what an Arabic layout really produces
      if (layout === 'azerty' && isD) key = '&é"\'(-è_çà'[(+ch + 9) % 10];   // AZERTY number row without Shift
      document.dispatchEvent(new KeyboardEvent('keydown', { key, code, shiftKey: shift, bubbles: true }));
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
  }, { text, layout });
  await sleep(1500);
}

(async () => {
  if (!CHROME) { console.error('Set CHROME_PATH'); process.exit(2); }
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  await startServer();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, hasTouch: true });
    const page = await ctx.newPage(); const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await login(page, 'admin', 'Admin-Pass-123');

    // ---- 1. HID scanner on the assignment page ----
    await page.click('.bottom-nav a[data-href="#/assign"]'); await page.click('.chip:has-text("أيوب")');
    await hidScan(page, '000000000170');
    check('HID scanner (US layout) assigns a parcel', (await api('GET', '/api/admin/parcels/000000000170')).responsible === 'أيوب');
    await hidScan(page, 'CP00000171DZ'.replace('171', '171'), 'ar');
    const p171 = await api('GET', '/api/admin/parcels/CP00000171DZ');
    check('HID scanner with ARABIC keyboard layout still reads CP00000171DZ exactly', p171.responsible === 'أيوب', JSON.stringify(p171.error || p171.status));
    await hidScan(page, '000000000172', 'azerty');
    check('HID scanner with French AZERTY layout reads digits correctly', (await api('GET', '/api/admin/parcels/000000000172')).responsible === 'أيوب');
    await hidScan(page, '000000000170');
    check('HID duplicate scan is reported, not re-assigned', (await api('GET', '/api/admin/events?type=ASSIGNED&q=000000000170')).events.length === 1);
    await page.evaluate(() => { for (const ch of '12345') document.dispatchEvent(new KeyboardEvent('keydown', { key: ch, code: `Digit${ch}`, bubbles: true })); });
    await sleep(120); await page.keyboard.press('Enter'); await sleep(800);
    check('slow human typing is NOT treated as a scan', !(await api('GET', '/api/admin/search?q=12345')).results.length);
    const manual = page.locator('input[placeholder="رقم التتبع"]');
    await manual.fill('٠٠٠٠٠٠٠٠٠١٧٣'); await manual.press('Enter'); await sleep(1200);
    check('manual field accepts Arabic-Indic digits (converted to 000000000173)', (await api('GET', '/api/admin/parcels/000000000173')).responsible === 'أيوب');

    // ---- 2. Receiver + search with HID ----
    const dl = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'ayoub', password: 'ayoub-pass-1234' }) });
    const ac = dl.headers.get('set-cookie').split(';')[0];
    await fetch(BASE + '/api/my/parcels/000000000170/action', { method: 'POST', headers: { cookie: ac, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'RETURNED' }) });
    await page.click('.bottom-nav a[data-href="#/receiver"]'); await page.waitForSelector('h2:has-text("RECEIVER")');
    await hidScan(page, '000000000170');
    check('HID scan adds parcel to RECEIVER session', (await page.locator('.list-item:has-text("000000000170")').count()) === 1);
    await page.click('.bottom-nav a[data-href="#/search"]'); await page.waitForSelector('h2:has-text("البحث")');
    await hidScan(page, '000000000001');
    check('HID scan opens global search result', /#\/search\/000000000001$/.test(page.url()) && (await page.locator('.big-tn').count()) === 1);

    // ---- 3. Labels + Bluetooth printing (simulated BLE printer records the bytes) ----
    await page.evaluate(() => {
      window.__printed = [];
      const ch = { properties: { write: true, writeWithoutResponse: true }, writeValueWithoutResponse: async (u8) => { window.__printed.push(...u8); } };
      navigator.bluetooth = { requestDevice: async (opts) => { window.__btOpts = opts; return { name: 'MockPrinter', gatt: { connect: async () => ({ getPrimaryService: async (u) => { if (u !== '000018f0-0000-1000-8000-00805f9b34fb') throw new Error('no'); return { getCharacteristics: async () => [ch] }; }, }), disconnect() {} } }; } };
    });
    await page.click('button:has-text("طباعة ملصق")');
    await page.waitForSelector('.label-card img', { timeout: 15000 });
    check('label page opened from parcel with its tracking number', (await page.locator('.label-card').count()) === 1);
    await hidScan(page, 'CP00000171DZ');
    await page.waitForFunction(() => document.querySelectorAll('.label-card img').length === 2, null, { timeout: 15000 }).catch(() => {});
    check('HID scan adds a second label', (await page.locator('.label-card img').count()) === 2);
    const dims = await page.evaluate(() => [...document.querySelectorAll('.label-card img')].map((i) => [i.naturalWidth, i.naturalHeight]));
    check('labels rendered at 58 mm printer width (384 dots) with barcode + QR', dims.every(([w, hh]) => w === 384 && hh > 300), JSON.stringify(dims));
    await page.screenshot({ path: path.join(SHOTS, 'hw-01-labels.png'), fullPage: true });
    await page.click('button:has-text("طباعة عبر طابعة بلوتوث")');
    await page.waitForSelector('text=تمت طباعة 2 ملصق', { timeout: 20000 });
    const bytes = await page.evaluate(() => window.__printed);
    const starts = []; for (let i = 0; i < bytes.length - 3; i++) if (bytes[i] === 0x1d && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x30) starts.push(i);
    const first = starts[0]; const wBytes = bytes[first + 4] | (bytes[first + 5] << 8); const hRows = bytes[first + 6] | (bytes[first + 7] << 8);
    check('printer received ESC @ init + 2 raster images (GS v 0)', bytes[0] === 0x1b && bytes[1] === 0x40 && starts.length === 2, `bytes=${bytes.length}`);
    check('raster header matches 384-dot width and the label height', wBytes === 48 && hRows === dims[0][1], `w=${wBytes} h=${hRows}`);
    const imgBytes = bytes.slice(first + 8, first + 8 + wBytes * hRows); const black = imgBytes.filter((b) => b).length;
    check('raster contains real black pixels (barcode) and white space', black > 200 && black < imgBytes.length * 0.9, `nonzero=${black}/${imgBytes.length}`);
    check('Web Bluetooth asked for known printer services', (await page.evaluate(() => window.__btOpts.optionalServices.length)) >= 5);

    // ---- 4. Automatic reload after a server update ----
    await page.goto(BASE + '/#/'); await page.waitForSelector('.stats');
    await page.evaluate(() => { window.__beforeUpdate = true; });
    srv.kill(); await sleep(800); await startServer(); // new version string = simulated deploy
    let reloaded = false; for (let i = 0; i < 30 && !reloaded; i++) { await sleep(1000); reloaded = await page.evaluate(() => !window.__beforeUpdate).catch(() => false); }
    check('page reloads itself after the server is updated (no user action)', reloaded);
    await page.waitForSelector('.stats', { timeout: 15000 }).catch(() => {});
    check('still logged in after the automatic reload', (await page.locator('.stats').count()) >= 1);
    // while a dialog is open, the reload waits and shows a banner instead
    await page.click('.bottom-nav a[data-href="#/distributors"]'); await page.waitForSelector('h2:has-text("إدارة الموزعين")');
    await page.click('.list-item >> nth=0'); await page.click('button:has-text("تعديل الاسم")'); await page.waitForSelector('.overlay');
    await page.evaluate(() => { window.__beforeUpdate2 = true; });
    srv.kill(); await sleep(800); await startServer();
    await page.waitForSelector('.update-banner', { timeout: 30000 }).catch(() => {});
    check('with a dialog open: no forced reload, a "تحديث الآن" banner appears instead', (await page.evaluate(() => window.__beforeUpdate2 === true)) && (await page.locator('.update-banner').count()) === 1);
    await page.click('.overlay button:has-text("إلغاء")');
    let r2 = false; for (let i = 0; i < 10 && !r2; i++) { await sleep(1000); r2 = await page.evaluate(() => !window.__beforeUpdate2).catch(() => false); }
    check('reload happens automatically once the dialog is closed', r2);

    // ---- 5. APK update window at login (real GitHub Releases lookup) + in-app install through the native plugin (simulated) ----
    const apkCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile ChemsouPrimeApk/1' });
    await apkCtx.addInitScript(() => {
      window.__calls = []; let listener = null;
      window.Capacitor = { isNativePlatform: () => true, Plugins: { ApkUpdater: {
        info: async () => { window.__calls.push('info'); return { canInstall: localStorage.getItem('__allowed') === '1', versionCode: 1 }; },
        openInstallPermission: async () => { window.__calls.push('permission'); localStorage.setItem('__allowed', '1'); },
        addListener: async (n, cb) => { listener = cb; return { remove() {} }; },
        downloadAndInstall: async ({ url }) => { window.__calls.push('download:' + url); for (const p of [10, 55, 100]) { listener?.({ percent: p }); await new Promise((r) => setTimeout(r, 100)); } },
      } } };
    });
    const ap = await apkCtx.newPage(); await ap.goto(BASE + '/'); await login(ap, 'admin', 'Admin-Pass-123');
    await ap.waitForSelector('.overlay .sheet:has-text("يتوفر تحديث للتطبيق")', { timeout: 20000 }).catch(() => {});
    const latestApk = (await (await fetch(BASE + '/api/version')).json()).apk;
    const winText = (await ap.locator('.overlay .sheet').textContent().catch(() => '')) || '';
    check('APK build 1 is told at login that a newer APK exists (window with «الآن» / «لاحقاً», GitHub release link known)', /الإصدار الجديد/.test(winText) && /تحديث الآن/.test(winText) && /لاحقاً/.test(winText) && /github\.com\/.+\/releases\/download\/apk-\d+\/.+\.apk$/.test(latestApk?.url || ''), latestApk?.url || winText);
    await ap.screenshot({ path: path.join(SHOTS, 'hw-02-apk-update.png') });
    await ap.click('.overlay button:has-text("تحديث الآن")'); await sleep(700);
    check('in-app update asks for the "install apps" permission the first time', JSON.stringify(await ap.evaluate(() => window.__calls)) === '["info","permission"]');
    await ap.reload(); await ap.waitForSelector('.overlay .sheet:has-text("يتوفر تحديث للتطبيق")', { timeout: 20000 });
    await ap.click('.overlay button:has-text("تحديث الآن")'); await sleep(1200);
    const calls = await ap.evaluate(() => window.__calls);
    check('second time it downloads the APK from GitHub Releases and opens the installer, with progress', calls.some((c) => /^download:https:\/\/github\.com\/.+\/releases\/download\/apk-\d+\/.+\.apk$/.test(c)) && /اكتمل التحميل|100%/.test(await ap.textContent('body')), calls.join(' '));
    await ap.evaluate(() => localStorage.setItem('cp_update_pref', 'off')); // the later steps use this APK context

    const ap2 = await (await browser.newContext({ userAgent: 'Mozilla/5.0 ChemsouPrimeApk/99999' })).newPage(); await ap2.goto(BASE + '/'); await sleep(4000);
    check('up-to-date APK shows no update window or banner', (await ap2.locator('.update-banner').count()) === 0 && (await ap2.locator('.overlay').count()) === 0);

    // ---- 6. Distributor: HID opens own parcel ----
    const dctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true });
    const dp = await dctx.newPage(); await login(dp, 'hisham', 'hisham-pass-1234'); await dp.waitForSelector('.stats');
    await hidScan(dp, '000000000005');
    check('distributor: HID scan opens own parcel', dp.url().endsWith('#/p/000000000005') && (await dp.locator('.actions .btn').count()) === 3);
    await hidScan(dp, '000000000031');
    check("distributor: HID scan of another distributor's parcel is refused", dp.url().endsWith('#/p/000000000005') && (await dp.locator('.toast:has-text("غير مسند إليك")').count()) >= 1);
    await dp.click('.bottom-nav a[data-href="#/account"]'); await dp.waitForSelector('text=اختبار قارئ البلوتوث');
    check('account page shows the version card (website, server version)', /الإصدار والتحديثات/.test(await dp.textContent('main')) && /الموقع \(المتصفح\)/.test(await dp.textContent('main')));
    await hidScan(dp, 'TEST-0042');
    check('scanner test card shows the scanned code', (await dp.locator('.card .big-tn').textContent()) === 'TEST-0042');

    // ---- 7. Distributor multi-select: select all / scan / manual, count window, bulk action ----
    dp.on('pageerror', (e) => errors.push(String(e)));
    await dp.click('.bottom-nav a[data-href="#/"]'); await dp.waitForSelector('.stats');
    await dp.click('button:has-text("تحديد عدة طرود")');
    await dp.click('button:has-text("اختيار الكل")');
    const barAll = await dp.locator('.bulk-bar').textContent();
    check('select all picks every actionable parcel (30)', /30/.test(barAll), barAll);
    await dp.click('button:has-text("إلغاء التحديد")');
    check('clear selection removes the bar', (await dp.locator('.bulk-bar').count()) === 0);
    for (const t of ['000000000004', '000000000007', '000000000008']) await hidScan(dp, t);
    await hidScan(dp, '000000000031'); // Shamsou's parcel
    const man = dp.locator('.bulk-tools input'); await man.fill('٠٠٠٠٠٠٠٠٠٠١٠'); await man.press('Enter'); await sleep(1200);
    const bar = await dp.locator('.bulk-bar').textContent();
    check('scanner + manual entry add to the selection; foreign parcel refused (4 selected)', /4/.test(bar), bar);
    check('still on the home screen while scanning in multi-select mode', /\/#\/$|:\d+\/$/.test(dp.url()), dp.url());
    await dp.click('.bulk-bar button:has-text("تنفيذ إجراء")');
    await dp.waitForSelector('.bulk-count');
    check('window shows the number of selected parcels', (await dp.locator('.bulk-count .num').textContent()) === '4');
    await dp.screenshot({ path: path.join(SHOTS, 'hw-03-bulk-window.png') });
    await dp.click('.sheet .btn.good'); await dp.fill('.sheet textarea >> nth=-1', 'تسليم جماعي'); await dp.click('.sheet button:has-text("تأكيد") >> nth=-1');
    await dp.click('.sheet button:has-text("تأكيد") >> nth=-1');
    await dp.waitForSelector('text=تم حفظ 4 طرد', { timeout: 15000 }).catch(() => {});
    const st = await Promise.all(['000000000004', '000000000007', '000000000008', '000000000010'].map((t) => api('GET', `/api/admin/parcels/${t}`)));
    check('bulk action delivered all 4 parcels, each with the shared note', st.every((d) => d.status === 'DELIVERED' && d.events.at(-1).note === 'تسليم جماعي'), st.map((d) => d.status).join());
    await dp.click('.sheet button:has-text("حسناً")');
    // eligibility: a cancelled parcel can only be returned
    const hc = (await dctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    await fetch(BASE + '/api/my/parcels/000000000011/action', { method: 'POST', headers: { cookie: hc, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'CANCELLED' }) });
    await dp.reload(); await dp.waitForSelector('.stats');
    if (!(await dp.locator('.bulk-tools').count())) await dp.click('button:has-text("تحديد عدة طرود")');
    await hidScan(dp, '000000000011'); await hidScan(dp, '000000000013');
    await dp.click('.bulk-bar button:has-text("تنفيذ إجراء")'); await dp.waitForSelector('.bulk-count');
    const labels = await dp.locator('.sheet .actions .btn').allTextContents();
    check('cancelled parcel counts only for "return": delivered (1), cancel (1), return (2)', /\(1\)/.test(labels[0]) && /\(1\)/.test(labels[1]) && /\(2\)/.test(labels[2]), labels.join(' | '));
    await dp.click('.sheet button:has-text("رجوع")');
    await dp.locator('.list-item.sel input').first().click(); await sleep(300);
    check('one selected parcel: the bar offers to open it directly', /فتح الطرد/.test(await dp.locator('.bulk-bar').textContent()));
    check('no uncaught JS errors', errors.length === 0, errors.slice(0, 2).join(' | '));
  } catch (e) { check('E2E crashed', false, e.stack.split('\n').slice(0, 3).join(' / ')); }
  finally { await browser.close(); srv.kill(); }
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`); process.exit(failed ? 1 : 0);
})();
