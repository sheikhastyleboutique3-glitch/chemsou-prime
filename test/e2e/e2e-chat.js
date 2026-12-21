// Browser checks for chat + voice/video calls. Two real browser pages (admin, distributor) talk through the real server;
// the WebRTC media is REAL (fake camera/microphone devices), so "connected" and "bytes/frames received" are measured.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-chat'); const SHOTS = path.join(OUT, 'shots');
const PORT = 3110; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookies = {};
async function as(user, pass, method, url, body) {
  if (!cookies[user]) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }); cookies[user] = l.headers.get('set-cookie').split(';')[0]; }
  const r = await fetch(BASE + url, { method, headers: { cookie: cookies[user], ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
const RECORD = () => {
  localStorage.setItem('cp_debug', '1'); window.__notes = [];
  const rec = (title, o) => window.__notes.push({ title, body: o?.body || '', tag: o?.tag });
  ServiceWorkerRegistration.prototype.showNotification = function (t, o) { rec(t, o); return Promise.resolve(); };
  const F = function (t, o) { rec(t, o); }; F.permission = 'granted'; F.requestPermission = async () => 'granted'; window.Notification = F;
};
async function open(browser, user, pass) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, permissions: ['camera', 'microphone', 'notifications'] });
  await ctx.addInitScript(RECORD);
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', user); await page.fill('input[autocomplete=current-password]', pass); await page.click('button:has-text("دخول")');
  await page.waitForSelector('.top'); await sleep(800);
  return { page, errors, notes: () => page.evaluate(() => window.__notes) };
}
const overlay = (P) => P.page.locator('.call-overlay');
async function waitFor(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(100); } return false; }
async function media(P) {
  const st = await P.page.evaluate(() => window.__cpCall.stats());
  const a = st.find((s) => s.type === 'inbound-rtp' && s.kind === 'audio'); const v = st.find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
  return { audioBytes: a?.bytesReceived || 0, videoFrames: v?.framesDecoded || 0, state: st.find((s) => s.type === 'transport')?.dtlsState };
}
const noNull = async (P) => !/\bnull\b|undefined|NaN/.test(await P.page.evaluate(() => document.body.innerText));
const fits = async (P) => P.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(SHOTS, { recursive: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  try {
    const A = await open(browser, 'admin', PW); const H = await open(browser, 'hisham', 'hisham-pass-1234'); const S = await open(browser, 'shamsou', 'shamsou-pass-1234');
    const me = await as('hisham', 'hisham-pass-1234', 'GET', '/api/auth/me'); const did = me.user.distributorId;

    // ---------- chat ----------
    await H.page.click('.chat-btn'); await H.page.waitForSelector('.chat-wrap');
    check('distributor opens his own chat from the header button', /#\/chat$/.test(H.page.url()));
    await H.page.fill('.msg-input', 'السلام عليكم، عندي سؤال عن طرد'); await H.page.click('.send-btn');
    await H.page.waitForSelector('.msg.mine:not(.pending)');
    check('sent message appears on the sender side (saved, not pending)', (await H.page.locator('.msg.mine .txt').first().innerText()).includes('عندي سؤال'));
    await A.page.click('.chat-btn'); await A.page.waitForSelector('.thread');
    const unreadBefore = await A.page.locator('.thread .badge-count').first().innerText().catch(() => '');
    check('admin conversation list shows the distributor with an unread counter', /هشام/.test(await A.page.locator('.thread').first().innerText()) && unreadBefore.trim() === '1', unreadBefore);
    check('admin got a system notification for the message', (await A.notes()).some((n) => /هشام/.test(n.title) && /عندي سؤال/.test(n.body)));
    await A.page.screenshot({ path: path.join(SHOTS, 'chat-list.png') });
    await A.page.click(`.thread[href="#/chat/${did}"]`); await A.page.waitForSelector('.chat-wrap');
    await sleep(600);
    check('admin sees the message; unread cleared after opening', (await A.page.locator('.msg.theirs .txt').first().innerText()).includes('عندي سؤال') && !(await A.page.locator('.chat-btn .badge-dot').isVisible()));
    await A.page.fill('.msg-input', 'أهلاً هشام، أرسل رقم التتبع'); await A.page.click('.send-btn');
    await H.page.waitForSelector('.msg.theirs'); await sleep(300);
    check('reply reaches the distributor live (no refresh)', (await H.page.locator('.msg.theirs .txt').first().innerText()).includes('رقم التتبع'));
    await waitFor(async () => (await A.page.locator('.msg.mine .tick.read').count()) > 0, 4000);
    check('sender sees the read tick (double check) once the other side has it open', (await A.page.locator('.msg.mine .tick.read').count()) > 0);
    const sT = await as('shamsou', 'shamsou-pass-1234', 'GET', '/api/chat/threads'); const sU = await as('shamsou', 'shamsou-pass-1234', 'GET', '/api/chat/unread');
    check('another distributor receives nothing and sees only his own thread', sT.threads.length === 1 && sU.total === 0 && !(await S.notes()).some((n) => /رقم التتبع|عندي سؤال/.test(n.body)));
    await H.page.screenshot({ path: path.join(SHOTS, 'chat-thread.png') });
    check('chat fits a 390px screen, no "null/undefined" text', (await fits(H)) && (await fits(A)) && (await noNull(H)) && (await noNull(A)));

    // ---------- video call: distributor -> admin ----------
    await H.page.click('button[aria-label="مكالمة فيديو"]');
    check('caller sees the ringing screen', await waitFor(async () => (await overlay(H).count()) === 1 && /يرنّ/.test(await overlay(H).innerText())));
    check('admin sees an incoming call screen with accept / decline', await waitFor(async () => (await overlay(A).count()) === 1 && /واردة/.test(await overlay(A).innerText())));
    await A.page.screenshot({ path: path.join(SHOTS, 'call-incoming.png') });
    check('incoming call produced a system notification', (await A.notes()).some((n) => /مكالمة فيديو من هشام/.test(n.title)));
    await A.page.click('.call-overlay .call-btn.ok');
    const conn = await waitFor(async () => (await overlay(A).getAttribute('class').catch(() => '')).includes('connected') && (await overlay(H).getAttribute('class').catch(() => '')).includes('connected'), 15000);
    check('call connects on both sides (real WebRTC)', conn);
    if (conn) {
      await sleep(2500);
      const ma = await media(A); const mh = await media(H);
      check('admin receives audio and video from the distributor', ma.audioBytes > 0 && ma.videoFrames > 0, JSON.stringify(ma));
      check('distributor receives audio and video from the admin', mh.audioBytes > 0 && mh.videoFrames > 0, JSON.stringify(mh));
      await A.page.screenshot({ path: path.join(SHOTS, 'call-active.png') });
      await A.page.click('.call-btn[aria-label="كتم الميكروفون"]');
      check('mute switches the microphone off', await A.page.evaluate(() => window.__cpCall.cur.local.getAudioTracks()[0].enabled === false));
      await A.page.click('.call-btn[aria-label="الكاميرا"]');
      check('camera toggle switches the camera off', await A.page.evaluate(() => window.__cpCall.cur.local.getVideoTracks()[0].enabled === false));
      check('call screen fits 390px', await fits(A));
      const t1 = await A.page.locator('.call-status').innerText(); await sleep(1500);
      check('call timer runs', (await A.page.locator('.call-status').innerText()) !== t1);
      await A.page.click('.call-btn[aria-label="إنهاء"]');
      check('hang up closes the call on BOTH sides', await waitFor(async () => (await overlay(A).count()) === 0 && (await overlay(H).count()) === 0));
      check('camera and microphone are released after the call', await A.page.evaluate(() => window.__cpCall.cur === null));
    }
    await sleep(500);
    check('call is logged in the thread as answered with a duration', /مكالمة فيديو \(\d+:\d\d\)/.test(await H.page.locator('.msg-call').last().innerText()));

    // ---------- decline: admin -> distributor ----------
    await A.page.click('button[aria-label="اتصال صوتي"]');
    check('distributor gets the incoming voice call', await waitFor(async () => (await overlay(H).count()) === 1 && /صوتية واردة/.test(await overlay(H).innerText())));
    await H.page.screenshot({ path: path.join(SHOTS, 'call-incoming-voice.png') });
    await H.page.click('.call-overlay .call-btn.bad');
    check('declined: both screens close', await waitFor(async () => (await overlay(A).count()) === 0 && (await overlay(H).count()) === 0));
    await sleep(500);
    check('declined call is logged', /مرفوضة/.test(await A.page.locator('.msg-call').last().innerText()));

    // ---------- missed: caller gives up while ringing ----------
    await H.page.goto(BASE + '/#/'); await H.page.waitForSelector('.top'); await sleep(800); // leave the chat so the alert is not suppressed
    await A.page.click('button[aria-label="اتصال صوتي"]');
    await waitFor(async () => (await overlay(H).count()) === 1);
    await A.page.evaluate(() => document.querySelector('button[aria-label="مكالمة فيديو"]').click()); await sleep(400);
    check('a second call from the same phone is refused while one is open', (await A.page.locator('.toasts').innerText()).includes('أنت في مكالمة بالفعل') && (await overlay(A).count()) === 1);
    await A.page.click('.call-overlay .call-btn.bad');
    check('caller cancels: the ringing stops on the other phone', await waitFor(async () => (await overlay(H).count()) === 0));
    await sleep(500);
    check('missed call is logged and the distributor is notified', /فائتة/.test(await A.page.locator('.msg-call').last().innerText()) && (await H.notes()).some((n) => /مكالمة فائتة/.test(n.title)));

    // ---------- audio-only call connects and carries audio ----------
    await H.page.goto(BASE + '/#/chat'); await H.page.waitForSelector('.chat-wrap'); await H.page.click('button[aria-label="اتصال صوتي"]');
    await waitFor(async () => (await overlay(A).count()) === 1);
    await A.page.click('.call-overlay .call-btn.ok');
    const c2 = await waitFor(async () => (await overlay(A).getAttribute('class').catch(() => '')).includes('connected'), 15000);
    await sleep(2000);
    const m2 = c2 ? await media(A) : {};
    check('voice-only call connects and carries audio (no video)', c2 && m2.audioBytes > 0 && m2.videoFrames === 0, JSON.stringify(m2));
    await H.page.click('.call-btn[aria-label="إنهاء"]'); await waitFor(async () => (await overlay(A).count()) === 0);

    check('no uncaught JavaScript errors on any page', !A.errors.length && !H.errors.length && !S.errors.length, JSON.stringify([...A.errors, ...H.errors, ...S.errors]));
  } catch (e) { check('test run completed without an exception', false, e.stack); }
  finally { await browser.close(); srv.kill(); }
  const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
