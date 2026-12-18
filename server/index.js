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
  const core = await createCore({ url, dataDir, timezone: process.env.TIMEZONE || 'Africa/Algiers' });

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
  const app = createApp(core, { secureCookies: process.env.COOKIE_SECURE === '1' || process.env.RENDER === 'true' });
  app.listen(port, () => console.log(`Chemsou Prime listening on :${port}  (db: ${url ? 'postgres' : 'pglite ' + dataDir}, timezone: ${core.getTimezone()})`));
})().catch((e) => { console.error('Startup failed:', e); process.exit(1); });
