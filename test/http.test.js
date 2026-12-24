'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, trackingNumbers } = require('./helpers');
const { createApp } = require('../server/http');

async function boot() {
  const w = await makeWorld();
  const all = trackingNumbers(60);
  await w.core.registerParcels(w.admin, all);
  await w.core.assign(w.admin, w.dist.hisham.id, all.slice(0, 10));
  await w.core.assign(w.admin, w.dist.shamsou.id, all.slice(10, 20));
  const server = createApp(w.core).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = () => {
    let cookie = '';
    const call = async (method, url, body, headers = {}) => {
      const res = await fetch(base + url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
      const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
      const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, json, text, headers: res.headers };
    };
    return { call, login: (u, p) => call('POST', '/api/auth/login', { username: u, password: p }), get cookie() { return cookie; } };
  };
  return { ...w, all, base, client, close: () => server.close() };
}

test('HTTP: authentication and role isolation', async () => {
  const s = await await boot();
  try {
    const anon = s.client();
    assert.equal((await anon.call('GET', '/api/admin/dashboard')).status, 401);
    assert.equal((await anon.call('GET', '/api/my/summary')).status, 401);
    assert.equal((await anon.login('hisham', 'wrong')).status, 401);

    const h = s.client();
    const login = await h.login('hisham', 'hisham-pass-1234');
    assert.equal(login.status, 200);
    assert.match(h.cookie, /^cp_session=/);
    assert.match(login.headers.get('set-cookie'), /HttpOnly/i); assert.match(login.headers.get('set-cookie'), /SameSite=Strict/i);
    assert.ok(!JSON.stringify(login.json).includes('password'));

    // distributor blocked from every admin route
    for (const [m, u, b] of [['GET', '/api/admin/dashboard'], ['GET', '/api/admin/distributors'], ['POST', '/api/admin/assign', { distributorId: 1, trackingNumbers: ['x1234'] }],
      ['POST', '/api/admin/receive/commit', { items: [] }], ['GET', `/api/admin/parcels/${s.all[0]}`], ['GET', '/api/admin/reports/2025-03-10'],
      ['POST', '/api/admin/distributors', { name: 'x', username: 'xxxx' }], ['GET', '/api/admin/audit'], ['PUT', '/api/admin/settings', { timezone: 'UTC' }]]) {
      const r = await h.call(m, u, b);
      assert.equal(r.status, 403, `${m} ${u}`);
    }
    // own parcel ok; foreign parcel blocked (cannot be bypassed by URL tampering)
    assert.equal((await h.call('GET', `/api/my/parcels/${s.all[0]}`)).status, 200);
    const foreign = await h.call('GET', `/api/my/parcels/${s.all[10]}`);
    assert.equal(foreign.status, 403); assert.equal(foreign.json.error.code, 'NOT_YOURS');
    assert.ok(!foreign.text.includes('شمسو'), 'must not leak the other distributor name');
    const act = await h.call('POST', `/api/my/parcels/${s.all[10]}/action`, { action: 'DELIVERED' });
    assert.equal(act.status, 403);
    assert.equal((await s.core.parcelDetail(s.all[10])).status, 'ASSIGNED');
    // distributor id in body/query is ignored
    const sum = await h.call('GET', '/api/my/summary?distributorId=' + s.dist.shamsou.id);
    assert.equal(sum.json.assigned, 10);
    assert.equal((await h.call('GET', '/api/my/parcels?distributorId=2')).json.parcels.length, 10);
    // unknown tracking
    const unk = await h.call('GET', '/api/my/parcels/NOT-A-PARCEL');
    assert.equal(unk.status, 404); assert.match(unk.json.error.message, /UNKNOWN TRACKING NUMBER/);

    // delivery through API, then admin sees it
    const ok = await h.call('POST', `/api/my/parcels/${s.all[0]}/action`, { action: 'DELIVERED', note: 'تم', opKey: 'k1' });
    assert.equal(ok.status, 200); assert.equal(ok.json.status, 'DELIVERED');
    assert.equal((await h.call('POST', `/api/my/parcels/${s.all[0]}/action`, { action: 'DELIVERED' })).status, 409);

    const a = s.client(); await a.login('admin', 'Admin-Pass-123');
    assert.equal((await a.call('GET', '/api/admin/dashboard')).json.delivered, 1);
    const det = await a.call('GET', `/api/admin/parcels/${s.all[0]}`);
    assert.equal(det.json.events.at(-1).type, 'DELIVERED');
    // admin cannot use distributor API
    assert.equal((await a.call('GET', '/api/my/summary')).status, 403);

    // logout invalidates session
    await h.call('POST', '/api/auth/logout', {});
    assert.equal((await h.call('GET', '/api/auth/me')).status, 401);
  } finally { s.close(); }
});

