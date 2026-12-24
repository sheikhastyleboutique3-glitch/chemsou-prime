'use strict';
// Push notifications through Firebase Cloud Messaging (HTTP v1), so phones are alerted even when the app is closed.
// No Google library: the service-account JWT is signed with node:crypto. Disabled (does nothing) until FCM_SERVICE_ACCOUNT is set.
const crypto = require('node:crypto');

const b64u = (b) => Buffer.from(b).toString('base64url');

function loadAccount(env) {
  const raw = String(env.FCM_SERVICE_ACCOUNT || '').trim(); if (!raw) return null;
  try {
    const j = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    return j.client_email && j.private_key && j.project_id ? j : null;
  } catch { return null; }
}

function createPush({ db, env = process.env, fetchFn = fetch, log = console }) {
  const acct = loadAccount(env);
  let tok = { value: null, exp: 0 };
  async function accessToken() {
    if (tok.value && Date.now() < tok.exp - 60000) return tok.value;
    const now = Math.floor(Date.now() / 1000);
    const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = b64u(JSON.stringify({ iss: acct.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
    const sig = crypto.createSign('RSA-SHA256').update(`${head}.${claim}`).sign(acct.private_key).toString('base64url');
    const r = await fetchFn('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${head}.${claim}.${sig}`, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`token ${r.status}`);
    const j = await r.json(); tok = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
    return tok.value;
  }
  const prefOn = (prefs, key) => { if (!key) return true; try { return JSON.parse(prefs || '{}')[key] !== false; } catch { return true; } };

  /** msg: { title, body, channel, tag, url, ttl (seconds), pref, data } -> to the given user ids (only the devices that want this kind). */
  async function send(userIds, msg) {
    if (!acct || !userIds?.length) return 0;
    const rows = await db.query('SELECT token, prefs FROM push_tokens WHERE user_id = ANY($1::int[])', [userIds]);
    const targets = rows.filter((r) => prefOn(r.prefs, msg.pref)); if (!targets.length) return 0;
    let access; try { access = await accessToken(); } catch (e) { log.error('push auth failed:', e.message); return 0; }
    let sent = 0;
    await Promise.all(targets.map(async (t) => {
      try {
        const r = await fetchFn(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(acct.project_id)}/messages:send`, {
          method: 'POST', headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ message: { token: t.token, notification: { title: msg.title, body: msg.body }, data: { url: msg.url || '#/', type: msg.kind || '', ...(msg.data || {}) },
            android: { priority: 'HIGH', ttl: `${msg.ttl || 3600}s`, notification: { channel_id: msg.channel || 'cp-workflow', tag: msg.tag, icon: 'ic_stat_cp', color: '#0f766e', default_vibrate_timings: true } } } }),
        });
        if (r.ok) sent++;
        else if (r.status === 404 || r.status === 400 && /UNREGISTERED|INVALID_ARGUMENT/.test(await r.text().catch(() => ''))) await db.query('DELETE FROM push_tokens WHERE token=$1', [t.token]); // phone uninstalled / token rotated
      } catch (e) { log.error('push send failed:', e.message); }
    }));
    return sent;
  }
  return { enabled: !!acct, send };
}
module.exports = { createPush };
