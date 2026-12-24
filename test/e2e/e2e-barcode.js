// Browser checks: header never overlaps on narrow phones; any parcel's barcode can be shown, scanned back and saved.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-barcode'); const SHOTS = path.join(OUT, 'shots');
const PORT = 3113; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// no two header items may overlap, and everything must be inside the screen
const headerOk = (page) => page.evaluate(() => {
  const els = [...document.querySelectorAll('.top .back-btn, .top .brand img, .top .brand strong, .top .who, .top .icon-btn')].filter((e) => e.offsetParent && getComputedStyle(e).display !== 'none' && !e.hidden);
  const r = els.map((e) => [e.className || e.tagName, e.getBoundingClientRect()]);
  const bad = [];
  for (let i = 0; i < r.length; i++) {
    const a = r[i][1]; if (a.left < -1 || a.right > innerWidth + 1) bad.push(`${r[i][0]} off-screen`);
    for (let j = i + 1; j < r.length; j++) { const b = r[j][1]; if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) bad.push(`${r[i][0]} x ${r[j][0]}`); }
  }
  return bad;
});
async function login(browser, user, pass, width) {
  const ctx = await browser.newContext({ viewport: { width, height: 800 }, locale: 'ar', isMobile: true, acceptDownloads: true });
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', user); await page.fill('input[autocomplete=current-password]', pass); await page.click('button:has-text("دخول")');
  await page.waitForSelector('.top'); await sleep(600);
  return { page, errors };
}
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(SHOTS, { recursive: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    for (const w of [320, 360, 390, 412, 600]) {
      const A = await login(browser, 'admin', PW, w);
      const probs = [];
      for (const r of ['#/', '#/settings', '#/search/CP00000030DZ', '#/distributor/1']) { await A.page.goto(BASE + '/' + r); await A.page.waitForSelector('.top'); await sleep(400); probs.push(...(await headerOk(A.page)).map((p) => `${r}: ${p}`)); }
      if (w === 360) await A.page.screenshot({ path: path.join(SHOTS, 'header-360.png'), clip: { x: 0, y: 0, width: 360, height: 120 } });
      check(`admin header: nothing overlaps or leaves the screen at ${w}px (4 pages)`, !probs.length, probs.join('; '));
      await A.page.context().close();
    }
    const H = await login(browser, 'hisham', 'hisham-pass-1234', 360);
    check('distributor header fits at 360px', !(await headerOk(H.page)).length, JSON.stringify(await headerOk(H.page)));

    // admin: barcode of any parcel
    const A = await login(browser, 'admin', PW, 390);
    await A.page.goto(BASE + '/#/search/CP00000030DZ'); await A.page.waitForSelector('button:has-text("عرض الباركود")');
    await A.page.click('button:has-text("عرض الباركود")');
    await A.page.waitForSelector('.barcode-img[src^="data:image/png"]', { timeout: 15000 }); await sleep(600);
    await A.page.screenshot({ path: path.join(SHOTS, 'barcode-window.png') });
    // read the shown barcode back with the same decoder the app's camera scanner uses
    const decoded = await A.page.evaluate(async () => {
      if (!window.Html5Qrcode) await new Promise((r) => { const s = document.createElement('script'); s.src = '/vendor/html5-qrcode.min.js'; s.onload = r; document.head.append(s); });
      const blob = new Blob([Uint8Array.from(atob(document.querySelector('.barcode-img').src.split(',')[1]), (c) => c.charCodeAt(0))], { type: 'image/png' });
      const div = document.createElement('div'); div.id = 'dec'; div.style.display = 'none'; document.body.append(div);
      try { return await new Html5Qrcode('dec').scanFile(new File([blob], 'b.png', { type: 'image/png' }), false); } catch (e) { return 'ERR ' + e; }
    });
    check('Code 128 shown on screen decodes back to exactly the tracking number', decoded === 'CP00000030DZ', decoded);
    await A.page.click('.barcode-sheet .chip:has-text("QR")'); await sleep(500);
    const dq = await A.page.evaluate(async () => { const blob = new Blob([Uint8Array.from(atob(document.querySelector('.barcode-img').src.split(',')[1]), (c) => c.charCodeAt(0))], { type: 'image/png' }); try { return await new Html5Qrcode('dec').scanFile(new File([blob], 'q.png', { type: 'image/png' }), false); } catch (e) { return 'ERR ' + e; } });
    check('QR shown on screen decodes back to the tracking number', dq === 'CP00000030DZ', dq);
    check('barcode is black on white even in the dark theme', await A.page.evaluate(() => getComputedStyle(document.querySelector('.barcode-paper')).backgroundColor === 'rgb(255, 255, 255)'));
    const [dl] = await Promise.all([A.page.waitForEvent('download', { timeout: 8000 }), A.page.click('.barcode-sheet button:has-text("حفظ الصورة")')]);
    const file = await dl.path(); const head = fs.readFileSync(file).subarray(0, 8).toString('hex');
    check('saved as a PNG image named after the parcel', dl.suggestedFilename() === 'barcode-CP00000030DZ.png' && head === '89504e470d0a1a0a', dl.suggestedFilename());
    check('barcode window fits the screen', await A.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    // distributor: barcode of his own parcel
    const tn = (await (await H.page.evaluate(async () => (await fetch('/api/my/parcels')).json()))).parcels[0].tracking;
    await H.page.goto(BASE + '/#/p/' + encodeURIComponent(tn)); await H.page.waitForSelector('button:has-text("عرض الباركود")');
    await H.page.click('button:has-text("عرض الباركود")');
    check('distributor can show the barcode of his parcel', await H.page.waitForSelector('.barcode-img[src^="data:image/png"]', { timeout: 15000 }).then(() => true).catch(() => false));
    check('distributor has no "print label" (admin page) button', (await H.page.locator('.barcode-sheet button:has-text("طباعة ملصق")').count()) === 0);
    check('no uncaught JavaScript errors', !A.errors.length && !H.errors.length, JSON.stringify([...A.errors, ...H.errors]));
  } catch (e) { check('test run completed without an exception', false, e.stack); }
  finally { await browser.close(); srv.kill(); }
  const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