test('HTTP: CSRF content-type guard, forged cookie, lockout, headers', async () => {
  const s = await await boot();
  try {
    const c = s.client();
    const r = await fetch(s.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"username":"admin","password":"Admin-Pass-123"}' });
    assert.equal(r.status, 415);
    const forged = await fetch(s.base + '/api/admin/dashboard', { headers: { cookie: 'cp_session=forged' } });
    assert.equal(forged.status, 401);
    const page = await fetch(s.base + '/');
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    for (let i = 0; i < 5; i++) await c.login('ayoub', 'bad');
    const locked = await c.login('ayoub', 'ayoub-pass-1234');
    assert.equal(locked.status, 429, 'correct password is refused while locked');
    assert.equal((await s.client().login('abdelilah', 'abdelilah-pass-1234')).status, 200, 'other accounts unaffected');
  } finally { s.close(); }
});

test('HTTP: admin assign/receive/report/CSV end to end', async () => {
  const s = await await boot();
  try {
    const a = s.client(); await a.login('admin', 'Admin-Pass-123');
    const r = await a.call('POST', '/api/admin/assign', { distributorId: s.dist.ayoub.id, trackingNumbers: s.all.slice(20, 25) });
    assert.equal(r.json.assigned, 5);
    const h = s.client(); await h.login('hisham', 'hisham-pass-1234');
    await h.call('POST', `/api/my/parcels/${s.all[1]}/action`, { action: 'RETURNED', note: 'تالف' });
    const chk = await a.call('POST', '/api/admin/receive/check', { tracking: s.all[1] });
    assert.equal(chk.json.distributorName, 'هشام');
    const com = await a.call('POST', '/api/admin/receive/commit', { items: [{ tracking: s.all[1] }] });
    assert.equal(com.json.received, 1);
    const rep = await a.call('GET', `/api/admin/reports/${s.core.today()}`);
    assert.equal(rep.json.reconciled, true); assert.equal(rep.json.global.total, 60);
    const csv = await a.call('GET', `/api/admin/reports/${s.core.today()}/csv`);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.equal((await a.call('POST', `/api/admin/reports/${s.core.today()}/close`, {})).status, 200);
    assert.equal((await a.call('POST', `/api/admin/reports/${s.core.today()}/close`, {})).status, 409);
    assert.equal((await a.call('GET', '/api/admin/reports/not-a-date')).status, 400);
  } finally { s.close(); }
});

test('HTTP: SSE stream delivers scoped realtime events', async () => {
  const s = await await boot();
  try {
    const a = s.client(); await a.login('admin', 'Admin-Pass-123');
    const sh = s.client(); await sh.login('shamsou', 'shamsou-pass-1234');
    const h = s.client(); await h.login('hisham', 'hisham-pass-1234');
    const open = async (cl) => {
      const ctl = new AbortController(); const res = await fetch(s.base + '/api/stream', { headers: { cookie: cl.cookie }, signal: ctl.signal });
      const chunks = []; (async () => { try { for await (const c of res.body) chunks.push(Buffer.from(c).toString()); } catch { /* aborted */ } })();
      return { chunks, stop: () => ctl.abort() };
    };
    const sa = await open(a), ss = await open(sh), sho = await open(h);
    await new Promise((r) => setTimeout(r, 100));
    await h.call('POST', `/api/my/parcels/${s.all[2]}/action`, { action: 'DELIVERED' });
    await new Promise((r) => setTimeout(r, 200));
    assert.match(sa.chunks.join(''), /"action":"DELIVERED"/, 'admin notified');
    assert.match(sho.chunks.join(''), /"action":"DELIVERED"/, 'owner notified');
    assert.ok(!/DELIVERED/.test(ss.chunks.join('')), "other distributor must not receive Hisham's events");
    sa.stop(); ss.stop(); sho.stop();
  } finally { s.close(); }
});

