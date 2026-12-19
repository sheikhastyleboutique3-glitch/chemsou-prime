'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const EventEmitter = require('node:events');
const { SCHEMA, TRANSITIONS } = require('./schema');
const { createDb } = require('./db');
const tzu = require('./tz');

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
    const token = crypto.randomBytes(32).toString('base64url');
    await db.query('INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES ($1,$2,$3,$4)',
      [sha256(token), user.id, nowIso(), new Date(core.now().getTime() + SESSION_MS).toISOString()]);
    auditSafe(user.id, 'LOGIN', {}, ip);
    return { token, user: publicUser(user) };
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
    auditSafe(user.id, 'PASSWORD_CHANGED', {}, ip);
  };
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
  core.updateDistributor = async (admin, id, { name, active }, ip) => {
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
        if (active !== undefined) {
          const a = !!active;
          await c.query('UPDATE distributors SET active=$1 WHERE id=$2', [a, id]);
          await c.query('UPDATE users SET active=$1 WHERE distributor_id=$2', [a, id]);
          if (!a) await c.query('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE distributor_id=$1)', [id]);
        }
        await core.audit(c, admin.id, 'DISTRIBUTOR_UPDATED', { id, name, active }, ip);
        emit({ type: 'distributors' });
      });
    } catch (e) {
      if (isUnique(e)) throw new AppError('DUPLICATE', 'الاسم موجود مسبقاً', 409);
      throw e;
    }
    return core.getDistributor(id);
  };
  core.resetDistributorPassword = async (admin, id, ip) => {
    const pw = genPassword();
    const hash = await hashPassword(pw);
    await tx(async (c) => {
      const u = await c.one('SELECT id FROM users WHERE distributor_id=$1', [id]);
      if (!u) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
      await c.query('UPDATE users SET password_hash=$1, must_change_password=TRUE WHERE id=$2', [hash, u.id]);
      await c.query('DELETE FROM sessions WHERE user_id=$1', [u.id]);
      await core.audit(c, admin.id, 'PASSWORD_RESET', { distributorId: id }, ip);
    });
    return { newPassword: pw };
  };
  core.getDistributor = (id) => db.one('SELECT d.id, d.name, d.active, d.created_at, u.username FROM distributors d LEFT JOIN users u ON u.distributor_id=d.id WHERE d.id=$1', [id]);
  core.listDistributors = () => db.query(`SELECT d.id, d.name, d.active, d.created_at, u.username,
      COUNT(p.id) FILTER (WHERE p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING'))::int custody,
      COUNT(p.id) FILTER (WHERE p.current_status='UNACCOUNTED')::int unaccounted
      FROM distributors d LEFT JOIN users u ON u.distributor_id=d.id LEFT JOIN parcels p ON p.current_distributor_id=d.id
      GROUP BY d.id, u.username ORDER BY d.id`);

  // ---------- low-level parcel helpers (always called with a transaction runner) ----------
  const getParcel = (c, tn, lock = false) => (tn ? c.one(`SELECT * FROM parcels WHERE tracking_number=$1${lock ? ' FOR UPDATE' : ''}`, [tn]) : null);
  async function addEvent(c, { parcel, type, prev, next, by, distId, assignmentId, note, opKey, clientTime }) {
    await c.query(`INSERT INTO parcel_events(parcel_id,assignment_id,event_type,previous_status,new_status,performed_by,distributor_id,note,op_key,client_time,timestamp)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [parcel, assignmentId ?? null, type, prev ?? null, next, by, distId ?? null, note ?? null, opKey ?? null, clientTime ?? null, nowIso()]);
  }
  async function setParcel(c, p, status, { distId, assignmentId } = {}) {
    await c.query('UPDATE parcels SET current_status=$1, custody=$2, current_distributor_id=$3, current_assignment_id=$4, updated_at=$5 WHERE id=$6',
      [status, CUSTODY[status], distId ?? null, assignmentId ?? null, nowIso(), p.id]);
  }
  const cleanNote = (n) => { n = n == null ? null : String(n).trim().slice(0, 300); return n || null; };
  // Returns the new (locked) row, or null if another transaction registered it first.
  async function registerOne(c, adminId, tn) {
    const t = nowIso();
    const row = await c.one("INSERT INTO parcels(tracking_number,current_status,custody,created_at,updated_at) VALUES ($1,'IN_WAREHOUSE','WAREHOUSE',$2,$2) ON CONFLICT (tracking_number) DO NOTHING RETURNING *", [tn, t]);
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
    const byStatus = Object.fromEntries((await c.query('SELECT current_status s, COUNT(*)::int n FROM parcels GROUP BY 1')).map((r) => [r.s, r.n]));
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
  core.currentSession = async () => sessionRow(await db.one(`${SESSION_SELECT} WHERE s.closed_at IS NULL`));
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
  async function buildZ(c, ses, closedAt, closedByName) {
    const start = ses.opened_at, end = closedAt;
    const opening = JSON.parse(ses.opening_snapshot);
    const closing = await inventorySnapshot(c);
    const ev = await c.query(`SELECT e.event_type t, e.previous_status f, e.new_status n, e.distributor_id d, COUNT(*)::int k FROM parcel_events e
      WHERE e.timestamp >= $1 AND e.timestamp <= $2 GROUP BY 1,2,3,4`, [start, end]);
    const movements = {}; for (const r of ev) movements[r.t] = (movements[r.t] || 0) + r.k;
    // Reconciliation per status: opening + in - out must equal closing.
    const flow = Object.fromEntries(BUCKETS.map((b) => [b, { opening: opening.byStatus[b] || 0, in: 0, out: 0, closing: closing.byStatus[b] || 0 }]));
    for (const r of ev) { if (r.f && flow[r.f]) flow[r.f].out += r.k; if (flow[r.n]) flow[r.n].in += r.k; }
    for (const b of BUCKETS) flow[b].ok = flow[b].opening + flow[b].in - flow[b].out === flow[b].closing;
    const per = closing.perDistributor.map((d) => {
      const mine = ev.filter((r) => r.d === d.id); const sum = (t) => mine.filter((r) => r.t === t).reduce((a, r) => a + r.k, 0);
      const op = opening.perDistributor?.find((x) => x.id === d.id);
      return { id: d.id, name: d.name, openingCustody: op?.custody || 0, assigned: sum('ASSIGNED'), unassigned: sum('UNASSIGNED'), delivered: sum('DELIVERED'), cancelled: sum('CANCELLED'),
        returnsDeclared: sum('RETURN_DECLARED'), received: sum('RECEIVED_AT_WAREHOUSE'), closingCustody: d.custody, closingReturnPending: d.returnPending, closingCancelled: d.cancelled, closingNotUpdated: d.assigned, unaccounted: d.unaccounted };
    }).filter((d) => d.openingCustody || d.assigned || d.delivered || d.cancelled || d.returnsDeclared || d.received || d.closingCustody || d.unaccounted);
    const outstanding = await c.query(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor FROM parcels p JOIN distributors d ON d.id=p.current_distributor_id
      WHERE p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING','UNACCOUNTED') ORDER BY d.id, p.current_status, p.tracking_number LIMIT 5000`);
    return {
      number: ses.number, businessDate: ses.business_date, timezone: core.getTimezone(), openedAt: start, openedBy: ses.opened_by_name, closedAt: end, closedBy: closedByName,
      movements: { registered: movements.REGISTERED || 0, assigned: movements.ASSIGNED || 0, unassigned: movements.UNASSIGNED || 0, delivered: movements.DELIVERED || 0, cancelled: movements.CANCELLED || 0,
        returnsDeclared: movements.RETURN_DECLARED || 0, received: movements.RECEIVED_AT_WAREHOUSE || 0, markedUnaccounted: movements.MARKED_UNACCOUNTED || 0, resolved: movements.UNACCOUNTED_RESOLVED || 0 },
      opening: { total: opening.total, warehouse: (opening.byStatus.IN_WAREHOUSE || 0) + (opening.byStatus.RETURNED_TO_WAREHOUSE || 0), withDistributors: (opening.byStatus.ASSIGNED || 0) + (opening.byStatus.CANCELLED || 0) + (opening.byStatus.RETURN_PENDING || 0), delivered: opening.byStatus.DELIVERED || 0, unaccounted: opening.byStatus.UNACCOUNTED || 0 },
      closing: { total: closing.total, warehouse: (closing.byStatus.IN_WAREHOUSE || 0) + (closing.byStatus.RETURNED_TO_WAREHOUSE || 0), withDistributors: (closing.byStatus.ASSIGNED || 0) + (closing.byStatus.CANCELLED || 0) + (closing.byStatus.RETURN_PENDING || 0), delivered: closing.byStatus.DELIVERED || 0, unaccounted: closing.byStatus.UNACCOUNTED || 0 },
      flow, perDistributor: per, outstanding,
      reconciled: BUCKETS.every((b) => flow[b].ok) && closing.total === opening.total + (movements.REGISTERED || 0),
    };
  }
  core.closeSession = async (admin, ip) => {
    const id = await tx(async (c, emit) => {
      await c.query('LOCK TABLE parcels IN SHARE MODE');
      const ses = await c.one(`${SESSION_SELECT} WHERE s.closed_at IS NULL FOR UPDATE OF s`);
      if (!ses) throw NO_SESSION();
      const at = nowIso();
      const z = await buildZ(c, ses, at, admin.displayName);
      await c.query('UPDATE work_sessions SET closed_at=$1, closed_by=$2, z_report=$3 WHERE id=$4', [at, admin.id, JSON.stringify(z), ses.id]);
      await core.audit(c, admin.id, 'SESSION_CLOSED', { number: ses.number, reconciled: z.reconciled }, ip);
      emit({ type: 'session' });
      return ses.id;
    });
    return core.getSession(id);
  };
  core.getSession = async (id) => {
    const r = await db.one(`${SESSION_SELECT} WHERE s.id=$1`, [id]);
    if (!r) throw new AppError('NOT_FOUND', 'الجلسة غير موجودة', 404);
    // An open session shows a live (provisional) Z report computed up to now.
    const z = r.z_report ? JSON.parse(r.z_report) : await db.tx((c) => buildZ(c, r, nowIso(), null));
    return { ...sessionRow(r), z, provisional: !r.z_report };
  };
  core.listSessions = async () => (await db.query(`${SESSION_SELECT} ORDER BY s.number DESC LIMIT 400`)).map((r) => ({ ...sessionRow(r), reconciled: r.z_report ? JSON.parse(r.z_report).reconciled : null }));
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
      if (!tn) { out.invalid++; out.results.push({ tracking: String(raw), result: 'INVALID' }); continue; }
      if (seen.has(tn)) { out.duplicates++; out.results.push({ tracking: tn, result: 'DUPLICATE' }); continue; }
      seen.add(tn);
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
    const dist = await c.one('SELECT * FROM distributors WHERE id=$1', [distributorId]);
    if (!dist) throw new AppError('NOT_FOUND', 'الموزع غير موجود', 404);
    if (!dist.active) throw new AppError('INACTIVE', 'حساب الموزع غير مفعّل');
    const out = { distributorId: dist.id, distributorName: dist.name, scanned: 0, assigned: 0, duplicates: 0, errors: 0, results: [] };
    const seen = new Set();
    const push = (tracking, result, extra = {}) => out.results.push({ tracking, result, ...extra });
    for (const raw of list) {
      out.scanned++;
      const tn = normalizeTracking(raw);
      if (!tn) { out.errors++; push(String(raw), 'INVALID', { message: 'رقم تتبع غير صالح' }); continue; }
      if (seen.has(tn)) { out.duplicates++; push(tn, 'DUPLICATE', { message: 'مكرر في نفس الجلسة' }); continue; }
      seen.add(tn);
      let p = await getParcel(c, tn, !dryRun);
      let registered = false;
      if (!p) {
        if (!autoRegister) { out.errors++; push(tn, 'NOT_IN_WAREHOUSE', { message: 'غير مُدخل في المستودع. أدخله أولاً من «إدخال للمستودع»' }); continue; }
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
    emit({ type: 'assigned', distributorId: p.current_distributor_id });
    return { tracking: p.tracking_number, status: 'IN_WAREHOUSE' };
  });

  // ---------- distributor view & actions ----------
  function assertDistributor(user) {
    if (!user || user.role !== 'DISTRIBUTOR' || !user.distributorId) throw new AppError('FORBIDDEN', 'غير مصرّح', 403);
  }
  const allowedActions = (st) => (st === 'ASSIGNED' ? ['DELIVERED', 'CANCELLED', 'RETURNED'] : st === 'CANCELLED' ? ['RETURNED'] : []);
  async function parcelViewForDistributor(c, p, user) {
    const events = (await c.query(`SELECT e.event_type, e.previous_status, e.new_status, e.note, e.timestamp, u.display_name actor, u.role actor_role
      FROM parcel_events e JOIN users u ON u.id=e.performed_by WHERE e.parcel_id=$1 AND e.distributor_id=$2 ORDER BY e.id`, [p.id, user.distributorId]))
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
      WHERE e.distributor_id=$1 ORDER BY e.id DESC LIMIT $2`, [user.distributorId, Math.min(+limit || 200, 500)]);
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
    if (p.current_status === 'ASSIGNED') warnings.push('لم يعلن الموزع عن إرجاع هذا الطرد (ما زال بحالة مسند)');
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
    const seen = new Set();
    for (const it of items) {
      const tn = normalizeTracking(it?.tracking);
      if (!tn) { out.rejected++; out.results.push({ tracking: String(it?.tracking), result: 'INVALID' }); continue; }
      if (seen.has(tn)) { out.rejected++; out.results.push({ tracking: tn, result: 'DUPLICATE_IN_SESSION' }); continue; }
      seen.add(tn);
      const ev = await receiveEvaluate(c, tn, it.expectedDistributorId, true);
      if (!ev.ok) { out.rejected++; out.results.push({ tracking: tn, result: ev.code, message: ev.message }); continue; }
      if (ev.requiresConfirm && !it.confirmed) { out.rejected++; out.results.push({ tracking: tn, result: 'NEEDS_REVIEW', message: ev.warnings.join(' | ') }); continue; }
      const p = ev.parcel; const note = cleanNote(it.note);
      const rc = await c.one('INSERT INTO warehouse_receipts(batch_id,parcel_id,assignment_id,received_by,previous_distributor_id,previous_status,received_at,note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [batchId, p.id, p.current_assignment_id, admin.id, p.current_distributor_id, p.current_status, nowIso(), note]);
      await addEvent(c, { parcel: p.id, assignmentId: p.current_assignment_id, type: 'RECEIVED_AT_WAREHOUSE', prev: p.current_status, next: 'RETURNED_TO_WAREHOUSE', by: admin.id, distId: p.current_distributor_id, note });
      await setParcel(c, p, 'RETURNED_TO_WAREHOUSE');
      out.received++;
      const k = ev.distributorName ?? '—';
      out.byDistributor[k] = (out.byDistributor[k] || 0) + 1;
      out.results.push({ tracking: tn, result: 'RECEIVED', receiptId: rc.id });
    }
    await core.audit(c, admin.id, 'RECEIVE_BATCH', { batchId, received: out.received, rejected: out.rejected, byDistributor: out.byDistributor }, ip);
    if (out.received) emit({ type: 'received', count: out.received });
    return out;
  });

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

  // ---------- admin queries ----------
  core.dashboard = async () => {
    const by = Object.fromEntries((await db.query('SELECT current_status s, COUNT(*)::int c FROM parcels GROUP BY current_status')).map((r) => [r.s, r.c]));
    const g = (s) => by[s] || 0;
    const total = Object.values(by).reduce((a, b) => a + b, 0);
    return {
      total, inWarehouse: g('IN_WAREHOUSE'), assigned: g('ASSIGNED'), delivered: g('DELIVERED'), cancelled: g('CANCELLED'),
      returnPending: g('RETURN_PENDING'), returned: g('RETURNED_TO_WAREHOUSE'), unaccounted: g('UNACCOUNTED'),
      physicalWarehouse: g('IN_WAREHOUSE') + g('RETURNED_TO_WAREHOUSE'),
      withDistributors: g('ASSIGNED') + g('CANCELLED') + g('RETURN_PENDING'),
      perDistributor: await core.listDistributors(),
    };
  };
  core.parcelDetail = async (raw) => {
    const tn = normalizeTracking(raw); const p = await getParcel(db, tn);
    if (!p) throw new AppError('UNKNOWN_TRACKING', 'رقم تتبع غير معروف', 404);
    const events = await db.query(`SELECT e.id, e.event_type type, e.previous_status "from", e.new_status "to", e.note, e.timestamp "at", e.client_time "clientTime", u.display_name "by", u.role "byRole", d.name distributor
      FROM parcel_events e JOIN users u ON u.id=e.performed_by LEFT JOIN distributors d ON d.id=e.distributor_id WHERE e.parcel_id=$1 ORDER BY e.id`, [p.id]);
    const last = (t) => [...events].reverse().find((e) => e.type === t)?.at ?? null;
    return {
      tracking: p.tracking_number, status: p.current_status, statusAr: STATUS_AR[p.current_status], custody: p.custody,
      responsible: await distName(db, p.current_distributor_id), lastDistributor: [...events].reverse().find((e) => e.distributor)?.distributor ?? null, registeredAt: p.created_at,
      assignedAt: last('ASSIGNED'), deliveredAt: last('DELIVERED'), cancelledAt: last('CANCELLED'),
      returnDeclaredAt: last('RETURN_DECLARED'), receivedAt: last('RECEIVED_AT_WAREHOUSE'), events,
      receipts: await db.query(`SELECT r.id, r.batch_id "batchId", r.received_at "receivedAt", r.previous_status "previousStatus", r.note, u.display_name "receivedBy", d.name "previousDistributor"
        FROM warehouse_receipts r JOIN users u ON u.id=r.received_by LEFT JOIN distributors d ON d.id=r.previous_distributor_id WHERE r.parcel_id=$1 ORDER BY r.id`, [p.id]),
    };
  };
  core.searchParcels = async (q) => {
    const s = String(q ?? '').trim(); if (!s) return [];
    return (await db.query(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor FROM parcels p LEFT JOIN distributors d ON d.id=p.current_distributor_id
      WHERE p.tracking_number ILIKE $1 ORDER BY p.tracking_number LIMIT 30`, [likeArg(s)])).map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  };
  core.parcelsByDistributor = async (distributorId, status) => {
    const where = ['p.current_distributor_id = $1']; const args = [distributorId];
    if (status === 'OUTSTANDING') where.push(`p.current_status IN ${OPEN}`);
    else if (status) { args.push(status); where.push('p.current_status=$2'); }
    return (await db.query(`SELECT p.tracking_number tracking, p.current_status status, p.updated_at "updatedAt" FROM parcels p WHERE ${where.join(' AND ')} ORDER BY p.updated_at DESC LIMIT 1000`, args))
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  };
  // Filtered search (admin): status, distributor (0 = warehouse / none), date range on a chosen date, text.
  core.queryParcels = async ({ status, distributorId, from, to, dateField = 'updated', q, limit = 200, offset = 0 } = {}) => {
    const where = ['TRUE']; const args = [];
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
    (await db.query(`SELECT p.tracking_number tracking, p.current_status status, d.name distributor, p.updated_at "updatedAt" FROM parcels p LEFT JOIN distributors d ON d.id=p.current_distributor_id WHERE p.current_status=$1 ORDER BY p.updated_at DESC LIMIT $2`, [status, Math.min(+limit || 500, 2000)]))
      .map((r) => ({ ...r, statusAr: STATUS_AR[r.status] }));
  core.eventLog = ({ distributorId, type, date, q, limit = 100, offset = 0 } = {}) => {
    const where = ['TRUE']; const args = [];
    const p = (v) => { args.push(v); return `$${args.length}`; };
    if (distributorId) where.push(`e.distributor_id=${p(+distributorId)}`);
    if (type) where.push(`e.event_type=${p(String(type))}`);
    if (date) { const r = tzu.localDayRange(core.getTimezone(), date); where.push(`e.timestamp>=${p(r.start)} AND e.timestamp<${p(r.end)}`); }
    if (q) where.push(`p.tracking_number ILIKE ${p(likeArg(q))}`);
    const lim = p(Math.min(+limit || 100, 500)); const off = p(Math.max(+offset || 0, 0));
    return db.query(`SELECT e.id, p.tracking_number tracking, e.event_type type, e.previous_status "from", e.new_status "to", e.note, e.timestamp "at", u.display_name "by", d.name distributor
      FROM parcel_events e JOIN parcels p ON p.id=e.parcel_id JOIN users u ON u.id=e.performed_by LEFT JOIN distributors d ON d.id=e.distributor_id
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
      LEFT JOIN LATERAL (SELECT e.new_status, e.timestamp, e.note FROM parcel_events e WHERE e.assignment_id=a.id AND e.timestamp<$1 ORDER BY e.id DESC LIMIT 1) le ON TRUE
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
    const dists = await db.query('SELECT id,name,active FROM distributors ORDER BY id');
    const list = dists.map((d) => ({ distributorId: d.id, name: d.name, active: !!d.active, ...countScope(rows.filter((r) => r.distId === d.id)) }))
      .filter((r) => r.active || r.scope > 0);
    const totals = countScope(rows);
    const pick = (f) => rows.filter(f).map((r) => ({ tracking: r.tracking, distributor: r.distName, at: r.stAt, note: r.note }));
    const g = await db.query(`SELECT st, COUNT(*)::int c FROM (SELECT (SELECT e.new_status FROM parcel_events e WHERE e.parcel_id=p.id AND e.timestamp<$1 ORDER BY e.id DESC LIMIT 1) st
      FROM parcels p WHERE p.created_at<$1) x WHERE st IS NOT NULL GROUP BY st`, [end]);
    const byStatus = Object.fromEntries(g.map((r) => [r.st, r.c]));
    const grandTotal = (await db.one('SELECT COUNT(*)::int c FROM parcels WHERE created_at<$1', [end])).c;
    const rowOk = (c) => c.scope === c.delivered + c.returned + c.outstanding + c.unaccounted;
    return {
      date, timezone: tz, range: { start, end }, rows: list, totals,
      lists: {
        delivered: pick((r) => r.st === 'DELIVERED'), cancelled: pick((r) => r.st === 'CANCELLED'),
        returnPending: pick((r) => r.st === 'RETURN_PENDING'), returned: pick((r) => r.st === 'RETURNED_TO_WAREHOUSE'),
        outstanding: pick((r) => ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING'].includes(r.st)), unaccounted: pick((r) => r.st === 'UNACCOUNTED'),
      },
      global: { total: grandTotal, byStatus, sumOfStatuses: Object.values(byStatus).reduce((a, b) => a + b, 0) },
      reconciled: rowOk(totals) && list.every(rowOk) && grandTotal === Object.values(byStatus).reduce((a, b) => a + b, 0),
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
