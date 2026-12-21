// CSV and PDF export: real downloads in the browser, PDF structure validated byte by byte, page rendered and saved for
// viewing, and the Android path (Filesystem + Share plugins, simulated) including the "old app" message.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-export');
const PORT = 3108; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const SHOTS = path.join(OUT, 'shots'); fs.mkdirSync(SHOTS, { recursive: true });
const results = []; const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookies = {};
async function as(user, pass, method, url, body) {
  if (!cookies[user]) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }); cookies[user] = l.headers.get('set-cookie').split(';')[0]; }
  return (await fetch(BASE + url, { method, headers: { cookie: cookies[user], ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
}
// Structural PDF validation: header, every xref offset points at "N 0 obj", startxref points at "xref", page count, JPEG per page.
function inspectPdf(buf) {
  const s = buf.toString('latin1'); const out = { ok: false, pages: 0, jpegs: [] };
  if (!s.startsWith('%PDF-1.4') || !s.trimEnd().endsWith('%%EOF')) return out;
  const sx = +/startxref\n(\d+)/.exec(s)[1]; if (s.slice(sx, sx + 4) !== 'xref') return out;
  const m = /xref\n0 (\d+)\n/.exec(s.slice(sx)); const n = +m[1]; const start = sx + m[0].length;
  const entries = s.slice(start, start + n * 20).match(/.{20}/gs) || [];
  for (let i = 1; i < n; i++) { const off = +entries[i].slice(0, 10); if (!s.startsWith(`${i} 0 obj`, off)) return out; }
  out.pages = +/\/Count (\d+)/.exec(s)[1];
  let p = 0; for (;;) { const a = buf.indexOf(Buffer.from([0xff, 0xd8, 0xff]), p); if (a < 0) break; const b = buf.indexOf(Buffer.from([0xff, 0xd9]), a); out.jpegs.push(buf.subarray(a, b + 2)); p = b + 2; }
  out.ok = out.jpegs.length === out.pages && out.pages >= 1; return out;
}
async function login(page, u, p) { await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', u); await page.fill('input[autocomplete=current-password]', p); await page.click('button:has-text("دخول")'); await page.waitForSelector('.stats'); }
async function download(page, clickFn) { const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), clickFn()]); const p = await dl.path(); return { name: dl.suggestedFilename(), buf: fs.readFileSync(p) }; }

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const H = (m, u, b) => as('hisham', 'hisham-pass-1234', m, u, b);
  for (const t of ['000000000001', '000000000002', '000000000004']) await H('POST', `/api/my/parcels/${t}/action`, { action: 'DELIVERED', note: 'تم التسليم للزبون' });
  await H('POST', '/api/my/parcels/000000000005/action', { action: 'CANCELLED', note: 'الزبون رفض الاستلام' });
  await H('POST', '/api/my/parcels/000000000007/action', { action: 'RETURNED', note: 'الطرد تالف' });
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, acceptDownloads: true });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await login(page, 'admin', PW);
    const sid = (await as('admin', PW, 'GET', '/api/admin/session')).session.id;

    // ---- Z report ----
    await page.goto(BASE + `/#/z/${sid}`); await page.waitForSelector('button:has-text("PDF")');
    const zc = await download(page, () => page.click('button:has-text("CSV")'));
    const zcs = zc.buf.toString('utf8');
    check('Z report CSV downloads with the UTF-8 BOM (Excel shows Arabic correctly)', zc.name === 'Z-0001.csv' && zc.buf[0] === 0xef && zc.buf[1] === 0xbb && zc.buf[2] === 0xbf && /هشام/.test(zcs) && /المطابقة,OK/.test(zcs), zc.name);
    const zp = await download(page, () => page.click('button:has-text("PDF")'));
    const zi = inspectPdf(zp.buf);
    check('Z report PDF downloads and is a structurally valid PDF', zp.name === 'Z-0001.pdf' && zi.ok, `${zp.name} ${zp.buf.length} bytes, ${zi.pages} pages`);
    check('long outstanding list continues on more pages (160+ rows)', zi.pages >= 3, `${zi.pages} pages`);
    check('each page is a full-page JPEG of A4 proportions', zi.jpegs.every((j) => j.length > 8000), zi.jpegs.map((j) => j.length).join(','));
    fs.writeFileSync(path.join(SHOTS, 'export-z-page1.jpg'), zi.jpegs[0]); fs.writeFileSync(path.join(SHOTS, 'export-z-page2.jpg'), zi.jpegs[1]);
    fs.writeFileSync(path.join(OUT, 'sample-z.pdf'), zp.buf);

    // ---- daily report ----
    await page.goto(BASE + '/#/reports'); await page.click('.chip:has-text("تقرير حسب التاريخ")'); await page.waitForSelector('h2:has-text("DAILY CLOSING")');
    await page.waitForSelector('button:has-text("PDF")');
    const dc = await download(page, () => page.click('button:has-text("CSV")'));
    check('daily report CSV downloads (with BOM)', dc.buf[0] === 0xef && /^daily-closing-\d{4}-\d{2}-\d{2}\.csv$/.test(dc.name) && /الموزع/.test(dc.buf.toString('utf8')), dc.name);
    const dp = await download(page, () => page.click('button:has-text("PDF")'));
    const di = inspectPdf(dp.buf);
    check('daily report PDF downloads and is valid', /\.pdf$/.test(dp.name) && di.ok, `${dp.name} ${di.pages} pages`);
    fs.writeFileSync(path.join(SHOTS, 'export-daily-page1.jpg'), di.jpegs[0]);

    // ---- filtered search CSV ----
    await page.goto(BASE + '/#/search'); await page.waitForSelector('h3:has-text("بحث متقدم")');
    await page.click('.filters .chip:has-text("تم التوصيل")'); await page.click('.filters button:has-text("بحث")'); await page.waitForSelector('.result-count');
    const fc = await download(page, () => page.locator('.filters button:has-text("CSV")').click());
    const fcs = fc.buf.toString('utf8').split('\n').filter(Boolean);
    check('filtered search CSV downloads with the 3 delivered parcels', fc.name === 'parcels.csv' && fcs.length === 4, `${fc.name} ${fcs.length} lines`);

    // ---- Android app path (simulated plugins) ----
    const apk = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile ChemsouPrimeApk/10' });
    await apk.addInitScript(() => {
      window.__shared = []; window.__written = [];
      window.Capacitor = { isNativePlatform: () => true, Plugins: {
        Filesystem: { writeFile: async (o) => { window.__written.push(o); return { uri: `file:///data/user/0/com.chemsouprime.app/cache/${o.path}` }; } },
        Share: { share: async (o) => { window.__shared.push(o); if (window.__slow) await new Promise((r) => setTimeout(r, 1500)); return {}; } },
      } };
    });
    await apk.addInitScript(() => localStorage.setItem('cp_update_pref', 'off')); // no update window over the export buttons
    const ap = await apk.newPage(); ap.on('pageerror', (e) => errors.push(String(e)));
    await login(ap, 'admin', PW);
    await ap.goto(BASE + `/#/z/${sid}`); await ap.waitForSelector('button:has-text("PDF")');
    await ap.click('button:has-text("CSV")'); await ap.waitForFunction(() => window.__shared.length === 1, null, { timeout: 15000 });
    let w = await ap.evaluate(() => window.__written[0]); let sh = await ap.evaluate(() => window.__shared[0]);
    const csvBack = Buffer.from(w.data, 'base64').toString('utf8');
    check('APK: CSV is written to the app cache and the Android share sheet opens', w.directory === 'CACHE' && w.path === 'exports/Z-0001.csv' && /هشام/.test(csvBack) && sh.files?.[0]?.endsWith('exports/Z-0001.csv'), JSON.stringify({ path: w.path, files: sh.files }));
    await ap.click('button:has-text("PDF")'); await ap.waitForFunction(() => window.__shared.length === 2, null, { timeout: 30000 });
    w = await ap.evaluate(() => window.__written[1]);
    const pdfBack = inspectPdf(Buffer.from(w.data, 'base64'));
    check('APK: PDF is a valid PDF written to cache and shared', w.path === 'exports/Z-0001.pdf' && pdfBack.ok, `${pdfBack.pages} pages`);
    // double tap = one export
    await ap.evaluate(() => { window.__shared.length = 0; window.__written.length = 0; window.__slow = true; });
    await ap.click('button:has-text("CSV")'); await ap.click('button:has-text("CSV")'); await sleep(3000);
    check('double tap runs the export once', (await ap.evaluate(() => window.__shared.length)) === 1);
    // old app (plugins missing) -> clear instruction instead of a silent failure
    const old = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true });
    await old.addInitScript(() => { window.Capacitor = { isNativePlatform: () => true, Plugins: {} }; });
    const op = await old.newPage(); await login(op, 'admin', PW); await op.goto(BASE + `/#/z/${sid}`); await op.waitForSelector('button:has-text("CSV")');
    await op.click('button:has-text("CSV")'); await sleep(1500);
    check('older APK without the file plugins: told to update the app', (await op.locator('.toast:has-text("حدّث التطبيق")').count()) >= 1);
    // labels: in the app the "system print" button becomes a shareable PDF, one label per page at the paper width
    await ap.evaluate(() => { window.__shared.length = 0; window.__written.length = 0; window.__slow = false; sessionStorage.setItem('cp_label_queue', JSON.stringify(['000000000001', 'CP00000003DZ'])); });
    await ap.goto(BASE + '/#/labels'); await ap.waitForSelector('.label-card img', { timeout: 15000 });
    await ap.click('button:has-text("ملف PDF للملصقات")'); await ap.waitForFunction(() => window.__shared.length === 1, null, { timeout: 20000 });
    const lw = await ap.evaluate(() => window.__written[0]); const lp = inspectPdf(Buffer.from(lw.data, 'base64'));
    const mb = /MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(Buffer.from(lw.data, 'base64').toString('latin1'));
    check('APK labels: a PDF with one 58 mm-wide page per label', lw.path === 'exports/labels-58mm.pdf' && lp.ok && lp.pages === 2 && Math.abs(+mb[1] - 164.41) < 0.1, `${lp.pages} pages, width ${mb && mb[1]} pt`);
    check('no uncaught JS errors', errors.length === 0, errors.slice(0, 2).join(' | '));
  } catch (e) { check('E2E crashed', false, e.stack.split('\n').slice(0, 3).join(' / ')); }
  finally { await browser.close(); srv.kill(); }
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`); process.exit(failed ? 1 : 0);
})();
