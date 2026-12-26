'use strict';
const express = require('express');
const path = require('node:path');
const { AppError } = require('./core');

// Express 4 does not forward rejected promises to the error handler; wrap every handler so async errors become HTTP errors.
function asyncSafe(r) {
  for (const m of ['get', 'post', 'put', 'patch', 'delete', 'use']) {
    const orig = r[m].bind(r);
    r[m] = (...args) => orig(...args.map((h) => (typeof h === 'function' && h.length < 4 ? (req, res, next) => { try { const x = h(req, res, next); if (x && typeof x.catch === 'function') x.catch(next); } catch (e) { next(e); } } : h)));
  }
  return r;
}

function createApp(core, { secureCookies = false, version = 'dev', apkInfo = async () => null } = {}) {
  const app = asyncSafe(express());
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(self), microphone=(self), bluetooth=(self), geolocation=()',
    });
    next();
  });

  // CSRF defence in depth: SameSite=Strict cookie + mutating requests must be JSON (cross-site forms cannot send that without CORS preflight).
  app.use('/api', (req, res, next) => {
    // uploads are raw bytes; the custom header cannot be sent cross-site without a CORS preflight (which is refused)
    const upload = req.method === 'POST' && /^\/chat\/\d+\/files$/.test(req.path) && req.get('X-CP-Upload') === '1' && req.is('application/octet-stream');
    if (!upload && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.is('application/json')) return next(new AppError('BAD_CONTENT_TYPE', 'Content-Type must be application/json', 415));
    res.set('Cache-Control', 'no-store');
    next();
  });

  const parseCookies = (h = '') => Object.fromEntries(h.split(';').map((c) => c.trim().split('=').map(decodeURIComponent)).filter((x) => x[0]));
  app.use(async (req, res, next) => {
    req.token = parseCookies(req.headers.cookie).cp_session;
    req.user = req.path.startsWith('/api/') ? await core.userByToken(req.token) : null;
    next();
  });
  const needUser = (req, res, next) => (req.user ? next() : next(new AppError('UNAUTHENTICATED', 'يرجى تسجيل الدخول', 401)));
  const needRole = (role) => (req, res, next) => {
    if (!req.user) return next(new AppError('UNAUTHENTICATED', 'يرجى تسجيل الدخول', 401));
    if (req.user.role !== role) { core.audit(core.db, req.user.id, 'FORBIDDEN_ROUTE', { path: req.path, method: req.method }, req.ip).catch(() => {}); return next(new AppError('FORBIDDEN', 'غير مصرّح', 403)); }
    next();
  };
  const cookieOpts = { httpOnly: true, sameSite: 'strict', secure: secureCookies, path: '/', maxAge: 14 * 24 * 3600 * 1000 };
  const list = (v, max = 5000) => { if (!Array.isArray(v)) throw new AppError('BAD_INPUT', 'قائمة غير صالحة'); if (v.length > max) throw new AppError('BAD_INPUT', `الحد الأقصى ${max} عنصر`); return v; };
  const meInfo = (u) => ({ ...u, timezone: core.getTimezone() });

  // ---- health (used by Render; no auth, no data) ----
  app.get('/api/health', async (req, res) => { await core.db.query('SELECT 1'); res.json({ ok: true }); });

  // ---- version (auto-update checks; no auth, no data) ----
  app.get('/api/version', async (req, res) => { res.json({ version, apk: await apkInfo({ fresh: req.query.fresh === '1' }).catch(() => null) }); });

  // ---- auth ----
  app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body || {};
    const r = await core.login(username, password, req.ip);
    res.cookie('cp_session', r.token, cookieOpts);
    res.json({ user: meInfo(r.user) });
  });
  // quick login (fingerprint / screen lock). enroll needs a session AND the password; device-login needs only the device token.
  app.post('/api/auth/device/enroll', needUser, async (req, res) => res.json(await core.enrollDevice(req.user, req.body?.password, req.body?.deviceId, req.body?.label, req.ip)));
  app.post('/api/auth/device-login', async (req, res) => {
    const r = await core.deviceLogin(req.body?.token, req.body?.deviceId, req.ip);
    res.cookie('cp_session', r.token, cookieOpts);
    res.json({ user: meInfo(r.user) });
  });
  app.post('/api/auth/device/forget', async (req, res) => res.json(await core.forgetDevice(req.body?.token, req.body?.deviceId, req.ip)));
  app.get('/api/auth/device', needUser, async (req, res) => res.json(await core.deviceStatus(req.user, String(req.query.deviceId || ''))));
  app.post('/api/auth/device/revoke', needUser, async (req, res) => res.json(await core.revokeDevice(req.user, req.body?.deviceId, req.ip)));
  app.post('/api/auth/logout', async (req, res) => { await core.logout(req.token); res.clearCookie('cp_session', { path: '/' }); res.json({ ok: true }); });
  app.get('/api/auth/me', needUser, async (req, res) => res.json({ user: meInfo(req.user) }));
  app.post('/api/auth/change-password', needUser, async (req, res) => { await core.changePassword(req.user, req.body?.oldPassword, req.body?.newPassword, req.ip); res.json({ ok: true }); });

  // ---- realtime (SSE) ----
  const clients = new Set();
  core.bus.on('change', (evt) => {
    if (evt.toUsers) { // targeted (call signalling): only the listed users, nobody else
      const { toUsers, ...rest } = evt; const msg = `data: ${JSON.stringify(rest)}\n\n`;
      for (const c of clients) if (toUsers.includes(c.user.id)) c.res.write(msg);
      return;
    }
    for (const c of clients) {
      if (c.user.role === 'ADMIN') c.res.write(`data: ${JSON.stringify(evt)}\n\n`);
      else if (evt.distributorId && evt.distributorId === c.user.distributorId) {
        const { distributorName, ...safe } = evt; c.res.write(`data: ${JSON.stringify(safe)}\n\n`);
      }
    }
  });
  app.get('/api/stream', needUser, async (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders(); res.write('retry: 3000\n\n');
    const c = { user: req.user, res };
    clients.add(c);
    const hb = setInterval(() => res.write(': hb\n\n'), 25000);
    req.on('close', () => { clearInterval(hb); clients.delete(c); });
  });

  // ---- chat and calls (both roles; the server decides which thread a distributor may touch) ----
  app.get('/api/chat/threads', needUser, async (req, res) => res.json({ threads: await core.chatThreads(req.user) }));
  app.get('/api/chat/unread', needUser, async (req, res) => res.json(await core.chatUnread(req.user)));
  app.get('/api/chat/:id/messages', needUser, async (req, res) => res.json(await core.chatMessages(req.user, req.params.id, { after: req.query.after, before: req.query.before, limit: req.query.limit })));
  app.post('/api/chat/:id/messages', needUser, async (req, res) => res.status(201).json(await core.chatSend(req.user, req.params.id, req.body?.body)));
  app.post('/api/chat/:id/files', needUser, express.raw({ type: 'application/octet-stream', limit: '9mb' }), async (req, res) => {
    const q = req.query; const dec = (v) => { try { return decodeURIComponent(String(v ?? '')); } catch { return ''; } };
    res.status(201).json(await core.chatSendFile(req.user, req.params.id, { kind: String(q.kind || ''), name: dec(q.name), caption: dec(q.caption), duration: q.duration }, req.body));
  });
  app.get('/api/chat/files/:fid', needUser, async (req, res) => {
    const f = await core.chatFile(req.user, req.params.fid);
    const inline = /^(image|audio)\//.test(f.mime);
    res.set({
      'Content-Type': f.mime, 'Content-Length': String(f.data.length), 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="file"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    });
    res.end(f.data);
  });
  app.get('/api/chat/files-usage', needUser, async (req, res) => { if (req.user.role !== 'ADMIN') throw new AppError('FORBIDDEN', 'غير مصرّح', 403); res.json(await core.chatFilesUsage()); });
  app.post('/api/chat/:id/read', needUser, async (req, res) => res.json(await core.chatRead(req.user, req.params.id)));
  app.post('/api/push/register', needUser, async (req, res) => res.json(await core.pushRegister(req.user, req.body?.token, req.body?.prefs)));
  app.post('/api/push/unregister', needUser, async (req, res) => res.json(await core.pushUnregister(req.user, req.body?.token)));
  app.get('/api/push/status', needUser, async (req, res) => res.json({ enabled: core.pushEnabled() }));
  app.get('/api/calls/pending', needUser, async (req, res) => res.json(await core.callPending(req.user)));
  app.get('/api/rtc/config', needUser, async (req, res) => res.json(await core.iceServers()));
  app.post('/api/calls', needUser, async (req, res) => res.status(201).json(await core.callStart(req.user, req.body?.distributorId, !!req.body?.video)));
  app.post('/api/calls/:id/answer', needUser, async (req, res) => res.json(await core.callAnswer(req.user, req.params.id, req.body?.accept === true)));
  app.post('/api/calls/:id/signal', needUser, async (req, res) => res.json(await core.callSignal(req.user, req.params.id, req.body)));
  app.post('/api/calls/:id/end', needUser, async (req, res) => res.json(await core.callEnd(req.user, req.params.id)));

  // ---- distributor API (always scoped to the session's distributor; never takes a distributor id from the client) ----
  const my = asyncSafe(express.Router());
  my.use(needRole('DISTRIBUTOR'));
  my.get('/summary', async (req, res) => res.json(await core.distributorSummary(req.user)));
  my.get('/summary/:kind', async (req, res) => res.json(await core.distributorSummaryParcels(req.user, req.params.kind)));
  my.get('/parcels', async (req, res) => res.json({ parcels: await core.distributorParcels(req.user, { status: req.query.status, q: req.query.q }) }));
  my.get('/parcels/:tn', async (req, res) => res.json(await core.distributorLookup(req.user, req.params.tn, req.ip)));
  my.post('/parcels/:tn/action', async (req, res) => {
    const { action, note, opKey, clientTime } = req.body || {};
    res.json(await core.distributorAction(req.user, req.params.tn, action, note, { opKey, clientTime }, req.ip));
  });
  my.get('/history', async (req, res) => res.json({ events: await core.distributorHistory(req.user, req.query.limit) }));
  app.use('/api/my', my);

  // ---- admin API ----
  const ad = asyncSafe(express.Router());
  ad.use(needRole('ADMIN'));
  ad.get('/dashboard', async (req, res) => res.json(await core.dashboard()));
  ad.get('/distributors', async (req, res) => res.json({ distributors: await core.listDistributors() }));
  ad.post('/distributors', async (req, res) => res.status(201).json(await core.createDistributor(req.user, req.body || {}, req.ip)));
  ad.patch('/distributors/:id', async (req, res) => res.json(await core.updateDistributor(req.user, +req.params.id, { name: req.body?.name, active: req.body?.active, username: req.body?.username }, req.ip)));
  ad.post('/distributors/:id/delete', async (req, res) => res.json(await core.deleteDistributor(req.user, +req.params.id, req.body?.password, req.ip)));
  // delete / restore / correct an operation (admin password + reason required)
  ad.post('/events/:id/void', async (req, res) => res.json(await core.voidEvent(req.user, +req.params.id, req.body?.reason, req.body?.password, req.ip)));
  ad.post('/events/:id/restore', async (req, res) => res.json(await core.restoreEvent(req.user, +req.params.id, req.body?.reason, req.body?.password, req.ip)));
  ad.post('/events/:id/correct', async (req, res) => res.json(await core.correctEvent(req.user, +req.params.id, req.body?.action, req.body?.note, req.body?.reason, req.body?.password, req.ip)));
  ad.post('/distributors/:id/reset-password', async (req, res) => res.json(await core.resetDistributorPassword(req.user, +req.params.id, req.ip)));
  ad.get('/distributors/:id/parcels', async (req, res) => res.json({ parcels: await core.parcelsByDistributor(+req.params.id, req.query.status) }));
  ad.get('/distributors/:id/activity', async (req, res) => res.json({ events: await core.eventLog({ distributorId: +req.params.id, limit: req.query.limit || 200 }) }));
  ad.post('/parcels/register', async (req, res) => res.json(await core.registerParcels(req.user, list(req.body?.trackingNumbers), req.ip)));
  ad.post('/assign', async (req, res) => res.json(await core.assign(req.user, +req.body?.distributorId, list(req.body?.trackingNumbers), { dryRun: !!req.body?.dryRun, autoRegister: req.body?.direct === true } /* direct mode: take into the warehouse and assign in one step */, req.ip)));
  ad.post('/bulk', async (req, res) => res.json(await core.bulkAction(req.user, String(req.body?.action || ''), req.body?.trackingNumbers, { note: req.body?.note, to: req.body?.to, reason: req.body?.reason, expectType: req.body?.expectType }, req.ip)));
  ad.post('/unassign', async (req, res) => res.json(await core.unassign(req.user, req.body?.tracking, req.ip)));
  ad.post('/receive/check', async (req, res) => res.json(await core.receiveCheck(req.user, req.body?.tracking, req.body?.expectedDistributorId)));
  ad.post('/receive/commit', async (req, res) => res.json(await core.receiveCommit(req.user, list(req.body?.items, 2000), req.ip)));
  ad.post('/unaccounted', async (req, res) => res.json(await core.markUnaccounted(req.user, list(req.body?.trackingNumbers), req.body?.note, req.ip)));
  ad.post('/unaccounted/resolve', async (req, res) => res.json(await core.resolveUnaccounted(req.user, req.body?.tracking, req.body?.to, req.body?.note, req.ip)));
  ad.get('/parcels', async (req, res) => res.json({ parcels: await core.listParcelsByStatus(String(req.query.status || ''), req.query.limit) }));
  ad.get('/search', async (req, res) => res.json({ results: await core.searchParcels(req.query.q) }));
  ad.get('/parcels/:tn', async (req, res) => res.json(await core.parcelDetail(req.params.tn)));
  ad.get('/events', async (req, res) => res.json({ events: await core.eventLog({ distributorId: +req.query.distributorId || undefined, type: req.query.type, date: req.query.date, q: req.query.q, limit: req.query.limit, offset: req.query.offset }) }));
  ad.get('/audit', async (req, res) => res.json({ entries: await core.auditLog(req.query.limit) }));
  const dateParam = (d) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new AppError('BAD_INPUT', 'تاريخ غير صالح'); return d; };
  ad.get('/reports', async (req, res) => res.json({ today: core.today(), closings: await core.listClosings() }));
  ad.get('/reports/:date', async (req, res) => res.json(await core.getReport(dateParam(req.params.date))));
  ad.get('/reports/:date/csv', async (req, res) => {
    const d = dateParam(req.params.date);
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="daily-closing-${d}.csv"` });
    res.send(await core.reportCsv(d));
  });
  ad.post('/reports/:date/close', async (req, res) => res.json(await core.closeDay(req.user, dateParam(req.params.date), req.ip)));
  ad.get('/session', async (req, res) => res.json({ session: await core.currentSession() }));
  ad.post('/session/open', async (req, res) => res.json(await core.openSession(req.user, req.ip)));
  ad.post('/session/close', async (req, res) => res.json(await core.closeSession(req.user, req.ip)));
  ad.get('/sessions', async (req, res) => res.json({ sessions: await core.listSessions({ includeHidden: req.query.hidden === '1' }) }));
  ad.post('/sessions/:id/hide', async (req, res) => res.json(await core.hideSession(req.user, +req.params.id, true, req.body?.reason, req.body?.password, req.ip)));
  ad.post('/sessions/:id/unhide', async (req, res) => res.json(await core.hideSession(req.user, +req.params.id, false, null, req.body?.password, req.ip)));
  ad.post('/sessions/:id/delete', async (req, res) => res.json(await core.deleteSession(req.user, +req.params.id, req.body?.password, req.ip)));
  ad.get('/sessions/:id', async (req, res) => res.json(await core.getSession(+req.params.id)));
  ad.get('/sessions/:id/parcels', async (req, res) => res.json(await core.sessionParcels(+req.params.id, String(req.query.type || ''))));
  ad.get('/sessions/:id/csv', async (req, res) => {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="z-report-${+req.params.id}.csv"` });
    res.send(await core.sessionCsv(+req.params.id));
  });
  ad.get('/query', async (req, res) => {
    const d = (x) => (x && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : undefined);
    res.json(await core.queryParcels({ status: req.query.status, distributorId: req.query.distributorId, from: d(req.query.from), to: d(req.query.to), dateField: req.query.dateField, q: req.query.q, limit: req.query.limit, offset: req.query.offset }));
  });
  ad.get('/settings', async (req, res) => res.json({ timezone: core.getTimezone() }));
  ad.put('/settings', async (req, res) => { if (req.body?.timezone) await core.setTimezone(req.user, req.body.timezone, req.ip); res.json({ timezone: core.getTimezone() }); });
  app.use('/api/admin', ad);

  app.use('/api', (req, res, next) => next(new AppError('NOT_FOUND', 'المسار غير موجود', 404)));

  // ---- static PWA ----
  const pub = path.join(__dirname, '..', 'public');
  app.use(express.static(pub, { setHeaders: (res, p) => { if (/sw\.js$|index\.html$|manifest/.test(p)) res.set('Cache-Control', 'no-cache'); } }));
  app.get('*', async (req, res) => res.sendFile(path.join(pub, 'index.html')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AppError) return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_JSON', message: 'بيانات غير صالحة' } });
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'خطأ في الخادم' } });
  });
  return app;
}

module.exports = { createApp };
