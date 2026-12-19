// Every number on the home screens and every Z-report movement row opens the list of the parcels it counts,
// and the list has exactly that many parcels.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-counters');
const PORT = 3107; const BASE = `http://localhost:${PORT}`;
const SHOTS = path.join(OUT, 'shots'); fs.mkdirSync(SHOTS, { recursive: true });
const results = []; const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookies = {};
async function as(user, pass, method, url, body) {
  if (!cookies[user]) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }); cookies[user] = l.headers.get('set-cookie').split(';')[0]; }
  return (await fetch(BASE + url, { method, headers: { cookie: cookies[user], ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
}
async function login(page, u, p) { await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', u); await page.fill('input[autocomplete=current-password]', p); await page.click('button:has-text("دخول")'); await page.waitForSelector('.stats'); await sleep(600); }
// click each counter (a.stat or row) by index, compare its number with the list badge
async function clickAll(page, home, selector, numOf, label) {
  await page.goto(BASE + '/' + home); await page.waitForSelector(selector); await sleep(500);
  const n = await page.locator(selector).count(); const bad = [];
  for (let i = 0; i < n; i++) {
    await page.goto(BASE + '/' + home); await page.waitForSelector(selector); await sleep(400);
    const el = page.locator(selector).nth(i);
    const [num, name] = await el.evaluate(numOf);
    await el.click(); await page.waitForFunction((h) => location.hash !== h && document.querySelector('main h2'), '#/' + home.replace(/^#\//, ''), { timeout: 8000 }).catch(() => {});
    await page.waitForSelector('main .badge', { timeout: 8000 }).catch(() => {});
    const badge = await page.locator('main .row.between .badge').first().textContent().catch(() => null);
    const rows = await page.locator('main .list .list-item, main .tbl tbody tr').count();
    if (String(num) !== String(badge) || (+num > 0 && rows === 0)) bad.push(`${name}: ${num} vs ${badge} (${rows} rows) @${page.url().split('#')[1]}`);
  }
  check(`${label}: all ${n} open a list with the same count`, n > 0 && bad.length === 0, bad.join(' | '));
}
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  // activity: some deliveries, cancels, returns, receipts in a second session
  const admin = (m, u, b) => as('admin', 'Admin-Pass-123', m, u, b);
  await admin('POST', '/api/admin/session/close', {}); await admin('POST', '/api/admin/session/open', {});
  await admin('POST', '/api/admin/parcels/register', { trackingNumbers: ['NEW-A1', 'NEW-A2'] });
  await admin('POST', '/api/admin/assign', { distributorId: 1, trackingNumbers: ['NEW-A1', '000000000161'] });
  const H = (m, u, b) => as('hisham', 'hisham-pass-1234', m, u, b);
  for (const t of ['000000000001', '000000000002', 'NEW-A1']) await H('POST', `/api/my/parcels/${t}/action`, { action: 'DELIVERED' });
  await H('POST', '/api/my/parcels/000000000004/action', { action: 'CANCELLED' });
  for (const t of ['000000000005', '000000000007']) await H('POST', `/api/my/parcels/${t}/action`, { action: 'RETURNED' });
  await admin('POST', '/api/admin/receive/commit', { items: [{ tracking: '000000000005' }] });
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true })).newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await login(page, 'admin', 'Admin-Pass-123');
    const num = (el) => [el.querySelector('.num').textContent.trim(), el.querySelector('.lbl').textContent.trim()];
    check('every number on the admin home is clickable', (await page.locator('.stats .stat').count()) === (await page.locator('.stats a.stat').count()), `${await page.locator('.stats a.stat').count()}/${await page.locator('.stats .stat').count()}`);
    await page.screenshot({ path: path.join(SHOTS, 'counters-01-admin-home.png') });
    await clickAll(page, '#/', '.stats a.stat', num, 'admin home numbers (session + total stock)');
    await page.goto(BASE + '/#/'); await page.click('a.link-line'); await page.waitForSelector('main .badge');
    const carried = (await admin('GET', '/api/admin/dashboard')).session.carriedOver; const badge = +(await page.locator('main .badge').first().textContent());
    check('"carried over, still with distributors" line opens exactly its parcels', badge === carried && carried === 160 - 3 /* 2 delivered + 1 received; cancelled and declared-return parcels are still held */, `${badge} vs ${carried}`);
    const sid = (await admin('GET', '/api/admin/session')).session.id;
    await clickAll(page, `#/z/${sid}`, 'table.report tr.click', (el) => [el.children[1].textContent.trim(), el.children[0].textContent.trim()], 'Z report movement rows');
    // distributor
    const dp = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true })).newPage();
    dp.on('pageerror', (e) => errors.push(String(e)));
    await login(dp, 'hisham', 'hisham-pass-1234');
    check('every number on the distributor home is clickable', (await dp.locator('.stats .stat').count()) === (await dp.locator('.stats a.stat').count()) && (await dp.locator('.stats a.stat').count()) === 5);
    await clickAll(dp, '#/', '.stats a.stat', num, 'distributor home numbers');
    await dp.goto(BASE + '/#/mine/delivered'); await dp.waitForSelector('main .list-item');
    await dp.click('main .list-item >> nth=0'); await dp.waitForSelector('.big-tn');
    check('tapping a parcel in a list opens it', /#\/p\//.test(dp.url()));
    await dp.click('.back-btn'); await dp.waitForSelector('main h2');
    check('back returns to the list', /#\/mine\/delivered$/.test(dp.url()));
    check('no uncaught JS errors', errors.length === 0, errors.slice(0, 2).join(' | '));
  } catch (e) { check('E2E crashed', false, e.stack.split('\n').slice(0, 3).join(' / ')); }
  finally { await browser.close(); srv.kill(); }
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`); process.exit(failed ? 1 : 0);
})();
