'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const EventEmitter = require('node:events');
const { SCHEMA, TRANSITIONS } = require('./schema');
const { createDb } = require('./db');
const tzu = require('./tz');
const { createPush } = require('./push');

const scrypt = promisify(crypto.scrypt);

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
const isUnique = (e) => e && e.code === '23505';

function normalizeTracking(raw) {
  // Preserve exactly as printed (case, leading zeros). Only strip invisible/control chars and outer whitespace.
  const s = String(raw ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/g, '').trim();
  if (!/^[\x21-\x7e]{3,64}$/.test(s)) return null;
  return s;
}

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
let DUMMY_HASH;
async function verifyPassword(pw, stored) {
  const [alg, saltB, hashB] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hashB, 'base64');
  const got = await scrypt(pw, Buffer.from(saltB, 'base64'), expected.length);
  return crypto.timingSafeEqual(expected, got);
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function genPassword(len = 10) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}
// SQL condition: event e is live (not deleted by an admin).
const LIVE = (a = 'e') => `NOT EXISTS (SELECT 1 FROM event_voids v WHERE v.event_id = ${a}.id)`;
const likeArg = (s) => `%${String(s).replace(/[\\%_]/g, '\\$&')}%`;

/**
 * opts: { url (postgres connection string) | dataDir (PGlite dir) | neither (in-memory PGlite), timezone, now }
 */
