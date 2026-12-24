// Browser checks for the Firebase push client logic with a simulated Capacitor PushNotifications plugin (no real phone / Firebase here).
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const crypto = require('node:crypto'); const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-push');
const PORT = 3111; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 6000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(100); } return false; }
const cookies = {};
async function as(user, pass, method, url, body) {
  if (!cookies[user]) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }); cookies[user] = l.headers.get('set-cookie').split(';')[0]; }
  const r = await fetch(BASE + url, { method, headers: { cookie: cookies[user], ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
const MOCK = () => {
  localStorage.setItem('cp_debug', '1');
  const L = {}; window.__push = { channels: [], listeners: L, registered: 0 };
  window.Capacitor = { isNativePlatform: () => true, Plugins: {
    PushNotifications: {
      checkPermissions: async () => ({ receive: 'granted' }), requestPermissions: async () => ({ receive: 'granted' }),
      createChannel: async (c) => { window.__push.channels.push(c); },
      addListener: async (n, f) => { L[n] = f; return { remove() {} }; },
      register: async () => { window.__push.registered++; setTimeout(() => L.registration?.({ value: 'FAKE-FCM-TOKEN-0123456789abcdef' }), 50); },
    },
    LocalNotifications: { checkPermissions: async () => ({ display: 'granted' }), requestPermissions: async () => ({ display: 'granted' }), createChannel: async () => {}, schedule: async () => {}, addListener: () => ({ remove() {} }) },
  } };
};
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fake = JSON.stringify({ client_email: 'x@y.iam.gserviceaccount.com', project_id: 'p', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT), FCM_SERVICE_ACCOUNT: fake }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    // a call is already ringing for hisham BEFORE his app starts (app was closed)
    const call = await as('admin', PW, 'POST', '/api/calls', { distributorId: 1, video: false });
    check('setup: admin is ringing a distributor whose app is closed', !!call.callId && call.busy === false);
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true });
    await ctx.addInitScript(MOCK);
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    const reqs = []; page.on('request', (r) => { if (/\/api\/push\//.test(r.url())) reqs.push({ url: r.url().replace(BASE, ''), body: r.postData() }); });
    await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', 'hisham'); await page.fill('input[autocomplete=current-password]', 'hisham-pass-1234'); await page.click('button:has-text("دخول")');
    await page.waitForSelector('.top');
    check('ring channel is created: max importance, vibration, own ring sound', await waitFor(async () => (await page.evaluate(() => window.__push.channels)).some((c) => c.id === 'cp-calls' && c.importance === 5 && c.vibration && /^ring/.test(c.sound))));
    check('phone asks Firebase for a token and sends it to the server', await waitFor(() => reqs.some((r) => r.url === '/api/push/register' && /FAKE-FCM-TOKEN/.test(r.body))));
    check('token is sent together with the user\'s notification choices', reqs.some((r) => /"prefs":\{[^}]*"assigned":true/.test(r.body || '')), JSON.stringify(reqs.at(-1)));
    check('call that was ringing while the app was closed shows up on start', await waitFor(async () => /مكالمة صوتية واردة/.test(await page.locator('.call-overlay').innerText().catch(() => ''))));
    await page.click('.call-overlay .call-btn.bad'); await sleep(500);
    check('declined: no leftover ringing', (await as('hisham', 'hisham-pass-1234', 'GET', '/api/calls/pending')).call === null);
    // tapping a notification opens the screen it names
    await page.evaluate(() => window.__push.listeners.pushNotificationActionPerformed({ notification: { data: { url: '#/history' } } }));
    check('tapping a notification opens its screen', await waitFor(() => /#\/history$/.test(page.url())));
    // changing a choice re-sends the choices
    await page.goto(BASE + '/#/account'); await page.waitForSelector('.top'); await sleep(500); reqs.length = 0;
    await page.locator('label:has-text("طرود جديدة") input[type=checkbox]').first().click();
    check('changing a notification choice updates the server', await waitFor(() => reqs.some((r) => r.url === '/api/push/register' && /"assigned":false/.test(r.body))), JSON.stringify(reqs));
    // logout removes this phone's token
    reqs.length = 0; await page.click('button[aria-label="خروج"]');
    check('logout removes the phone from the server (no alerts for a logged-out user)', await waitFor(() => reqs.some((r) => r.url === '/api/push/unregister' && /FAKE-FCM-TOKEN/.test(r.body))));
    check('no uncaught JavaScript errors', !errors.length, JSON.stringify(errors));
  } catch (e) { check('test run completed without an exception', false, e.stack); }
  finally { await browser.close(); srv.kill(); }
  const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
