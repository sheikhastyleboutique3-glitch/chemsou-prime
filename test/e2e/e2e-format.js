// Browser checks: with the default (strict) rule only yal-XX00XX numbers can be taken in; everything else is refused with a clear message.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-format');
const PORT = 3116; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie;
async function api(method, url, body) {
  if (!cookie) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PW }) }); cookie = l.headers.get('set-cookie').split(';')[0]; }
  return (await fetch(BASE + url, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
}
const hid = async (page, text) => { await page.evaluate((text) => { document.activeElement?.blur?.(); for (const ch of text) { const L = /[a-z]/i.test(ch); document.dispatchEvent(new KeyboardEvent('keydown', { key: ch, code: L ? `Key${ch.toUpperCase()}` : /\d/.test(ch) ? `Digit${ch}` : ch === '-' ? 'Minus' : '', shiftKey: L && ch === ch.toUpperCase(), bubbles: true })); } document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true })); }, text); await sleep(900); };
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const env = { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }; delete env.TRACKING_FORMAT; // production default = strict
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true })).newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[autocomplete=current-password]', PW); await page.click('button:has-text("دخول")');
    await page.waitForSelector('.stats'); await page.goto(BASE + '/#/stockin'); await page.waitForSelector('h2:has-text("إدخال الطرود")'); await sleep(500);
    await hid(page, 'yal-LR78WA');
    check('yal-LR78WA is taken in', (await api('GET', '/api/admin/parcels/yal-LR78WA')).status === 'IN_WAREHOUSE');
    await hid(page, '123456789012');
    check('a plain number is refused with the format message', /yal-XX00XX/.test(await page.locator('.toasts').innerText()), (await page.locator('.toasts').innerText()).replace(/\n/g, ' | '));
    check('…and is NOT created', (await api('GET', '/api/admin/parcels/123456789012')).error?.code === 'UNKNOWN_TRACKING');
    for (const bad of ['yal-LR78W', 'yal-1R78WA', 'LR78WA', 'yal-LR78WAA', 'CP99999999ZZ']) { await hid(page, bad); }
    const made = await Promise.all(['yal-LR78W', 'yal-1R78WA', 'LR78WA', 'yal-LR78WAA', 'CP99999999ZZ'].map(async (t) => (await api('GET', `/api/admin/parcels/${t}`)).error?.code));
    check('other wrong formats are all refused', made.every((c) => c === 'UNKNOWN_TRACKING'), JSON.stringify(made));
    await hid(page, 'YAL-lr78wa'); await sleep(300);
    const tt = await page.locator('.toasts').innerText(); check('same number in another letter case = duplicate, not a new parcel', /مسبقاً|موجود/.test(tt) && (await api('GET', '/api/admin/search?q=LR78WA')).results.length === 1, tt.replace(/\n/g, ' | '));
    // pasted list: good ones in, bad ones named
    await page.fill('textarea', 'yal-AA11AA\nyal-BB22BB\nbad-1\n99999\nyal-CC33CC'); await page.click('button:has-text("إدخال القائمة")'); await sleep(1200);
    const t = await page.locator('.toasts').innerText();
    check('pasted list: valid ones entered, wrong ones counted and shown', /أُدخل 3 طرد/.test(t) && /مرفوض 2/.test(t) && /bad-1/.test(t), t.replace(/\n/g, ' | '));
    check('log shows the refusal reason for a scanned wrong number', (await page.locator('.list-item:has-text("123456789012")').innerText()).includes('yal-XX00XX'));
    // direct assignment obeys the same rule
    await page.goto(BASE + '/#/assign'); await page.waitForSelector('h2:has-text("توزيع الطرود")'); await page.click('.chips .chip:has-text("هشام")');
    await page.click('.chip:has-text("إدخال وتوزيع مباشر")'); await sleep(300);
    await hid(page, 'yal-DD44DD'); await hid(page, '555555555');
    check('direct assign: good number assigned, wrong one refused', (await api('GET', '/api/admin/parcels/yal-DD44DD')).status === 'ASSIGNED' && (await api('GET', '/api/admin/parcels/555555555')).error?.code === 'UNKNOWN_TRACKING');
    // existing parcels (old formats) still work everywhere
    const old = await api('GET', '/api/admin/parcels/000000000001');
    check('parcels that already exist in the old format keep working', old.tracking === '000000000001' && !!old.status);
    await page.goto(BASE + '/#/search/000000000001'); await page.waitForSelector('.big-tn');
    check('…and can still be opened', (await page.locator('.big-tn').innerText()) === '000000000001');
    check('no uncaught JavaScript errors', !errors.length, JSON.stringify(errors));
  } catch (e) { check('test run completed without an exception', false, e.stack); }
  finally { await browser.close(); srv.kill(); }
  const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
