// Browser checks for: daily work session (open / close / Z report), warehouse intake before assignment, search filters,
// distributor status filters.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-flow');
const PORT = 3103; const BASE = `http://localhost:${PORT}`;
const SHOTS = path.join(OUT, 'shots'); fs.mkdirSync(SHOTS, { recursive: true });
const results = []; const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie;
async function api(method, url, body) {
  if (!cookie) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Admin-Pass-123' }) }); cookie = l.headers.get('set-cookie').split(';')[0]; }
  const r = await fetch(BASE + url, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
async function hidScan(page, text) {
  await page.evaluate((text) => { document.activeElement?.blur?.(); for (const ch of text) { const code = /[a-z]/i.test(ch) ? `Key${ch.toUpperCase()}` : /\d/.test(ch) ? `Digit${ch}` : ch === '-' ? 'Minus' : ''; document.dispatchEvent(new KeyboardEvent('keydown', { key: ch, code, shiftKey: /[A-Z]/.test(ch), bubbles: true })); } document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true })); }, text);
  await sleep(1200);
}
const confirm = async (page) => { await page.click('.overlay .btn.primary >> nth=-1'); await sleep(600); };

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, hasTouch: true, acceptDownloads: true });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[autocomplete=current-password]', 'Admin-Pass-123'); await page.click('button:has-text("دخول")');
    await page.waitForSelector('.session-banner');
    check('home shows the open session Z-0001', /Z-0001 مفتوحة/.test(await page.textContent('.session-banner')));
    await page.screenshot({ path: path.join(SHOTS, 'flow-01-home-session.png') });

    // ---- close session -> Z report ----
    await page.click('.session-banner button:has-text("إغلاق الجلسة")'); await confirm(page);
    await page.waitForSelector('h2:has-text("تقرير Z-0001")', { timeout: 15000 });
    const zText = await page.textContent('main');
    check('closing produces the Z-0001 report, reconciled', /الأرقام متطابقة/.test(zText) && /إغلاق:/.test(zText));
    check('Z report lists assignments of the session (160) and per-distributor rows', /إسنادللموزعين160/.test(zText.replace(/\s+/g, '')) && /هشام/.test(zText));
    await page.screenshot({ path: path.join(SHOTS, 'flow-02-z-report.png'), fullPage: true });

    // ---- no session: intake blocked ----
    await page.click('.bottom-nav a[data-href="#/stockin"]'); await page.waitForSelector('h2:has-text("إدخال الطرود للمستودع")');
    check('intake page shows "no open session" banner', (await page.locator('.session-banner.closed').count()) === 1);
    await page.fill('input[placeholder="رقم التتبع"]', 'NEW-STOCK-0'); await page.click('button:has-text("إدخال") >> nth=0'); await sleep(800);
    check('intake without a session is refused by the server', (await page.locator('.toast:has-text("لا توجد جلسة مفتوحة")').count()) >= 1 && (await api('GET', '/api/admin/parcels/NEW-STOCK-0')).error?.code === 'UNKNOWN_TRACKING');
    await page.click('.session-banner button:has-text("فتح جلسة اليوم")'); await confirm(page); await sleep(800);
    check('session Z-0002 opened from the intake page', /Z-0002 مفتوحة/.test(await page.textContent('.session-banner')));

    // ---- intake: HID, manual, paste, duplicates ----
    await hidScan(page, 'NEW-STOCK-1');
    await page.fill('input[placeholder="رقم التتبع"]', 'NEW-STOCK-2'); await page.press('input[placeholder="رقم التتبع"]', 'Enter'); await sleep(800);
    await page.fill('textarea', 'NEW-STOCK-3\nNEW-STOCK-4\n000000000001'); await page.click('button:has-text("إدخال القائمة")'); await sleep(1000);
    const st = await Promise.all(['NEW-STOCK-1', 'NEW-STOCK-2', 'NEW-STOCK-3', 'NEW-STOCK-4'].map((t) => api('GET', `/api/admin/parcels/${t}`)));
    check('intake by Bluetooth scanner, manual entry and paste: 4 parcels IN_WAREHOUSE', st.every((p) => p.status === 'IN_WAREHOUSE'));
    const counters = (await page.textContent('.counters')).replace(/\s+/g, '');
    check('intake counters: 4 added, 1 already existing', /4أُدخل/.test(counters) && /1موجودمسبقاً/.test(counters), counters);
    check('existing parcel explained (status + distributor)', (await page.locator('.list-item:has-text("000000000001")').textContent()).includes('هشام'));
    await page.screenshot({ path: path.join(SHOTS, 'flow-03-stockin.png'), fullPage: true });

    // ---- assignment only for parcels taken in ----
    await page.click('a:has-text("الخطوة التالية: توزيع الطرود")'); await page.waitForSelector('h2:has-text("توزيع الطرود")');
    await page.click('.chip:has-text("شمسو")');
    await page.fill('input[placeholder="رقم التتبع"]', 'NOT-TAKEN-IN-9'); await page.press('input[placeholder="رقم التتبع"]', 'Enter'); await sleep(900);
    check('assigning a parcel not taken into the warehouse is refused', (await page.locator('.list-item:has-text("NOT-TAKEN-IN-9")').textContent()).includes('غير مُدخل في المستودع') && (await api('GET', '/api/admin/parcels/NOT-TAKEN-IN-9')).error?.code === 'UNKNOWN_TRACKING');
    await hidScan(page, 'NEW-STOCK-1');
    check('parcel taken in is assigned', (await api('GET', '/api/admin/parcels/NEW-STOCK-1')).responsible === 'شمسو');

    // ---- direct mode: take in + assign in one step, then RECEIVER returns it to stock ----
    await page.click('.chip:has-text("إدخال وتوزيع مباشر")');
    await hidScan(page, 'DIRECT-777');
    const dd = await api('GET', '/api/admin/parcels/DIRECT-777');
    check('direct mode: unknown parcel is taken in and assigned to شمسو in one scan', dd.responsible === 'شمسو' && dd.events.map((e) => e.type).join() === 'REGISTERED,ASSIGNED');
    check('direct mode is labelled in the session log', (await page.locator('.list-item:has-text("DIRECT-777")').textContent()).includes('مباشرة'));
    await page.click('.chip:has-text("من المستودع فقط")');
    await page.click('.bottom-nav a[data-href="#/receiver"]'); await page.waitForSelector('h2:has-text("RECEIVER")');
    await hidScan(page, 'DIRECT-777');
    check('scanning it in RECEIVER puts it into warehouse stock', (await api('GET', '/api/admin/parcels/DIRECT-777')).status === 'RETURNED_TO_WAREHOUSE');
    // expected distributor = هشام, but the parcel is أيوب's -> review list, then «استلام»
    await page.selectOption('select.input', { label: 'هشام' });
    await hidScan(page, '000000000071');
    await page.waitForSelector('.overlay:has-text("استلام طرد يحتاج مراجعة")', { timeout: 5000 });
    await page.click('.overlay button:has-text("لاحقاً")'); await sleep(400); // choose "later": it waits in the review list
    check('parcel of another distributor than expected waits for review (not received yet)', (await page.locator('.list-item.review:has-text("000000000071")').count()) === 1 && (await api('GET', '/api/admin/parcels/000000000071')).status === 'ASSIGNED');
    await page.click('.list-item.review button:has-text("استلام")'); await sleep(1000);
    check('«استلام» on the reviewed parcel receives it', (await api('GET', '/api/admin/parcels/000000000071')).status === 'RETURNED_TO_WAREHOUSE');
    // undo a receipt scanned by mistake (admin password + reason)
    await page.click('.list-item:has-text("000000000071") button[title="تراجع عن الاستلام"]');
    await page.waitForSelector('.overlay form.sheet'); await page.fill('.overlay form.sheet > textarea', 'مسح بالخطأ'); await page.fill('.overlay input[type=password]', 'Admin-Pass-123'); await page.click('.overlay form.sheet button[type=submit]'); await sleep(1200);
    const back = await api('GET', '/api/admin/parcels/000000000071');
    check('undo a receipt: parcel goes back to its distributor', back.status === 'ASSIGNED' && back.responsible === 'أيوب');

    // ---- filters ----
    await page.click('.bottom-nav a[data-href="#/search"]'); await page.waitForSelector('h3:has-text("بحث متقدم")');
    await page.click('.filters .chip:has-text("موجود في المستودع")');
    await page.selectOption('.filters select >> nth=0', '0');
    await page.click('.filters button:has-text("بحث")'); await page.waitForSelector('.result-count');
    check('filter: in warehouse + no distributor = 40 + 3 new', /43 طرد/.test(await page.textContent('.result-count')), await page.textContent('.result-count'));
    await page.click('.filters button:has-text("مسح الفلاتر")');
    await page.click('.filters .chip:has-text("مسند")'); await page.fill('.filters input.mono', 'NEW-STOCK');
    await page.click('.filters button:has-text("بحث")'); await page.waitForSelector('.result-count');
    check('filter: status assigned + text NEW-STOCK = 1', /1 طرد/.test(await page.textContent('.result-count')));
    const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('.filters button:has-text("CSV")').dispatchEvent('click')]);
    const csv = fs.readFileSync(await dl.path(), 'utf8');
    check('filtered results export to CSV', csv.includes('NEW-STOCK-1') && csv.includes('شمسو') && csv.split('\n').length === 2);
    await page.screenshot({ path: path.join(SHOTS, 'flow-04-filters.png'), fullPage: true });

    // ---- provisional Z report for the open session ----
    await page.click('.bottom-nav a[data-href="#/"]'); await page.click('.session-banner a:has-text("تقرير مؤقت")'); await page.waitForSelector('h2:has-text("Z-0002")');
    const pz = (await page.textContent('main')).replace(/\s+/g, '');
    check('provisional Z-0002: 5 taken in (incl. direct), 2 assigned, 1 received, reconciled', /إدخالللمستودع5/.test(pz) && /إسنادللموزعين2/.test(pz) && /استلامبالمستودع\(RECEIVER\)1/.test(pz) && /الأرقاممتطابقة/.test(pz));
    await page.click('.bottom-nav a[data-href="#/reports"]'); await page.waitForSelector('.list-item:has-text("Z-0001")');
    check('reports page lists Z-0001 (reconciled) and Z-0002 (open)', (await page.locator('.list-item:has-text("Z-0001"):has-text("مطابق")').count()) === 1 && (await page.locator('.list-item:has-text("Z-0002"):has-text("مفتوحة")').count()) === 1);

    // ---- distributor status filter chips ----
    const d = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true })).newPage();
    await d.goto(BASE + '/'); await d.fill('input[autocomplete=username]', 'hisham'); await d.fill('input[autocomplete=current-password]', 'hisham-pass-1234'); await d.click('button:has-text("دخول")'); await d.waitForSelector('.stats');
    const hc = (await d.context().cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    await fetch(BASE + '/api/my/parcels/000000000002/action', { method: 'POST', headers: { cookie: hc, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'CANCELLED' }) });
    await d.reload(); await d.waitForSelector('.stats');
    await d.click('.chip:has-text("ملغى")'); await sleep(300);
    check('distributor filter "ملغى" shows only the cancelled parcel', (await d.locator('main .list .list-item').count()) === 1 && (await d.locator('main .list .list-item').textContent()).includes('000000000002'));
    // ---- every screen fits a 390 px phone (anything wider pushes the bottom bar off-screen) ----
    const wide = [];
    for (const r of ['#/', '#/stockin', '#/assign', '#/receiver', '#/distributors', '#/distributor/1', '#/search', '#/search/000000000001', '#/reports', '#/z/1', '#/labels', '#/log', '#/settings', '#/list/IN_WAREHOUSE']) {
      await page.goto(BASE + '/' + r); await sleep(1200);
      const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (w > 1) wide.push(`${r}:+${w}px`);
      if (/(^|\s)(null|undefined)(\s|$)/.test(await page.evaluate(() => document.querySelector('main').innerText))) wide.push(`${r}: shows null/undefined`);
    }
    for (const r of ['#/', '#/history', '#/account', '#/p/000000000002']) {
      await d.goto(BASE + '/' + r); await sleep(1200);
      const w = await d.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (w > 1) wide.push(`dist ${r}:+${w}px`);
      if (/(^|\s)(null|undefined)(\s|$)/.test(await d.evaluate(() => document.querySelector('main').innerText))) wide.push(`dist ${r}: shows null/undefined`);
    }
    check('no screen is wider than the phone or shows "null" (admin 14 screens, distributor 4)', wide.length === 0, wide.join(' '));
    check('no uncaught JS errors', errors.length === 0, errors.slice(0, 2).join(' | '));
  } catch (e) { check('E2E crashed', false, e.stack.split('\n').slice(0, 3).join(' / ')); }
  finally { await browser.close(); srv.kill(); }
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`); process.exit(failed ? 1 : 0);
})();
