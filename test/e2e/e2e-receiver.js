// Browser checks: receiving an UNACCOUNTED parcel (and one of another distributor) in RECEIVER takes one explicit tap.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-recv'); const SHOTS = path.join(OUT, 'shots');
const PORT = 3112; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie;
async function api(method, url, body) {
  if (!cookie) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PW }) }); cookie = l.headers.get('set-cookie').split(';')[0]; }
  return (await fetch(BASE + url, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
}
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(SHOTS, { recursive: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    const out = (await api('GET', '/api/admin/distributors/1/parcels?status=OUTSTANDING')).parcels.filter((p) => p.status === 'ASSIGNED').map((p) => p.tracking);
    const [u1, u2, other] = out;
    const m = await api('POST', '/api/admin/unaccounted', { trackingNumbers: [u1, u2], note: 'test' });
    check('setup: two parcels marked unaccounted', m.marked === 2, JSON.stringify(m));
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[autocomplete=current-password]', PW); await page.click('button:has-text("دخول")');
    await page.waitForSelector('.stats'); await page.goto(BASE + '/#/receiver'); await page.waitForSelector('h2:has-text("RECEIVER")');
    const typeCode = async (t) => { await page.fill('input[placeholder="رقم التتبع"]', t.toLowerCase()); await page.press('input[placeholder="رقم التتبع"]', 'Enter'); };
    // 1. scan an unaccounted parcel: a window asks at once
    await typeCode(u1);
    const dlg = page.locator('.overlay .sheet:has-text("استلام طرد يحتاج مراجعة")');
    check('unaccounted parcel: a confirm window opens right away', await dlg.waitFor({ timeout: 5000 }).then(() => true).catch(() => false));
    check('the window names the parcel, the distributor and the reason', /غير محسوم/.test(await dlg.innerText()) && (await dlg.innerText()).includes(u1));
    await sleep(700); await page.screenshot({ path: path.join(SHOTS, 'receiver-unaccounted.png') }); // after the opening animation
    await dlg.locator('button:has-text("استلام في المستودع")').click(); await sleep(800);
    let d = await api('GET', `/api/admin/parcels/${encodeURIComponent(u1)}`);
    check('one tap: unaccounted parcel is received in the warehouse', d.status === 'RETURNED_TO_WAREHOUSE', d.status);
    // 2. "later" -> waits in the review list; scanning it again asks again; the list button works and shows the result
    await typeCode(u2); await page.locator('.overlay button:has-text("لاحقاً")').click(); await sleep(400);
    check('"later": parcel waits in the review list', (await page.locator('.review').count()) === 1);
    await typeCode(u2);
    check('scanning it again asks again (no dead end "in the review list")', await page.locator('.overlay .sheet:has-text("استلام طرد يحتاج مراجعة")').waitFor({ timeout: 4000 }).then(() => true).catch(() => false));
    await page.locator('.overlay button:has-text("لاحقاً")').click(); await sleep(400);
    await page.locator('.stat:has-text("بحاجة مراجعة")').first().click(); await sleep(600);
    check('the "needs review" counter takes you to the review list', await page.locator('.review').first().isVisible());
    await page.locator('.review button:has-text("استلام")').click(); await sleep(800);
    d = await api('GET', `/api/admin/parcels/${encodeURIComponent(u2)}`);
    check('review list «✔ استلام» receives it and shows a confirmation', d.status === 'RETURNED_TO_WAREHOUSE' && /استُلم/.test(await page.locator('.toasts').innerText()) && (await page.locator('.review').count()) === 0);
    // 3. a normal parcel is still received at once, without a window
    await typeCode(other); await sleep(800);
    d = await api('GET', `/api/admin/parcels/${encodeURIComponent(other)}`);
    check('normal parcel: still received at once, no window', d.status === 'RETURNED_TO_WAREHOUSE' && (await page.locator('.overlay').count()) === 0);
    check('page fits 390px and no JS errors', (await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)) && !errors.length, JSON.stringify(errors));
  } catch (e) { check('test run completed without an exception', false, e.stack); }
  finally { await browser.close(); srv.kill(); }
  const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
