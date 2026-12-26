// Browser check: the numbers PRINTED on the report screens (Z report, daily report, distributor home, home counters) are
// the same numbers the server computes (and the server's numbers are audited in test/reports-audit.test.js).
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-reportscreens'); const SHOTS = path.join(OUT, 'shots');
const PORT = 3117; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ck = {};
async function as(user, pass, method, url, body) {
  if (!ck[user]) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }); ck[user] = l.headers.get('set-cookie').split(';')[0]; }
  return (await fetch(BASE + url, { method, headers: { cookie: ck[user], ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
}
const api = (m, u, b) => as('admin', PW, m, u, b);
const nums = (s) => (String(s).match(/\d+/g) || []).map(Number);
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(SHOTS, { recursive: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    // a realistic mix on top of the demo data
    const h = (m, u, b) => as('hisham', 'hisham-pass-1234', m, u, b); const s = (m, u, b) => as('shamsou', 'shamsou-pass-1234', m, u, b);
    for (const t of ['000000000001', '000000000002', '000000000004']) await h('POST', `/api/my/parcels/${t}/action`, { action: 'DELIVERED' });
    await h('POST', '/api/my/parcels/000000000005/action', { action: 'CANCELLED', note: 'x' });
    await h('POST', '/api/my/parcels/000000000007/action', { action: 'RETURNED', note: 'x' });
    for (const t of ['000000000031', '000000000032']) await s('POST', `/api/my/parcels/${t}/action`, { action: 'DELIVERED' });
    await api('POST', '/api/admin/receive/commit', { items: [{ tracking: '000000000007', confirmed: true }] });
    await api('POST', '/api/admin/unaccounted', { trackingNumbers: ['000000000008'], note: 't' });
    const sid = (await api('GET', '/api/admin/session')).session.id;
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[autocomplete=current-password]', PW); await page.click('button:has-text("دخول")');
    await page.waitForSelector('.stats');
    // ---- home counters (current session) ----
    const dash = await api('GET', '/api/admin/dashboard'); const homeTxt = await page.locator('.card:has-text("منذ فتح الجلسة")').innerText();
    check('home: session counters on screen = server numbers', [dash.session.assigned, dash.session.delivered, dash.session.cancelled, dash.session.returnsDeclared, dash.session.received].every((n) => nums(homeTxt).includes(n)), homeTxt.replace(/\n/g, ' '));
    // ---- Z report screen (open session) ----
    const zid = (await api('GET', '/api/admin/sessions')).sessions?.find((x) => !x.closedAt)?.id || sid;
    const full = await api('GET', `/api/admin/sessions/${zid}`); const z = full.z;
    await page.goto(BASE + `/#/z/${zid}`); await page.waitForSelector('.z-head'); await sleep(500);
    const rowTxt = async (label) => (await page.locator(`tr:has-text("${label}")`).first().innerText()).replace(/\s+/g, ' ');
    const m = { 'إسناد للموزعين': z.movements.assigned, 'تم التوصيل': z.movements.delivered, 'تم الإلغاء': z.movements.cancelled, 'مرتجع معلن': z.movements.returnsDeclared, 'استلام بالمستودع': z.movements.received, 'تحديد غير محسوم': z.movements.markedUnaccounted };
    const bad = []; for (const [label, v] of Object.entries(m)) { const t = await rowTxt(label); if (!nums(t).includes(v)) bad.push(`${label}: ${t} (want ${v})`); }
    check('Z report screen: every movement row shows the server number', !bad.length, bad.join(' | '));
    const body = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
    check('Z report screen: opening / closing totals shown', nums(body).includes(z.opening.total) && nums(body).includes(z.closing.total) && nums(body).includes(z.closing.withDistributors), `${z.opening.total}/${z.closing.total}/${z.closing.withDistributors}`);
    check('Z report screen: reconciled badge matches the server', /الأرقام متطابقة/.test(body) === z.reconciled);
    for (const d of z.perDistributor) check(`Z report screen: ${d.name} row = server (assigned ${d.assigned}, delivered ${d.delivered}, closing ${d.closingCustody})`, [d.assigned, d.delivered, d.closingCustody].every((n) => nums(body.slice(body.indexOf(d.name))).includes(n)));
    await page.screenshot({ path: path.join(SHOTS, 'z-report.png'), fullPage: true });
    // ---- daily report screen ----
    const today = (await api('GET', '/api/admin/reports')).today;
    const rep = await api('GET', `/api/admin/reports/${today}`);
    await page.goto(BASE + '/#/reports'); await page.waitForSelector('.chips'); await page.evaluate(() => sessionStorage.setItem('cp_reports_tab', 'day')); await page.reload(); await page.waitForSelector('.chips'); await sleep(800);
    const rtxt = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
    const t = rep.totals;
    check('daily report screen: totals row shows the server numbers', [t.scope, t.delivered, t.cancelled, t.returnPending, t.returned, t.notUpdated, t.outstanding, t.unaccounted].every((n) => nums(rtxt).includes(n)), JSON.stringify(t));
    for (const r of rep.rows.filter((x) => x.scope)) check(`daily report screen: ${r.name} row`, nums(rtxt.slice(rtxt.indexOf(r.name))).includes(r.scope) && nums(rtxt.slice(rtxt.indexOf(r.name))).includes(r.delivered));
    // ---- distributor home ----
    const hp = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true })).newPage();
    await hp.goto(BASE + '/'); await hp.fill('input[autocomplete=username]', 'hisham'); await hp.fill('input[autocomplete=current-password]', 'hisham-pass-1234'); await hp.click('button:has-text("دخول")'); await hp.waitForSelector('.stats'); await sleep(600);
    const sum = await h('GET', '/api/my/summary'); const ht = (await hp.locator('main').innerText()).replace(/\s+/g, ' ');
    check('distributor home: every number on screen = server summary', [sum.assigned, sum.delivered, sum.cancelled, sum.returnPending, sum.returned, sum.notUpdated, sum.outstanding].every((n) => nums(ht).includes(n)), JSON.stringify(sum));
    check('no uncaught JavaScript errors', !errors.length, JSON.stringify(errors));
  } catch (e) { check('test run completed without an exception', false, e.stack); }
  finally { await browser.close(); srv.kill(); }
  const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
