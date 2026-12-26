'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createCore, genPassword } = require('./core');
const { createApp } = require('./http');

(async () => {
  // DATABASE_URL set  -> PostgreSQL (Neon in production).
  // DATABASE_URL unset -> embedded PGlite stored in DATA_DIR (local use / testing).
  const url = process.env.DATABASE_URL || null;
  let dataDir = null;
  if (!url) {
    dataDir = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'pg');
    fs.mkdirSync(dataDir, { recursive: true });
  }
  const core = await createCore({ url, dataDir, timezone: process.env.TIMEZONE || 'Africa/Algiers' }); // TRACKING_FORMAT=any disables the yal-XX00XX check

  // First run only: create the administrator and the four initial distributors.
  // Passwords are printed ONCE (in the server log); every account must change its password at first login.
  if (!(await core.hasAdmin())) {
    const username = process.env.ADMIN_USERNAME || 'admin';
    const password = process.env.ADMIN_PASSWORD || genPassword(12);
    await core.createAdmin(username, password, 'المدير', true);
    const admin = await core.db.one("SELECT id FROM users WHERE role='ADMIN'");
    const lines = [`ADMIN  username: ${username}  password: ${process.env.ADMIN_PASSWORD ? '(from ADMIN_PASSWORD)' : password}`];
    for (const [name, user] of [['هشام', 'hisham'], ['شمسو', 'shamsou'], ['أيوب', 'ayoub'], ['عبد الإله', 'abdelilah']]) {
      const d = await core.createDistributor(admin, { name, username: user });
      lines.push(`${name.padEnd(10)} username: ${user}  password: ${d.initialPassword}`);
    }
    console.log('\n=== INITIAL ACCOUNTS (shown once, change at first login) ===\n' + lines.join('\n') + '\n============================================================\n');
  }

  const port = +process.env.PORT || 3000;
  // Version shown to clients for auto-update: the deployed git commit on Render, otherwise the process start time.
  const version = (process.env.RENDER_GIT_COMMIT || '').slice(0, 12) || `local-${Date.now().toString(36)}`;
  const repo = process.env.GITHUB_REPO || 'sheikhastyleboutique3-glitch/chemsou-prime';
  let apkCache = { at: 0, value: null };
  const APK_TTL = 10 * 60 * 1000;
  // Latest published APK (GitHub Releases tagged apk-N), cached for 10 minutes.
  const apkInfo = async ({ fresh = false } = {}) => {
    if (Date.now() - apkCache.at < (fresh ? 60 * 1000 : APK_TTL)) return apkCache.value;
    apkCache.at = Date.now();
    try {
      const r = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'chemsou-prime' }, signal: AbortSignal.timeout(5000) });
      if (!r.ok) {
        // Fallback when the GitHub API is rate-limited (shared hosting IPs): the /releases/latest page redirects to its tag.
        const l = await fetch(`https://github.com/${repo}/releases/latest`, { redirect: 'manual', headers: { 'User-Agent': 'chemsou-prime' }, signal: AbortSignal.timeout(5000) });
        const m = /\/releases\/tag\/apk-(\d+)$/.exec(l.headers.get('location') || '');
        if (m) apkCache.value = { build: +m[1], url: `https://github.com/${repo}/releases/download/apk-${m[1]}/chemsou-prime-${m[1]}.apk` };
        return apkCache.value;
      }
      const best = (await r.json()).map((rel) => ({ build: +((/^apk-(\d+)$/.exec(rel.tag_name) || [])[1] || 0), draft: rel.draft, asset: (rel.assets || []).find((a) => /\.apk$/.test(a.name)) }))
        .filter((x) => x.build && x.asset && !x.draft).sort((a, b) => b.build - a.build)[0];
      apkCache.value = best ? { build: best.build, url: best.asset.browser_download_url } : null;
    } catch (e) { console.error('apk check failed:', e.message); }
    return apkCache.value;
  };
  const app = createApp(core, { secureCookies: process.env.COOKIE_SECURE === '1' || process.env.RENDER === 'true', version, apkInfo });
  app.listen(port, () => console.log(`Chemsou Prime listening on :${port}  (db: ${url ? 'postgres' : 'pglite ' + dataDir}, timezone: ${core.getTimezone()})`));
})().catch((e) => { console.error('Startup failed:', e); process.exit(1); });