test('HTTP: version endpoint for auto-update is public and carries no data', async () => {
  const w = await makeWorld();
  const server = createApp(w.core, { version: 'abc123', apkInfo: async () => ({ build: 5, url: 'https://example.com/a.apk' }) }).listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/version`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { version: 'abc123', apk: { build: 5, url: 'https://example.com/a.apk' } });
    assert.match(r.headers.get('permissions-policy'), /bluetooth=\(self\)/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  } finally { server.close(); }
});

test('HTTP: direct mode registers and assigns in one step; default refuses parcels not taken in', async () => {
  const s = await boot();
  try {
    const a = s.client(); await a.login('admin', 'Admin-Pass-123');
    const refused = await a.call('POST', '/api/admin/assign', { distributorId: s.dist.ayoub.id, trackingNumbers: ['DIRECT-001'] });
    assert.equal(refused.json.results[0].result, 'NOT_IN_WAREHOUSE');
    const forged = await a.call('POST', '/api/admin/assign', { distributorId: s.dist.ayoub.id, trackingNumbers: ['DIRECT-001'], autoRegister: true });
    assert.equal(forged.json.results[0].result, 'NOT_IN_WAREHOUSE', 'only the explicit direct flag enables it');
    const ok = await a.call('POST', '/api/admin/assign', { distributorId: s.dist.ayoub.id, trackingNumbers: ['DIRECT-001'], direct: true });
    assert.deepEqual([ok.json.results[0].result, ok.json.results[0].newlyRegistered], ['ASSIGNED', true]);
    const det = (await a.call('GET', '/api/admin/parcels/DIRECT-001')).json;
    assert.deepEqual(det.events.map((e) => e.type), ['REGISTERED', 'ASSIGNED']);
    // distributor brings it back undelivered -> RECEIVER puts it into warehouse stock
    const ay = s.client(); await ay.login('ayoub', 'ayoub-pass-1234');
    await ay.call('POST', '/api/my/parcels/DIRECT-001/action', { action: 'RETURNED' });
    assert.equal((await a.call('POST', '/api/admin/receive/commit', { items: [{ tracking: 'DIRECT-001' }] })).json.received, 1);
    const back = (await a.call('GET', '/api/admin/parcels/DIRECT-001')).json;
    assert.deepEqual([back.status, back.custody], ['RETURNED_TO_WAREHOUSE', 'WAREHOUSE']);
    const z = (await a.call('GET', `/api/admin/sessions/${(await a.call('GET', '/api/admin/session')).json.session.id}`)).json.z;
    assert.equal(z.reconciled, true);
  } finally { s.close(); }
});

test('HTTP: distributors cannot delete or edit operations, sessions or distributors', async () => {
  const s = await boot();
  try {
    const h = s.client(); await h.login('hisham', 'hisham-pass-1234');
    for (const [u, b] of [['/api/admin/events/1/void', { reason: 'x1', password: 'hisham-pass-1234' }], ['/api/admin/events/1/correct', { action: 'DELIVERED', reason: 'x1', password: 'x' }],
      ['/api/admin/distributors/2/delete', { password: 'x' }], ['/api/admin/sessions/1/delete', { password: 'x' }], ['/api/admin/sessions/1/hide', { reason: 'xx', password: 'x' }]]) {
      assert.equal((await h.call('POST', u, b)).status, 403, u);
    }
    const a = s.client(); await a.login('admin', 'Admin-Pass-123');
    const bad = await a.call('POST', '/api/admin/events/1/void', { reason: 'test', password: 'wrong' });
    assert.equal(bad.status, 403); assert.equal(bad.json.error.code, 'BAD_PASSWORD');
    assert.equal((await a.call('GET', '/api/auth/me')).status, 200, 'a wrong confirmation password does not log the admin out');
  } finally { s.close(); }
});

test('HTTP: quick login endpoints', async () => {
  const s = await boot();
  try {
    const dev = 'phone-http-0001';
    assert.equal((await s.client().call('POST', '/api/auth/device/enroll', { password: 'x', deviceId: dev })).status, 401, 'enroll needs a session');
    const h = s.client(); await h.login('hisham', 'hisham-pass-1234');
    assert.equal((await h.call('POST', '/api/auth/device/enroll', { password: 'nope', deviceId: dev })).status, 403);
    assert.equal((await h.call('GET', '/api/auth/me')).status, 200, 'a wrong confirmation password does not log out');
    const e = await h.call('POST', '/api/auth/device/enroll', { password: 'hisham-pass-1234', deviceId: dev, label: 'Pixel' });
    assert.equal(e.status, 200); assert.equal((await h.call('GET', `/api/auth/device?deviceId=${dev}`)).json.enrolled, true);
    const fresh = s.client();
    const l = await fresh.call('POST', '/api/auth/device-login', { token: e.json.token, deviceId: dev });
    assert.equal(l.status, 200); assert.match(fresh.cookie, /^cp_session=/);
    assert.match(l.headers.get('set-cookie'), /HttpOnly/i);
    assert.equal((await fresh.call('GET', '/api/my/summary')).status, 200);
    assert.equal((await fresh.call('GET', '/api/admin/dashboard')).status, 403, 'quick login keeps the same role limits');
    assert.equal((await s.client().call('POST', '/api/auth/device-login', { token: 'bad'.repeat(20), deviceId: dev })).status, 401);
    assert.equal((await s.client().call('POST', '/api/auth/device/forget', { token: e.json.token, deviceId: dev })).json.removed, true);
    assert.equal((await s.client().call('POST', '/api/auth/device-login', { token: e.json.token, deviceId: dev })).status, 401);
  } finally { s.close(); }
});

test('HTTP: chat and call routes need a login, respect threads, and signalling reaches only the two parties', async () => {
  const s = await boot();
  try {
    const anon = s.client();
    for (const [m, u, b] of [['GET', '/api/chat/threads'], ['GET', '/api/chat/unread'], ['POST', '/api/chat/1/messages', { body: 'x1' }], ['GET', '/api/rtc/config'], ['POST', '/api/calls', { video: false }], ['POST', '/api/calls/x/signal', { type: 'ice' }]]) assert.equal((await anon.call(m, u, b)).status, 401, `${m} ${u}`);
    const a = s.client(); await a.login('admin', 'Admin-Pass-123');
    const h = s.client(); await h.login('hisham', 'hisham-pass-1234');
    const sh = s.client(); await sh.login('shamsou', 'shamsou-pass-1234');
    const hid = s.dist.hisham.id;
    const page = await fetch(s.base + '/'); assert.match(page.headers.get('permissions-policy'), /microphone=\(self\)/); assert.match(page.headers.get('permissions-policy'), /camera=\(self\)/);
    assert.equal((await a.call('GET', '/api/rtc/config')).json.iceServers[0].urls[0].startsWith('stun:'), true);
    // chat
    assert.equal((await h.call('POST', '/api/chat/0/messages', { body: 'من هشام' })).status, 403, 'a distributor cannot name another thread (0 / other id)');
    assert.equal((await h.call('POST', `/api/chat/${s.dist.shamsou.id}/messages`, { body: 'x1' })).status, 403);
    assert.equal((await h.call('POST', `/api/chat/${hid}/messages`, { body: 'من هشام' })).status, 201);
    assert.equal((await sh.call('GET', `/api/chat/${hid}/messages`)).status, 403);
    assert.equal((await sh.call('GET', `/api/chat/${s.dist.shamsou.id}/messages`)).json.messages.length, 0);
    assert.equal((await a.call('GET', `/api/chat/${hid}/messages`)).json.messages[0].body, 'من هشام');
    assert.equal((await h.call('POST', `/api/chat/${hid}/messages`, { body: '' })).status, 400);
    // realtime delivery
    const open = async (cl) => { const ctl = new AbortController(); const res = await fetch(s.base + '/api/stream', { headers: { cookie: cl.cookie }, signal: ctl.signal }); const chunks = []; (async () => { try { for await (const c of res.body) chunks.push(Buffer.from(c).toString()); } catch { /* aborted */ } })(); return { text: () => chunks.join(''), stop: () => ctl.abort() }; };
    const sa = await open(a), sH = await open(h), sS = await open(sh); await new Promise((r) => setTimeout(r, 150));
    await a.call('POST', `/api/chat/${hid}/messages`, { body: 'رد المدير' });
    const call = await a.call('POST', '/api/calls', { distributorId: hid, video: true }); assert.equal(call.status, 201);
    await new Promise((r) => setTimeout(r, 250));
    assert.match(sH.text(), /"event":"incoming"/); assert.match(sH.text(), /رد المدير/);
    assert.ok(!/incoming/.test(sS.text()) && !/رد المدير/.test(sS.text()) && !/من هشام/.test(sS.text()), "another distributor receives nothing from Hisham's thread or call");
    assert.equal((await sh.call('POST', `/api/calls/${call.json.callId}/answer`, { accept: true })).status, 403);
    assert.equal((await h.call('POST', `/api/calls/${call.json.callId}/answer`, { accept: true })).status, 200);
    await a.call('POST', `/api/calls/${call.json.callId}/signal`, { type: 'offer', data: { sdp: 'x' } });
    await new Promise((r) => setTimeout(r, 200));
    assert.match(sH.text(), /"event":"signal"/); assert.ok(!/signal/.test(sS.text()) && !/"event":"signal"/.test(sa.text()), 'the sender and bystanders do not get the signal');
    assert.equal((await sh.call('POST', `/api/calls/${call.json.callId}/signal`, { type: 'ice', data: {} })).status, 403);
    assert.equal((await sh.call('POST', `/api/calls/${call.json.callId}/end`, {})).status, 403);
    assert.equal((await h.call('POST', `/api/calls/${call.json.callId}/end`, {})).status, 200);
    sa.stop(); sH.stop(); sS.stop();
  } finally { s.close(); }
});

test('HTTP: chat file upload (raw bytes + custom header), safe download headers, CSRF and thread isolation', async () => {
  const b = await boot();
  try {
    const h = b.client(); await h.login('hisham', 'hisham-pass-1234'); const s = b.client(); await s.login('shamsou', 'shamsou-pass-1234');
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(100, 7)]);
    const up = (cookie, headers, body = png) => fetch(`${b.base}/api/chat/${b.dist.hisham.id}/files?kind=image&name=${encodeURIComponent('صورة.png')}`, { method: 'POST', headers: { cookie, ...headers }, body });
    // without the custom header (what a cross-site form could send) -> refused
    assert.equal((await up(h.cookie, { 'Content-Type': 'application/octet-stream' })).status, 415);
    assert.equal((await up(h.cookie, { 'Content-Type': 'text/plain', 'X-CP-Upload': '1' })).status, 415);
    const r = await up(h.cookie, { 'Content-Type': 'application/octet-stream', 'X-CP-Upload': '1' });
    assert.equal(r.status, 201); const m = await r.json(); assert.equal(m.kind, 'image');
    const g = await fetch(`${b.base}/api/chat/files/${m.meta.fileId}`, { headers: { cookie: h.cookie } });
    assert.equal(g.status, 200); assert.equal(g.headers.get('content-type'), 'image/png'); assert.equal(g.headers.get('x-content-type-options'), 'nosniff');
    assert.match(g.headers.get('content-security-policy'), /sandbox/); assert.match(g.headers.get('content-disposition'), /^inline; .*filename\*=UTF-8''/);
    assert.ok(Buffer.from(await g.arrayBuffer()).equals(png));
    assert.equal((await fetch(`${b.base}/api/chat/files/${m.meta.fileId}`, { headers: { cookie: s.cookie } })).status, 404); // another distributor
    assert.equal((await fetch(`${b.base}/api/chat/files/${m.meta.fileId}`)).status, 401);
    // a document is always downloaded, never shown inline
    const pdf = await fetch(`${b.base}/api/chat/${b.dist.hisham.id}/files?kind=file&name=a.pdf`, { method: 'POST', headers: { cookie: h.cookie, 'Content-Type': 'application/octet-stream', 'X-CP-Upload': '1' }, body: Buffer.from('%PDF-1.4 hello') });
    const pm = await pdf.json(); const pg = await fetch(`${b.base}/api/chat/files/${pm.meta.fileId}`, { headers: { cookie: h.cookie } });
    assert.match(pg.headers.get('content-disposition'), /^attachment/);
    assert.equal((await h.call('GET', '/api/chat/files-usage')).status, 403);
  } finally { b.close(); }
});
