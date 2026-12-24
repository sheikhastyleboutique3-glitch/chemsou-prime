// Browser checks on a SLOW connection: a scanner repeating the same code while the first request is still travelling
// must not send / show it twice; the user hears an instant tick; a request that never answers fails clearly and can be
// rescanned; sounds are never played late.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-slow');
const PORT = 3115; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie;
async function api(method, url, body) {
  if (!cookie) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PW }) }); cookie = l.headers.get('set-cookie').split(';')[0]; }
  return (await fetch(BASE + url, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
}
// Bluetooth scanner = fast keystrokes + Enter (no wait afterwards: the next scan may follow at once)
const hid = (page, text) => page.evaluate((text) => {
  document.activeElement?.blur?.();
  for (const ch of text) { const L = /[a-z]/i.test(ch); document.dispatchEvent(new KeyboardEvent('keydown', { key: ch, code: L ? `Key${ch.toUpperCase()}` : /\d/.test(ch) ? `Digit${ch}` : '', shiftKey: L && ch === ch.toUpperCase(), bubbles: true })); }
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
}, text);
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true });
    await ctx.addInitScript(() => { window.__cpBeeps = []; });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    let delay = 2500; const sent = [];
    await page.route(/\/api\/admin\/(parcels\/register|assign|receive\/check)$/, async (route) => {
      sent.push({ url: route.request().url().replace(BASE, ''), body: route.request().postData() });
      await sleep(delay); await route.continue().catch(() => {});
    });
    await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[autocomplete=current-password]', PW); await page.click('button:has-text("دخول")');
    await page.waitForSelector('.stats'); await page.goto(BASE + '/#/stockin'); await page.waitForSelector('h2:has-text("إدخال الطرود")');
    await page.keyboard.press('Shift'); // a real key press: phones allow sound only after the first touch / key

    // ---- stock-in: same code scanned 3 times while the server is slow ----
    await page.waitForSelector('.counters'); await sleep(300);
    await hid(page, 'SLOW0001'); await sleep(150); await hid(page, 'SLOW0001'); await sleep(150); await hid(page, 'SLOW0001');
    await sleep(400);
    const b1 = await page.evaluate(() => window.__cpBeeps.map((b) => b.kind));
    check('instant tick when the scan is read (before the server answers)', b1[0] === 'tick', JSON.stringify(b1));
    check('repeats while it is being sent: refused at once, with the duplicate sound', b1.filter((k) => k === 'dup').length === 2, JSON.stringify(b1));
    check('repeats tell the user it is still being sent', /قيد الإرسال/.test(await page.locator('.toasts').innerText()));
    check('"sending… slow connection" notice while waiting', await (async () => { await sleep(1200); return /جارٍ الإرسال/.test(await page.locator('.toasts').innerText()); })());
    await sleep(2000);
    check('only ONE request went to the server', sent.filter((s) => /register/.test(s.url) && /SLOW0001/.test(s.body)).length === 1, String(sent.length));
    const logRows = await page.locator('.list-item:has-text("SLOW0001")').count();
    const ctr = (await page.locator('.counters').first().innerText()).replace(/\s+/g, ' ');
    check('the parcel appears ONCE in the log, counted once', logRows === 1 && /تم المسح 1 /.test(ctr + ' ') && /1 أُدخل|أُدخل 1/.test(ctr), `${logRows} rows; ${ctr}`);
    check('result sound after the answer', (await page.evaluate(() => window.__cpBeeps.map((b) => b.kind))).includes('ok'));
    await hid(page, 'SLOW0001'); await sleep(300);
    check('scanned again right after: "just scanned", no new request', sent.filter((s) => /SLOW0001/.test(s.body)).length === 1 && /مُسح للتو/.test(await page.locator('.toasts').innerText()));
    // different codes go out in parallel (nothing is dropped)
    sent.length = 0; await hid(page, 'SLOW0002'); await sleep(100); await hid(page, 'SLOW0003'); await sleep(400);
    check('different codes are both sent at once (none dropped)', sent.length === 2);
    await sleep(3000);
    check('both registered', (await page.locator('.list-item:has-text("SLOW0002")').count()) === 1 && (await page.locator('.list-item:has-text("SLOW0003")').count()) === 1);
    // manual field: emptied at once, so a second scan does not stick to the first code
    await page.fill('input[placeholder="رقم التتبع"]', 'SLOW0004'); await page.press('input[placeholder="رقم التتبع"]', 'Enter'); await sleep(200);
    check('manual field is emptied immediately (no "code+code" when scanning again)', (await page.inputValue('input[placeholder="رقم التتبع"]')) === '');
    await sleep(3000);

    // ---- request that never answers: clear failure, rescan allowed ----
    await page.evaluate(() => localStorage.setItem('cp_scan_timeout_ms', '1500')); delay = 4000; sent.length = 0;
    await hid(page, 'SLOW0005'); await sleep(2300);
    check('no answer in time: clear "slow connection, rescan" message', /الاتصال بطيء جداً/.test(await page.locator('.toasts').innerText()) && await page.locator('.list-item:has-text("SLOW0005")').count() === 1);
    delay = 100; await page.evaluate(() => localStorage.removeItem('cp_scan_timeout_ms'));
    await hid(page, 'SLOW0005'); await sleep(1500);
    check('a failed scan can be rescanned at once (new request)', sent.filter((s) => /SLOW0005/.test(s.body)).length === 2);
    const st = await api('GET', '/api/admin/parcels/SLOW0005');
    check('after the rescan the server state is right (parcel exists once)', st.status === 'IN_WAREHOUSE' && st.history.filter((e) => e.type === 'REGISTERED').length === 1);

    // ---- scans while the page itself is still loading are kept, not lost ----
    delay = 100; sent.length = 0;
    let bannerPending = false;
    await page.route(/\/api\/admin\/session$/, async (route) => { bannerPending = true; await sleep(2500); bannerPending = false; await route.continue().catch(() => {}); });
    await page.goto(BASE + '/#/'); await page.waitForSelector('.stats');
    await page.evaluate(() => { location.hash = '#/stockin'; }); await sleep(300);
    const loading = bannerPending; // the page is still waiting for the server
    await hid(page, 'SLOW0009'); await sleep(3500);
    check('scan made while the page was still loading is kept and processed', loading && sent.some((s) => /SLOW0009/.test(s.body)) && (await api('GET', '/api/admin/parcels/SLOW0009')).status === 'IN_WAREHOUSE', `loading=${loading}`);
    await page.unroute(/\/api\/admin\/session$/);

    // ---- assignment: double scan on a slow connection ----
    delay = 2500; sent.length = 0;
    await page.goto(BASE + '/#/assign'); await page.waitForSelector('h2:has-text("توزيع الطرود")');
    await page.click('.chips .chip:has-text("هشام")');
    await hid(page, 'SLOW0002'); await sleep(200); await hid(page, 'SLOW0002'); await sleep(3500);
    const ev = (await api('GET', '/api/admin/parcels/SLOW0002')).history.filter((e) => e.type === 'ASSIGNED').length;
    check('assign: double scan = one request, one assignment, one log row', sent.length === 1 && ev === 1 && (await page.locator('.list-item:has-text("SLOW0002")').count()) === 1, `${sent.length} req, ${ev} events`);

    // ---- sound never plays late ----
    const late = await page.evaluate(async () => {
      const u = await import('/js/util.js'); const a = u._audio(); if (!a) return 'no ctx';
      await a.suspend(); const orig = a.resume.bind(a); a.resume = () => new Promise((r) => setTimeout(() => r(orig()), 1000)); // phone wakes the audio late
      window.__cpBeeps.length = 0; u.beep('ok'); await new Promise((r) => setTimeout(r, 1400));
      a.resume = orig; await orig(); return JSON.stringify(window.__cpBeeps);
    });
    check('a sound that cannot start in time is dropped, not played late', late === '[{"kind":"ok","played":false}]', late);
    const ok = await page.evaluate(async () => { const u = await import('/js/util.js'); window.__cpBeeps.length = 0; u.beep('ok'); return JSON.stringify(window.__cpBeeps); });
    check('normal sound plays at once when audio is ready', ok === '[{"kind":"ok","played":true}]', ok);
    check('no uncaught JavaScript errors', !errors.length, JSON.stringify(errors));
  } catch (e) { check('test run completed without an exception', false, e.stack); }
  finally { await browser.close(); srv.kill(); }
  const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
