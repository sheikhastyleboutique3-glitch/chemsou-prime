'use strict';
const express = require('express');
const path = require('node:path');
const { AppError } = require('./core');

function createApp(core, { secureCookies = false } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(self), geolocation=(), microphone=()',
    });
    next();
  });

  // CSRF defence in depth: SameSite=Strict cookie + mutating requests must be JSON (cross-site forms cannot send that without CORS preflight).
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.is('application/json')) return next(new AppError('BAD_CONTENT_TYPE', 'Content-Type must be application/json', 415));
    res.set('Cache-Control', 'no-store');
    next();
  });

  const parseCookies = (h = '') => Object.fromEntries(h.split(';').map((c) => c.trim().split('=').map(decodeURIComponent)).filter((x) => x[0]));
  app.use((req, res, next) => {
    req.token = parseCookies(req.headers.cookie).cp_session;
    req.user = core.userByToken(req.token);
    next();
  });
  const needUser = (req, res, next) => (req.user ? next() : next(new AppError('UNAUTHENTICATED', 'يرجى تسجيل الدخول', 401)));
  const needRole = (role) => (req, res, next) => {
    if (!req.user) return next(new AppError('UNAUTHENTICATED', 'يرجى تسجيل الدخول', 401));
    if (req.user.role !== role) { core.audit(req.user.id, 'FORBIDDEN_ROUTE', { path: req.path, method: req.method }, req.ip); return next(new AppError('FORBIDDEN', 'غير مصرّح', 403)); }
    next();
  };
  const cookieOpts = { httpOnly: true, sameSite: 'strict', secure: secureCookies, path: '/', maxAge: 14 * 24 * 3600 * 1000 };
  const list = (v, max = 5000) => { if (!Array.isArray(v)) throw new AppError('BAD_INPUT', 'قائمة غير صالحة'); if (v.length > max) throw new AppError('BAD_INPUT', `الحد الأقصى ${max} عنصر`); return v; };
  const meInfo = (u) => ({ ...u, timezone: core.getTimezone() });

  // ---- auth ----
  app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body || {};
    const r = core.login(username, password, req.ip);
    res.cookie('cp_session', r.token, cookieOpts);
    res.json({ user: meInfo(r.user) });
  });
  app.post('/api/auth/logout', (req, res) => { core.logout(req.token); res.clearCookie('cp_session', { path: '/' }); res.json({ ok: true }); });
  app.get('/api/auth/me', needUser, (req, res) => res.json({ user: meInfo(req.user) }));
  app.post('/api/auth/change-password', needUser, (req, res) => { core.changePassword(req.user, req.body?.oldPassword, req.body?.newPassword, req.ip); res.json({ ok: true }); });

  // ---- realtime (SSE) ----
  const clients = new Set();
  core.bus.on('change', (evt) => {
    for (const c of clients) {
      if (c.user.role === 'ADMIN') c.res.write(`data: ${JSON.stringify(evt)}\n\n`);
      else if (evt.distributorId && evt.distributorId === c.user.distributorId) {
        const { distributorName, ...safe } = evt; c.res.write(`data: ${JSON.stringify(safe)}\n\n`);
      }
    }
  });
  app.get('/api/stream', needUser, (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders(); res.write('retry: 3000\n\n');
    const c = { user: req.user, res };
    clients.add(c);
    const hb = setInterval(() => res.write(': hb\n\n'), 25000);
    req.on('close', () => { clearInterval(hb); clients.delete(c); });
  });

  // ---- distributor API (always scoped to the session's distributor; never takes a distributor id from the client) ----
  const my = express.Router();
  my.use(needRole('DISTRIBUTOR'));
  my.get('/summary', (req, res) => res.json(core.distributorSummary(req.user)));
  my.get('/parcels', (req, res) => res.json({ parcels: core.distributorParcels(req.user, { status: req.query.status, q: req.query.q }) }));
  my.get('/parcels/:tn', (req, res) => res.json(core.distributorLookup(req.user, req.params.tn, req.ip)));
  my.post('/parcels/:tn/action', (req, res) => {
    const { action, note, opKey, clientTime } = req.body || {};
    res.json(core.distributorAction(req.user, req.params.tn, action, note, { opKey, clientTime }, req.ip));
  });
  my.get('/history', (req, res) => res.json({ events: core.distributorHistory(req.user, req.query.limit) }));
  app.use('/api/my', my);

  // ---- admin API ----
  const ad = express.Router();
  ad.use(needRole('ADMIN'));
  ad.get('/dashboard', (req, res) => res.json(core.dashboard()));
  ad.get('/distributors', (req, res) => res.json({ distributors: core.listDistributors() }));
  ad.post('/distributors', (req, res) => res.status(201).json(core.createDistributor(req.user, req.body || {}, req.ip)));
  ad.patch('/distributors/:id', (req, res) => res.json(core.updateDistributor(req.user, +req.params.id, { name: req.body?.name, active: req.body?.active }, req.ip)));
  ad.post('/distributors/:id/reset-password', (req, res) => res.json(core.resetDistributorPassword(req.user, +req.params.id, req.ip)));
  ad.get('/distributors/:id/parcels', (req, res) => res.json({ parcels: core.parcelsByDistributor(+req.params.id, req.query.status) }));
  ad.get('/distributors/:id/activity', (req, res) => res.json({ events: core.eventLog({ distributorId: +req.params.id, limit: req.query.limit || 200 }) }));
  ad.post('/parcels/register', (req, res) => res.json(core.registerParcels(req.user, list(req.body?.trackingNumbers), req.ip)));
  ad.post('/assign', (req, res) => res.json(core.assign(req.user, +req.body?.distributorId, list(req.body?.trackingNumbers), { dryRun: !!req.body?.dryRun, autoRegister: req.body?.autoRegister !== false }, req.ip)));
  ad.post('/unassign', (req, res) => res.json(core.unassign(req.user, req.body?.tracking, req.ip)));
  ad.post('/receive/check', (req, res) => res.json(core.receiveCheck(req.user, req.body?.tracking, req.body?.expectedDistributorId)));
  ad.post('/receive/commit', (req, res) => res.json(core.receiveCommit(req.user, list(req.body?.items, 2000), req.ip)));
  ad.post('/unaccounted', (req, res) => res.json(core.markUnaccounted(req.user, list(req.body?.trackingNumbers), req.body?.note, req.ip)));
  ad.post('/unaccounted/resolve', (req, res) => res.json(core.resolveUnaccounted(req.user, req.body?.tracking, req.body?.to, req.body?.note, req.ip)));
  ad.get('/parcels', (req, res) => res.json({ parcels: core.listParcelsByStatus(String(req.query.status || ''), req.query.limit) }));
  ad.get('/search', (req, res) => res.json({ results: core.searchParcels(req.query.q) }));
  ad.get('/parcels/:tn', (req, res) => res.json(core.parcelDetail(req.params.tn)));
  ad.get('/events', (req, res) => res.json({ events: core.eventLog({ distributorId: +req.query.distributorId || undefined, type: req.query.type, date: req.query.date, q: req.query.q, limit: req.query.limit, offset: req.query.offset }) }));
  ad.get('/audit', (req, res) => res.json({ entries: core.auditLog(req.query.limit) }));
  const dateParam = (d) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new AppError('BAD_INPUT', 'تاريخ غير صالح'); return d; };
  ad.get('/reports', (req, res) => res.json({ today: core.today(), closings: core.listClosings() }));
  ad.get('/reports/:date', (req, res) => res.json(core.getReport(dateParam(req.params.date))));
  ad.get('/reports/:date/csv', (req, res) => {
    const d = dateParam(req.params.date);
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="daily-closing-${d}.csv"` });
    res.send(core.reportCsv(d));
  });
  ad.post('/reports/:date/close', (req, res) => res.json(core.closeDay(req.user, dateParam(req.params.date), req.ip)));
  ad.get('/settings', (req, res) => res.json({ timezone: core.getTimezone() }));
  ad.put('/settings', (req, res) => { if (req.body?.timezone) core.setTimezone(req.user, req.body.timezone, req.ip); res.json({ timezone: core.getTimezone() }); });
  app.use('/api/admin', ad);

  app.use('/api', (req, res, next) => next(new AppError('NOT_FOUND', 'المسار غير موجود', 404)));

  // ---- static PWA ----
  const pub = path.join(__dirname, '..', 'public');
  app.use(express.static(pub, { setHeaders: (res, p) => { if (/sw\.js$|index\.html$|manifest/.test(p)) res.set('Cache-Control', 'no-cache'); } }));
  app.get('*', (req, res) => res.sendFile(path.join(pub, 'index.html')));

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
