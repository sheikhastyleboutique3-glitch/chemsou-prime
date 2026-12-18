'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createCore, genPassword } = require('./core');
const { createApp } = require('./http');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const core = createCore(path.join(DATA_DIR, 'chemsou.db'), { timezone: process.env.TIMEZONE || 'Africa/Algiers' });

// First run: create the administrator and the four initial distributors. Passwords are printed ONCE and
// every account must change its password at first login. Set ADMIN_USERNAME / ADMIN_PASSWORD to choose them.
if (!core.hasAdmin()) {
  const username = process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.ADMIN_PASSWORD || genPassword(12);
  core.createAdmin(username, password, 'المدير', true);
  const admin = core.db.prepare("SELECT id FROM users WHERE role='ADMIN'").get();
  const lines = [`ADMIN  username: ${username}  password: ${password}`];
  for (const [name, user] of [['هشام', 'hisham'], ['شمسو', 'shamsou'], ['أيوب', 'ayoub'], ['عبد الإله', 'abdelilah']]) {
    const d = core.createDistributor(admin, { name, username: user });
    lines.push(`${name.padEnd(10)} username: ${user}  password: ${d.initialPassword}`);
  }
  console.log('\n=== INITIAL ACCOUNTS (shown once, change at first login) ===\n' + lines.join('\n') + '\n============================================================\n');
}

const port = +process.env.PORT || 3000;
const app = createApp(core, { secureCookies: process.env.COOKIE_SECURE === '1' });
app.listen(port, () => console.log(`Chemsou Prime listening on :${port}  (timezone: ${core.getTimezone()})`));
