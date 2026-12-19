// Browser checks for workflow notifications: who gets what, grouping, per-event settings, fallback, native channel.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-notify');
const PORT = 3106; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookies = {};
async function as(user, pass, method, url, body) {
  if (!cookies[user]) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }); cookies[user] = l.headers.get('set-cookie').split(';')[0]; }
  const r = await fetch(BASE + url, { method, headers: { cookie: cookies[user], ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
const admin = (m, u, b) => as('admin', PW, m, u, b);
const hisham = (m, u, b) => as('hisham', 'hisham-pass-1234', m, u, b);
// record notifications instead of showing them
const RECORD = (perm) => {
  window.__notes = [];
  const rec = (title, o) => window.__notes.push({ title, body: o?.body || '', vibrate: o?.vibrate, tag: o?.tag, renotify: o?.renotify, at: Date.now() });
  const orig = ServiceWorkerRegistration.prototype.showNotification;
  ServiceWorkerRegistration.prototype.showNotification = function (t, o) { rec(t, o); return Promise.resolve(); };
  // headless test browser always reports 'denied', so the permission the phone would report is simulated here
  const F = function (t, o) { rec(t, o); }; F.permission = perm; F.requestPermission = async () => { F.permission = 'granted'; return 'granted'; }; window.Notification = F;
  void orig;
};
async function open(browser, user, pass, { grant = true, native = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, permissions: grant ? ['notifications'] : [] });
  await ctx.addInitScript(RECORD, grant ? 'granted' : 'default');
  if (native) await ctx.addInitScript(() => {
    window.__native = { channels: [], scheduled: [] };
    window.Capacitor = { isNativePlatform: () => true, Plugins: { LocalNotifications: {
      checkPermissions: async () => ({ display: 'granted' }), requestPermissions: async () => ({ display: 'granted' }),
      createChannel: async (c) => { window.__native.channels.push(c); }, schedule: async (o) => { window.__native.scheduled.push(...o.notifications); }, addListener: () => ({ remove() {} }),
    } } };
  });
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', user); await page.fill('input[autocomplete=current-password]', pass); await page.click('button:has-text("دخول")');
  await page.waitForSelector('.stats'); await sleep(800);
  return { page, errors, notes: () => page.evaluate(() => window.__notes) };
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    const A = await open(browser, 'admin', PW);
    const H = await open(browser, 'hisham', 'hisham-pass-1234');
    const S = await open(browser, 'shamsou', 'shamsou-pass-1234');
    // speed: time from the distributor's tap to the admin's notification
    const t0 = Date.now();
    await hisham('POST', '/api/my/parcels/000000000001/action', { action: 'DELIVERED' });
    let first = null; for (let i = 0; i < 40 && !first; i++) { await sleep(50); first = (await A.notes())[0]; }
    const latency = first ? first.at - t0 : -1;
    check('admin notified immediately (under 1 second)', first && latency < 1000, `${latency} ms`);
    for (const t of ['000000000002', '000000000004']) await hisham('POST', `/api/my/parcels/${t}/action`, { action: 'DELIVERED' });
    await hisham('POST', '/api/my/parcels/000000000005/action', { action: 'RETURNED', note: 'تالف' });
    await sleep(1500);
    const an = await A.notes();
    const del = an.filter((n) => /هشام: تم توصيل/.test(n.title));
    check('burst of 3 deliveries = ONE notification updated in place (same tag), ending at "3 طرود"', del.length === 3 && new Set(del.map((n) => n.tag)).size === 1 && /3 طرود/.test(del.at(-1).title) && /طردين/.test(del[1].title), JSON.stringify(del.map((n) => n.title)));
    check('updates of the same notification do not ring again', del[0].renotify === true && del.slice(1).every((n) => n.renotify === false));
    check('notification text has no emoji (professional system look)', an.every((n) => !/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u.test(n.title + n.body)), JSON.stringify(an.map((n) => n.title)));
    check('admin: return declaration notified separately', an.some((n) => /مرتجع معلن/.test(n.title) && /000000000005/.test(n.body)));
    check('notifications vibrate', an.every((n) => Array.isArray(n.vibrate) && n.vibrate.length));
    // distributor: assignment, unassignment, correction, returns received
    await admin('POST', '/api/admin/assign', { distributorId: 1, trackingNumbers: ['000000000161', '000000000163'] });
    await sleep(1200);
    check('distributor هشام notified of 2 new parcels', (await H.notes()).some((n) => /طرود جديدة/.test(n.title) && /طردين/.test(n.body)));
    check('other distributors are NOT notified of هشام\'s parcels', (await S.notes()).length === 0, JSON.stringify(await S.notes()));
    check('admin is not notified of its own assignment', !(await A.notes()).some((n) => /أُسند/.test(n.body)));
    await admin('POST', '/api/admin/unassign', { tracking: '000000000163' }); await sleep(1000);
    check('distributor notified when a parcel is taken back to the warehouse', (await H.notes()).some((n) => /أُعيد للمستودع/.test(n.title) && /000000000163/.test(n.body)));
    const d = await admin('GET', '/api/admin/parcels/000000000001');
    await admin('POST', `/api/admin/events/${d.editableId}/correct`, { action: 'RETURNED', reason: 'خطأ', password: PW }); await sleep(1000);
    check('distributor notified when the admin edits one of his operations', (await H.notes()).some((n) => /تعديل من المدير/.test(n.title) && /000000000001/.test(n.body)));
    await admin('POST', '/api/admin/receive/commit', { items: [{ tracking: '000000000001' }, { tracking: '000000000005' }] }); await sleep(1000);
    check('distributor notified when his returns are received (2)', (await H.notes()).some((n) => /استلام مرتجعاتك/.test(n.title) && /طردين/.test(n.body)));
    // per-event setting: turn off "assigned"
    await H.page.goto(BASE + '/#/account'); await H.page.waitForSelector('h3:has-text("الإشعارات")');
    await H.page.locator('label:has-text("طرود جديدة مسندة إليّ") input').uncheck();
    const before = (await H.notes()).length;
    await admin('POST', '/api/admin/assign', { distributorId: 1, trackingNumbers: ['000000000164'] }); await sleep(1200);
    check('turning an event off in settings stops that notification', (await H.notes()).length === before);
    // fallback when notifications are not allowed: in-app notice + home prompt
    const N0 = await open(browser, 'ayoub', 'ayoub-pass-1234', { grant: false });
    check('home asks once to enable notifications', (await N0.page.locator('text=فعّل الإشعارات').count()) >= 1);
    await admin('POST', '/api/admin/assign', { distributorId: 3, trackingNumbers: ['000000000166'] }); await sleep(1200);
    check('without permission: an in-app notice is shown instead', (await N0.page.locator('.toast:has-text("طرود جديدة")').count()) >= 1 && (await N0.notes()).length === 0);
    // Android APK path: native channel with the phone's default sound
    const NA = await open(browser, 'abdelilah', 'abdelilah-pass-1234', { native: true });
    await admin('POST', '/api/admin/assign', { distributorId: 4, trackingNumbers: ['000000000167'] }); await sleep(1500);
    const nat = await NA.page.evaluate(() => window.__native);
    check('APK: native notification scheduled on the workflow channel', nat.scheduled.some((n) => /طرود جديدة/.test(n.title) && n.channelId === 'cp-workflow'), JSON.stringify(nat.scheduled.map((n) => n.title)));
    check('APK: channel is high importance with vibration and NO custom sound (phone default)', nat.channels.length >= 1 && nat.channels.every((c) => c.importance === 4 && c.vibration === true && !('sound' in c)));
    const errs = [...A.errors, ...H.errors, ...S.errors, ...N0.errors, ...NA.errors];
    check('no uncaught JS errors', errs.length === 0, errs.slice(0, 2).join(' | '));
  } catch (e) { check('E2E crashed', false, e.stack.split('\n').slice(0, 3).join(' / ')); }
  finally { await browser.close(); srv.kill(); }
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`); process.exit(failed ? 1 : 0);
})();
