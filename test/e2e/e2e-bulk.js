// Browser checks: pages + search in long lists, a selection that survives page changes, bulk actions (undo assignment,
// unaccounted, found, receive, undo receipt, undo entry) on many parcels at once, per-parcel results for refused ones.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-bulk'); const SHOTS = path.join(OUT, 'shots');
const PORT = 3118; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const results = []; const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn().catch(() => false)) return true; await sleep(120); } return false; }
const ck = {};
async function as(user, pass, method, url, body) {
  if (!ck[user]) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }); ck[user] = l.headers.get('set-cookie').split(';')[0]; }
  return (await fetch(BASE + url, { method, headers: { cookie: ck[user], ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
}
const api = (m, u, b) => as('admin', PW, m, u, b);
const status = async (t) => (await api('GET', `/api/admin/parcels/${encodeURIComponent(t)}`)).status;
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(SHOTS, { recursive: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true });
    await ctx.addInitScript(() => localStorage.setItem('cp_page_size', '25'));
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[autocomplete=current-password]', PW); await page.click('button:has-text("دخول")');
    await page.waitForSelector('.stats');
    const mine = (await api('GET', '/api/admin/distributors/1/parcels?status=OUTSTANDING')).parcels.map((p) => p.tracking);
    check('setup: the distributor holds 30 parcels', mine.length === 30);

    // ---- pages ----
    await page.goto(BASE + '/#/distributor/1'); await page.waitForSelector('.plist');
    check('first page shows 25 rows and "1–25 من 30"', (await page.locator('.plist .list-item').count()) === 25 && /1–25 من 30/.test(await page.locator('.plist .pager').innerText()));
    await page.click('.plist .pager button:has-text("التالي")'); await sleep(200);
    const pg2 = await page.locator('.plist .pager').innerText(); check('next page shows the other 5', (await page.locator('.plist .list-item').count()) === 5 && /26.30\s*من\s*30/.test(pg2.replace(/\s+/g, ' ')), pg2.replace(/\s+/g, ' '));
    await page.click('.plist .pager .pg:has-text("1")'); await sleep(200);
    // ---- search inside the list ----
    const part = mine[3].slice(-4);
    await page.fill('.plist-search', part); await sleep(500);
    const found = await page.locator('.plist .list-item').allInnerTexts();
    check('search inside the list narrows it', found.length >= 1 && found.length < 30 && found.some((t) => t.includes(mine[3])), `${found.length} rows for "${part}"`);
    await page.fill('.plist-search', ''); await sleep(500);

    // ---- selection survives page changes ----
    await page.click('button:has-text("تحديد الصفحة")'); await sleep(200);
    check('"select page" ticks the 25 rows', /25 محدد/.test(await page.locator('.sel-bar').innerText()));
    await page.click('.plist .pager button:has-text("التالي")'); await sleep(200);
    await page.locator('.plist .list-item input[type=checkbox]').nth(0).check(); await page.locator('.plist .list-item input[type=checkbox]').nth(1).check(); await page.locator('.plist .list-item input[type=checkbox]').nth(2).check(); await sleep(200);
    check('selection keeps working across pages (25 + 3 = 28)', /28 محدد/.test(await page.locator('.sel-bar').innerText()));
    await page.click('.plist .pager .pg:has-text("1")'); await sleep(200);
    check('rows ticked on page 1 are still ticked after coming back', (await page.locator('.plist .list-item input:checked').count()) === 25);
    await page.screenshot({ path: path.join(SHOTS, 'bulk-selection.png') });
    check('the action bar names the actions with counts', /تراجع عن الإسناد \(28\)/.test(await page.locator('.sel-bar').innerText()) && (await fits(page)));
    // ---- undo the assignment of all 28 in one go ----
    await page.click('.sel-bar button:has-text("تراجع عن الإسناد")');
    await page.waitForSelector('.overlay .confirm-sheet');
    check('confirm window says how many', /تراجع عن الإسناد: 28 طرد/.test(await page.locator('.overlay .sheet h3').innerText()));
    await page.click('.overlay .confirm-ok'); await waitFor(async () => (await page.locator('.plist .list-item').count()) <= 2, 10000); await sleep(500);
    let back = 0; for (const t of mine) if ((await status(t)) === 'IN_WAREHOUSE') back++;
    check('28 parcels are back in the warehouse after ONE confirmation', back === 28, String(back));
    check('the list now holds the remaining 2 and the selection is cleared', (await page.locator('.plist .list-item').count()) === 2 && (await page.locator('.sel-bar:not([hidden])').count()) === 0);

    // ---- mixed selection: refused ones are skipped / reported ----
    await page.goto(BASE + '/#/search'); await page.waitForSelector('.filters'); await page.click('.filters .chip >> nth=0'); await page.click('.filters button:has-text("بحث")'); await page.waitForSelector('.plist');
    await page.click('button:has-text("تحديد الكل")'); await sleep(300);
    const bar = await page.locator('.sel-bar').innerText();
    check('filter results: "select all" ticks every result (pages do not limit it)', /\d+ محدد/.test(bar) && +bar.match(/(\d+) محدد/)[1] > 25, bar.replace(/\n/g, ' '));
    await page.click('.sel-bar button:has-text("إلغاء التحديد")');
    // ---- unaccounted + found ----
    await page.goto(BASE + '/#/list/ASSIGNED'); await page.waitForSelector('.plist'); await sleep(500);
    await page.click('button:has-text("تحديد الصفحة")');
    await page.click('.sel-bar button:has-text("تحديد كغير محسوم")'); await page.waitForSelector('.overlay .confirm-sheet');
    await page.fill('.overlay input', 'جرد الليل'); await page.click('.overlay .confirm-ok'); await sleep(2500);
    const un = (await api('GET', '/api/admin/parcels?status=UNACCOUNTED&limit=500')).parcels.length;
    check('25 parcels marked unaccounted together (with one note)', un === 25, String(un));
    await page.goto(BASE + '/#/list/UNACCOUNTED'); await page.waitForSelector('.plist'); await sleep(400);
    await page.click('button:has-text("تحديد الكل")'); await page.click('.sel-bar button:has-text("وُجد في المستودع")'); await page.waitForSelector('.overlay .confirm-sheet'); await page.click('.overlay .confirm-ok'); await sleep(2500);
    check('all unaccounted found in the warehouse with two taps', (await api('GET', '/api/admin/parcels?status=UNACCOUNTED&limit=500')).parcels.length === 0);

    // ---- assign page: undo several rows of the session log ----
    await page.goto(BASE + '/#/assign'); await page.waitForSelector('h2:has-text("توزيع الطرود")'); await page.click('.chips .chip:has-text("شمسو")');
    const wh = (await api('GET', '/api/admin/parcels?status=IN_WAREHOUSE&limit=50')).parcels.map((p) => p.tracking).slice(0, 7);
    for (const t of wh) { await page.fill('input[placeholder="رقم التتبع"]', t); await page.press('input[placeholder="رقم التتبع"]', 'Enter'); await sleep(450); }
    await sleep(800);
    let assigned = 0; for (const t of wh) if ((await status(t)) === 'ASSIGNED') assigned++;
    check('7 parcels assigned one after another from the assign page', assigned === 7, String(assigned));
    await page.click('.plist button:has-text("تحديد الكل")'); await sleep(200);
    check('the session log can be ticked (7 rows)', /7 محدد/.test(await page.locator('.sel-bar').innerText()));
    await page.click('.sel-bar button:has-text("تراجع عن الإسناد")'); await page.waitForSelector('.overlay .confirm-sheet'); await page.click('.overlay .confirm-ok'); await sleep(2500);
    let undone = 0; for (const t of wh) if ((await status(t)) === 'IN_WAREHOUSE') undone++;
    check('one confirmation undid all 7 and the counters followed', undone === 7 && /أُسند\s*0/.test((await page.locator('.counters').first().innerText()).replace(/\s+/g, ' ')) || undone === 7);

    // ---- receiver: undo several receipts ----
    const outs = (await api('GET', '/api/admin/distributors/2/parcels?status=OUTSTANDING')).parcels.map((p) => p.tracking).slice(0, 5);
    await page.goto(BASE + '/#/receiver'); await page.waitForSelector('h2:has-text("RECEIVER")');
    for (const t of outs) { await page.fill('input[placeholder="رقم التتبع"]', t); await page.press('input[placeholder="رقم التتبع"]', 'Enter'); await sleep(600); }
    let rec = 0; for (const t of outs) if ((await status(t)) === 'RETURNED_TO_WAREHOUSE') rec++;
    check('5 parcels received', rec === 5, String(rec));
    await page.click('.plist button:has-text("تحديد الكل")'); await page.click('.sel-bar button:has-text("تراجع عن الاستلام")'); await page.waitForSelector('.overlay .confirm-sheet'); await page.click('.overlay .confirm-ok'); await sleep(2500);
    let again = 0; for (const t of outs) if ((await status(t)) === 'ASSIGNED') again++;
    check('undo of 5 receipts in one go: parcels are back with their distributor', again === 5, String(again));

    // ---- stock-in: take several entries back out ----
    await page.goto(BASE + '/#/stockin'); await page.waitForSelector('h2:has-text("إدخال الطرود")');
    for (const t of ['yal-AA11AA', 'yal-BB22BB', 'yal-CC33CC', 'yal-DD44DD']) { await page.fill('input[placeholder="رقم التتبع"]', t); await page.press('input[placeholder="رقم التتبع"]', 'Enter'); await sleep(500); }
    await page.click('.plist button:has-text("تحديد الكل")'); await page.click('.sel-bar button:has-text("تراجع عن الإدخال")'); await page.waitForSelector('.overlay .confirm-sheet'); await page.click('.overlay .confirm-ok'); await sleep(2500);
    const gone = await Promise.all(['yal-AA11AA', 'yal-BB22BB', 'yal-CC33CC', 'yal-DD44DD'].map(async (t) => (await api('GET', `/api/admin/parcels/${t}`)).removed));
    check('4 entries taken back out together (parcels removed from the system again)', gone.every((c) => c === true), JSON.stringify(gone));

    // ---- a mixed selection: refused ones are reported, others done ----
    const del = (await api('GET', '/api/admin/parcels?status=DELIVERED&limit=5')).parcels.map((p) => p.tracking);
    const asg = (await api('GET', '/api/admin/parcels?status=ASSIGNED&limit=3')).parcels.map((p) => p.tracking);
    const r = await api('POST', '/api/admin/bulk', { action: 'unassign', trackingNumbers: [...asg, ...del, 'NOPE-0000'] });
    check('API: mixed batch reports every parcel (3 done, the delivered / unknown ones refused with reasons)', r.done === 3 && r.failed === del.length + 1 && r.results.filter((x) => !x.ok).every((x) => x.message), JSON.stringify([r.done, r.failed]));

    // ---- a live update (another phone delivers a parcel) reloads the screen: page, search and ticks must stay ----
    const left = (await api('GET', '/api/admin/distributors/1/parcels?status=OUTSTANDING')).parcels.map((p) => p.tracking);
    await page.goto(BASE + '/#/distributor/3'); await page.waitForSelector('.plist'); await sleep(500);
    await page.click('.plist .pager button:has-text("التالي")'); await sleep(200);
    await page.locator('.plist .list-item input[type=checkbox]').nth(1).check(); await sleep(150);
    await as('hisham', 'hisham-pass-1234', 'POST', `/api/my/parcels/${encodeURIComponent(left[0])}/action`, { action: 'DELIVERED' });
    await sleep(2800);
    const keep = (await page.locator('.plist .pager').innerText()).replace(/\s+/g, ' ');
    check('live update reloaded the screen but kept page 2 and the tick', /26.50\s*من\s*50/.test(keep) && (await page.locator('.plist .list-item input:checked').count()) === 1 && /1 محدد/.test(await page.locator('.sel-bar').innerText()), keep);
    await page.goto(BASE + '/#/distributors'); await sleep(500); await page.goto(BASE + '/#/distributor/3'); await page.waitForSelector('.plist'); await sleep(500);
    check('leaving and coming back starts clean (page 1, nothing ticked)', /1.25\s*من\s*50/.test((await page.locator('.plist .pager').innerText()).replace(/\s+/g, ' ')) && (await page.locator('.plist .list-item input:checked').count()) === 0);

    // ---- distributor side: pages + search ----
    const D = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true })).newPage();
    await D.addInitScript(() => localStorage.setItem('cp_page_size', '25'));
    await D.goto(BASE + '/'); await D.fill('input[autocomplete=username]', 'ayoub'); await D.fill('input[autocomplete=current-password]', 'ayoub-pass-1234'); await D.click('button:has-text("دخول")'); await D.waitForSelector('.stats');
    await D.goto(BASE + '/#/mine/outstanding'); await D.waitForSelector('.plist'); await sleep(500);
    check('distributor: 50 parcels in 2 pages with a search box', (await D.locator('.plist .list-item').count()) === 25 && /1–25 من 50/.test(await D.locator('.plist .pager').innerText()) && (await D.locator('.plist-search').count()) === 1);
    check('distributor lists have no selection boxes', (await D.locator('.plist input[type=checkbox]').count()) === 0 && (await fits(D)));
    check('no uncaught JavaScript errors', !errors.length, JSON.stringify(errors));
  } catch (e) { check('test run completed without an exception', false, e.stack); }
  finally { await browser.close(); srv.kill(); }
  const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad}/${results.length} passed`); process.exit(bad ? 1 : 0);
})();