async function createCore(opts = {}) {
  const db = await createDb({ url: opts.url, dataDir: opts.dataDir });
  await db.exec(SCHEMA);
  for (const [f, tos] of Object.entries(TRANSITIONS)) for (const t of tos) await db.query('INSERT INTO status_transitions(from_status,to_status) VALUES ($1,$2) ON CONFLICT DO NOTHING', [f, t]);
  await db.query("INSERT INTO settings(key,value) VALUES ('timezone', $1) ON CONFLICT DO NOTHING", [opts.timezone || 'Africa/Algiers']);
  DUMMY_HASH = DUMMY_HASH || await hashPassword('dummy-password-for-timing');

  const bus = new EventEmitter();
  // Format of NEW tracking numbers (what may be registered into the warehouse): yal-XX00XX = "yal-", 2 letters, 2 digits,
  // 2 letters, capital or small. Parcels already in the system keep working whatever their number looks like.
  // TRACKING_FORMAT=any turns the check off (tests / emergencies).
  const trackingMode = String(opts.trackingFormat ?? (opts.env || process.env).TRACKING_FORMAT ?? 'strict').toLowerCase();
  const NEW_TRACKING = /^yal-[a-z]{2}\d{2}[a-z]{2}$/i;
  const BAD_FORMAT = 'صيغة غير مقبولة. المطلوب: yal-XX00XX (حرفان ثم رقمان ثم حرفان)';
  const formatOk = (tn) => trackingMode === 'any' || NEW_TRACKING.test(tn);
  const core = { db, bus, AppError, STATUS_AR, normalizeTracking, now: opts.now || (() => new Date()) };
  const nowIso = () => core.now().toISOString();

  // Every write runs in one transaction on one connection. Realtime events are emitted only after COMMIT.
  // NOTE: inside a transaction always use the `c` runner, never the top-level `db` (PGlite has one connection).
  async function tx(fn) {
    const events = [];
    const r = await db.tx((c) => fn(c, (e) => events.push(e)));
    for (const e of events) setImmediate(() => bus.emit('change', e));
    return r;
  }
  core.close = () => db.close();

  // ---------- settings / audit ----------
  let tzCache = null;
  core.getTimezone = () => tzCache;
  tzCache = (await db.one("SELECT value FROM settings WHERE key='timezone'")).value;
  core.setTimezone = async (admin, tz, ip) => {
    if (!tzu.isValidTz(tz)) throw new AppError('BAD_TZ', 'المنطقة الزمنية غير صالحة');
    await db.query("INSERT INTO settings(key,value) VALUES ('timezone',$1) ON CONFLICT (key) DO UPDATE SET value=excluded.value", [tz]);
    tzCache = tz;
    await core.audit(db, admin.id, 'SETTINGS_TIMEZONE', { tz }, ip);
  };
  core.audit = async (c, userId, action, details = {}, ip = null) => {
    await c.query('INSERT INTO audit_log(timestamp,user_id,action,details,ip) VALUES ($1,$2,$3,$4,$5)', [nowIso(), userId ?? null, action, JSON.stringify(details), ip ?? null]);
  };
  const auditSafe = (userId, action, details, ip) => core.audit(db, userId, action, details, ip).catch((e) => console.error('audit failed', e.message));

  // ---------- users / auth ----------
  const failures = new Map();
  const MAX_FAIL = 5, LOCK_MS = 5 * 60 * 1000, SESSION_MS = 14 * 24 * 3600 * 1000;
  function publicUser(u) {
    return { id: u.id, username: u.username, displayName: u.display_name, role: u.role, distributorId: u.distributor_id, mustChangePassword: !!u.must_change_password };
  }
  function checkPasswordStrength(pw) {
    if (typeof pw !== 'string' || pw.length < 8) throw new AppError('WEAK_PASSWORD', 'كلمة المرور يجب ألا تقل عن 8 أحرف');
  }

  core.login = async (username, password, ip) => {
    const key = `${String(username).toLowerCase()}|${ip}`;
    const f = failures.get(key);
    if (f && f.until > Date.now()) throw new AppError('LOCKED', 'محاولات كثيرة. حاول بعد بضع دقائق.', 429);
    const user = await db.one('SELECT * FROM users WHERE lower(username) = lower($1)', [String(username ?? '')]);
    const ok = (await verifyPassword(String(password ?? ''), user ? user.password_hash : DUMMY_HASH)) && !!user && user.active;
    if (!ok) {
      const c = (f && Date.now() - f.last < LOCK_MS ? f.count : 0) + 1;
      failures.set(key, { count: c, last: Date.now(), until: c >= MAX_FAIL ? Date.now() + LOCK_MS : 0 });
      auditSafe(user?.id, 'LOGIN_FAILED', { username: String(username ?? '').slice(0, 64) }, ip);
      throw new AppError('BAD_LOGIN', 'اسم المستخدم أو كلمة المرور غير صحيحة', 401);
    }
    failures.delete(key);
    const token = await startSession(user);
    auditSafe(user.id, 'LOGIN', {}, ip);
    return { token, user: publicUser(user) };
  };
  async function startSession(user) {
    const token = crypto.randomBytes(32).toString('base64url');
    await db.query('INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES ($1,$2,$3,$4)',
      [sha256(token), user.id, nowIso(), new Date(core.now().getTime() + SESSION_MS).toISOString()]);
    return token;
  }

  // ---- quick login with a device token (fingerprint / screen lock on the phone) ----
  const DEVICE_MS = 90 * 24 * 3600 * 1000; // sliding: renewed on every use
  const okDeviceId = (d) => typeof d === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(d);
  core.enrollDevice = async (user, password, deviceId, label, ip) => {
    if (!okDeviceId(deviceId)) throw new AppError('BAD_INPUT', 'معرّف الجهاز غير صالح');
    const row = await db.one('SELECT * FROM users WHERE id=$1 AND active', [user.id]);
    if (!row || !(await verifyPassword(String(password ?? ''), row.password_hash))) { auditSafe(user.id, 'DEVICE_ENROLL_REJECTED', {}, ip); throw new AppError('BAD_PASSWORD', 'كلمة المرور غير صحيحة', 403); }
    const token = crypto.randomBytes(32).toString('base64url');
    const at = nowIso();
    await db.query(`INSERT INTO device_tokens(token_hash,user_id,device_id,label,created_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (user_id, device_id) DO UPDATE SET token_hash=excluded.token_hash, label=excluded.label, created_at=excluded.created_at, last_used_at=NULL, expires_at=excluded.expires_at`,
      [sha256(token), user.id, deviceId, String(label ?? '').slice(0, 60) || null, at, new Date(core.now().getTime() + DEVICE_MS).toISOString()]);
    auditSafe(user.id, 'DEVICE_ENROLLED', { deviceId }, ip);
    return { token };
  };
  core.deviceLogin = async (token, deviceId, ip) => {
    const key = `device|${ip}`; const f = failures.get(key);
    if (f && f.until > Date.now()) throw new AppError('LOCKED', 'محاولات كثيرة. حاول بعد بضع دقائق.', 429);
    const row = typeof token === 'string' && token.length >= 32 && token.length <= 128 && okDeviceId(deviceId)
      ? await db.one('SELECT d.*, u.active ua FROM device_tokens d JOIN users u ON u.id=d.user_id WHERE d.token_hash=$1', [sha256(token)]) : null;
    if (!row || row.device_id !== deviceId || !row.ua || row.expires_at < nowIso()) {
      const c = (f && Date.now() - f.last < LOCK_MS ? f.count : 0) + 1;
      failures.set(key, { count: c, last: Date.now(), until: c >= MAX_FAIL ? Date.now() + LOCK_MS : 0 });
      auditSafe(row?.user_id, 'DEVICE_LOGIN_FAILED', {}, ip);
      throw new AppError('BAD_DEVICE', 'انتهت صلاحية الدخول السريع. سجّل الدخول بكلمة المرور.', 401);
    }
    failures.delete(key);
    const user = await db.one('SELECT * FROM users WHERE id=$1', [row.user_id]);
    await db.query('UPDATE device_tokens SET last_used_at=$1, expires_at=$2 WHERE id=$3', [nowIso(), new Date(core.now().getTime() + DEVICE_MS).toISOString(), row.id]);
    const session = await startSession(user);
    auditSafe(user.id, 'DEVICE_LOGIN', { deviceId }, ip);
    return { token: session, user: publicUser(user) };
  };
  // The phone gives up its own token (after 3 wrong attempts, or when quick login is turned off). Token-authenticated: no session needed.
  core.forgetDevice = async (token, deviceId, ip) => {
    if (typeof token !== 'string' || !okDeviceId(deviceId)) return { removed: false };
    const r = await db.one('DELETE FROM device_tokens WHERE token_hash=$1 AND device_id=$2 RETURNING user_id', [sha256(token), deviceId]);
    if (r) auditSafe(r.user_id, 'DEVICE_REVOKED', { deviceId, by: 'device' }, ip);
    return { removed: !!r };
  };
  core.deviceStatus = async (user, deviceId) => ({ enrolled: okDeviceId(deviceId) && !!(await db.one('SELECT 1 FROM device_tokens WHERE user_id=$1 AND device_id=$2 AND expires_at > $3', [user.id, deviceId, nowIso()])) });
  core.revokeDevice = async (user, deviceId, ip) => {
    if (okDeviceId(deviceId)) await db.query('DELETE FROM device_tokens WHERE user_id=$1 AND device_id=$2', [user.id, deviceId]);
    auditSafe(user.id, 'DEVICE_REVOKED', { deviceId, by: 'user' }, ip);
    return { ok: true };
  };
  core.logout = async (token) => { if (token) await db.query('DELETE FROM sessions WHERE token_hash=$1', [sha256(token)]); };
  core.userByToken = async (token) => {
    if (!token) return null;
    const row = await db.one('SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1', [sha256(token)]);
    if (!row || !row.active || row.expires_at < nowIso()) return null;
    return publicUser(row);
  };
  core.changePassword = async (user, oldPw, newPw, ip) => {
    const row = await db.one('SELECT * FROM users WHERE id=$1', [user.id]);
    if (!(await verifyPassword(String(oldPw ?? ''), row.password_hash))) throw new AppError('BAD_LOGIN', 'كلمة المرور الحالية غير صحيحة', 401);
    checkPasswordStrength(newPw);
    await db.query('UPDATE users SET password_hash=$1, must_change_password=FALSE WHERE id=$2', [await hashPassword(newPw), user.id]);
    await db.query('DELETE FROM device_tokens WHERE user_id=$1', [user.id]); // quick login must be set up again with the new password
    auditSafe(user.id, 'PASSWORD_CHANGED', {}, ip);
  };
  // Admin password re-check for destructive actions (delete / edit operations, delete distributors and sessions).
  const mustBeAdmin = (u) => { if (u?.role !== 'ADMIN') throw new AppError('FORBIDDEN', 'غير مصرّح', 403); };
  core.checkAdminPassword = async (admin, pw, ip) => {
    const row = await db.one("SELECT password_hash FROM users WHERE id=$1 AND role='ADMIN'", [admin?.id]);
    if (!row || !(await verifyPassword(String(pw ?? ''), row.password_hash))) {
      auditSafe(admin?.id, 'ADMIN_PASSWORD_REJECTED', {}, ip);
      throw new AppError('BAD_PASSWORD', 'كلمة مرور المدير غير صحيحة', 403); // not 401: that would log the admin out
    }
  };
  // The admin confirms in a window (no password, no reason needed); the action stays in the audit log with who / when.
  const needReason = (r) => { r = String(r ?? '').trim().slice(0, 300); return r.length >= 2 ? r : 'بقرار المدير'; };
  core.createAdmin = async (username, password, displayName = 'المدير', mustChange = false) => {
    checkPasswordStrength(password);
    await db.query("INSERT INTO users(username,display_name,password_hash,role,must_change_password,created_at) VALUES ($1,$2,$3,'ADMIN',$4,$5)",
      [username, displayName, await hashPassword(password), !!mustChange, nowIso()]);
  };
  core.hasAdmin = async () => !!(await db.one("SELECT 1 FROM users WHERE role='ADMIN' LIMIT 1"));

  // ---------- distributors ----------
  core.createDistributor = async (admin, { name, username, password }, ip) => {
    name = String(name ?? '').trim(); username = String(username ?? '').trim();
    if (!name || name.length > 60 || !/^[A-Za-z0-9._-]{3,32}$/.test(username)) throw new AppError('BAD_INPUT', 'الاسم أو اسم المستخدم غير صالح (حروف لاتينية وأرقام، 3 أحرف على الأقل)');
    const pw = password || genPassword();
    checkPasswordStrength(pw);
    const hash = await hashPassword(pw);
    try {
      return await tx(async (c, emit) => {
        const d = await c.one('INSERT INTO distributors(name,active,created_at) VALUES ($1,TRUE,$2) RETURNING id', [name, nowIso()]);
        await c.query("INSERT INTO users(username,display_name,password_hash,role,distributor_id,must_change_password,created_at) VALUES ($1,$2,$3,'DISTRIBUTOR',$4,TRUE,$5)",
          [username, name, hash, d.id, nowIso()]);
        await core.audit(c, admin?.id, 'DISTRIBUTOR_CREATED', { name, username }, ip);
        emit({ type: 'distributors' });
        return { id: d.id, name, username, initialPassword: pw };
      });
    } catch (e) {
      if (isUnique(e)) throw new AppError('DUPLICATE', 'الاسم أو اسم المستخدم موجود مسبقاً', 409);
      throw e;
    }
  };
  core.updateDistributor = async (admin, id, { name, active, username }, ip) => {
    try {
      await tx(async (c, emit) => {
        const d = await c.one('SELECT * FROM distributors WHERE id=$1 FOR UPDATE', [id]);
        if (!d) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
        if (name !== undefined) {
          name = String(name).trim();
          if (!name || name.length > 60) throw new AppError('BAD_INPUT', 'الاسم مطلوب');
          await c.query('UPDATE distributors SET name=$1 WHERE id=$2', [name, id]);
          await c.query('UPDATE users SET display_name=$1 WHERE distributor_id=$2', [name, id]);
        }
        if (username !== undefined) {
          username = String(username).trim();
          if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) throw new AppError('BAD_INPUT', 'اسم المستخدم غير صالح (حروف لاتينية وأرقام، 3 أحرف على الأقل)');
          await c.query('UPDATE users SET username=$1 WHERE distributor_id=$2', [username, id]);
        }
        if (active !== undefined) {
          const a = !!active;
          await c.query('UPDATE distributors SET active=$1 WHERE id=$2', [a, id]);
          await c.query('UPDATE users SET active=$1 WHERE distributor_id=$2', [a, id]);
          if (!a) { await c.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE distributor_id=$1)', [id]); await c.query('DELETE FROM device_tokens WHERE user_id IN (SELECT id FROM users WHERE distributor_id=$1)', [id]); }
        }
        await core.audit(c, admin.id, 'DISTRIBUTOR_UPDATED', { id, name, active, username }, ip);
        emit({ type: 'distributors' });
      });
    } catch (e) {
      if (isUnique(e)) throw new AppError('DUPLICATE', 'الاسم أو اسم المستخدم موجود مسبقاً', 409);
      throw e;
    }
    return core.getDistributor(id);
  };
  // Delete a distributor: allowed only when nothing is left in their custody. Their name stays in old parcel history.
  core.deleteDistributor = async (admin, id, password, ip) => {
    mustBeAdmin(admin);
    return tx(async (c, emit) => {
      const d = await c.one('SELECT * FROM distributors WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [id]);
      if (!d) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
      const n = (await c.one(`SELECT COUNT(*)::int n FROM parcels WHERE current_distributor_id=$1 AND NOT removed AND current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING','UNACCOUNTED')`, [id])).n;
      if (n) throw new AppError('HAS_PARCELS', `لا يمكن حذف الموزع: عنده ${n} طرد. استلمها أو انقلها أولاً.`, 409, { parcels: n });
      const at = nowIso();
      await c.query("UPDATE distributors SET deleted_at=$1, active=FALSE, name = name || ' (محذوف #' || id || ')' WHERE id=$2", [at, id]); // frees the name for a new distributor
      // free the username so it can be reused, keep the account row for history
      await c.query("UPDATE users SET active=FALSE, username = 'deleted-' || id || '-' || username WHERE distributor_id=$1", [id]);
      await c.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE distributor_id=$1)', [id]);
      await c.query('DELETE FROM device_tokens WHERE user_id IN (SELECT id FROM users WHERE distributor_id=$1)', [id]);
      await core.audit(c, admin.id, 'DISTRIBUTOR_DELETED', { id, name: d.name }, ip);
      emit({ type: 'distributors' });
      return { deleted: true, name: d.name };
    });
  };
  core.resetDistributorPassword = async (admin, id, ip) => {
    const pw = genPassword();
    const hash = await hashPassword(pw);
    await tx(async (c) => {
      const u = await c.one('SELECT id FROM users WHERE distributor_id=$1', [id]);
      if (!u) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
      await c.query('UPDATE users SET password_hash=$1, must_change_password=TRUE WHERE id=$2', [hash, u.id]);
      await c.query('DELETE FROM sessions WHERE user_id=$1', [u.id]);
      await c.query('DELETE FROM device_tokens WHERE user_id=$1', [u.id]);
      await core.audit(c, admin.id, 'PASSWORD_RESET', { distributorId: id }, ip);
    });
    return { newPassword: pw };
  };
  core.getDistributor = (id) => db.one('SELECT d.id, d.name, d.active, d.created_at, u.username FROM distributors d LEFT JOIN users u ON u.distributor_id=d.id WHERE d.id=$1', [id]);
  core.listDistributors = () => db.query(`SELECT d.id, d.name, d.active, d.created_at, u.username,
      COUNT(p.id) FILTER (WHERE p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING'))::int custody,
      COUNT(p.id) FILTER (WHERE p.current_status='UNACCOUNTED')::int unaccounted
      FROM distributors d LEFT JOIN users u ON u.distributor_id=d.id LEFT JOIN parcels p ON p.current_distributor_id=d.id AND NOT p.removed
      WHERE d.deleted_at IS NULL GROUP BY d.id, u.username ORDER BY d.id`);

  // ---------- low-level parcel helpers (always called with a transaction runner) ----------
  // Parcels whose every operation was deleted are "removed": invisible to operations until taken in again.
  const getParcel = async (c, tn, lock = false, includeRemoved = false) => {
    if (!tn) return null;
    // Capital and small letters are the same parcel (scanners / keyboards send either). An exact match wins if both exist.
    const p = await c.one(`SELECT * FROM parcels WHERE upper(tracking_number)=upper($1) ORDER BY (tracking_number=$1) DESC, id LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [tn]);
    return p && (!p.removed || includeRemoved) ? p : null;
  };
  async function addEvent(c, { parcel, type, prev, next, by, distId, assignmentId, note, opKey, clientTime }) {
    return (await c.one(`INSERT INTO parcel_events(parcel_id,assignment_id,event_type,previous_status,new_status,performed_by,distributor_id,note,op_key,client_time,timestamp)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [parcel, assignmentId ?? null, type, prev ?? null, next, by, distId ?? null, note ?? null, opKey ?? null, clientTime ?? null, nowIso()])).id;
  }
  async function setParcel(c, p, status, { distId, assignmentId } = {}) {
    await c.query('UPDATE parcels SET current_status=$1, custody=$2, current_distributor_id=$3, current_assignment_id=$4, updated_at=$5 WHERE id=$6',
      [status, CUSTODY[status], distId ?? null, assignmentId ?? null, nowIso(), p.id]);
  }
  const cleanNote = (n) => { n = n == null ? null : String(n).trim().slice(0, 300); return n || null; };
  // Returns the new (locked) row, or null if another transaction registered it first.
  async function registerOne(c, adminId, tn) {
    const t = nowIso();
    const ex = await getParcel(c, tn, true, true); // same number in other letter case = same parcel
    let row = null;
    if (!ex) row = await c.one("INSERT INTO parcels(tracking_number,current_status,custody,created_at,updated_at) VALUES ($1,'IN_WAREHOUSE','WAREHOUSE',$2,$2) ON CONFLICT DO NOTHING RETURNING *", [tn, t]);
    else if (ex.removed) row = await c.one('UPDATE parcels SET removed=FALSE, updated_at=$2 WHERE id=$1 AND removed RETURNING *', [ex.id, t]); // taken in again after deletion
    if (row) await addEvent(c, { parcel: row.id, type: 'REGISTERED', prev: null, next: 'IN_WAREHOUSE', by: adminId });
    return row;
  }
  const distName = async (c, id) => (id ? (await c.one('SELECT name FROM distributors WHERE id=$1', [id]))?.name : null);

  // ---------- daily work sessions (Z report) ----------
  const NO_SESSION = () => new AppError('NO_SESSION', 'لا توجد جلسة مفتوحة. افتح جلسة اليوم أولاً من الصفحة الرئيسية.', 409);
  async function requireSession(c) {
    const ses = await c.one('SELECT id, number FROM work_sessions WHERE closed_at IS NULL');
    if (!ses) throw NO_SESSION();
    return ses;
  }
  async function inventorySnapshot(c) {
    const byStatus = Object.fromEntries((await c.query('SELECT current_status s, COUNT(*)::int n FROM parcels WHERE NOT removed GROUP BY 1')).map((r) => [r.s, r.n]));
    const perDistributor = await c.query(`SELECT d.id, d.name,
        COUNT(p.id) FILTER (WHERE p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING'))::int custody,
        COUNT(p.id) FILTER (WHERE p.current_status='ASSIGNED')::int assigned,
        COUNT(p.id) FILTER (WHERE p.current_status='CANCELLED')::int cancelled,
        COUNT(p.id) FILTER (WHERE p.current_status='RETURN_PENDING')::int "returnPending",
        COUNT(p.id) FILTER (WHERE p.current_status='UNACCOUNTED')::int unaccounted
      FROM distributors d LEFT JOIN parcels p ON p.current_distributor_id=d.id GROUP BY d.id ORDER BY d.id`);
    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    return { byStatus, total, perDistributor };
  }
  const sessionRow = (r) => r && ({ id: r.id, number: r.number, businessDate: r.business_date, openedAt: r.opened_at, openedBy: r.opened_by_name, closedAt: r.closed_at, closedBy: r.closed_by_name, open: !r.closed_at });
  const SESSION_SELECT = `SELECT s.*, uo.display_name opened_by_name, uc.display_name closed_by_name FROM work_sessions s JOIN users uo ON uo.id=s.opened_by LEFT JOIN users uc ON uc.id=s.closed_by`;
  core.currentSession = async () => sessionRow(await db.one(`${SESSION_SELECT} WHERE s.closed_at IS NULL`)) ?? null;
  core.openSession = async (admin, ip) => {
    try {
      return await tx(async (c, emit) => {
        // SHARE lock: waits for in-flight parcel writes and blocks new ones until commit, so the opening snapshot is exact.
        await c.query('LOCK TABLE parcels IN SHARE MODE');
        if (await c.one('SELECT 1 FROM work_sessions WHERE closed_at IS NULL')) throw new AppError('SESSION_OPEN', 'توجد جلسة مفتوحة بالفعل. أغلقها أولاً.', 409);
        const number = (await c.one('SELECT COALESCE(MAX(number),0)+1 n FROM work_sessions')).n;
        const at = nowIso();
        const row = await c.one('INSERT INTO work_sessions(number,business_date,opened_at,opened_by,opening_snapshot) VALUES ($1,$2,$3,$4,$5) RETURNING id',
          [number, tzu.localDate(core.getTimezone(), core.now().getTime()), at, admin.id, JSON.stringify(await inventorySnapshot(c))]);
        await core.audit(c, admin.id, 'SESSION_OPENED', { number }, ip);
        emit({ type: 'session' });
        return row.id;
      }).then((id) => core.getSession(id));
    } catch (e) { if (isUnique(e)) throw new AppError('SESSION_OPEN', 'توجد جلسة مفتوحة بالفعل.', 409); throw e; }
  };
  const BUCKETS = ['IN_WAREHOUSE', 'ASSIGNED', 'DELIVERED', 'CANCELLED', 'RETURN_PENDING', 'RETURNED_TO_WAREHOUSE', 'UNACCOUNTED'];
  const CUSTODY_ST = ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING'];
  // State of every parcel at an instant, rebuilt from live (non-deleted) operations. inclusive: "<=" instead of "<".
  async function stateAsOf(c, iso, inclusive) {
    return c.query(`SELECT DISTINCT ON (e.parcel_id) e.parcel_id, e.new_status st, e.distributor_id d FROM parcel_events e
      WHERE e.timestamp ${inclusive ? '<=' : '<'} $1 AND ${LIVE()} ORDER BY e.parcel_id, e.id DESC`, [iso]);
  }
  const summarize = (rows) => {
    const byStatus = {}; const custody = {}; const unacc = {};
    for (const r of rows) {
      byStatus[r.st] = (byStatus[r.st] || 0) + 1;
      if (CUSTODY_ST.includes(r.st)) custody[r.d] = (custody[r.d] || 0) + 1;
      if (r.st === 'UNACCOUNTED' && r.d) unacc[r.d] = (unacc[r.d] || 0) + 1;
    }
    const g = (k) => byStatus[k] || 0;
    return { byStatus, custody, unacc, total: rows.length, warehouse: g('IN_WAREHOUSE') + g('RETURNED_TO_WAREHOUSE'), withDistributors: g('ASSIGNED') + g('CANCELLED') + g('RETURN_PENDING'), delivered: g('DELIVERED'), unaccounted: g('UNACCOUNTED') };
  };
  // Z report, always computed from the operation log so that deleted / corrected operations are reflected.
  // Window: [openedAt, end]. Opening = state just before openedAt; closing = state at end. Hence opening + window = closing.
  async function buildZ(c, ses, end, closedByName) {
    const start = ses.opened_at;
    const openRows = await stateAsOf(c, start, false); const closeRows = await stateAsOf(c, end, true);
    const opening = summarize(openRows), closing = summarize(closeRows);
    const ev = await c.query(`SELECT e.event_type t, e.previous_status f, e.new_status n, e.distributor_id d, COUNT(*)::int k FROM parcel_events e
      WHERE e.timestamp >= $1 AND e.timestamp <= $2 AND ${LIVE()} GROUP BY 1,2,3,4`, [start, end]);
    const mv = {}; for (const r of ev) mv[r.t] = (mv[r.t] || 0) + r.k;
    const flow = Object.fromEntries(BUCKETS.map((b) => [b, { opening: opening.byStatus[b] || 0, in: 0, out: 0, closing: closing.byStatus[b] || 0 }]));
    for (const r of ev) { if (r.f && flow[r.f]) flow[r.f].out += r.k; if (flow[r.n]) flow[r.n].in += r.k; }
    for (const b of BUCKETS) flow[b].ok = flow[b].opening + flow[b].in - flow[b].out === flow[b].closing;
    const dists = await c.query('SELECT id, name FROM distributors ORDER BY id');
    const per = dists.map((d) => {
      const sum = (t) => ev.filter((r) => r.d === d.id && r.t === t).reduce((x, r) => x + r.k, 0);
      return { id: d.id, name: d.name, openingCustody: opening.custody[d.id] || 0, assigned: sum('ASSIGNED'), unassigned: sum('UNASSIGNED'), delivered: sum('DELIVERED'), cancelled: sum('CANCELLED'),
        returnsDeclared: sum('RETURN_DECLARED'), received: sum('RECEIVED_AT_WAREHOUSE'), closingCustody: closing.custody[d.id] || 0, unaccounted: closing.unacc[d.id] || 0 };
    }).filter((d) => d.openingCustody || d.assigned || d.delivered || d.cancelled || d.returnsDeclared || d.received || d.closingCustody || d.unaccounted);
    const outIds = closeRows.filter((r) => [...CUSTODY_ST, 'UNACCOUNTED'].includes(r.st));
    const names = Object.fromEntries(dists.map((d) => [d.id, d.name]));
    const tn = outIds.length ? Object.fromEntries((await c.query('SELECT id, tracking_number FROM parcels WHERE id = ANY($1::int[])', [outIds.map((r) => r.parcel_id)])).map((r) => [r.id, r.tracking_number])) : {};
    const outstanding = outIds.map((r) => ({ tracking: tn[r.parcel_id], status: r.st, distributor: names[r.d] || '—' }))
      .sort((x, y) => String(x.distributor).localeCompare(y.distributor) || x.status.localeCompare(y.status) || x.tracking.localeCompare(y.tracking)).slice(0, 5000);
    const pick = (o) => ({ total: o.total, warehouse: o.warehouse, withDistributors: o.withDistributors, delivered: o.delivered, unaccounted: o.unaccounted });
    return {
      number: ses.number, businessDate: ses.business_date, timezone: core.getTimezone(), openedAt: start, openedBy: ses.opened_by_name, closedAt: ses.closed_at ? end : null, closedBy: closedByName,
      movements: { registered: mv.REGISTERED || 0, assigned: mv.ASSIGNED || 0, unassigned: mv.UNASSIGNED || 0, delivered: mv.DELIVERED || 0, cancelled: mv.CANCELLED || 0,
        returnsDeclared: mv.RETURN_DECLARED || 0, received: mv.RECEIVED_AT_WAREHOUSE || 0, markedUnaccounted: mv.MARKED_UNACCOUNTED || 0, resolved: mv.UNACCOUNTED_RESOLVED || 0 },
      opening: pick(opening), closing: pick(closing), flow, perDistributor: per, outstanding,
      carriedOver: opening.withDistributors,
      reconciled: BUCKETS.every((b) => flow[b].ok),
    };
  }
  core.closeSession = async (admin, ip) => {
    const id = await tx(async (c, emit) => {
      await c.query('LOCK TABLE parcels IN SHARE MODE');
      const ses = await c.one(`${SESSION_SELECT} WHERE s.closed_at IS NULL FOR UPDATE OF s`);
      if (!ses) throw NO_SESSION();
      const at = nowIso();
      const z = await buildZ(c, { ...ses, closed_at: at }, at, admin.displayName);
      await c.query('UPDATE work_sessions SET closed_at=$1, closed_by=$2, z_report=$3 WHERE id=$4', [at, admin.id, JSON.stringify(z), ses.id]);
      await core.audit(c, admin.id, 'SESSION_CLOSED', { number: ses.number, reconciled: z.reconciled }, ip);
      emit({ type: 'session' });
      return ses.id;
    });
    return core.getSession(id);
  };
  const keyNumbers = (z) => JSON.stringify([z.movements, z.closing]);
  core.getSession = async (id) => {
    const r = await db.one(`${SESSION_SELECT} WHERE s.id=$1`, [id]);
    if (!r) throw new AppError('NOT_FOUND', 'الجلسة غير موجودة', 404);
    const z = await db.tx((c) => buildZ(c, r, r.closed_at || nowIso(), r.closed_by_name));
    const original = r.z_report ? JSON.parse(r.z_report) : null;
    const modified = !!original && keyNumbers(original) !== keyNumbers(z); // an operation in this session was deleted / corrected after closing
    return { ...sessionRow(r), hidden: !!r.hidden_at, hiddenReason: r.hidden_reason, z, provisional: !r.closed_at, modified, original: modified ? { movements: original.movements, closing: original.closing } : null };
  };
  // Parcels behind one counter of a session: live operations of a type inside its window, or the parcels carried over.
  const SESSION_TYPES = { REGISTERED: 1, ASSIGNED: 1, UNASSIGNED: 1, DELIVERED: 1, CANCELLED: 1, RETURN_DECLARED: 1, RECEIVED_AT_WAREHOUSE: 1, MARKED_UNACCOUNTED: 1, UNACCOUNTED_RESOLVED: 1, CARRIED: 1, CARRIED_NOW: 1 };
  core.sessionParcels = async (id, type) => {
    if (!SESSION_TYPES[type]) throw new AppError('BAD_INPUT', 'نوع غير صالح');
    const ses = await db.one('SELECT * FROM work_sessions WHERE id=$1', [id]);
    if (!ses) throw new AppError('NOT_FOUND', 'الجلسة غير موجودة', 404);
    const end = ses.closed_at || nowIso();
    let rows;
    if (type === 'CARRIED_NOW') {
      // carried in from earlier sessions AND still with the distributor now (the home-screen line)
      rows = await db.query(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor, a.assigned_at "at", NULL::text note, NULL::text "by"
        FROM parcels p JOIN assignments a ON a.id=p.current_assignment_id LEFT JOIN distributors d ON d.id=p.current_distributor_id
        WHERE NOT p.removed AND p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING') AND a.assigned_at < $1 ORDER BY d.name, p.tracking_number`, [ses.opened_at]);
    } else if (type === 'CARRIED') {
      // in a distributor's custody when the session opened (state rebuilt from the log)
      rows = (await stateAsOf(db, ses.opened_at, false)).filter((r) => CUSTODY_ST.includes(r.st));
      const ids = rows.map((r) => r.parcel_id);
      rows = ids.length ? await db.query(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor, NULL::text "at", NULL::text note, NULL::text "by"
        FROM parcels p LEFT JOIN distributors d ON d.id = (SELECT x.distributor_id FROM parcel_events x WHERE x.parcel_id=p.id AND x.timestamp < $2 AND ${LIVE('x')} ORDER BY x.id DESC LIMIT 1)
        WHERE p.id = ANY($1::int[]) ORDER BY d.name, p.tracking_number`, [ids, ses.opened_at]) : [];
    } else {
      rows = await db.query(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor, e.timestamp "at", e.note, u.display_name "by"
        FROM parcel_events e JOIN parcels p ON p.id=e.parcel_id LEFT JOIN distributors d ON d.id=e.distributor_id JOIN users u ON u.id=e.performed_by
        WHERE e.event_type=$1 AND e.timestamp >= $2 AND e.timestamp <= $3 AND ${LIVE()} ORDER BY e.id DESC LIMIT 5000`, [type, ses.opened_at, end]);
    }
    return { session: { id: ses.id, number: ses.number, open: !ses.closed_at }, type, total: rows.length, parcels: rows.map((r) => ({ ...r, statusAr: STATUS_AR[r.status] })) };
  };
  core.listSessions = async ({ includeHidden = false } = {}) => (await db.query(`${SESSION_SELECT} ${includeHidden ? '' : 'WHERE s.hidden_at IS NULL'} ORDER BY s.number DESC LIMIT 400`))
    .map((r) => ({ ...sessionRow(r), hidden: !!r.hidden_at, hiddenReason: r.hidden_reason, reconciled: r.z_report ? JSON.parse(r.z_report).reconciled : null }));
  core.hideSession = async (admin, id, hidden, reason, password, ip) => {
    mustBeAdmin(admin);
    const why = hidden ? needReason(reason) : null;
    await tx(async (c, emit) => {
      const r = await c.one('SELECT * FROM work_sessions WHERE id=$1 FOR UPDATE', [id]);
      if (!r) throw new AppError('NOT_FOUND', 'الجلسة غير موجودة', 404);
      if (!r.closed_at) throw new AppError('INVALID_STATE', 'أغلق الجلسة أولاً');
      await c.query('UPDATE work_sessions SET hidden_at=$1, hidden_by=$2, hidden_reason=$3 WHERE id=$4', hidden ? [nowIso(), admin.id, why, id] : [null, null, null, id]);
      await core.audit(c, admin.id, hidden ? 'SESSION_HIDDEN' : 'SESSION_UNHIDDEN', { number: r.number, reason: why }, ip);
      emit({ type: 'session' });
    });
    return core.getSession(id);
  };
  // Permanent deletion is allowed only for a session with no (live) operation in it, e.g. one opened by mistake.
  core.deleteSession = async (admin, id, password, ip) => {
    mustBeAdmin(admin);
    return tx(async (c, emit) => {
      const r = await c.one('SELECT * FROM work_sessions WHERE id=$1 FOR UPDATE', [id]);
      if (!r) throw new AppError('NOT_FOUND', 'الجلسة غير موجودة', 404);
      const n = (await c.one(`SELECT COUNT(*)::int n FROM parcel_events e WHERE e.timestamp >= $1 AND e.timestamp <= $2 AND ${LIVE()}`, [r.opened_at, r.closed_at || nowIso()])).n;
      if (n) throw new AppError('NOT_EMPTY', `لا يمكن حذف جلسة فيها ${n} عملية. يمكنك إخفاؤها بدلاً من ذلك.`, 409, { operations: n });
      await c.query("SELECT set_config('cp.allow_session_delete', 'on', true)");
      await c.query('DELETE FROM work_sessions WHERE id=$1', [id]);
      await c.query("SELECT set_config('cp.allow_session_delete', 'off', true)");
      await core.audit(c, admin.id, 'SESSION_DELETED', { number: r.number }, ip);
      emit({ type: 'session' });
      return { deleted: true, number: r.number };
    });
  };
  core.sessionCsv = async (id) => {
    const { z, provisional } = await core.getSession(id);
    const L = [];
    const row = (...v) => L.push(v.map(csvCell).join(','));
    row(`Z-${String(z.number).padStart(4, '0')}`, z.businessDate, provisional ? 'OPEN (provisional)' : 'CLOSED', z.timezone);
    row('فتح', z.openedAt, z.openedBy); row('إغلاق', z.closedAt, z.closedBy || '');
    L.push(''); row('الحركات');
    for (const [k, l] of [['registered', 'إدخال للمستودع'], ['assigned', 'إسناد'], ['unassigned', 'تراجع عن إسناد'], ['delivered', 'تم التوصيل'], ['cancelled', 'تم الإلغاء'], ['returnsDeclared', 'إعلان مرتجع'], ['received', 'استلام بالمستودع'], ['markedUnaccounted', 'غير محسوم'], ['resolved', 'معالجة غير محسوم']]) row(l, z.movements[k]);
    L.push(''); row('', 'الافتتاح', 'الإغلاق');
    for (const [k, l] of [['total', 'إجمالي الطرود'], ['warehouse', 'في المستودع'], ['withDistributors', 'مع الموزعين'], ['delivered', 'تم التوصيل (تراكمي)'], ['unaccounted', 'غير محسوم']]) row(l, z.opening[k], z.closing[k]);
    L.push(''); row('الموزع', 'عهدة الافتتاح', 'أُسند', 'تم التوصيل', 'تم الإلغاء', 'مرتجع معلن', 'مستلم بالمستودع', 'عهدة الإغلاق', 'غير محسوم');
    for (const d of z.perDistributor) row(d.name, d.openingCustody, d.assigned, d.delivered, d.cancelled, d.returnsDeclared, d.received, d.closingCustody, d.unaccounted);
    L.push(''); row('الطرود المتبقية عند الإغلاق'); row('Tracking', 'الموزع', 'الحالة');
    for (const o of z.outstanding) row(o.tracking, o.distributor, STATUS_AR[o.status]);
    row(''); row('المطابقة', z.reconciled ? 'OK' : 'MISMATCH');
    return '\ufeff' + L.join('\r\n');
  };

  // ---------- admin: register & assign ----------
  core.registerParcels = (admin, list, ip) => tx(async (c, emit) => {
    await requireSession(c);
    const out = { registered: 0, duplicates: 0, invalid: 0, results: [] };
    const seen = new Set();
    for (const raw of list) {
      const tn = normalizeTracking(raw);
      if (!tn) { out.invalid++; out.results.push({ tracking: String(raw), result: 'INVALID', message: 'رقم تتبع غير صالح' }); continue; }
      if (!formatOk(tn)) {
        const ex = await getParcel(c, tn, false, true); // an old parcel with another format can still be taken in again
        if (!ex) { out.invalid++; out.results.push({ tracking: tn, result: 'INVALID', message: BAD_FORMAT }); continue; }
      }
      if (seen.has(tn.toUpperCase())) { out.duplicates++; out.results.push({ tracking: tn, result: 'DUPLICATE' }); continue; }
      seen.add(tn.toUpperCase());
      if (await registerOne(c, admin.id, tn)) { out.registered++; out.results.push({ tracking: tn, result: 'REGISTERED' }); }
      else {
        const ex = await getParcel(c, tn); const dn = await distName(c, ex.current_distributor_id);
        out.duplicates++; out.results.push({ tracking: tn, result: 'DUPLICATE', status: ex.current_status, message: `موجود مسبقاً: ${STATUS_AR[ex.current_status]}${dn ? ' — ' + dn : ''}` });
      }
    }
    await core.audit(c, admin.id, 'PARCELS_REGISTERED', { registered: out.registered, duplicates: out.duplicates }, ip);
    emit({ type: 'inventory' });
    return out;
  });

  core.assign = (admin, distributorId, list, { dryRun = false, autoRegister = false } = {}, ip) => tx(async (c, emit) => {
    await requireSession(c);
    const dist = await c.one('SELECT * FROM distributors WHERE id=$1 AND deleted_at IS NULL', [distributorId]);
    if (!dist) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
    if (!dist.active) throw new AppError('INACTIVE', 'حساب الموزع غير مفعّل');
    const out = { distributorId: dist.id, distributorName: dist.name, scanned: 0, assigned: 0, duplicates: 0, errors: 0, results: [] };
    const seen = new Set();
    const push = (tracking, result, extra = {}) => out.results.push({ tracking, result, ...extra });
    for (const raw of list) {
      out.scanned++;
      const tn = normalizeTracking(raw);
      if (!tn) { out.errors++; push(String(raw), 'INVALID', { message: 'رقم تتبع غير صالح' }); continue; }
      if (seen.has(tn.toUpperCase())) { out.duplicates++; push(tn, 'DUPLICATE', { message: 'مكرر في نفس الجلسة' }); continue; }
      seen.add(tn.toUpperCase());
      let p = await getParcel(c, tn, !dryRun);
      let registered = false;
      if (!p) {
        if (!autoRegister) { out.errors++; push(tn, 'NOT_IN_WAREHOUSE', { message: 'غير مُدخل في المستودع. أدخله أولاً من «إدخال للمستودع»' }); continue; }
        if (!formatOk(tn)) { out.errors++; push(tn, 'INVALID', { message: BAD_FORMAT }); continue; }
        registered = true;
      } else if (['ASSIGNED', 'CANCELLED', 'RETURN_PENDING'].includes(p.current_status)) {
        if (p.current_distributor_id === dist.id) { out.duplicates++; push(tn, 'DUPLICATE', { message: 'مسند لنفس الموزع مسبقاً' }); }
        else { const other = await distName(c, p.current_distributor_id); out.errors++; push(tn, 'ASSIGNED_ELSEWHERE', { message: `مسند مسبقاً إلى ${other}`, otherDistributor: other }); }
        continue;
      } else if (p.current_status === 'DELIVERED') { out.errors++; push(tn, 'ALREADY_DELIVERED', { message: 'تم توصيله سابقاً' }); continue; }
      else if (p.current_status === 'UNACCOUNTED') { out.errors++; push(tn, 'NEEDS_RESOLVE', { message: 'طرد غير محسوم: عالجه أولاً' }); continue; }
      out.assigned++;
      if (dryRun) { push(tn, 'WILL_ASSIGN', { newlyRegistered: registered }); continue; }
      if (registered) {
        p = await registerOne(c, admin.id, tn);
        if (!p) throw new AppError('CONFLICT', 'تم تسجيل هذا الطرد للتو من جهاز آخر، أعد المحاولة', 409); // concurrent registration
      }
      const prev = p.current_status;
      const a = await c.one('INSERT INTO assignments(parcel_id,distributor_id,assigned_by,assigned_at) VALUES ($1,$2,$3,$4) RETURNING id', [p.id, dist.id, admin.id, nowIso()]);
      await setParcel(c, p, 'ASSIGNED', { distId: dist.id, assignmentId: a.id });
      await addEvent(c, { parcel: p.id, assignmentId: a.id, type: 'ASSIGNED', prev, next: 'ASSIGNED', by: admin.id, distId: dist.id });
      push(tn, 'ASSIGNED', { newlyRegistered: registered });
    }
    if (!dryRun) {
      await core.audit(c, admin.id, 'ASSIGN_BATCH', { distributorId: dist.id, assigned: out.assigned, duplicates: out.duplicates, errors: out.errors }, ip);
      if (out.assigned) emit({ type: 'assigned', distributorId: dist.id, count: out.assigned });
    }
    return out;
  });

  core.unassign = (admin, tracking, ip) => tx(async (c, emit) => {
    await requireSession(c);
    const p = await getParcel(c, normalizeTracking(tracking), true);
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف', 404);
    if (p.current_status !== 'ASSIGNED') throw new AppError('INVALID_STATE', 'يمكن التراجع فقط عن طرد مسند لم يتم تحديثه');
    await addEvent(c, { parcel: p.id, assignmentId: p.current_assignment_id, type: 'UNASSIGNED', prev: 'ASSIGNED', next: 'IN_WAREHOUSE', by: admin.id, distId: p.current_distributor_id });
    await setParcel(c, p, 'IN_WAREHOUSE');
    await core.audit(c, admin.id, 'UNASSIGN', { tracking: p.tracking_number }, ip);
    emit({ type: 'unassigned', distributorId: p.current_distributor_id, tracking: p.tracking_number });
    return { tracking: p.tracking_number, status: 'IN_WAREHOUSE' };
  });

  // ---------- distributor view & actions ----------
  function assertDistributor(user) {
    if (!user || user.role !== 'DISTRIBUTOR' || !user.distributorId) throw new AppError('FORBIDDEN', 'غير مصرّح', 403);
  }
  const allowedActions = (st) => (st === 'ASSIGNED' ? ['DELIVERED', 'CANCELLED', 'RETURNED'] : st === 'CANCELLED' ? ['RETURNED'] : []);
  async function parcelViewForDistributor(c, p, user) {
    const events = (await c.query(`SELECT e.event_type, e.previous_status, e.new_status, e.note, e.timestamp, u.display_name actor, u.role actor_role
      FROM parcel_events e JOIN users u ON u.id=e.performed_by WHERE e.parcel_id=$1 AND e.distributor_id=$2 AND ${LIVE()} ORDER BY e.id`, [p.id, user.distributorId]))
      .map((e) => ({ type: e.event_type, from: e.previous_status, to: e.new_status, note: e.note, at: e.timestamp, by: e.actor, byRole: e.actor_role }));
    const assigned = await c.one('SELECT assigned_at FROM assignments WHERE parcel_id=$1 AND distributor_id=$2 ORDER BY id DESC LIMIT 1', [p.id, user.distributorId]);
    const mine = p.current_distributor_id === user.distributorId;
    return {
      tracking: p.tracking_number, status: p.current_status, statusAr: STATUS_AR[p.current_status],
      assignedAt: assigned?.assigned_at ?? null, events,
      allowedActions: mine ? allowedActions(p.current_status) : [],
    };
  }

  core.distributorLookup = async (user, raw, ip) => {
    assertDistributor(user);
    const tn = normalizeTracking(raw);
    const p = await getParcel(db, tn);
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف (UNKNOWN TRACKING NUMBER)', 404);
    const mine = p.current_distributor_id === user.distributorId;
    // A parcel this distributor handed back to the warehouse stays visible to them (read-only) until reassigned.
    const hadIt = !mine && (p.current_status === 'IN_WAREHOUSE' || p.current_status === 'RETURNED_TO_WAREHOUSE')
      && !!(await db.one('SELECT 1 FROM assignments WHERE id=(SELECT MAX(id) FROM assignments WHERE parcel_id=$1) AND distributor_id=$2', [p.id, user.distributorId]));
    if (!mine && !hadIt) {
      auditSafe(user.id, 'FOREIGN_PARCEL_ACCESS_DENIED', { tracking: tn }, ip);
      throw new AppError('NOT_YOURS', 'هذا الطرد غير مسند إليك', 403);
    }
    return parcelViewForDistributor(db, p, user);
  };

  async function replay(user, opKey) {
    const prior = await db.one('SELECT e.performed_by, p.* FROM parcel_events e JOIN parcels p ON p.id=e.parcel_id WHERE e.op_key=$1', [opKey]);
    if (!prior) return null;
    if (prior.performed_by !== user.id) throw new AppError('FORBIDDEN', 'غير مصرّح', 403);
    return { ...(await parcelViewForDistributor(db, prior, user)), replayed: true };
  }
  core.distributorAction = async (user, raw, action, note, { opKey, clientTime } = {}, ip) => {
    assertDistributor(user);
    const a = ACTIONS[action];
    if (!a) throw new AppError('BAD_ACTION', 'إجراء غير صالح');
    if (opKey != null && (typeof opKey !== 'string' || opKey.length > 80)) throw new AppError('BAD_INPUT', 'مفتاح العملية غير صالح');
    if (opKey) { const r = await replay(user, opKey); if (r) return r; }
    const tn = normalizeTracking(raw);
    try {
      return await tx(async (c, emit) => {
        const p = await getParcel(c, tn, true);
        if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف (UNKNOWN TRACKING NUMBER)', 404);
        if (p.current_distributor_id !== user.distributorId) {
          await core.audit(c, user.id, 'FOREIGN_PARCEL_ACTION_DENIED', { tracking: tn, action }, ip);
          throw new AppError('NOT_YOURS', 'هذا الطرد غير مسند إليك', 403);
        }
        if (!allowedActions(p.current_status).includes(action)) {
          const msg = p.current_status === 'DELIVERED' ? 'تم توصيل هذا الطرد مسبقاً' : `لا يمكن تنفيذ هذا الإجراء. الحالة الحالية: ${STATUS_AR[p.current_status]}`;
          throw new AppError('INVALID_STATE', msg, 409, { status: p.current_status });
        }
        await addEvent(c, { parcel: p.id, assignmentId: p.current_assignment_id, type: a.event, prev: p.current_status, next: a.to, by: user.id, distId: user.distributorId, note: cleanNote(note), opKey, clientTime: clientTime ? String(clientTime).slice(0, 40) : null });
        await setParcel(c, p, a.to, { distId: user.distributorId, assignmentId: p.current_assignment_id });
        emit({ type: 'parcel', distributorId: user.distributorId, tracking: tn, action: a.event, distributorName: user.displayName });
        return { ...(await parcelViewForDistributor(c, await getParcel(c, tn), user)), replayed: false };
      });
    } catch (e) {
      // Same offline operation sent twice at the same moment: the unique op_key makes the second one a replay.
      if (isUnique(e) && opKey) { const r = await replay(user, opKey); if (r) return r; }
      throw e;
    }
  };

  core.distributorSummary = async (user) => {
    assertDistributor(user);
    const tz = core.getTimezone(); const today = tzu.localDate(tz, core.now().getTime());
    const day = tzu.localDayRange(tz, today);
    const s = await scope(day.start, '9999-12-31T00:00:00.000Z', user.distributorId);
    const c = countScope(s);
    return { date: today, assigned: c.scope, delivered: c.delivered, cancelled: c.cancelled, returnPending: c.returnPending, returned: c.returned, notUpdated: c.notUpdated, unaccounted: c.unaccounted, outstanding: c.outstanding };
  };
  // The parcels behind each number of the distributor's home screen (same scope as distributorSummary).
  const SUMMARY_KIND = { assigned: () => true, delivered: (st) => st === 'DELIVERED', cancelled: (st) => st === 'CANCELLED', returnPending: (st) => st === 'RETURN_PENDING',
    returned: (st) => st === 'RETURNED_TO_WAREHOUSE', notUpdated: (st) => st === 'ASSIGNED', unaccounted: (st) => st === 'UNACCOUNTED', outstanding: (st) => ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING'].includes(st) };
  core.distributorSummaryParcels = async (user, kind) => {
    assertDistributor(user);
    const f = SUMMARY_KIND[kind]; if (!f) throw new AppError('BAD_INPUT', 'نوع غير صالح');
    const tz = core.getTimezone(); const day = tzu.localDayRange(tz, tzu.localDate(tz, core.now().getTime()));
    const rows = (await scope(day.start, '9999-12-31T00:00:00.000Z', user.distributorId)).filter((r) => f(r.st));
    return { kind, total: rows.length, parcels: rows.map((r) => ({ tracking: r.tracking, status: r.st, statusAr: STATUS_AR[r.st], at: r.stAt, note: r.note })) };
  };
  const OPEN = "('ASSIGNED','CANCELLED','RETURN_PENDING','UNACCOUNTED')";
  core.distributorParcels = async (user, { status, q } = {}) => {
    assertDistributor(user);
    const where = ['p.current_distributor_id = $1']; const args = [user.distributorId];
    if (status && status !== 'OUTSTANDING') { args.push(String(status)); where.push(`p.current_status = $${args.length}`); }
    else where.push(`p.current_status IN ${OPEN}`);
    if (q) { args.push(likeArg(q)); where.push(`p.tracking_number ILIKE $${args.length}`); }
    return (await db.query(`SELECT p.tracking_number tracking, p.current_status status, p.updated_at "updatedAt",
      (SELECT assigned_at FROM assignments WHERE id=p.current_assignment_id) "assignedAt" FROM parcels p WHERE ${where.join(' AND ')} ORDER BY p.updated_at DESC LIMIT 500`, args))
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  };
  core.distributorHistory = async (user, limit = 200) => {
    assertDistributor(user);
    return db.query(`SELECT e.id, p.tracking_number tracking, e.event_type type, e.new_status "to", e.note, e.timestamp "at", u.display_name "by", u.role "byRole"
      FROM parcel_events e JOIN parcels p ON p.id=e.parcel_id JOIN users u ON u.id=e.performed_by
      WHERE e.distributor_id=$1 AND ${LIVE()} ORDER BY e.id DESC LIMIT $2`, [user.distributorId, Math.min(+limit || 200, 500)]);
  };

  // ---------- RECEIVER ----------
  async function receiveEvaluate(c, tn, expectedDistributorId, lock = false) {
    const p = await getParcel(c, tn, lock);
    if (!p) return { tracking: tn, ok: false, code: 'UNKNOWN_TRACKING', message: 'رقم تتبع غير معروف' };
    const dName = await distName(c, p.current_distributor_id);
    const base = { tracking: p.tracking_number, previousStatus: p.current_status, previousStatusAr: STATUS_AR[p.current_status], distributorId: p.current_distributor_id ?? null, distributorName: dName ?? null, warnings: [], parcel: p };
    if (p.current_status === 'RETURNED_TO_WAREHOUSE') return { ...base, ok: false, code: 'ALREADY_RECEIVED', message: 'تم استلام هذا الطرد مسبقاً' };
    if (p.current_status === 'IN_WAREHOUSE') return { ...base, ok: false, code: 'IN_WAREHOUSE', message: 'الطرد موجود في المستودع أصلاً ولم يُسند لأي موزع' };
    if (p.current_status === 'DELIVERED') return { ...base, ok: false, code: 'ALREADY_DELIVERED', message: 'الطرد مسجّل كمُسلَّم للزبون ولا يمكن استلامه كمرتجع' };
    const warnings = []; let requiresConfirm = false;
    // A parcel the distributor did not declare (still ASSIGNED) is received normally: the admin's scan is the confirmation.
    if (p.current_status === 'UNACCOUNTED') { warnings.push('طرد غير محسوم: تم العثور عليه'); requiresConfirm = true; }
    if (expectedDistributorId && p.current_distributor_id && p.current_distributor_id !== Number(expectedDistributorId)) {
      const exp = await distName(c, Number(expectedDistributorId));
      warnings.push(`هذا الطرد مسند إلى ${dName} وليس ${exp ?? 'الموزع المتوقع'}`);
      requiresConfirm = true;
    }
    return { ...base, ok: true, warnings, requiresConfirm };
  }
  const strip = ({ parcel, ...rest }) => rest;
  core.receiveCheck = async (admin, raw, expectedDistributorId) => {
    const tn = normalizeTracking(raw);
    if (!tn) return { tracking: String(raw), ok: false, code: 'INVALID', message: 'رقم تتبع غير صالح' };
    return strip(await receiveEvaluate(db, tn, expectedDistributorId));
  };
  core.receiveCommit = (admin, items, ip) => tx(async (c, emit) => {
    await requireSession(c);
    const batchId = `RCV-${core.now().getTime().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const out = { batchId, received: 0, rejected: 0, byDistributor: {}, results: [] };
    const seen = new Set(); const perDist = new Map();
    for (const it of items) {
      const tn = normalizeTracking(it?.tracking);
      if (!tn) { out.rejected++; out.results.push({ tracking: String(it?.tracking), result: 'INVALID' }); continue; }
      if (seen.has(tn)) { out.rejected++; out.results.push({ tracking: tn, result: 'DUPLICATE_IN_SESSION' }); continue; }
      seen.add(tn);
      const ev = await receiveEvaluate(c, tn, it.expectedDistributorId, true);
      if (!ev.ok) { out.rejected++; out.results.push({ tracking: tn, result: ev.code, message: ev.message }); continue; }
      if (ev.requiresConfirm && !it.confirmed) { out.rejected++; out.results.push({ tracking: tn, result: 'NEEDS_REVIEW', message: ev.warnings.join(' | ') }); continue; }
      const p = ev.parcel; const note = cleanNote(it.note);
      const evId = await addEvent(c, { parcel: p.id, assignmentId: p.current_assignment_id, type: 'RECEIVED_AT_WAREHOUSE', prev: p.current_status, next: 'RETURNED_TO_WAREHOUSE', by: admin.id, distId: p.current_distributor_id, note });
      const rc = await c.one('INSERT INTO warehouse_receipts(batch_id,parcel_id,assignment_id,received_by,previous_distributor_id,previous_status,received_at,note,event_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
        [batchId, p.id, p.current_assignment_id, admin.id, p.current_distributor_id, p.current_status, nowIso(), note, evId]);
      await setParcel(c, p, 'RETURNED_TO_WAREHOUSE');
      out.received++;
      const k = ev.distributorName ?? '—';
      out.byDistributor[k] = (out.byDistributor[k] || 0) + 1;
      if (ev.distributorId) perDist.set(ev.distributorId, (perDist.get(ev.distributorId) || 0) + 1);
      out.results.push({ tracking: tn, result: 'RECEIVED', receiptId: rc.id });
    }
    await core.audit(c, admin.id, 'RECEIVE_BATCH', { batchId, received: out.received, rejected: out.rejected, byDistributor: out.byDistributor }, ip);
    if (out.received) emit({ type: 'received', count: out.received });
    for (const [distributorId, count] of perDist) emit({ type: 'returns_received', distributorId, count }); // tells each distributor
    return out;
  });

  // ---------- delete / restore / correct operations (admin) ----------
  const lastLive = (c, parcelId) => c.one(`SELECT e.* FROM parcel_events e WHERE e.parcel_id=$1 AND ${LIVE()} ORDER BY e.id DESC LIMIT 1`, [parcelId]);
  // Rebuild the parcel's current state from its live operations (used after a deletion or restore).
  async function replayParcel(c, parcelId) {
    const last = await lastLive(c, parcelId);
    await c.query("SELECT set_config('cp.correction', 'on', true)");
    if (!last) {
      await c.query("UPDATE parcels SET current_status='IN_WAREHOUSE', custody='WAREHOUSE', current_distributor_id=NULL, current_assignment_id=NULL, removed=TRUE, updated_at=$2 WHERE id=$1", [parcelId, nowIso()]);
    } else {
      const st = last.new_status; const atWarehouse = st === 'IN_WAREHOUSE' || st === 'RETURNED_TO_WAREHOUSE';
      await c.query('UPDATE parcels SET current_status=$2, custody=$3, current_distributor_id=$4, current_assignment_id=$5, removed=FALSE, updated_at=$6 WHERE id=$1',
        [parcelId, st, CUSTODY[st], atWarehouse ? null : last.distributor_id, atWarehouse ? null : last.assignment_id, nowIso()]);
    }
    await c.query("SELECT set_config('cp.correction', 'off', true)");
  }
  async function voidInTx(c, admin, eventId, why) {
    const ev = await c.one('SELECT * FROM parcel_events WHERE id=$1', [eventId]);
    if (!ev) throw new AppError('NOT_FOUND', 'العملية غير موجودة', 404);
    await c.query('SELECT id FROM parcels WHERE id=$1 FOR UPDATE', [ev.parcel_id]);
    if (await c.one('SELECT 1 FROM event_voids WHERE event_id=$1', [eventId])) throw new AppError('ALREADY_VOIDED', 'هذه العملية محذوفة مسبقاً', 409);
    const last = await lastLive(c, ev.parcel_id);
    if (last.id !== ev.id) throw new AppError('NOT_LAST', 'يمكن حذف آخر عملية على الطرد فقط. احذف العمليات التي بعدها أولاً.', 409, { lastEventId: last.id });
    await c.query('INSERT INTO event_voids(event_id, voided_by, voided_at, reason) VALUES ($1,$2,$3,$4)', [eventId, admin.id, nowIso(), why]);
    await replayParcel(c, ev.parcel_id);
    return ev;
  }
  const parcelTn = async (c, id) => (await c.one('SELECT tracking_number FROM parcels WHERE id=$1', [id])).tracking_number;
  core.voidEvent = async (admin, eventId, reason, password, ip) => {
    mustBeAdmin(admin);
    const why = needReason(reason);
    return tx(async (c, emit) => {
      const ev = await voidInTx(c, admin, +eventId, why);
      const tn = await parcelTn(c, ev.parcel_id);
      await core.audit(c, admin.id, 'OPERATION_DELETED', { eventId: ev.id, tracking: tn, type: ev.event_type, reason: why }, ip);
      emit({ type: 'parcel', distributorId: ev.distributor_id, tracking: tn, action: 'CORRECTED' });
      return { tracking: tn, status: (await getParcel(c, tn, false, true)).current_status };
    });
  };
  core.restoreEvent = async (admin, eventId, reason, password, ip) => {
    mustBeAdmin(admin);
    const why = needReason(reason);
    return tx(async (c, emit) => {
      const ev = await c.one('SELECT * FROM parcel_events WHERE id=$1', [+eventId]);
      if (!ev) throw new AppError('NOT_FOUND', 'العملية غير موجودة', 404);
      await c.query('SELECT id FROM parcels WHERE id=$1 FOR UPDATE', [ev.parcel_id]);
      if (!(await c.one('SELECT 1 FROM event_voids WHERE event_id=$1', [ev.id]))) throw new AppError('NOT_VOIDED', 'هذه العملية غير محذوفة', 409);
      const last = await lastLive(c, ev.parcel_id);
      // The operation must fit at the end of the live history: it is newer than the last live one and starts from its state.
      const fits = last ? ev.id > last.id && ev.previous_status === last.new_status : ev.previous_status === null;
      if (!fits) throw new AppError('CANNOT_RESTORE', 'لا يمكن استرجاع هذه العملية لأن حالة الطرد تغيّرت بعدها.', 409);
      await c.query('DELETE FROM event_voids WHERE event_id=$1', [ev.id]);
      await replayParcel(c, ev.parcel_id);
      const tn = await parcelTn(c, ev.parcel_id);
      await core.audit(c, admin.id, 'OPERATION_RESTORED', { eventId: ev.id, tracking: tn, type: ev.event_type, reason: why }, ip);
      emit({ type: 'parcel', distributorId: ev.distributor_id, tracking: tn, action: 'CORRECTED' });
      return { tracking: tn, status: (await getParcel(c, tn, false, true)).current_status };
    });
  };
  // Edit = delete the distributor's operation and record the correct one in its place (by the admin, for that distributor).
  core.correctEvent = async (admin, eventId, action, note, reason, password, ip) => {
    mustBeAdmin(admin);
    const why = needReason(reason);
    const a = ACTIONS[action];
    if (!a) throw new AppError('BAD_ACTION', 'إجراء غير صالح');
    return tx(async (c, emit) => {
      const ev0 = await c.one('SELECT event_type FROM parcel_events WHERE id=$1', [+eventId]);
      if (!ev0) throw new AppError('NOT_FOUND', 'العملية غير موجودة', 404);
      if (!['DELIVERED', 'CANCELLED', 'RETURN_DECLARED'].includes(ev0.event_type)) throw new AppError('NOT_EDITABLE', 'يمكن تعديل عمليات التوصيل والإلغاء والمرتجع فقط. للعمليات الأخرى استعمل الحذف.', 409);
      const ev = await voidInTx(c, admin, +eventId, why);
      const p = await c.one('SELECT * FROM parcels WHERE id=$1', [ev.parcel_id]);
      if (!allowedActions(p.current_status).includes(action)) throw new AppError('INVALID_STATE', `لا يمكن تسجيل «${action}» من الحالة: ${STATUS_AR[p.current_status]}`, 409);
      await addEvent(c, { parcel: p.id, assignmentId: p.current_assignment_id, type: a.event, prev: p.current_status, next: a.to, by: admin.id, distId: p.current_distributor_id, note: cleanNote(note) });
      await setParcel(c, p, a.to, { distId: p.current_distributor_id, assignmentId: p.current_assignment_id });
      await core.audit(c, admin.id, 'OPERATION_CORRECTED', { eventId: ev.id, tracking: p.tracking_number, from: ev.event_type, to: a.event, reason: why }, ip);
      emit({ type: 'parcel', distributorId: p.current_distributor_id, tracking: p.tracking_number, action: 'CORRECTED' });
      return { tracking: p.tracking_number, status: a.to };
    });
  };

  // ---------- bulk actions on many parcels at once ----------
  // Each parcel is processed by the SAME function and rules as the one-by-one action (so nothing can be bypassed); a parcel that
  // cannot take the action is reported with its reason and does not stop the others. Every parcel keeps its own audit entry.
  const BULK_MAX = 100;
  core.bulkAction = async (admin, action, list, opts = {}, ip) => {
    mustBeAdmin(admin);
    if (!Array.isArray(list) || !list.length) throw new AppError('BAD_INPUT', 'لم تحدد أي طرد');
    if (list.length > BULK_MAX) throw new AppError('BAD_INPUT', `الحد الأقصى ${BULK_MAX} طرد في الطلب الواحد`);
    const seen = new Set(); const items = [];
    for (const raw of list) { const tn = normalizeTracking(raw); const k = (tn || String(raw)).toUpperCase(); if (seen.has(k)) continue; seen.add(k); items.push(tn || String(raw)); }
    const results = []; const run = async (tn, fn) => { try { await fn(); results.push({ tracking: tn, ok: true }); } catch (e) { results.push({ tracking: tn, ok: false, message: e.message || 'فشل', code: e.code }); } };
    if (!['unassign', 'unaccounted', 'receive', 'void', 'resolve'].includes(action)) throw new AppError('BAD_INPUT', 'إجراء غير معروف');
    if (action === 'resolve' && !['ASSIGNED', 'WAREHOUSE'].includes(opts.to)) throw new AppError('BAD_INPUT', 'وجهة غير صالحة');
    for (const tn of items) {
      if (action === 'unassign') await run(tn, () => core.unassign(admin, tn, ip));
      else if (action === 'unaccounted') await run(tn, async () => { const r = await core.markUnaccounted(admin, [tn], opts.note, ip); if (!r.marked) throw new AppError('INVALID_STATE', r.results[0]?.message ? `لا يمكن: ${r.results[0].message}` : 'لا يمكن تحديده كغير محسوم'); });
      else if (action === 'receive') await run(tn, async () => { const r = await core.receiveCommit(admin, [{ tracking: tn, confirmed: true, note: opts.note }], ip); const x = r.results[0]; if (x.result !== 'RECEIVED') throw new AppError(x.result, x.message || x.result); });
      else if (action === 'resolve') await run(tn, () => core.resolveUnaccounted(admin, tn, opts.to, opts.note, ip));
      else if (action === 'void') await run(tn, async () => {
        const d = await core.parcelDetail(tn); const last = d.history.find((e) => e.id === d.deletableId);
        if (!last) throw new AppError('INVALID_STATE', 'لا توجد عملية لحذفها');
        if (opts.expectType && last.type !== opts.expectType) throw new AppError('INVALID_STATE', 'تغيّرت حالة الطرد بعد هذه العملية');
        await core.voidEvent(admin, last.id, opts.reason, undefined, ip);
      });
    }
    const ok = results.filter((r) => r.ok).length;
    await core.audit(db, admin.id, 'BULK_ACTION', { action, requested: items.length, done: ok, failed: items.length - ok }, ip).catch(() => {});
    return { action, requested: items.length, done: ok, failed: items.length - ok, results };
  };

  // ---------- unaccounted ----------
  core.markUnaccounted = (admin, list, note, ip) => tx(async (c, emit) => {
    await requireSession(c);
    const out = { marked: 0, rejected: 0, results: [] };
    for (const raw of list) {
      const tn = normalizeTracking(raw); const p = await getParcel(c, tn, true);
      if (!p) { out.rejected++; out.results.push({ tracking: String(raw), result: 'UNKNOWN_TRACKING' }); continue; }
      if (!TRANSITIONS[p.current_status].includes('UNACCOUNTED')) { out.rejected++; out.results.push({ tracking: tn, result: 'INVALID_STATE', message: STATUS_AR[p.current_status] }); continue; }
      await addEvent(c, { parcel: p.id, assignmentId: p.current_assignment_id, type: 'MARKED_UNACCOUNTED', prev: p.current_status, next: 'UNACCOUNTED', by: admin.id, distId: p.current_distributor_id, note: cleanNote(note) });
      await setParcel(c, p, 'UNACCOUNTED', { distId: p.current_distributor_id, assignmentId: p.current_assignment_id });
      out.marked++; out.results.push({ tracking: tn, result: 'MARKED' });
    }
    await core.audit(c, admin.id, 'MARK_UNACCOUNTED', { marked: out.marked }, ip);
    if (out.marked) emit({ type: 'inventory' });
    return out;
  });
  core.resolveUnaccounted = (admin, raw, to, note, ip) => tx(async (c, emit) => {
    await requireSession(c);
    const tn = normalizeTracking(raw); const p = await getParcel(c, tn, true);
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف', 404);
    if (p.current_status !== 'UNACCOUNTED') throw new AppError('INVALID_STATE', 'الطرد ليس بحالة غير محسوم');
    if (to === 'ASSIGNED') {
      if (!p.current_distributor_id) throw new AppError('INVALID_STATE', 'لا يوجد موزع مسؤول لإعادته إليه');
      await addEvent(c, { parcel: p.id, assignmentId: p.current_assignment_id, type: 'UNACCOUNTED_RESOLVED', prev: 'UNACCOUNTED', next: 'ASSIGNED', by: admin.id, distId: p.current_distributor_id, note: cleanNote(note) });
      await setParcel(c, p, 'ASSIGNED', { distId: p.current_distributor_id, assignmentId: p.current_assignment_id });
    } else if (to === 'WAREHOUSE') {
      await addEvent(c, { parcel: p.id, assignmentId: p.current_assignment_id, type: 'UNACCOUNTED_RESOLVED', prev: 'UNACCOUNTED', next: 'IN_WAREHOUSE', by: admin.id, distId: p.current_distributor_id, note: cleanNote(note) });
      await setParcel(c, p, 'IN_WAREHOUSE');
    } else throw new AppError('BAD_INPUT', 'وجهة غير صالحة');
    await core.audit(c, admin.id, 'RESOLVE_UNACCOUNTED', { tracking: tn, to }, ip);
    emit({ type: 'inventory' });
    return { tracking: tn, status: (await getParcel(c, tn)).current_status };
  });

  // ---------- chat (admin side <-> one distributor) ----------
  const isAdmin = (u) => u?.role === 'ADMIN';
  async function threadId(user, raw) {
    // A distributor always talks in his own thread (asking for another one is refused); the admin side picks the distributor.
    if (!user) throw new AppError('FORBIDDEN', 'غير مصرّح', 403);
    if (user.role === 'DISTRIBUTOR') {
      if (raw != null && +raw !== user.distributorId) { auditSafe(user.id, 'FOREIGN_CHAT_DENIED', { asked: +raw }); throw new AppError('FORBIDDEN', 'غير مصرّح', 403); }
      return user.distributorId;
    }
    const d = await db.one('SELECT id FROM distributors WHERE id=$1 AND deleted_at IS NULL', [+raw]);
    if (!d) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
    return d.id;
  }
  const preview = (t, n = 100) => { t = String(t).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
  const msgRow = (r) => ({ id: r.id, kind: r.kind, body: r.body, meta: r.meta ? JSON.parse(r.meta) : null, at: r.created_at, readAt: r.read_at, fromUserId: r.sender_user_id, fromRole: r.role, fromName: r.name });
  const MSG_SELECT = 'SELECT m.*, u.role, u.display_name AS name FROM messages m JOIN users u ON u.id=m.sender_user_id';
  const sendLog = new Map(); // userId -> timestamps (rate limit)

  core.chatThreads = async (user) => {
    if (user.role === 'DISTRIBUTOR') {
      const d = await db.one('SELECT id, name FROM distributors WHERE id=$1', [user.distributorId]);
      const last = await db.one(`${MSG_SELECT} WHERE m.distributor_id=$1 ORDER BY m.id DESC LIMIT 1`, [d.id]);
      const unread = (await db.one(`SELECT COUNT(*)::int n FROM messages m JOIN users u ON u.id=m.sender_user_id WHERE m.distributor_id=$1 AND u.role='ADMIN' AND m.read_at IS NULL`, [d.id])).n;
      return [{ distributorId: d.id, name: 'الإدارة', last: last ? msgRow(last) : null, unread }];
    }
    const rows = await db.query(`SELECT d.id, d.name, d.active,
        (SELECT COUNT(*)::int FROM messages m JOIN users u ON u.id=m.sender_user_id WHERE m.distributor_id=d.id AND u.role='DISTRIBUTOR' AND m.read_at IS NULL) unread,
        (SELECT MAX(id) FROM messages WHERE distributor_id=d.id) last_id
      FROM distributors d WHERE d.deleted_at IS NULL ORDER BY d.id`);
    const lastIds = rows.map((r) => r.last_id).filter(Boolean);
    const lasts = lastIds.length ? Object.fromEntries((await db.query(`${MSG_SELECT} WHERE m.id = ANY($1::int[])`, [lastIds])).map((r) => [r.id, msgRow(r)])) : {};
    return rows.map((r) => ({ distributorId: r.id, name: r.name, active: !!r.active, unread: r.unread, last: r.last_id ? lasts[r.last_id] : null }))
      .sort((a, b) => (b.last?.at || '').localeCompare(a.last?.at || '') || a.distributorId - b.distributorId);
  };
  core.chatMessages = async (user, rawId, { after, before, limit = 50 } = {}) => {
    const id = await threadId(user, rawId); limit = Math.min(Math.max(+limit || 50, 1), 200);
    let rows;
    if (after) rows = await db.query(`${MSG_SELECT} WHERE m.distributor_id=$1 AND m.id>$2 ORDER BY m.id ASC LIMIT $3`, [id, +after, limit]);
    else rows = (await db.query(`${MSG_SELECT} WHERE m.distributor_id=$1 ${before ? 'AND m.id<$3' : ''} ORDER BY m.id DESC LIMIT $2`, before ? [id, limit, +before] : [id, limit])).reverse();
    return { distributorId: id, messages: rows.map(msgRow), hasMore: !after && rows.length === limit };
  };
  core.chatSend = async (user, rawId, body) => {
    const id = await threadId(user, rawId);
    const text = String(body ?? '').replace(/\r\n/g, '\n').trim();
    if (!text) throw new AppError('BAD_INPUT', 'الرسالة فارغة');
    if (text.length > 2000) throw new AppError('BAD_INPUT', 'الرسالة طويلة جداً (الحد 2000 حرف)');
    const now = Date.now(); const log = (sendLog.get(user.id) || []).filter((t) => now - t < 60000);
    if (log.length >= 30) throw new AppError('RATE_LIMIT', 'رسائل كثيرة بسرعة. انتظر قليلاً.', 429);
    log.push(now); sendLog.set(user.id, log);
    const dist = await db.one('SELECT active FROM distributors WHERE id=$1', [id]);
    if (isAdmin(user) && !dist.active) throw new AppError('INACTIVE', 'حساب الموزع غير مفعّل');
    const row = await db.one('INSERT INTO messages(distributor_id,sender_user_id,kind,body,created_at) VALUES ($1,$2,\'text\',$3,$4) RETURNING *', [id, user.id, text, nowIso()]);
    const m = msgRow({ ...row, role: user.role, name: user.displayName });
    bus.emit('change', { type: 'chat', distributorId: id, messageId: m.id, fromUserId: user.id, fromRole: user.role, fromName: user.displayName, text: preview(text) });
    return m;
  };
  // ---------- chat attachments: photo, voice message, file ----------
  const FILE_LIMITS = { image: 3 * 1024 * 1024, voice: 3 * 1024 * 1024, file: 8 * 1024 * 1024 };
  const QUOTA = (+((opts.env || process.env).CHAT_FILES_MAX_MB) || 250) * 1024 * 1024;
  // file type from its first bytes (magic numbers): what the phone says is never trusted
  function sniff(b) {
    const s = (o, str) => b.length >= o + str.length && b.toString('latin1', o, o + str.length) === str;
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ['image', 'image/jpeg', 'jpg'];
    if (s(0, '\x89PNG\r\n\x1a\n')) return ['image', 'image/png', 'png'];
    if (s(0, 'GIF87a') || s(0, 'GIF89a')) return ['image', 'image/gif', 'gif'];
    if (s(0, 'RIFF') && s(8, 'WEBP')) return ['image', 'image/webp', 'webp'];
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return ['voice', 'audio/webm', 'webm'];
    if (s(0, 'OggS')) return ['voice', 'audio/ogg', 'ogg'];
    if (s(4, 'ftyp')) return ['voice', 'audio/mp4', 'm4a'];
    if (s(0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0)) return ['voice', 'audio/mpeg', 'mp3'];
    if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return ['voice', 'audio/aac', 'aac'];
    if (s(0, 'RIFF') && s(8, 'WAVE')) return ['voice', 'audio/wav', 'wav'];
    if (s(0, '%PDF-')) return ['file', 'application/pdf', 'pdf'];
    if (s(0, 'PK\x03\x04')) return ['file', 'application/zip', 'zip']; // docx / xlsx are zip files
    if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return ['file', 'application/x-ole-storage', 'doc'];
    if (b.length && !b.includes(0)) { try { new TextDecoder('utf-8', { fatal: true }).decode(b); return ['file', 'text/plain; charset=utf-8', 'txt']; } catch { /* not text */ } }
    return null;
  }
  const cleanName = (n, ext) => { n = String(n || '').replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '_').trim().slice(0, 120); return n || `file.${ext}`; };
  const fmtDur = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  /** kind: 'image' | 'voice' | 'file' (what the user picked); the bytes must agree. */
  core.chatSendFile = async (user, rawId, { kind, name, caption, duration } = {}, data) => {
    const id = await threadId(user, rawId);
    if (!Buffer.isBuffer(data) || !data.length) throw new AppError('BAD_INPUT', 'الملف فارغ');
    if (!FILE_LIMITS[kind]) throw new AppError('BAD_INPUT', 'نوع غير معروف');
    const t = sniff(data);
    if (!t) throw new AppError('BAD_FILE', 'نوع الملف غير مدعوم. المسموح: صور، تسجيل صوتي، PDF، Word، Excel، نص');
    if (t[0] !== kind && !(kind === 'file' && t[0] !== 'voice')) throw new AppError('BAD_FILE', kind === 'image' ? 'هذا الملف ليس صورة' : kind === 'voice' ? 'هذا ليس تسجيلاً صوتياً' : 'نوع الملف غير مدعوم');
    if (data.length > FILE_LIMITS[kind]) throw new AppError('TOO_BIG', `الملف كبير جداً (الحد ${Math.round(FILE_LIMITS[kind] / 1048576)} ميغابايت)`, 413);
    const now = Date.now(); const log = (sendLog.get(user.id) || []).filter((x) => now - x < 60000);
    if (log.length >= 30) throw new AppError('RATE_LIMIT', 'رسائل كثيرة بسرعة. انتظر قليلاً.', 429);
    const used = +(await db.one('SELECT COALESCE(SUM(size),0)::bigint n FROM chat_files')).n;
    if (used + data.length > QUOTA) throw new AppError('QUOTA', 'امتلأت مساحة مرفقات الدردشة. أبلغ المدير.', 507);
    const dist = await db.one('SELECT active FROM distributors WHERE id=$1', [id]);
    if (isAdmin(user) && !dist.active) throw new AppError('INACTIVE', 'حساب الموزع غير مفعّل');
    log.push(now); sendLog.set(user.id, log);
    const realKind = kind === 'file' ? 'file' : t[0];
    const fname = cleanName(name, t[2]);
    const dur = realKind === 'voice' ? Math.max(0, Math.min(3600, Math.round(+duration || 0))) : null;
    const cap = String(caption ?? '').replace(/\r\n/g, '\n').trim().slice(0, 1000);
    const body = realKind === 'image' ? (cap || 'صورة') : realKind === 'voice' ? `رسالة صوتية${dur ? ` (${fmtDur(dur)})` : ''}` : fname;
    const m = await db.tx(async (c) => {
      const f = await c.one('INSERT INTO chat_files(distributor_id,uploader_id,mime,name,size,data,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [id, user.id, t[1], fname, data.length, data, nowIso()]);
      const meta = { fileId: f.id, mime: t[1], name: fname, size: data.length, ...(dur != null ? { duration: dur } : {}), ...(realKind === 'image' && cap ? { caption: cap } : {}) };
      return c.one("INSERT INTO messages(distributor_id,sender_user_id,kind,body,meta,created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", [id, user.id, realKind, body, JSON.stringify(meta), nowIso()]);
    });
    const out = msgRow({ ...m, role: user.role, name: user.displayName });
    const label = realKind === 'image' ? `📷 ${cap ? preview(cap) : 'صورة'}` : realKind === 'voice' ? `🎤 ${body}` : `📎 ${fname}`;
    bus.emit('change', { type: 'chat', distributorId: id, messageId: out.id, fromUserId: user.id, fromRole: user.role, fromName: user.displayName, text: label });
    return out;
  };
  core.chatFile = async (user, fileId) => {
    const f = await db.one('SELECT id, distributor_id, mime, name, size, data FROM chat_files WHERE id=$1', [+fileId || 0]);
    if (!f) throw new AppError('NOT_FOUND', 'الملف غير موجود', 404);
    if (user.role === 'DISTRIBUTOR' && f.distributor_id !== user.distributorId) { auditSafe(user.id, 'FOREIGN_CHAT_FILE_DENIED', { fileId: f.id }); throw new AppError('NOT_FOUND', 'الملف غير موجود', 404); }
    return { ...f, data: Buffer.from(f.data) };
  };
  core.chatFilesUsage = async () => ({ usedBytes: +(await db.one('SELECT COALESCE(SUM(size),0)::bigint n FROM chat_files')).n, quotaBytes: QUOTA });
  core.chatRead = async (user, rawId) => {
    const id = await threadId(user, rawId);
    const r = await db.query(`UPDATE messages m SET read_at=$3 FROM users u WHERE u.id=m.sender_user_id AND m.distributor_id=$1 AND u.role=$2 AND m.read_at IS NULL RETURNING m.id`, [id, isAdmin(user) ? 'DISTRIBUTOR' : 'ADMIN', nowIso()]);
    if (r.length) bus.emit('change', { type: 'chat_read', distributorId: id, byRole: user.role });
    return { marked: r.length };
  };
  core.chatUnread = async (user) => {
    if (user.role === 'DISTRIBUTOR') return { total: (await db.one(`SELECT COUNT(*)::int n FROM messages m JOIN users u ON u.id=m.sender_user_id WHERE m.distributor_id=$1 AND u.role='ADMIN' AND m.read_at IS NULL`, [user.distributorId])).n };
    return { total: (await db.one(`SELECT COUNT(*)::int n FROM messages m JOIN users u ON u.id=m.sender_user_id JOIN distributors d ON d.id=m.distributor_id WHERE u.role='DISTRIBUTOR' AND m.read_at IS NULL AND d.deleted_at IS NULL`)).n };
  };

  // ---------- voice / video calls (WebRTC signalling; media goes phone to phone, never through this server) ----------
  // A call is between the admin side and one distributor. The state lives in memory (a call cannot outlive a server restart);
  // the outcome is written to the thread as a 'call' message. Signalling reaches only the two participants.
  const RING_MS = opts.callRingMs ?? 45000; const MAX_CALL_MS = 3 * 3600 * 1000; const SIGNAL_LIMIT = 400; const SIGNAL_BYTES = 24000;
  const calls = new Map(); const busyUsers = new Map(); // userId -> callId
  const toUsers = (ids, evt) => bus.emit('change', { type: 'call', toUsers: ids, ...evt });
  const callView = (c) => ({ callId: c.id, distributorId: c.distributorId, video: c.video, fromUserId: c.callerId, fromName: c.callerName, fromRole: c.callerRole });
  async function adminIds() { return (await db.query("SELECT id FROM users WHERE role='ADMIN' AND active")).map((r) => r.id); }
  async function logCall(c, result) {
    const seconds = c.answeredAt ? Math.round((Date.now() - c.answeredAt) / 1000) : 0;
    const kind = c.video ? 'فيديو' : 'صوتية';
    const body = result === 'answered' ? `مكالمة ${kind} (${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')})`
      : result === 'declined' ? `مكالمة ${kind} مرفوضة` : result === 'busy' ? `مكالمة ${kind} لم تتم (الطرف مشغول)` : `مكالمة ${kind} فائتة`;
    try {
      const row = await db.one('INSERT INTO messages(distributor_id,sender_user_id,kind,body,meta,created_at) VALUES ($1,$2,\'call\',$3,$4,$5) RETURNING *', [c.distributorId, c.callerId, body, JSON.stringify({ callId: c.id, video: c.video, result, seconds }), nowIso()]);
      bus.emit('change', { type: 'chat', distributorId: c.distributorId, messageId: row.id, fromUserId: c.callerId, fromRole: c.callerRole, fromName: c.callerName, text: body, call: true, callId: c.id });
    } catch (e) { console.error('call log failed:', e.message); }
  }
  async function finish(c, result, notify = []) {
    if (c.state === 'ended') return; c.state = 'ended'; clearTimeout(c.timer); calls.delete(c.id);
    for (const u of [c.callerId, ...c.calleeIds]) if (busyUsers.get(u) === c.id) busyUsers.delete(u);
    toUsers([...new Set([c.callerId, ...c.calleeIds, ...notify])], { event: 'ended', callId: c.id, result, distributorId: c.distributorId });
    await logCall(c, result);
  }
  core.callsActive = () => calls.size;
  core.callStart = async (user, rawId, video) => {
    const did = await threadId(user, rawId);
    if (busyUsers.has(user.id)) throw new AppError('ALREADY_IN_CALL', 'أنت في مكالمة بالفعل', 409);
    const dist = await db.one('SELECT id, active FROM distributors WHERE id=$1', [did]);
    let callees;
    if (isAdmin(user)) {
      if (!dist.active) throw new AppError('INACTIVE', 'حساب الموزع غير مفعّل');
      callees = (await db.query('SELECT id FROM users WHERE distributor_id=$1 AND active', [did])).map((r) => r.id);
    } else callees = (await adminIds()).filter((id) => id !== user.id);
    if (!callees.length) throw new AppError('NO_CALLEE', 'لا يوجد من يرد على الاتصال', 409);
    const c = { id: crypto.randomUUID(), distributorId: did, callerId: user.id, callerRole: user.role, callerName: user.displayName, video: !!video, state: 'ringing', calleeIds: [], declined: new Set(), startedAt: Date.now(), signals: 0 };
    const free = callees.filter((id) => !busyUsers.has(id));
    if (!free.length) { c.calleeIds = callees; await logCall(c, 'busy'); return { callId: c.id, busy: true }; }
    c.calleeIds = free; calls.set(c.id, c); busyUsers.set(user.id, c.id);
    c.timer = setTimeout(() => { if (c.state === 'ringing') finish(c, 'missed'); }, RING_MS); c.timer.unref?.();
    toUsers(free, { event: 'incoming', ...callView(c) });
    return { callId: c.id, busy: false, ringMs: RING_MS };
  };
  const getCall = (id) => { const c = calls.get(String(id)); if (!c) throw new AppError('NO_CALL', 'المكالمة انتهت', 404); return c; };
  core.callAnswer = async (user, id, accept) => {
    const c = getCall(id);
    if (!c.calleeIds.includes(user.id) || c.state !== 'ringing') throw new AppError('FORBIDDEN', 'غير مصرّح', 403);
    if (!accept) {
      c.declined.add(user.id);
      if (c.declined.size >= c.calleeIds.length) await finish(c, 'declined');
      return { ok: true };
    }
    if (busyUsers.has(user.id)) throw new AppError('ALREADY_IN_CALL', 'أنت في مكالمة بالفعل', 409);
    c.state = 'active'; c.answeredBy = user.id; c.answeredAt = Date.now(); clearTimeout(c.timer);
    c.timer = setTimeout(() => finish(c, 'answered'), MAX_CALL_MS); c.timer.unref?.();
    busyUsers.set(user.id, c.id);
    toUsers(c.calleeIds.filter((u) => u !== user.id), { event: 'answered_elsewhere', callId: c.id });
    toUsers([c.callerId], { event: 'accepted', callId: c.id, calleeName: user.displayName });
    return { ok: true };
  };
  core.callSignal = async (user, id, signal) => {
    const c = getCall(id);
    const peer = user.id === c.callerId ? c.answeredBy : user.id === c.answeredBy ? c.callerId : null;
    if (!peer || c.state !== 'active') throw new AppError('FORBIDDEN', 'غير مصرّح', 403);
    if (!signal || !['offer', 'answer', 'ice'].includes(signal.type) || JSON.stringify(signal.data ?? null).length > SIGNAL_BYTES) throw new AppError('BAD_INPUT', 'إشارة غير صالحة');
    if (++c.signals > SIGNAL_LIMIT) throw new AppError('RATE_LIMIT', 'إشارات كثيرة', 429);
    toUsers([peer], { event: 'signal', callId: c.id, signal: { type: signal.type, data: signal.data ?? null } });
    return { ok: true };
  };
  core.callEnd = async (user, id) => {
    const c = calls.get(String(id)); if (!c) return { ok: true }; // already over: ending twice is harmless
    const inCall = user.id === c.callerId || user.id === c.answeredBy || (c.state === 'ringing' && c.calleeIds.includes(user.id));
    if (!inCall) throw new AppError('FORBIDDEN', 'غير مصرّح', 403);
    if (c.state === 'ringing') await finish(c, user.id === c.callerId ? 'missed' : 'declined'); // caller hung up before an answer
    else await finish(c, 'answered');
    return { ok: true };
  };
  // ICE (STUN / TURN) servers for the phones. TURN relays the encrypted media when two phones cannot connect directly.
  let iceCache = { at: 0, value: null };
  core.iceServers = async () => {
    if (iceCache.value && Date.now() - iceCache.at < 6 * 3600 * 1000) return iceCache.value;
    const env = opts.env || process.env; let value = { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }], turn: false };
    try {
      const f = opts.fetch || fetch;
      if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) {
        const r = await f(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.CF_TURN_KEY_ID)}/credentials/generate-ice-servers`, { method: 'POST', headers: { Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl: 86400 }), signal: AbortSignal.timeout(8000) });
        if (r.ok) value = { iceServers: (await r.json()).iceServers, turn: true };
      } else if (env.METERED_APP && env.METERED_API_KEY) {
        const r = await f(`https://${encodeURIComponent(env.METERED_APP)}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(env.METERED_API_KEY)}`, { signal: AbortSignal.timeout(8000) });
        if (r.ok) value = { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, ...(await r.json())], turn: true };
      } else if (env.TURN_URLS && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
        value = { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: env.TURN_URLS.split(',').map((x) => x.trim()), username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL }], turn: true };
      }
    } catch (e) { console.error('TURN lookup failed:', e.message); }
    iceCache = { at: value.turn ? Date.now() : Date.now() - 5 * 3600 * 1000, value }; // retry a failed lookup after an hour
    return value;
  };

  // ---------- push notifications (Firebase) ----------
  const push = createPush({ db, env: opts.env || process.env, fetchFn: opts.fetch || fetch });
  core.pushEnabled = () => push.enabled;
  core.pushRegister = async (user, token, prefs) => {
    token = String(token || ''); if (token.length < 20 || token.length > 4096) throw new AppError('BAD_INPUT', 'رمز الإشعارات غير صالح');
    const p = JSON.stringify(Object.fromEntries(Object.entries(prefs && typeof prefs === 'object' ? prefs : {}).filter(([k, v]) => /^[a-z_]{1,30}$/.test(k) && typeof v === 'boolean')));
    await db.query(`INSERT INTO push_tokens(token,user_id,prefs,updated_at) VALUES ($1,$2,$3,$4)
      ON CONFLICT (token) DO UPDATE SET user_id=EXCLUDED.user_id, prefs=EXCLUDED.prefs, updated_at=EXCLUDED.updated_at`, [token, user.id, p, nowIso()]);
    return { ok: true, enabled: push.enabled };
  };
  core.pushUnregister = async (user, token) => { await db.query('DELETE FROM push_tokens WHERE token=$1 AND user_id=$2', [String(token || ''), user.id]); return { ok: true }; };
  // A call that is ringing for this user right now (the phone was closed when the live "incoming" event was sent).
  core.callPending = async (user) => {
    for (const c of calls.values()) if (c.state === 'ringing' && c.calleeIds.includes(user.id) && !c.declined.has(user.id)) return { call: callView(c) };
    return { call: null };
  };
  const userIdsOf = async (distributorId) => (await db.query('SELECT id FROM users WHERE distributor_id=$1 AND active', [distributorId])).map((r) => r.id);
  // Turn live events into pushes. Failures never affect the business action.
  bus.on('change', (e) => {
    (async () => {
      if (!push.enabled) return;
      if (e.type === 'call' && e.event === 'incoming') {
        await push.send(e.toUsers, { title: `مكالمة ${e.video ? 'فيديو' : 'صوتية'} من ${e.fromName}`, body: 'اضغط للرد', channel: 'cp-calls', kind: 'call', tag: `call|${e.callId}`, ttl: 40, url: e.distributorId ? `#/chat/${e.distributorId}` : '#/chat', data: { callId: e.callId } });
      } else if (e.type === 'chat') {
        const toAdmins = e.fromRole !== 'ADMIN';
        const to = toAdmins ? (await adminIds()).filter((id) => id !== e.fromUserId) : await userIdsOf(e.distributorId);
        const url = toAdmins ? `#/chat/${e.distributorId}` : '#/chat';
        if (e.call) { if (/فائتة/.test(e.text)) await push.send(to, { title: 'مكالمة فائتة', body: e.fromName, pref: 'calls', kind: 'chat', tag: `call|${e.callId}`, url }); }
        else await push.send(to, { title: e.fromName, body: e.text, pref: 'chat', kind: 'chat', tag: `chat|${e.distributorId}`, url });
      } else if (e.type === 'parcel' && ['DELIVERED', 'CANCELLED', 'RETURN_DECLARED'].includes(e.action)) {
        const w = { DELIVERED: ['delivered', 'تم توصيل'], CANCELLED: ['cancelled', 'تم إلغاء'], RETURN_DECLARED: ['returned', 'مرتجع معلن:'] }[e.action];
        await push.send(await adminIds(), { title: `${e.distributorName}: ${w[1]} طرد`, body: e.tracking, pref: w[0], kind: 'parcel', tag: `${w[0]}|${e.distributorName}`, url: `#/search/${encodeURIComponent(e.tracking)}` });
      } else if (e.type === 'assigned' && e.distributorId) {
        await push.send(await userIdsOf(e.distributorId), { title: 'طرود جديدة', body: `أُسند إليك ${e.count} طرد`, pref: 'assigned', kind: 'parcel', tag: 'assigned', url: '#/' });
      } else if (e.type === 'unassigned' && e.distributorId) {
        await push.send(await userIdsOf(e.distributorId), { title: 'طرد أُعيد للمستودع', body: `الطرد ${e.tracking} لم يعد في عهدتك`, pref: 'unassigned', kind: 'parcel', tag: `unassigned|${e.tracking}`, url: '#/' });
      } else if (e.type === 'parcel' && e.action === 'CORRECTED' && e.distributorId) {
        await push.send(await userIdsOf(e.distributorId), { title: 'تعديل من المدير', body: `عدّل المدير عملية على الطرد ${e.tracking}`, pref: 'corrected', kind: 'parcel', tag: `corrected|${e.tracking}`, url: `#/p/${encodeURIComponent(e.tracking)}` });
      } else if (e.type === 'returns_received' && e.distributorId) {
        await push.send(await userIdsOf(e.distributorId), { title: 'تم استلام مرتجعاتك', body: `استلم المستودع ${e.count} طرد منك`, pref: 'returns_received', kind: 'parcel', tag: 'returns_received', url: '#/history' });
      }
    })().catch((err) => console.error('push dispatch failed:', err.message));
  });

  // ---------- admin queries ----------
  core.dashboard = async () => {
    const by = Object.fromEntries((await db.query('SELECT current_status s, COUNT(*)::int c FROM parcels WHERE NOT removed GROUP BY current_status')).map((r) => [r.s, r.c]));
    const g = (s) => by[s] || 0;
    const total = Object.values(by).reduce((a, b) => a + b, 0);
    return {
      total, inWarehouse: g('IN_WAREHOUSE'), assigned: g('ASSIGNED'), delivered: g('DELIVERED'), cancelled: g('CANCELLED'),
      returnPending: g('RETURN_PENDING'), returned: g('RETURNED_TO_WAREHOUSE'), unaccounted: g('UNACCOUNTED'),
      physicalWarehouse: g('IN_WAREHOUSE') + g('RETURNED_TO_WAREHOUSE'),
      withDistributors: g('ASSIGNED') + g('CANCELLED') + g('RETURN_PENDING'),
      perDistributor: await core.listDistributors(),
      session: await sessionCounters(),
    };
  };
  // Counters for the open session only (they start from zero when a session is opened), plus parcels carried over.
  async function sessionCounters() {
    const ses = await db.one('SELECT id, number, opened_at FROM work_sessions WHERE closed_at IS NULL');
    if (!ses) return null;
    const rows = await db.query(`SELECT e.event_type t, COUNT(*)::int n FROM parcel_events e WHERE e.timestamp >= $1 AND ${LIVE()} GROUP BY 1`, [ses.opened_at]);
    const m = Object.fromEntries(rows.map((r) => [r.t, r.n]));
    const carried = (await db.one(`SELECT COUNT(*)::int n FROM parcels p JOIN assignments a ON a.id=p.current_assignment_id
      WHERE NOT p.removed AND p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING') AND a.assigned_at < $1`, [ses.opened_at])).n;
    return { id: ses.id, number: ses.number, openedAt: ses.opened_at, registered: m.REGISTERED || 0, assigned: m.ASSIGNED || 0, delivered: m.DELIVERED || 0, cancelled: m.CANCELLED || 0,
      returnsDeclared: m.RETURN_DECLARED || 0, received: m.RECEIVED_AT_WAREHOUSE || 0, carriedOver: carried };
  }
  core.parcelDetail = async (raw) => {
    const tn = normalizeTracking(raw); const p = await getParcel(db, tn, false, true);
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف', 404);
    const all = await db.query(`SELECT e.id, e.event_type type, e.previous_status "from", e.new_status "to", e.note, e.timestamp "at", e.client_time "clientTime", u.display_name "by", u.role "byRole", d.name distributor,
        v.voided_at "voidedAt", v.reason "voidReason", vu.display_name "voidedBy"
      FROM parcel_events e JOIN users u ON u.id=e.performed_by LEFT JOIN distributors d ON d.id=e.distributor_id
      LEFT JOIN event_voids v ON v.event_id=e.id LEFT JOIN users vu ON vu.id=v.voided_by WHERE e.parcel_id=$1 ORDER BY e.id`, [p.id]);
    const events = all.filter((e) => !e.voidedAt);
    const lastLiveEv = events.at(-1);
    const nextVoided = all.find((e) => e.voidedAt && (!lastLiveEv || e.id > lastLiveEv.id));
    const restorableId = nextVoided && (lastLiveEv ? nextVoided.from === lastLiveEv.to : nextVoided.from === null) ? nextVoided.id : null;
    const last = (t) => [...events].reverse().find((e) => e.type === t)?.at ?? null;
    return {
      tracking: p.tracking_number, status: p.current_status, statusAr: STATUS_AR[p.current_status], custody: p.custody, removed: !!p.removed,
      history: all, deletableId: lastLiveEv?.id ?? null, restorableId,
      editableId: lastLiveEv && ['DELIVERED', 'CANCELLED', 'RETURN_DECLARED'].includes(lastLiveEv.type) ? lastLiveEv.id : null,
      responsible: await distName(db, p.current_distributor_id), lastDistributor: [...events].reverse().find((e) => e.distributor)?.distributor ?? null, registeredAt: p.created_at,
      assignedAt: last('ASSIGNED'), deliveredAt: last('DELIVERED'), cancelledAt: last('CANCELLED'),
      returnDeclaredAt: last('RETURN_DECLARED'), receivedAt: last('RECEIVED_AT_WAREHOUSE'), events,
      receipts: await db.query(`SELECT r.id, r.batch_id "batchId", r.received_at "receivedAt", r.previous_status "previousStatus", r.note, u.display_name "receivedBy", d.name "previousDistributor"
        FROM warehouse_receipts r JOIN users u ON u.id=r.received_by LEFT JOIN distributors d ON d.id=r.previous_distributor_id WHERE r.parcel_id=$1
        AND (r.event_id IS NULL OR NOT EXISTS (SELECT 1 FROM event_voids v WHERE v.event_id=r.event_id)) ORDER BY r.id`, [p.id]),
    };
  };
  core.searchParcels = async (q) => {
    const s = String(q ?? '').trim(); if (!s) return [];
    return (await db.query(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor FROM parcels p LEFT JOIN distributors d ON d.id=p.current_distributor_id
      WHERE p.tracking_number ILIKE $1 AND NOT p.removed ORDER BY p.tracking_number LIMIT 30`, [likeArg(s)])).map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  };
  core.parcelsByDistributor = async (distributorId, status) => {
    const where = ['p.current_distributor_id = $1', 'NOT p.removed']; const args = [distributorId];
    if (status === 'OUTSTANDING') where.push(`p.current_status IN ${OPEN}`);
    else if (status) { args.push(status); where.push('p.current_status=$2'); }
    return (await db.query(`SELECT p.tracking_number tracking, p.current_status status, p.updated_at "updatedAt" FROM parcels p WHERE ${where.join(' AND ')} ORDER BY p.updated_at DESC LIMIT 1000`, args))
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  };
  // Filtered search (admin): status, distributor (0 = warehouse / none), date range on a chosen date, text.
  core.queryParcels = async ({ status, distributorId, from, to, dateField = 'updated', q, limit = 200, offset = 0 } = {}) => {
    const where = ['NOT p.removed']; const args = [];
    const p = (v) => { args.push(v); return `$${args.length}`; };
    const statuses = String(status || '').split(',').filter((x) => STATUS_AR[x]);
    if (statuses.length) where.push(`p.current_status = ANY(${p(statuses)}::text[])`);
    if (distributorId === 0 || distributorId === '0') where.push('p.current_distributor_id IS NULL');
    else if (+distributorId) where.push(`p.current_distributor_id = ${p(+distributorId)}`);
    const col = { updated: 'p.updated_at', registered: 'p.created_at', assigned: '(SELECT assigned_at FROM assignments WHERE id=p.current_assignment_id)' }[dateField] || 'p.updated_at';
    const tz = core.getTimezone();
    if (from) where.push(`${col} >= ${p(tzu.localDayRange(tz, from).start)}`);
    if (to) where.push(`${col} < ${p(tzu.localDayRange(tz, to).end)}`);
    if (q) where.push(`p.tracking_number ILIKE ${p(likeArg(q))}`);
    const total = (await db.one(`SELECT COUNT(*)::int n FROM parcels p WHERE ${where.join(' AND ')}`, args)).n;
    const lim = p(Math.min(+limit || 200, 5000)); const off = p(Math.max(+offset || 0, 0));
    const parcels = (await db.query(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor, p.created_at "registeredAt", p.updated_at "updatedAt",
        (SELECT assigned_at FROM assignments WHERE id=p.current_assignment_id) "assignedAt"
      FROM parcels p LEFT JOIN distributors d ON d.id=p.current_distributor_id WHERE ${where.join(' AND ')} ORDER BY ${col} DESC NULLS LAST, p.id DESC LIMIT ${lim} OFFSET ${off}`, args))
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
    return { total, parcels };
  };
  core.listParcelsByStatus = async (status, limit = 500) =>
    (await db.query(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor, p.updated_at "updatedAt" FROM parcels p LEFT JOIN distributors d ON d.id=p.current_distributor_id WHERE p.current_status=$1 AND NOT p.removed ORDER BY p.updated_at DESC LIMIT $2`, [status, Math.min(+limit || 500, 2000)]))
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  core.eventLog = ({ distributorId, type, date, q, limit = 100, offset = 0 } = {}) => {
    const where = ['TRUE']; const args = [];
    const p = (v) => { args.push(v); return `$${args.length}`; };
    if (distributorId) where.push(`e.distributor_id=${p(+distributorId)}`);
    if (type) where.push(`e.event_type=${p(String(type))}`);
    if (date) { const r = tzu.localDayRange(core.getTimezone(), date); where.push(`e.timestamp>=${p(r.start)} AND e.timestamp<${p(r.end)}`); }
    if (q) where.push(`p.tracking_number ILIKE ${p(likeArg(q))}`);
    const lim = p(Math.min(+limit || 100, 500)); const off = p(Math.max(+offset || 0, 0));
    return db.query(`SELECT e.id, p.tracking_number tracking, e.event_type type, e.previous_status "from", e.new_status "to", e.note, e.timestamp "at", u.display_name "by", d.name distributor,
        v.voided_at "voidedAt", v.reason "voidReason",
        (v.event_id IS NULL AND e.id = (SELECT MAX(x.id) FROM parcel_events x WHERE x.parcel_id=e.parcel_id AND ${LIVE('x')})) "isLast"
      FROM parcel_events e JOIN parcels p ON p.id=e.parcel_id JOIN users u ON u.id=e.performed_by LEFT JOIN distributors d ON d.id=e.distributor_id
      LEFT JOIN event_voids v ON v.event_id=e.id
      WHERE ${where.join(' AND ')} ORDER BY e.id DESC LIMIT ${lim} OFFSET ${off}`, args);
  };
  core.auditLog = (limit = 200) => db.query('SELECT a.id,a.timestamp,a.action,a.details,u.display_name "user" FROM audit_log a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT $1', [Math.min(+limit || 200, 1000)]);

  // ---------- reports ----------
  // "Scope" = every assignment still relevant on the report day: assigned before the day's end and not already finished
  // (delivered / received back / unassigned) before the day's start. State is derived from the immutable event log.
  async function scope(startIso, endIso, distributorId) {
    const args = [endIso]; if (distributorId) args.push(distributorId);
    const rows = await db.query(`SELECT a.id aid, a.distributor_id "distId", d.name "distName", a.assigned_at "assignedAt", p.tracking_number tracking,
        le.new_status st, le.timestamp "stAt", le.note
      FROM assignments a JOIN parcels p ON p.id=a.parcel_id JOIN distributors d ON d.id=a.distributor_id
      LEFT JOIN LATERAL (SELECT e.new_status, e.timestamp, e.note FROM parcel_events e WHERE e.assignment_id=a.id AND e.timestamp<$1 AND ${LIVE()} ORDER BY e.id DESC LIMIT 1) le ON TRUE
      WHERE a.assigned_at<$1 ${distributorId ? 'AND a.distributor_id=$2' : ''} ORDER BY a.id`, args);
    return rows.filter((r) => r.st && r.st !== 'IN_WAREHOUSE' && !((r.st === 'DELIVERED' || r.st === 'RETURNED_TO_WAREHOUSE') && r.stAt < startIso))
      .map((r) => ({ ...r, carried: r.assignedAt < startIso }));
  }
  function countScope(rows) {
    const c = { scope: rows.length, carriedIn: 0, assignedToday: 0, delivered: 0, cancelled: 0, returnPending: 0, returned: 0, notUpdated: 0, unaccounted: 0 };
    for (const r of rows) {
      if (r.carried) c.carriedIn++; else c.assignedToday++;
      if (r.st === 'DELIVERED') c.delivered++; else if (r.st === 'CANCELLED') c.cancelled++; else if (r.st === 'RETURN_PENDING') c.returnPending++;
      else if (r.st === 'RETURNED_TO_WAREHOUSE') c.returned++; else if (r.st === 'ASSIGNED') c.notUpdated++; else if (r.st === 'UNACCOUNTED') c.unaccounted++;
    }
    c.outstanding = c.notUpdated + c.cancelled + c.returnPending; // physically still with the distributor (cancel / return-pending are statuses, not deductions)
    return c;
  }
  core.computeReport = async (date) => {
    const tz = core.getTimezone();
    const { start, end } = tzu.localDayRange(tz, date);
    const rows = await scope(start, end);
    const dists = await db.query('SELECT id,name,active,deleted_at FROM distributors ORDER BY id');
    const list = dists.map((d) => ({ distributorId: d.id, name: d.name, active: !!d.active, ...countScope(rows.filter((r) => r.distId === d.id)) }))
      .filter((r) => (r.active && !dists.find((d) => d.id === r.distributorId).deleted_at) || r.scope > 0);
    const totals = countScope(rows);
    const pick = (f) => rows.filter(f).map((r) => ({ tracking: r.tracking, distributor: r.distName, at: r.stAt, note: r.note }));
    const g = await db.query(`SELECT st, COUNT(*)::int c FROM (SELECT (SELECT e.new_status FROM parcel_events e WHERE e.parcel_id=p.id AND e.timestamp<$1 AND ${LIVE()} ORDER BY e.id DESC LIMIT 1) st
      FROM parcels p WHERE p.created_at<$1) x WHERE st IS NOT NULL GROUP BY st`, [end]);
    const byStatus = Object.fromEntries(g.map((r) => [r.st, r.c]));
    const grandTotal = g.reduce((a, r) => a + r.c, 0); // parcels with at least one live operation before the day's end
    const rowOk = (c) => c.scope === c.delivered + c.returned + c.outstanding + c.unaccounted;
    // A real cross-check (the row test above is true by construction): parcels in a distributor's hands counted from the
    // ASSIGNMENTS (this report) must equal the same parcels counted from each parcel's own state at the end of the day.
    const custodyOk = totals.outstanding === (byStatus.ASSIGNED || 0) + (byStatus.CANCELLED || 0) + (byStatus.RETURN_PENDING || 0);
    return {
      date, timezone: tz, range: { start, end }, rows: list, totals,
      lists: {
        delivered: pick((r) => r.st === 'DELIVERED'), cancelled: pick((r) => r.st === 'CANCELLED'),
        returnPending: pick((r) => r.st === 'RETURN_PENDING'), returned: pick((r) => r.st === 'RETURNED_TO_WAREHOUSE'),
        outstanding: pick((r) => ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING'].includes(r.st)), unaccounted: pick((r) => r.st === 'UNACCOUNTED'),
      },
      global: { total: grandTotal, byStatus, sumOfStatuses: Object.values(byStatus).reduce((a, b) => a + b, 0) },
      reconciled: custodyOk && rowOk(totals) && list.every(rowOk) && grandTotal === Object.values(byStatus).reduce((a, b) => a + b, 0),
    };
  };
  core.getReport = async (date) => {
    const closed = await db.one('SELECT * FROM daily_closings WHERE report_date=$1', [date]);
    if (closed) return { ...JSON.parse(closed.snapshot_data), closed: true, closedAt: closed.created_at };
    return { ...(await core.computeReport(date)), closed: false };
  };
  core.closeDay = async (admin, date, ip) => {
    const report = await core.computeReport(date);
    try {
      await tx(async (c) => {
        await c.query("INSERT INTO daily_closings(report_date,created_by,created_at,snapshot_data,closing_status) VALUES ($1,$2,$3,$4,'CLOSED')", [date, admin.id, nowIso(), JSON.stringify(report)]);
        await core.audit(c, admin.id, 'DAY_CLOSED', { date, reconciled: report.reconciled }, ip);
      });
    } catch (e) {
      if (isUnique(e)) throw new AppError('ALREADY_CLOSED', 'هذا اليوم مُغلق مسبقاً', 409);
      throw e;
    }
    return { ...report, closed: true };
  };
  core.listClosings = () => db.query('SELECT c.report_date date, c.created_at "createdAt", u.display_name "createdBy" FROM daily_closings c JOIN users u ON u.id=c.created_by ORDER BY c.report_date DESC LIMIT 400');
  core.today = () => tzu.localDate(core.getTimezone(), core.now().getTime());

  const csvCell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@]/.test(s)) s = "'" + s; // spreadsheet formula injection guard
    return /[",\n\r']/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  core.reportCsv = async (date) => {
    const r = await core.getReport(date);
    const L = [];
    L.push(['Daily Closing', date, r.timezone, r.closed ? 'CLOSED' : 'OPEN'].map(csvCell).join(','));
    L.push(['الموزع', 'مسند اليوم', 'مرحّل', 'الإجمالي', 'تم التوصيل', 'تم الإلغاء', 'مرتجع بانتظار الاستلام', 'مرتجع مستلم', 'لم يُحدَّث', 'عهدة متبقية', 'غير محسوم'].map(csvCell).join(','));
    for (const x of [...r.rows, { name: 'المجموع', ...r.totals }]) L.push([x.name, x.assignedToday, x.carriedIn, x.scope, x.delivered, x.cancelled, x.returnPending, x.returned, x.notUpdated, x.outstanding, x.unaccounted].map(csvCell).join(','));
    for (const [k, label] of [['delivered', 'DELIVERED'], ['cancelled', 'CANCELLED'], ['returnPending', 'RETURN_PENDING'], ['returned', 'RETURNED_TO_WAREHOUSE'], ['outstanding', 'OUTSTANDING'], ['unaccounted', 'UNACCOUNTED']]) {
      L.push(''); L.push(label);
      L.push(['Tracking', 'Distributor', 'Time', 'Note'].join(','));
      for (const x of r.lists[k]) L.push([x.tracking, x.distributor, x.at, x.note].map(csvCell).join(','));
    }
    return '\ufeff' + L.join('\r\n');
  };

  return core;
}

module.exports = { createCore, AppError, normalizeTracking, genPassword, STATUS_AR };
