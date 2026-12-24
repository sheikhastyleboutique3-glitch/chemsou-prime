// Browser checks for: delete / restore / edit operations, distributor deletion & username edit,
// session counters from zero, hide / delete sessions, modified Z report.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-edit');
const PORT = 3104; const BASE = `http://localhost:${PORT}`; const PW = 'Admin-Pass-123';
const SHOTS = path.join(OUT, 'shots'); fs.mkdirSync(SHOTS, { recursive: true });
const results = []; const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookies = {};
async function as(user, pass, method, url, body) {
  if (!cookies[user]) { const l = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) }); cookies[user] = l.headers.get('set-cookie').split(';')[0]; }
  const r = await fetch(BASE + url, { method, headers: { cookie: cookies[user], ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
const api = (m, u, b) => as('admin', PW, m, u, b);
const hisham = (m, u, b) => as('hisham', 'hisham-pass-1234', m, u, b);
// confirm window: no password, no reason; coloured confirm + cancel buttons
async function confirmPw(page, { pick, cancel = false } = {}) {
  await page.waitForSelector('.overlay .confirm-sheet');
  if (pick) await page.click(`.overlay .chip:has-text("${pick}")`);
  await page.click(cancel ? '.overlay .confirm-cancel' : '.overlay .confirm-ok'); await sleep(1200);
}
const status = async (t) => (await api('GET', `/api/admin/parcels/${t}`)).status;

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, hasTouch: true })).newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[autocomplete=current-password]', PW); await page.click('button:has-text("دخول")');
    await page.waitForSelector('text=منذ فتح الجلسة');
    check('home shows this session\'s counters (160 assigned in Z-0001)', /أُسند/.test(await page.textContent('main')) && /160/.test(await page.locator('.card:has-text("منذ فتح الجلسة")').textContent()));

    // ---- delete / restore / edit on the parcel page ----
    await hisham('POST', '/api/my/parcels/000000000001/action', { action: 'DELIVERED', note: 'تم' });
    await page.goto(BASE + '/#/search/000000000001'); await page.waitForSelector('.timeline');
    await page.click('.timeline button:has-text("حذف")');
    check('confirm window: no password field, coloured confirm (red) and cancel buttons', (await page.locator('.overlay input[type=password]').count()) === 0
      && (await page.locator('.overlay .confirm-ok.bad').count()) === 1 && (await page.locator('.overlay .confirm-cancel').count()) === 1);
    await sleep(700); await page.screenshot({ path: path.join(SHOTS, 'confirm-delete.png') });
    await confirmPw(page, { cancel: true });
    check('cancel: nothing changes', (await status('000000000001')) === 'DELIVERED' && (await page.locator('.overlay').count()) === 0);
    await page.click('.timeline button:has-text("حذف")'); await confirmPw(page);
    check('delete "delivered": parcel back to ASSIGNED', (await status('000000000001')) === 'ASSIGNED');
    await page.waitForSelector('.timeline li.voided');
    check('deleted operation stays visible, struck out, with the default reason', /بقرار المدير/.test(await page.textContent('.timeline li.voided')));
    await page.screenshot({ path: path.join(SHOTS, 'edit-01-voided.png'), fullPage: true });
    await page.click('.timeline button:has-text("استرجاع")'); await confirmPw(page);
    check('restore: parcel DELIVERED again', (await status('000000000001')) === 'DELIVERED');
    await page.waitForSelector('.timeline button:has-text("تعديل")');
    await page.click('.timeline button:has-text("تعديل")'); await confirmPw(page, { pick: 'مرتجع' });
    const d1 = await api('GET', '/api/admin/parcels/000000000001');
    check('edit "delivered" → return: RETURN_PENDING, recorded by admin for هشام', d1.status === 'RETURN_PENDING' && d1.events.at(-1).by === 'المدير' && d1.events.at(-1).distributor === 'هشام');
    const ass = d1.events.find((e) => e.type === 'ASSIGNED');
    check('older operations offer no delete button (latest only)', (await page.locator('.timeline li').filter({ hasText: 'إسناد إلى موزع' }).locator('button').count()) === 0 && !!ass);

    // ---- from the distributor file ----
    await hisham('POST', '/api/my/parcels/000000000002/action', { action: 'CANCELLED' });
    await page.goto(BASE + '/#/distributor/1'); await page.waitForSelector('h3:has-text("نشاط الموزع")');
    const row = page.locator('tr:has-text("000000000002"):has-text("تم الإلغاء")');
    await row.locator('button[title="حذف"]').click(); await confirmPw(page, { reason: 'لم يُلغَ' });
    check('delete from the distributor\'s activity table works', (await status('000000000002')) === 'ASSIGNED');
    await page.waitForSelector('tr.voided');
    check('activity table shows the deleted row struck out', (await page.locator('tr.voided:has-text("000000000002")').count()) === 1);
    await page.click('button:has-text("تعديل اسم المستخدم")'); await page.fill('.overlay input', 'hisham.k'); await page.click('.overlay button:has-text("حفظ")'); await sleep(900);
    const login2 = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'hisham.k', password: 'hisham-pass-1234' }) });
    check('distributor username edited (login works with the new one)', login2.status === 200);
    await page.goto(BASE + '/#/distributor/4'); await page.waitForSelector('button:has-text("حذف الموزع")');
    await page.click('button:has-text("حذف الموزع")'); await sleep(600);
    check('deleting a distributor who still has parcels is refused', (await page.locator('.toast:has-text("لا يمكن حذف الموزع")').count()) >= 1);
    // empty a distributor, then delete him
    const ab = await as('abdelilah', 'abdelilah-pass-1234', 'GET', '/api/my/parcels');
    for (const p of ab.parcels) await as('abdelilah', 'abdelilah-pass-1234', 'POST', `/api/my/parcels/${p.tracking}/action`, { action: 'DELIVERED' });
    await page.reload(); await page.waitForSelector('button:has-text("حذف الموزع")');
    await page.click('button:has-text("حذف الموزع")'); await confirmPw(page);
    const list = (await api('GET', '/api/admin/distributors')).distributors.map((d) => d.name);
    check('empty distributor deleted (gone from the list)', !list.includes('عبد الإله') && list.length === 3, list.join(','));

    // ---- sessions ----
    await page.goto(BASE + '/#/'); await page.waitForSelector('.session-banner');
    await page.click('.session-banner button:has-text("إغلاق الجلسة")'); await page.click('.overlay .btn.primary >> nth=-1'); await page.waitForSelector('h2:has-text("تقرير Z-0001")');
    await page.click('button:has-text("حذف الجلسة")'); await confirmPw(page);
    check('a session with operations cannot be deleted', (await page.locator('.toast:has-text("لا يمكن حذف جلسة")').count()) >= 1);
    await page.goto(BASE + '/#/'); await page.click('.session-banner button:has-text("فتح جلسة اليوم")'); await page.click('.overlay .btn.primary >> nth=-1'); await sleep(1000);
    check('new session counters start from zero, with carried-over parcels', /0/.test(await page.locator('.card:has-text("منذ فتح الجلسة")').textContent()) && /مرحّل من جلسات سابقة/.test(await page.textContent('main')));
    // delete an operation that happened in the closed Z-0001 -> it shows "modified"
    const det = await api('GET', '/api/admin/parcels/000000000003');
    await hisham('POST', '/api/my/parcels/000000000003/action', { action: 'DELIVERED' }); // in Z-0002
    const z1 = (await api('GET', '/api/admin/sessions')).sessions.find((s) => s.number === 1);
    const d2 = await api('GET', '/api/admin/parcels/000000000001'); // its correction happened in Z-0001
    await api('POST', `/api/admin/events/${d2.deletableId}/void`, { reason: 'تجربة', password: PW });
    await page.goto(BASE + `/#/z/${z1.id}`); await page.waitForSelector('h2:has-text("Z-0001")');
    check('closed Z-0001 is marked "مُعدَّل" after an operation of it was deleted, still reconciled', /مُعدَّل/.test(await page.textContent('main')) && /الأرقام متطابقة/.test(await page.textContent('main')));
    await page.screenshot({ path: path.join(SHOTS, 'edit-02-z-modified.png'), fullPage: true });
    await page.click('button:has-text("إخفاء الجلسة")'); await confirmPw(page, { reason: 'تجربة' });
    await page.waitForSelector('.list-item:has-text("Z-0002")');
    check('hidden session disappears from the list', (await page.locator('.list-item:has-text("Z-0001")').count()) === 0);
    await page.click('label:has-text("إظهار الجلسات المخفية") input'); await page.waitForSelector('.list-item:has-text("Z-0001")');
    check('"show hidden" lists it again, marked hidden', (await page.locator('.list-item:has-text("Z-0001"):has-text("مخفية")').count()) === 1);
    await page.click('.list-item:has-text("Z-0001")'); await page.click('button:has-text("إظهار الجلسة")'); await confirmPw(page);
    check('unhide works', (await api('GET', '/api/admin/sessions')).sessions.some((s) => s.number === 1));
    // empty session opened by mistake -> delete
    await api('POST', '/api/admin/session/close', {}); const z3 = await api('POST', '/api/admin/session/open', {});
    await page.goto(BASE + `/#/z/${z3.id}`); await page.waitForSelector('button:has-text("حذف الجلسة")');
    await page.click('button:has-text("حذف الجلسة")'); await confirmPw(page);
    check('an empty session is deleted permanently', !(await api('GET', '/api/admin/sessions')).sessions.some((s) => s.id === z3.id) && !(await api('GET', '/api/admin/session')).session);
    // distributor never sees edit tools
    const dp = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true })).newPage();
    await dp.goto(BASE + '/'); await dp.fill('input[autocomplete=username]', 'hisham.k'); await dp.fill('input[autocomplete=current-password]', 'hisham-pass-1234'); await dp.click('button:has-text("دخول")'); await dp.waitForSelector('.stats');
    await dp.goto(BASE + '/#/history'); await sleep(1000);
    check('distributor history shows no deleted operations and no delete buttons', (await dp.locator('button:has-text("حذف")').count()) === 0 && !(await dp.textContent('main')).includes('تجربة'));
    const wide = [];
    for (const r of ['#/search/000000000001', '#/distributor/1', `#/z/${z1.id}`, '#/reports', '#/']) { await page.goto(BASE + '/' + r); await sleep(1000); const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); if (w > 1) wide.push(`${r}:+${w}`); }
    check('new screens fit the phone width', wide.length === 0, wide.join(' '));
    check('no uncaught JS errors', errors.length === 0, errors.slice(0, 2).join(' | '));
    void det;
  } catch (e) { check('E2E crashed', false, e.stack.split('\n').slice(0, 3).join(' / ')); }
  finally { await browser.close(); srv.kill(); }
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`); process.exit(failed ? 1 : 0);
})();
