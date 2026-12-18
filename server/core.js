'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { SCHEMA, TRANSITIONS } = require('./schema');
const tzu = require('./tz');

class AppError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code; this.status = status; this.extra = extra;
  }
}

const CUSTODY = {
  IN_WAREHOUSE: 'WAREHOUSE', RETURNED_TO_WAREHOUSE: 'WAREHOUSE',
  ASSIGNED: 'DISTRIBUTOR', CANCELLED: 'DISTRIBUTOR', RETURN_PENDING: 'DISTRIBUTOR',
  DELIVERED: 'CUSTOMER', UNACCOUNTED: 'UNKNOWN',
};
const WITH_DISTRIBUTOR = ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING'];
const RECEIVABLE = ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING', 'UNACCOUNTED'];
const ACTIONS = {
  DELIVERED: { to: 'DELIVERED', event: 'DELIVERED' },
  CANCELLED: { to: 'CANCELLED', event: 'CANCELLED' },
  RETURNED: { to: 'RETURN_PENDING', event: 'RETURN_DECLARED' },
};

const STATUS_AR = {
  IN_WAREHOUSE: 'موجود في المستودع', ASSIGNED: 'مسند إلى موزع', DELIVERED: 'تم التوصيل',
  CANCELLED: 'تم الإلغاء (بعهدة الموزع)', RETURN_PENDING: 'مرتجع بانتظار الاستلام',
  RETURNED_TO_WAREHOUSE: 'تم استلامه في المستودع', UNACCOUNTED: 'غير محسوم',
};

