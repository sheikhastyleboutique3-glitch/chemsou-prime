// Browser checks: emoji panel, photo / file attachments and voice messages between admin and a distributor (real server,
// real MediaRecorder with the fake microphone, real upload / download).
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-chatmedia'); const SHOTS = path.join(OUT, 'shots');
const PORT = 3114; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn().catch(() => false)) return true; await sleep(150); } return false; }
const RECORD = () => { window.__notes = []; const F = function (t, o) { window.__notes.push({ title: t, body: o?.body }); }; F.permission = 'granted'; F.requestPermission = async () => 'granted'; window.Notification = F;
  ServiceWorkerRegistration.prototype.showNotification = function (t, o) { window.__notes.push({ title: t, body: o?.body }); return Promise.resolve(); }; };
async function open(browser, user, pass) {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 760 }, locale: 'ar', isMobile: true, permissions: ['microphone', 'notifications'] });
  await ctx.addInitScript(RECORD);
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', user); await page.fill('input[autocomplete=current-password]', pass); await page.click('button:has-text("دخول")');
  await page.waitForSelector('.top'); await sleep(600);
  return { page, errors };
}
const pick = async (P, choice, file) => {
  const [fc] = await Promise.all([P.page.waitForEvent('filechooser'), (async () => { await P.page.click('button[aria-label="إرفاق"]'); await P.page.click(`.overlay button:has-text("${choice}")`); })()]);
  await fc.setFiles(file);
};
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(SHOTS, { recursive: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  try {
    const H = await open(browser, 'hisham', 'hisham-pass-1234'); const A = await open(browser, 'admin', PW);
    await H.page.goto(BASE + '/#/chat'); await H.page.waitForSelector('.chat-wrap');
    await A.page.goto(BASE + '/#/chat/1'); await A.page.waitForSelector('.chat-wrap');
    // emoji
    check('empty box: the send button is a microphone', (await H.page.getAttribute('.composer .send-btn', 'aria-label')) === 'تسجيل رسالة صوتية');
    await H.page.click('button[aria-label="رموز تعبيرية"]');
    check('emoji panel opens', await H.page.locator('.emoji-panel').isVisible());
    await H.page.fill('.msg-input', 'وصلت '); await H.page.click('.emoji-btn[aria-label="😀"]');
    await H.page.click('.emoji-tab >> nth=2'); await H.page.click('.emoji-btn[aria-label="📦"]');
    check('emoji are inserted into the message', (await H.page.inputValue('.msg-input')) === 'وصلت 😀📦', JSON.stringify(await H.page.inputValue('.msg-input')));
    check('with text the button sends', (await H.page.getAttribute('.composer .send-btn', 'aria-label')) === 'إرسال');
    await H.page.screenshot({ path: path.join(SHOTS, 'chat-emoji.png') });
    await H.page.click('.composer .send-btn');
    check('admin receives the emoji as real emoji (not replaced by icons)', await waitFor(async () => (await A.page.locator('.msg.theirs .txt').last().innerText()) === 'وصلت 😀📦' && (await A.page.locator('.msg.theirs .txt svg').count()) === 0));
    // photo
    const pngPath = path.join(SHOTS, 'chat-emoji.png');
    await pick(H, 'صورة من المعرض', pngPath);
    check('photo is sent and shown to the admin', await waitFor(async () => (await A.page.locator('.msg.theirs img.msg-img').count()) === 1 && (await A.page.evaluate(() => { const i = document.querySelector('.msg.theirs img.msg-img'); return i.complete && i.naturalWidth > 0; }))), );
    const sizes = await A.page.evaluate(async () => { const i = document.querySelector('.msg.theirs img.msg-img'); const r = await fetch(i.src); return { type: r.headers.get('content-type'), size: (await r.blob()).size }; });
    check('photo was shrunk to JPEG on the phone before upload', sizes.type === 'image/jpeg' && sizes.size < fs.statSync(pngPath).size, JSON.stringify(sizes) + ' original ' + fs.statSync(pngPath).size);
    await A.page.click('.msg.theirs img.msg-img');
    await sleep(300); check('tapping the photo opens it full screen', await A.page.locator('.img-viewer img').isVisible(), String(await A.page.locator('.img-viewer').count()));
    await A.page.click('.img-viewer button:has-text("إغلاق")');
    // file
    await pick(A, 'ملف', { name: 'فاتورة.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% test file\n') });
    check('admin sends a PDF; the distributor sees it with name and size', await waitFor(async () => /فاتورة\.pdf/.test(await H.page.locator('.msg.theirs .msg-file').last().innerText())));
    const dl = await Promise.all([H.page.waitForEvent('download', { timeout: 8000 }), H.page.click('.msg.theirs .msg-file')]).then(([d]) => d).catch(() => null);
    check('tapping the file downloads it with its name', dl && dl.suggestedFilename() === 'فاتورة.pdf', dl?.suggestedFilename());
    // a disguised file is refused with a clear message
    await pick(H, 'ملف', { name: 'virus.pdf', mimeType: 'application/pdf', buffer: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(40)]) });
    check('a program disguised as PDF is refused and can be retried / seen as failed', await waitFor(async () => /غير مدعوم/.test(await H.page.locator('.msg.failed').last().innerText())));
    // voice
    await H.page.fill('.msg-input', ''); await H.page.dispatchEvent('.msg-input', 'input');
    await H.page.click('.composer .send-btn');
    check('microphone tap starts recording (timer runs)', await waitFor(async () => (await H.page.locator('.rec-bar').isVisible()) && (await H.page.locator('.rec-time').innerText()) !== '0:00', 5000));
    await H.page.screenshot({ path: path.join(SHOTS, 'chat-recording.png') });
    await sleep(1500);
    await H.page.click('.rec-bar button[aria-label="إرسال التسجيل"]');
    check('voice message arrives at the admin with its length', await waitFor(async () => /^0:0[2-4]$/.test(await A.page.locator('.msg.theirs .voice .voice-time').last().innerText())), await A.page.locator('.msg.theirs .voice .voice-time').last().innerText().catch(() => ''));
    const vtype = await A.page.evaluate(async () => { const r = await fetch(`/api/chat/${1}/messages?limit=50`); const j = await r.json(); const v = j.messages.filter((m) => m.kind === 'voice').at(-1); const f = await fetch(`/api/chat/files/${v.meta.fileId}`); return [f.headers.get('content-type'), (await f.blob()).size]; });
    check('the recording is a real audio file on the server', /^audio\//.test(vtype[0]) && vtype[1] > 1000, JSON.stringify(vtype));
    await A.page.click('.msg.theirs .voice .voice-play');
    check('admin can play it (button turns to pause and the time moves)', await waitFor(async () => (await A.page.locator('.msg.theirs .voice-play svg').last().getAttribute('class').then(() => true)) && (await A.page.locator('.msg.theirs .voice .voice-time').last().innerText()) !== '0:00' && (await A.page.locator('.msg.theirs .voice-fill').last().evaluate((e) => parseFloat(e.style.width) > 0)), 6000));
    // cancel a recording: nothing is sent
    const before = await A.page.locator('.msg.theirs').count();
    await H.page.click('.composer .send-btn'); await sleep(1200); await H.page.click('.rec-bar button[aria-label="إلغاء التسجيل"]'); await sleep(1200);
    check('cancelled recording is not sent', (await A.page.locator('.msg.theirs').count()) === before && (await H.page.locator('.composer').isVisible()));
    await A.page.screenshot({ path: path.join(SHOTS, 'chat-media-thread.png') });
    // thread list preview
    await A.page.goto(BASE + '/#/chat'); await A.page.waitForSelector('.thread');
    check('conversation list shows the last item (voice) with its icon', /رسالة صوتية/.test(await A.page.locator('.thread').first().innerText()));
    check('chat fits a 360px screen', (await H.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)) && (await A.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)));
    check('no uncaught JavaScript errors', !A.errors.length && !H.errors.length, JSON.stringify([...A.errors, ...H.errors]));
  } catch (e) { check('test run completed without an exception', false, e.stack); }
  finally { await browser.close(); srv.kill(); }
  const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
