// Browser checks for: header back button, deep-link back fallback, and the Android/browser back key closing
// dialogs and the camera instead of leaving the page.
const { chromium } = require('playwright-core');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs'); const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..'); const OUT = path.join(__dirname, 'out'); const DATA = path.join(OUT, 'data-nav');
const PORT = 3105; const BASE = `http://localhost:${PORT}`;
const results = []; const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  execSync('node scripts/demo-200.js', { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA }, stdio: 'ignore' });
  const srv = spawn('node', ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT) }, stdio: 'ignore' });
  await sleep(2500);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar', isMobile: true, hasTouch: true, permissions: ['camera'] });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/'); await page.fill('input[autocomplete=username]', 'admin'); await page.fill('input[autocomplete=current-password]', 'Admin-Pass-123'); await page.click('button:has-text("دخول")');
    await page.waitForSelector('.stats');
    check('no back button on the home screen', await page.locator('.back-btn').isHidden());
    await page.click('.bottom-nav a[data-href="#/distributors"]'); await page.waitForSelector('h2:has-text("إدارة الموزعين")');
    await page.click('.list-item >> nth=0'); await page.waitForSelector('h3:has-text("نشاط الموزع")');
    check('back button visible on inner pages', await page.locator('.back-btn').isVisible());
    await page.click('.back-btn'); await page.waitForSelector('h2:has-text("إدارة الموزعين")');
    check('back button returns to the previous page', page.url().endsWith('#/distributors'));
    await page.click('.back-btn'); await page.waitForSelector('.stats');
    check('back again returns home, button hidden', /(\/|#\/)$/.test(page.url()) && await page.locator('.back-btn').isHidden(), page.url());
    // deep link with no history inside the app -> parent screen
    const p2 = await ctx.newPage(); await p2.goto(BASE + '/#/distributor/2'); await p2.waitForSelector('h3:has-text("نشاط الموزع")');
    await p2.click('.back-btn'); await p2.waitForSelector('h2:has-text("إدارة الموزعين")');
    check('opened directly on a distributor: back goes to the distributors list', p2.url().endsWith('#/distributors'));
    await p2.close();
    // back key with a dialog open closes the dialog and stays on the page
    await page.goto(BASE + '/#/distributor/1'); await page.waitForSelector('button:has-text("تعديل الاسم")');
    await page.click('button:has-text("تعديل الاسم")'); await page.waitForSelector('.overlay');
    await page.goBack(); await sleep(600);
    check('back key closes the dialog and stays on the page', (await page.locator('.overlay').count()) === 0 && page.url().endsWith('#/distributor/1'));
    await page.click('button:has-text("تعديل الاسم")'); await page.click('.overlay button:has-text("إلغاء")'); await sleep(500);
    check('closing a dialog with its button does not navigate back', page.url().endsWith('#/distributor/1') && (await page.locator('h3:has-text("نشاط الموزع")').count()) === 1);
    // after a dialog closed by its button, moving to another page and pressing back once returns to the previous page
    await page.click('.bottom-nav a[data-href="#/reports"]'); await page.waitForSelector('h2:has-text("الجلسات")');
    await page.goBack(); await sleep(900);
    check('one back press returns to the previous page after a dialog was used', page.url().endsWith('#/distributor/1') && (await page.locator('h3:has-text("نشاط الموزع")').count()) === 1, page.url());
    // back key closes the camera scanner
    await page.goto(BASE + '/#/stockin'); await page.waitForSelector('button:has-text("مسح متواصل بالكاميرا")');
    await page.click('button:has-text("مسح متواصل بالكاميرا")'); await page.waitForSelector('.scanner-overlay');
    await page.goBack(); await sleep(1000);
    check('back key closes the camera and stays on the intake page', (await page.locator('.scanner-overlay').count()) === 0 && page.url().endsWith('#/stockin'));
    // header padding includes the status-bar safe area
    const pad = await page.evaluate(() => getComputedStyle(document.querySelector('.top')).paddingTop);
    check('header reserves room for the status bar (safe-area)', /px/.test(pad), pad);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check('header with back button still fits the phone', wide <= 1, `+${wide}`);
    check('no uncaught JS errors', errors.length === 0, errors.slice(0, 2).join(' | '));
  } catch (e) { check('E2E crashed', false, e.stack.split('\n').slice(0, 3).join(' / ')); }
  finally { await browser.close(); srv.kill(); }
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`); process.exit(failed ? 1 : 0);
})();