function normalizeTracking(raw) {
  // Preserve exactly as printed (case, leading zeros). Only strip invisible/control chars and outer whitespace.
  const s = String(raw ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/g, '').trim();
  if (!/^[\x21-\x7e]{3,64}$/.test(s)) return null;
  return s;
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
const DUMMY_HASH = hashPassword('dummy-password-for-timing');
function verifyPassword(pw, stored) {
  const [alg, saltB, hashB] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hashB, 'base64');
  const got = crypto.scryptSync(pw, Buffer.from(saltB, 'base64'), expected.length);
  return crypto.timingSafeEqual(expected, got);
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function genPassword(len = 10) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

function createCore(dbPath = ':memory:', opts = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const ins = db.prepare('INSERT OR IGNORE INTO status_transitions(from_status,to_status) VALUES (?,?)');
  for (const [f, tos] of Object.entries(TRANSITIONS)) for (const t of tos) ins.run(f, t);
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('timezone', ?)").run(opts.timezone || 'Africa/Algiers');

  const bus = new EventEmitter();
  const core = { db, bus, AppError, STATUS_AR, normalizeTracking, now: opts.now || (() => new Date()) };
  const nowIso = () => core.now().toISOString();

  // ---------- transactions ----------
  let inTx = false;
  function tx(fn) {
    if (inTx) return fn();
    db.exec('BEGIN IMMEDIATE');
    inTx = true;
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
    finally { inTx = false; }
  }
  const emit = (evt) => setImmediate(() => bus.emit('change', evt));

  // ---------- settings / audit ----------
  const getSetting = (k) => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value;
  core.getTimezone = () => getSetting('timezone');
  core.setTimezone = (admin, tz, ip) => {
    if (!tzu.isValidTz(tz)) throw new AppError('BAD_TZ', 'المنطقة الزمنية غير صالحة');
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('timezone', tz);
    core.audit(admin.id, 'SETTINGS_TIMEZONE', { tz }, ip);
  };
  core.audit = (userId, action, details = {}, ip = null) => {
    try { db.prepare('INSERT INTO audit_log(timestamp,user_id,action,details,ip) VALUES (?,?,?,?,?)').run(nowIso(), userId ?? null, action, JSON.stringify(details), ip); }
    catch (e) { console.error('audit failed', e.message); }
  };

  // ---------- users / auth ----------
  const failures = new Map(); // key -> {count, until}
  const MAX_FAIL = 5, LOCK_MS = 5 * 60 * 1000, SESSION_MS = 14 * 24 * 3600 * 1000;

  core.login = (username, password, ip) => {
    const key = `${String(username).toLowerCase()}|${ip}`;
    const f = failures.get(key);
    if (f && f.until > Date.now()) throw new AppError('LOCKED', 'محاولات كثيرة. حاول بعد بضع دقائق.', 429);
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username));
    const ok = verifyPassword(String(password ?? ''), user ? user.password_hash : DUMMY_HASH) && !!user && user.active === 1;
    if (!ok) {
      const c = (f && Date.now() - f.last < LOCK_MS ? f.count : 0) + 1;
      failures.set(key, { count: c, last: Date.now(), until: c >= MAX_FAIL ? Date.now() + LOCK_MS : 0 });
      core.audit(user?.id, 'LOGIN_FAILED', { username }, ip);
      throw new AppError('BAD_LOGIN', 'اسم المستخدم أو كلمة المرور غير صحيحة', 401);
    }
    failures.delete(key);
    const token = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES (?,?,?,?)')
      .run(sha256(token), user.id, nowIso(), new Date(core.now().getTime() + SESSION_MS).toISOString());
    core.audit(user.id, 'LOGIN', {}, ip);
    return { token, user: publicUser(user) };
  };
  core.logout = (token) => { if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(token)); };
  core.userByToken = (token) => {
    if (!token) return null;
    const row = db.prepare(`SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).get(sha256(token));
    if (!row || row.active !== 1 || row.expires_at < nowIso()) return null;
    return publicUser(row);
  };
  function publicUser(u) {
    return { id: u.id, username: u.username, displayName: u.display_name, role: u.role, distributorId: u.distributor_id, mustChangePassword: !!u.must_change_password };
  }
  core.changePassword = (user, oldPw, newPw, ip) => {
    const row = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    if (!verifyPassword(String(oldPw ?? ''), row.password_hash)) throw new AppError('BAD_LOGIN', 'كلمة المرور الحالية غير صحيحة', 401);
    checkPasswordStrength(newPw);
    db.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?').run(hashPassword(newPw), user.id);
    core.audit(user.id, 'PASSWORD_CHANGED', {}, ip);
  };
  function checkPasswordStrength(pw) {
    if (typeof pw !== 'string' || pw.length < 8) throw new AppError('WEAK_PASSWORD', 'كلمة المرور يجب ألا تقل عن 8 أحرف');
  }
  core.createAdmin = (username, password, displayName = 'المدير', mustChange = false) => {
    checkPasswordStrength(password);
    db.prepare("INSERT INTO users(username,display_name,password_hash,role,must_change_password,created_at) VALUES (?,?,?,'ADMIN',?,?)")
      .run(username, displayName, hashPassword(password), mustChange ? 1 : 0, nowIso());
  };
  core.hasAdmin = () => !!db.prepare("SELECT 1 FROM users WHERE role='ADMIN'").get();

  // ---------- distributors ----------
  core.createDistributor = (admin, { name, username, password }, ip) => {
    name = String(name ?? '').trim(); username = String(username ?? '').trim();
    if (!name || !/^[A-Za-z0-9._-]{3,32}$/.test(username)) throw new AppError('BAD_INPUT', 'الاسم أو اسم المستخدم غير صالح (حروف لاتينية وأرقام، 3 أحرف على الأقل)');
    const pw = password || genPassword();
    checkPasswordStrength(pw);
    return tx(() => {
      try {
        const d = db.prepare('INSERT INTO distributors(name,active,created_at) VALUES (?,1,?)').run(name, nowIso());
        db.prepare("INSERT INTO users(username,display_name,password_hash,role,distributor_id,must_change_password,created_at) VALUES (?,?,?,'DISTRIBUTOR',?,1,?)")
          .run(username, name, hashPassword(pw), d.lastInsertRowid, nowIso());
        core.audit(admin?.id, 'DISTRIBUTOR_CREATED', { name, username }, ip);
        emit({ type: 'distributors' });
        return { id: Number(d.lastInsertRowid), name, username, initialPassword: pw };
      } catch (e) {
        if (/UNIQUE/.test(e.message)) throw new AppError('DUPLICATE', 'الاسم أو اسم المستخدم موجود مسبقاً', 409);
        throw e;
      }
    });
  };
  core.updateDistributor = (admin, id, { name, active }, ip) => tx(() => {
    const d = db.prepare('SELECT * FROM distributors WHERE id=?').get(id);
    if (!d) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
    if (name !== undefined) {
      name = String(name).trim();
      if (!name) throw new AppError('BAD_INPUT', 'الاسم مطلوب');
      try { db.prepare('UPDATE distributors SET name=? WHERE id=?').run(name, id); db.prepare('UPDATE users SET display_name=? WHERE distributor_id=?').run(name, id); }
      catch (e) { if (/UNIQUE/.test(e.message)) throw new AppError('DUPLICATE', 'الاسم موجود مسبقاً', 409); throw e; }
    }
    if (active !== undefined) {
      const a = active ? 1 : 0;
      db.prepare('UPDATE distributors SET active=? WHERE id=?').run(a, id);
      db.prepare('UPDATE users SET active=? WHERE distributor_id=?').run(a, id);
      if (!a) db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE distributor_id=?)').run(id);
    }
    core.audit(admin.id, 'DISTRIBUTOR_UPDATED', { id, name, active }, ip);
    emit({ type: 'distributors' });
    return core.getDistributor(id);
  });
  core.resetDistributorPassword = (admin, id, ip) => {
    const u = db.prepare('SELECT id FROM users WHERE distributor_id=?').get(id);
    if (!u) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
    const pw = genPassword();
    db.prepare('UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?').run(hashPassword(pw), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    core.audit(admin.id, 'PASSWORD_RESET', { distributorId: id }, ip);
    return { newPassword: pw };
  };
  core.getDistributor = (id) => db.prepare(`SELECT d.id, d.name, d.active, d.created_at, u.username FROM distributors d LEFT JOIN users u ON u.distributor_id=d.id WHERE d.id=?`).get(id);
  core.listDistributors = () => {
    const rows = db.prepare(`SELECT d.id, d.name, d.active, d.created_at, u.username,
      SUM(CASE WHEN p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING') THEN 1 ELSE 0 END) custody,
      SUM(CASE WHEN p.current_status='UNACCOUNTED' THEN 1 ELSE 0 END) unaccounted
      FROM distributors d LEFT JOIN users u ON u.distributor_id=d.id LEFT JOIN parcels p ON p.current_distributor_id=d.id
      GROUP BY d.id ORDER BY d.id`).all();
    return rows.map((r) => ({ ...r, custody: r.custody || 0, unaccounted: r.unaccounted || 0 }));
  };

  // ---------- low-level parcel helpers ----------
  const getParcel = (tn) => db.prepare('SELECT * FROM parcels WHERE tracking_number=?').get(tn);
  function addEvent({ parcel, type, prev, next, by, distId, assignmentId, note, opKey, clientTime }) {
    db.prepare(`INSERT INTO parcel_events(parcel_id,assignment_id,event_type,previous_status,new_status,performed_by,distributor_id,note,op_key,client_time,timestamp)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(parcel, assignmentId ?? null, type, prev ?? null, next, by, distId ?? null, note ?? null, opKey ?? null, clientTime ?? null, nowIso());
  }
  function setParcel(p, status, { distId, assignmentId }) {
    db.prepare('UPDATE parcels SET current_status=?, custody=?, current_distributor_id=?, current_assignment_id=?, updated_at=? WHERE id=?')
      .run(status, CUSTODY[status], distId ?? null, assignmentId ?? null, nowIso(), p.id);
  }
  const cleanNote = (n) => { n = n == null ? null : String(n).trim().slice(0, 300); return n || null; };
  function registerOne(adminId, tn) {
    const t = nowIso();
    const r = db.prepare("INSERT INTO parcels(tracking_number,current_status,custody,created_at,updated_at) VALUES (?,'IN_WAREHOUSE','WAREHOUSE',?,?)").run(tn, t, t);
    addEvent({ parcel: r.lastInsertRowid, type: 'REGISTERED', prev: null, next: 'IN_WAREHOUSE', by: adminId });
    return db.prepare('SELECT * FROM parcels WHERE id=?').get(r.lastInsertRowid);
  }

  // ---------- admin: register & assign ----------
  core.registerParcels = (admin, list, ip) => tx(() => {
    const out = { registered: 0, duplicates: 0, invalid: 0, results: [] };
    const seen = new Set();
    for (const raw of list) {
      const tn = normalizeTracking(raw);
      if (!tn) { out.invalid++; out.results.push({ tracking: String(raw), result: 'INVALID' }); continue; }
      if (seen.has(tn) || getParcel(tn)) { out.duplicates++; out.results.push({ tracking: tn, result: 'DUPLICATE' }); continue; }
      seen.add(tn); registerOne(admin.id, tn); out.registered++; out.results.push({ tracking: tn, result: 'REGISTERED' });
    }
    core.audit(admin.id, 'PARCELS_REGISTERED', { registered: out.registered, duplicates: out.duplicates }, ip);
    emit({ type: 'inventory' });
    return out;
  });

  core.assign = (admin, distributorId, list, { dryRun = false, autoRegister = true } = {}, ip) => tx(() => {
    const dist = db.prepare('SELECT * FROM distributors WHERE id=?').get(distributorId);
    if (!dist) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
    if (!dist.active) throw new AppError('INACTIVE', 'حساب الموزع غير مفعّل');
    const out = { distributorId: dist.id, distributorName: dist.name, scanned: 0, assigned: 0, duplicates: 0, errors: 0, results: [] };
    const seen = new Set();
    const push = (tracking, result, extra = {}) => { out.results.push({ tracking, result, ...extra }); };
    for (const raw of list) {
      out.scanned++;
      const tn = normalizeTracking(raw);
      if (!tn) { out.errors++; push(String(raw), 'INVALID', { message: 'رقم تتبع غير صالح' }); continue; }
      if (seen.has(tn)) { out.duplicates++; push(tn, 'DUPLICATE', { message: 'مكرر في نفس الجلسة' }); continue; }
      seen.add(tn);
      let p = getParcel(tn);
      let registered = false;
      if (!p) {
        if (!autoRegister) { out.errors++; push(tn, 'UNKNOWN', { message: 'رقم تتبع غير معروف' }); continue; }
        registered = true;
      } else if (p.current_status === 'ASSIGNED' || p.current_status === 'CANCELLED' || p.current_status === 'RETURN_PENDING') {
        if (p.current_distributor_id === dist.id) { out.duplicates++; push(tn, 'DUPLICATE', { message: 'مسند لنفس الموزع مسبقاً' }); }
        else {
          const other = db.prepare('SELECT name FROM distributors WHERE id=?').get(p.current_distributor_id);
          out.errors++; push(tn, 'ASSIGNED_ELSEWHERE', { message: `مسند مسبقاً إلى ${other.name}`, otherDistributor: other.name });
        }
        continue;
      } else if (p.current_status === 'DELIVERED') { out.errors++; push(tn, 'ALREADY_DELIVERED', { message: 'تم توصيله سابقاً' }); continue; }
      else if (p.current_status === 'UNACCOUNTED') { out.errors++; push(tn, 'NEEDS_RESOLVE', { message: 'طرد غير محسوم: عالجه أولاً' }); continue; }
      // IN_WAREHOUSE / RETURNED_TO_WAREHOUSE / new -> assign
      out.assigned++;
      if (dryRun) { push(tn, 'WILL_ASSIGN', { newlyRegistered: registered }); continue; }
      if (registered) p = registerOne(admin.id, tn);
      const prev = p.current_status;
      const a = db.prepare('INSERT INTO assignments(parcel_id,distributor_id,assigned_by,assigned_at) VALUES (?,?,?,?)').run(p.id, dist.id, admin.id, nowIso());
      setParcel(p, 'ASSIGNED', { distId: dist.id, assignmentId: Number(a.lastInsertRowid) });
      addEvent({ parcel: p.id, assignmentId: Number(a.lastInsertRowid), type: 'ASSIGNED', prev, next: 'ASSIGNED', by: admin.id, distId: dist.id });
      push(tn, 'ASSIGNED', { newlyRegistered: registered });
    }
    if (!dryRun) {
      core.audit(admin.id, 'ASSIGN_BATCH', { distributorId: dist.id, assigned: out.assigned, duplicates: out.duplicates, errors: out.errors }, ip);
      if (out.assigned) emit({ type: 'assigned', distributorId: dist.id, count: out.assigned });
    }
    return out;
  });

  core.unassign = (admin, tracking, ip) => tx(() => {
    const p = getParcel(normalizeTracking(tracking) ?? '');
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف', 404);
    if (p.current_status !== 'ASSIGNED') throw new AppError('INVALID_STATE', 'يمكن التراجع فقط عن طرد مسند لم يتم تحديثه');
    addEvent({ parcel: p.id, assignmentId: p.current_assignment_id, type: 'UNASSIGNED', prev: 'ASSIGNED', next: 'IN_WAREHOUSE', by: admin.id, distId: p.current_distributor_id });
    setParcel(p, 'IN_WAREHOUSE', {});
    core.audit(admin.id, 'UNASSIGN', { tracking: p.tracking_number }, ip);
    emit({ type: 'assigned', distributorId: p.current_distributor_id });
    return { tracking: p.tracking_number, status: 'IN_WAREHOUSE' };
  });

  // ---------- distributor view & actions ----------
  function assertDistributor(user) {
    if (!user || user.role !== 'DISTRIBUTOR' || !user.distributorId) throw new AppError('FORBIDDEN', 'غير مصرّح', 403);
  }
  function eventsFor(parcelId, distributorFilter) {
    const rows = db.prepare(`SELECT e.id, e.event_type, e.previous_status, e.new_status, e.note, e.timestamp, e.distributor_id, u.display_name actor, u.role actor_role
      FROM parcel_events e JOIN users u ON u.id=e.performed_by WHERE e.parcel_id=? ${distributorFilter ? 'AND e.distributor_id=?' : ''} ORDER BY e.id`)
      .all(...(distributorFilter ? [parcelId, distributorFilter] : [parcelId]));
    return rows;
  }
  function parcelViewForDistributor(p, user) {
    const events = eventsFor(p.id, user.distributorId).map((e) => ({ type: e.event_type, from: e.previous_status, to: e.new_status, note: e.note, at: e.timestamp, by: e.actor, byRole: e.actor_role }));
    const assigned = db.prepare('SELECT assigned_at FROM assignments WHERE parcel_id=? AND distributor_id=? ORDER BY id DESC LIMIT 1').get(p.id, user.distributorId);
    const mine = p.current_distributor_id === user.distributorId;
    return {
      tracking: p.tracking_number, status: p.current_status, statusAr: STATUS_AR[p.current_status],
      assignedAt: assigned?.assigned_at ?? null, events,
      canAct: mine && p.current_status === 'ASSIGNED',
      canReturn: mine && (p.current_status === 'ASSIGNED' || p.current_status === 'CANCELLED'),
      allowedActions: mine ? allowedActions(p.current_status) : [],
    };
  }
  const allowedActions = (st) => (st === 'ASSIGNED' ? ['DELIVERED', 'CANCELLED', 'RETURNED'] : st === 'CANCELLED' ? ['RETURNED'] : []);

  core.distributorLookup = (user, raw, ip) => {
    assertDistributor(user);
    const tn = normalizeTracking(raw);
    if (!tn) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف', 404);
    const p = getParcel(tn);
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف (UNKNOWN TRACKING NUMBER)', 404);
    const mine = p.current_distributor_id === user.distributorId;
    const hadIt = !mine && db.prepare('SELECT 1 FROM assignments WHERE parcel_id=? AND distributor_id=?').get(p.id, user.distributorId)
      && (p.current_status === 'IN_WAREHOUSE' || p.current_status === 'RETURNED_TO_WAREHOUSE');
    if (!mine && !hadIt) {
      core.audit(user.id, 'FOREIGN_PARCEL_ACCESS_DENIED', { tracking: tn }, ip);
      throw new AppError('NOT_YOURS', 'هذا الطرد غير مسند إليك', 403);
    }
    return parcelViewForDistributor(p, user);
  };

  core.distributorAction = (user, raw, action, note, { opKey, clientTime } = {}, ip) => tx(() => {
    assertDistributor(user);
    const a = ACTIONS[action];
    if (!a) throw new AppError('BAD_ACTION', 'إجراء غير صالح');
    if (opKey !== undefined && (typeof opKey !== 'string' || opKey.length > 80)) throw new AppError('BAD_INPUT', 'مفتاح العملية غير صالح');
    if (opKey) {
      const prior = db.prepare('SELECT e.*, p.tracking_number FROM parcel_events e JOIN parcels p ON p.id=e.parcel_id WHERE e.op_key=?').get(opKey);
      if (prior) {
        if (prior.performed_by !== user.id) throw new AppError('FORBIDDEN', 'غير مصرّح', 403);
        return { ...parcelViewForDistributor(getParcel(prior.tracking_number), user), replayed: true };
      }
    }
    const tn = normalizeTracking(raw);
    const p = tn && getParcel(tn);
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف (UNKNOWN TRACKING NUMBER)', 404);
    if (p.current_distributor_id !== user.distributorId) {
      core.audit(user.id, 'FOREIGN_PARCEL_ACTION_DENIED', { tracking: tn, action }, ip);
      throw new AppError('NOT_YOURS', 'هذا الطرد غير مسند إليك', 403);
    }
    if (!allowedActions(p.current_status).includes(action)) {
      const msg = p.current_status === 'DELIVERED' ? 'تم توصيل هذا الطرد مسبقاً'
        : `لا يمكن تنفيذ هذا الإجراء. الحالة الحالية: ${STATUS_AR[p.current_status]}`;
      throw new AppError('INVALID_STATE', msg, 409, { status: p.current_status });
    }
    addEvent({ parcel: p.id, assignmentId: p.current_assignment_id, type: a.event, prev: p.current_status, next: a.to, by: user.id, distId: user.distributorId, note: cleanNote(note), opKey, clientTime: clientTime ? String(clientTime).slice(0, 40) : null });
    setParcel(p, a.to, { distId: user.distributorId, assignmentId: p.current_assignment_id });
    emit({ type: 'parcel', distributorId: user.distributorId, tracking: tn, action: a.event, distributorName: user.displayName });
    return { ...parcelViewForDistributor(getParcel(tn), user), replayed: false };
  });

  // Live scope for a distributor (dashboard)
  core.distributorSummary = (user) => {
    assertDistributor(user);
    const day = tzu.localDayRange(core.getTimezone(), tzu.localDate(core.getTimezone(), core.now().getTime()));
    const s = scope(day.start, '9999-12-31T00:00:00.000Z', user.distributorId);
    const c = countScope(s);
    return { date: tzu.localDate(core.getTimezone(), core.now().getTime()), assigned: c.scope, delivered: c.delivered, cancelled: c.cancelled, returnPending: c.returnPending, returned: c.returned, notUpdated: c.notUpdated, unaccounted: c.unaccounted, outstanding: c.outstanding };
  };
  core.distributorParcels = (user, { status, q } = {}) => {
    assertDistributor(user);
    const where = ['p.current_distributor_id = ?']; const args = [user.distributorId];
    if (status === 'OUTSTANDING') where.push("p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING','UNACCOUNTED')");
    else if (status) { where.push('p.current_status = ?'); args.push(String(status)); }
    else where.push("p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING','UNACCOUNTED')");
    if (q) { where.push("p.tracking_number LIKE ? ESCAPE '\\'"); args.push(`%${String(q).replace(/[\\%_]/g, '\\$&')}%`); }
    return db.prepare(`SELECT p.tracking_number tracking, p.current_status status, p.updated_at updatedAt,
      (SELECT assigned_at FROM assignments WHERE id=p.current_assignment_id) assignedAt FROM parcels p WHERE ${where.join(' AND ')} ORDER BY p.updated_at DESC LIMIT 500`).all(...args)
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  };
  core.distributorHistory = (user, limit = 200) => {
    assertDistributor(user);
    return db.prepare(`SELECT e.id, p.tracking_number tracking, e.event_type type, e.new_status "to", e.note, e.timestamp "at", u.display_name "by", u.role byRole
      FROM parcel_events e JOIN parcels p ON p.id=e.parcel_id JOIN users u ON u.id=e.performed_by
      WHERE e.distributor_id=? ORDER BY e.id DESC LIMIT ?`).all(user.distributorId, Math.min(+limit || 200, 500));
  };

  // ---------- RECEIVER ----------
  function receiveEvaluate(tn, expectedDistributorId) {
    const p = getParcel(tn);
    if (!p) return { tracking: tn, ok: false, code: 'UNKNOWN_TRACKING', message: 'رقم تتبع غير معروف' };
    const dist = p.current_distributor_id ? db.prepare('SELECT id,name FROM distributors WHERE id=?').get(p.current_distributor_id) : null;
    const base = { tracking: p.tracking_number, previousStatus: p.current_status, previousStatusAr: STATUS_AR[p.current_status], distributorId: dist?.id ?? null, distributorName: dist?.name ?? null, warnings: [] };
    if (p.current_status === 'RETURNED_TO_WAREHOUSE') return { ...base, ok: false, code: 'ALREADY_RECEIVED', message: 'تم استلام هذا الطرد مسبقاً' };
    if (p.current_status === 'IN_WAREHOUSE') return { ...base, ok: false, code: 'IN_WAREHOUSE', message: 'الطرد موجود في المستودع أصلاً ولم يُسند لأي موزع' };
    if (p.current_status === 'DELIVERED') return { ...base, ok: false, code: 'ALREADY_DELIVERED', message: 'الطرد مسجّل كمُسلَّم للزبون ولا يمكن استلامه كمرتجع' };
    const warnings = [];
    let requiresConfirm = false;
    if (p.current_status === 'ASSIGNED') warnings.push('لم يعلن الموزع عن إرجاع هذا الطرد (ما زال بحالة مسند)');
    if (p.current_status === 'UNACCOUNTED') { warnings.push('طرد غير محسوم: تم العثور عليه'); requiresConfirm = true; }
    if (expectedDistributorId && dist && dist.id !== Number(expectedDistributorId)) {
      const exp = db.prepare('SELECT name FROM distributors WHERE id=?').get(expectedDistributorId);
      warnings.push(`هذا الطرد مسند إلى ${dist.name} وليس ${exp?.name ?? 'الموزع المتوقع'}`);
      requiresConfirm = true;
    }
    return { ...base, ok: true, warnings, requiresConfirm };
  }
  core.receiveCheck = (admin, raw, expectedDistributorId) => {
    const tn = normalizeTracking(raw);
    if (!tn) return { tracking: String(raw), ok: false, code: 'INVALID', message: 'رقم تتبع غير صالح' };
    return receiveEvaluate(tn, expectedDistributorId);
  };
  core.receiveCommit = (admin, items, ip) => tx(() => {
    const batchId = `RCV-${core.now().getTime().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const out = { batchId, received: 0, rejected: 0, byDistributor: {}, results: [] };
    const seen = new Set();
    for (const it of items) {
      const tn = normalizeTracking(it.tracking);
      if (!tn) { out.rejected++; out.results.push({ tracking: String(it.tracking), result: 'INVALID' }); continue; }
      if (seen.has(tn)) { out.rejected++; out.results.push({ tracking: tn, result: 'DUPLICATE_IN_SESSION' }); continue; }
      seen.add(tn);
      const ev = receiveEvaluate(tn, it.expectedDistributorId);
      if (!ev.ok) { out.rejected++; out.results.push({ tracking: tn, result: ev.code, message: ev.message }); continue; }
      if (ev.requiresConfirm && !it.confirmed) { out.rejected++; out.results.push({ tracking: tn, result: 'NEEDS_REVIEW', message: ev.warnings.join(' | ') }); continue; }
      const p = getParcel(tn);
      const note = cleanNote(it.note);
      const rc = db.prepare('INSERT INTO warehouse_receipts(batch_id,parcel_id,assignment_id,received_by,previous_distributor_id,previous_status,received_at,note) VALUES (?,?,?,?,?,?,?,?)')
        .run(batchId, p.id, p.current_assignment_id, admin.id, p.current_distributor_id, p.current_status, nowIso(), note);
      addEvent({ parcel: p.id, assignmentId: p.current_assignment_id, type: 'RECEIVED_AT_WAREHOUSE', prev: p.current_status, next: 'RETURNED_TO_WAREHOUSE', by: admin.id, distId: p.current_distributor_id, note: note });
      setParcel(p, 'RETURNED_TO_WAREHOUSE', {});
      out.received++;
      const k = ev.distributorName ?? '—';
      out.byDistributor[k] = (out.byDistributor[k] || 0) + 1;
      out.results.push({ tracking: tn, result: 'RECEIVED', receiptId: Number(rc.lastInsertRowid) });
    }
    core.audit(admin.id, 'RECEIVE_BATCH', { batchId, received: out.received, rejected: out.rejected, byDistributor: out.byDistributor }, ip);
    if (out.received) emit({ type: 'received', count: out.received });
    return out;
  });

  // ---------- unaccounted ----------
  core.markUnaccounted = (admin, list, note, ip) => tx(() => {
    const out = { marked: 0, rejected: 0, results: [] };
    for (const raw of list) {
      const tn = normalizeTracking(raw); const p = tn && getParcel(tn);
      if (!p) { out.rejected++; out.results.push({ tracking: String(raw), result: 'UNKNOWN_TRACKING' }); continue; }
      if (!TRANSITIONS[p.current_status].includes('UNACCOUNTED')) { out.rejected++; out.results.push({ tracking: tn, result: 'INVALID_STATE', message: STATUS_AR[p.current_status] }); continue; }
      addEvent({ parcel: p.id, assignmentId: p.current_assignment_id, type: 'MARKED_UNACCOUNTED', prev: p.current_status, next: 'UNACCOUNTED', by: admin.id, distId: p.current_distributor_id, note: cleanNote(note) });
      setParcel(p, 'UNACCOUNTED', { distId: p.current_distributor_id, assignmentId: p.current_assignment_id });
      out.marked++; out.results.push({ tracking: tn, result: 'MARKED' });
    }
    core.audit(admin.id, 'MARK_UNACCOUNTED', { marked: out.marked }, ip);
    if (out.marked) emit({ type: 'inventory' });
    return out;
  });
  core.resolveUnaccounted = (admin, raw, to, note, ip) => tx(() => {
    const tn = normalizeTracking(raw); const p = tn && getParcel(tn);
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف', 404);
    if (p.current_status !== 'UNACCOUNTED') throw new AppError('INVALID_STATE', 'الطرد ليس بحالة غير محسوم');
    if (to === 'ASSIGNED') {
      if (!p.current_distributor_id) throw new AppError('INVALID_STATE', 'لا يوجد موزع مسؤول لإعادته إليه');
      addEvent({ parcel: p.id, assignmentId: p.current_assignment_id, type: 'UNACCOUNTED_RESOLVED', prev: 'UNACCOUNTED', next: 'ASSIGNED', by: admin.id, distId: p.current_distributor_id, note: cleanNote(note) });
      setParcel(p, 'ASSIGNED', { distId: p.current_distributor_id, assignmentId: p.current_assignment_id });
    } else if (to === 'WAREHOUSE') {
      addEvent({ parcel: p.id, assignmentId: p.current_assignment_id, type: 'UNACCOUNTED_RESOLVED', prev: 'UNACCOUNTED', next: 'IN_WAREHOUSE', by: admin.id, distId: p.current_distributor_id, note: cleanNote(note) });
      setParcel(p, 'IN_WAREHOUSE', {});
    } else throw new AppError('BAD_INPUT', 'وجهة غير صالحة');
    core.audit(admin.id, 'RESOLVE_UNACCOUNTED', { tracking: tn, to }, ip);
    emit({ type: 'inventory' });
    return { tracking: tn, status: getParcel(tn).current_status };
  });

  // ---------- admin queries ----------
  core.dashboard = () => {
    const by = Object.fromEntries(db.prepare('SELECT current_status s, COUNT(*) c FROM parcels GROUP BY current_status').all().map((r) => [r.s, r.c]));
    const g = (s) => by[s] || 0;
    const total = Object.values(by).reduce((a, b) => a + b, 0);
    return {
      total, inWarehouse: g('IN_WAREHOUSE'), assigned: g('ASSIGNED'), delivered: g('DELIVERED'), cancelled: g('CANCELLED'),
      returnPending: g('RETURN_PENDING'), returned: g('RETURNED_TO_WAREHOUSE'), unaccounted: g('UNACCOUNTED'),
      physicalWarehouse: g('IN_WAREHOUSE') + g('RETURNED_TO_WAREHOUSE'),
      withDistributors: g('ASSIGNED') + g('CANCELLED') + g('RETURN_PENDING'),
      reconciles: total === Object.values(by).reduce((a, b) => a + b, 0),
      perDistributor: core.listDistributors(),
    };
  };
  core.parcelDetail = (raw) => {
    const tn = normalizeTracking(raw); const p = tn && getParcel(tn);
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف', 404);
    const events = db.prepare(`SELECT e.id, e.event_type type, e.previous_status "from", e.new_status "to", e.note, e.timestamp "at", e.client_time clientTime, u.display_name "by", u.role byRole, d.name distributor
      FROM parcel_events e JOIN users u ON u.id=e.performed_by LEFT JOIN distributors d ON d.id=e.distributor_id WHERE e.parcel_id=? ORDER BY e.id`).all(p.id);
    const first = (t) => events.find((e) => e.type === t)?.at ?? null;
    const last = (t) => [...events].reverse().find((e) => e.type === t)?.at ?? null;
    const dist = p.current_distributor_id ? db.prepare('SELECT name FROM distributors WHERE id=?').get(p.current_distributor_id)?.name : null;
    const lastDist = [...events].reverse().find((e) => e.distributor)?.distributor ?? null;
    return {
      tracking: p.tracking_number, status: p.current_status, statusAr: STATUS_AR[p.current_status], custody: p.custody,
      responsible: dist, lastDistributor: lastDist, registeredAt: p.created_at,
      assignedAt: last('ASSIGNED'), deliveredAt: last('DELIVERED'), cancelledAt: last('CANCELLED'),
      returnDeclaredAt: last('RETURN_DECLARED'), receivedAt: last('RECEIVED_AT_WAREHOUSE'), events,
      receipts: db.prepare(`SELECT r.id, r.batch_id batchId, r.received_at receivedAt, r.previous_status previousStatus, r.note, u.display_name receivedBy, d.name previousDistributor
        FROM warehouse_receipts r JOIN users u ON u.id=r.received_by LEFT JOIN distributors d ON d.id=r.previous_distributor_id WHERE r.parcel_id=? ORDER BY r.id`).all(p.id),
      _first: first('REGISTERED'),
    };
  };
  core.searchParcels = (q) => {
    const s = String(q ?? '').trim(); if (!s) return [];
    return db.prepare(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor FROM parcels p LEFT JOIN distributors d ON d.id=p.current_distributor_id
      WHERE p.tracking_number LIKE ? ESCAPE '\\' ORDER BY p.tracking_number LIMIT 30`).all(`%${s.replace(/[\\%_]/g, '\\$&')}%`)
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  };
  core.parcelsByDistributor = (distributorId, status) => {
    const where = ['p.current_distributor_id = ?']; const args = [distributorId];
    if (status === 'OUTSTANDING') where.push("p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING','UNACCOUNTED')");
    else if (status) { where.push('p.current_status=?'); args.push(status); }
    return db.prepare(`SELECT p.tracking_number tracking, p.current_status status, p.updated_at updatedAt FROM parcels p WHERE ${where.join(' AND ')} ORDER BY p.updated_at DESC LIMIT 1000`).all(...args)
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  };
  core.listParcelsByStatus = (status, limit = 500) =>
    db.prepare(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor, p.updated_at updatedAt FROM parcels p LEFT JOIN distributors d ON d.id=p.current_distributor_id WHERE p.current_status=? ORDER BY p.updated_at DESC LIMIT ?`).all(status, Math.min(+limit || 500, 2000))
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  core.eventLog = ({ distributorId, type, date, q, limit = 100, offset = 0 } = {}) => {
    const where = ['1=1']; const args = [];
    if (distributorId) { where.push('e.distributor_id=?'); args.push(distributorId); }
    if (type) { where.push('e.event_type=?'); args.push(type); }
    if (date) { const r = tzu.localDayRange(core.getTimezone(), date); where.push('e.timestamp>=? AND e.timestamp<?'); args.push(r.start, r.end); }
    if (q) { where.push("p.tracking_number LIKE ? ESCAPE '\\'"); args.push(`%${String(q).replace(/[\\%_]/g, '\\$&')}%`); }
    return db.prepare(`SELECT e.id, p.tracking_number tracking, e.event_type type, e.previous_status "from", e.new_status "to", e.note, e.timestamp "at", u.display_name "by", d.name distributor
      FROM parcel_events e JOIN parcels p ON p.id=e.parcel_id JOIN users u ON u.id=e.performed_by LEFT JOIN distributors d ON d.id=e.distributor_id
      WHERE ${where.join(' AND ')} ORDER BY e.id DESC LIMIT ? OFFSET ?`).all(...args, Math.min(+limit || 100, 500), +offset || 0);
  };
  core.auditLog = (limit = 200) => db.prepare('SELECT a.id,a.timestamp,a.action,a.details,u.display_name user FROM audit_log a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT ?').all(Math.min(+limit || 200, 1000));

  // ---------- reports ----------
  // "Scope" = every assignment that is still relevant on the report day: assigned on/before the day's end and not already
  // finished (delivered / received back) before the day's start. State is derived from the immutable event log.
  function scope(startIso, endIso, distributorId) {
    const rows = db.prepare(`SELECT a.id aid, a.distributor_id distId, d.name distName, a.assigned_at assignedAt, p.tracking_number tracking,
      (SELECT e.new_status FROM parcel_events e WHERE e.assignment_id=a.id AND e.timestamp<? ORDER BY e.id DESC LIMIT 1) st,
      (SELECT e.timestamp FROM parcel_events e WHERE e.assignment_id=a.id AND e.timestamp<? ORDER BY e.id DESC LIMIT 1) stAt,
      (SELECT e.note FROM parcel_events e WHERE e.assignment_id=a.id AND e.timestamp<? ORDER BY e.id DESC LIMIT 1) note
      FROM assignments a JOIN parcels p ON p.id=a.parcel_id JOIN distributors d ON d.id=a.distributor_id
      WHERE a.assigned_at<? ${distributorId ? 'AND a.distributor_id=?' : ''} ORDER BY a.id`).all(endIso, endIso, endIso, endIso, ...(distributorId ? [distributorId] : []));
    return rows.filter((r) => r.st && r.st !== 'IN_WAREHOUSE' && !((r.st === 'DELIVERED' || r.st === 'RETURNED_TO_WAREHOUSE') && r.stAt < startIso))
      .map((r) => ({ ...r, carried: r.assignedAt < startIso }));
  }
  function countScope(rows) {
    const c = { scope: rows.length, carriedIn: 0, assignedToday: 0, delivered: 0, cancelled: 0, returnPending: 0, returned: 0, notUpdated: 0, unaccounted: 0 };
    for (const r of rows) {
      r.carried ? c.carriedIn++ : c.assignedToday++;
      if (r.st === 'DELIVERED') c.delivered++; else if (r.st === 'CANCELLED') c.cancelled++; else if (r.st === 'RETURN_PENDING') c.returnPending++;
      else if (r.st === 'RETURNED_TO_WAREHOUSE') c.returned++; else if (r.st === 'ASSIGNED') c.notUpdated++; else if (r.st === 'UNACCOUNTED') c.unaccounted++;
    }
    c.outstanding = c.notUpdated + c.cancelled + c.returnPending; // physically still with the distributor (cancel / return-pending are statuses, not deductions)
    return c;
  }
  core.computeReport = (date) => {
    const tz = core.getTimezone();
    const { start, end } = tzu.localDayRange(tz, date);
    const rows = scope(start, end);
    const dists = db.prepare('SELECT id,name,active FROM distributors ORDER BY id').all();
    const list = dists.map((d) => {
      const mine = rows.filter((r) => r.distId === d.id);
      return { distributorId: d.id, name: d.name, active: !!d.active, ...countScope(mine) };
    }).filter((r) => r.active || r.scope > 0);
    const totals = countScope(rows);
    const pick = (f) => rows.filter(f).map((r) => ({ tracking: r.tracking, distributor: r.distName, at: r.stAt, note: r.note }));
    const g = db.prepare(`SELECT st, COUNT(*) c FROM (SELECT (SELECT e.new_status FROM parcel_events e WHERE e.parcel_id=p.id AND e.timestamp<? ORDER BY e.id DESC LIMIT 1) st FROM parcels p WHERE p.created_at<?) WHERE st IS NOT NULL GROUP BY st`).all(end, end);
    const byStatus = Object.fromEntries(g.map((r) => [r.st, r.c]));
    const grandTotal = g.reduce((a, r) => a + r.c, 0);
    const rowOk = (c) => c.scope === c.delivered + c.returned + c.outstanding + c.unaccounted;
    return {
      date, timezone: tz, range: { start, end },
      rows: list, totals,
      lists: {
        delivered: pick((r) => r.st === 'DELIVERED'), cancelled: pick((r) => r.st === 'CANCELLED'),
        returnPending: pick((r) => r.st === 'RETURN_PENDING'), returned: pick((r) => r.st === 'RETURNED_TO_WAREHOUSE'),
        outstanding: pick((r) => ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING'].includes(r.st)), unaccounted: pick((r) => r.st === 'UNACCOUNTED'),
      },
      global: { total: grandTotal, byStatus, sumOfStatuses: Object.values(byStatus).reduce((a, b) => a + b, 0) },
      reconciled: rowOk(totals) && list.every(rowOk) && grandTotal === Object.values(byStatus).reduce((a, b) => a + b, 0),
    };
  };
  core.getReport = (date) => {
    const closed = db.prepare('SELECT * FROM daily_closings WHERE report_date=?').get(date);
    if (closed) return { ...JSON.parse(closed.snapshot_data), closed: true, closedAt: closed.created_at };
    return { ...core.computeReport(date), closed: false };
  };
  core.closeDay = (admin, date, ip) => tx(() => {
    if (db.prepare('SELECT 1 FROM daily_closings WHERE report_date=?').get(date)) throw new AppError('ALREADY_CLOSED', 'هذا اليوم مُغلق مسبقاً', 409);
    const report = core.computeReport(date);
    db.prepare("INSERT INTO daily_closings(report_date,created_by,created_at,snapshot_data,closing_status) VALUES (?,?,?,?, 'CLOSED')").run(date, admin.id, nowIso(), JSON.stringify(report));
    core.audit(admin.id, 'DAY_CLOSED', { date, reconciled: report.reconciled }, ip);
    return { ...report, closed: true };
  });
  core.listClosings = () => db.prepare('SELECT c.report_date date, c.created_at createdAt, u.display_name createdBy FROM daily_closings c JOIN users u ON u.id=c.created_by ORDER BY c.report_date DESC LIMIT 400').all();
  core.today = () => tzu.localDate(core.getTimezone(), core.now().getTime());

  const csvCell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"` : s; };
  core.reportCsv = (date) => {
    const r = core.getReport(date);
    const L = [];
    L.push(['Daily Closing', date, r.timezone, r.closed ? 'CLOSED' : 'OPEN'].map(csvCell).join(','));
    L.push(['الموزع', 'مسند اليوم', 'مرحّل', 'الإجمالي', 'تم التوصيل', 'تم الإلغاء', 'مرتجع بانتظار الاستلام', 'مرتجع مستلم', 'لم يُحدَّث', 'عهدة متبقية', 'غير محسوم'].map(csvCell).join(','));
    for (const x of [...r.rows, { name: 'المجموع', ...r.totals }]) L.push([x.name, x.assignedToday, x.carriedIn, x.scope, x.delivered, x.cancelled, x.returnPending, x.returned, x.notUpdated, x.outstanding, x.unaccounted].map(csvCell).join(','));
    for (const [k, label] of [['delivered', 'DELIVERED'], ['cancelled', 'CANCELLED'], ['returnPending', 'RETURN_PENDING'], ['returned', 'RETURNED_TO_WAREHOUSE'], ['outstanding', 'OUTSTANDING'], ['unaccounted', 'UNACCOUNTED']]) {
      L.push(''); L.push([label].map(csvCell).join(','));
      L.push(['Tracking', 'Distributor', 'Time', 'Note'].join(','));
      for (const x of r.lists[k]) L.push([x.tracking, x.distributor, x.at, x.note].map(csvCell).join(','));
    }
    return '\ufeff' + L.join('\r\n');
  };

  return core;
}

module.exports = { createCore, AppError, normalizeTracking, genPassword, STATUS_AR };
