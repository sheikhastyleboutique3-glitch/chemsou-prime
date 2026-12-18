'use strict';
// Relational schema. Business rules that must hold even if application code is buggy are enforced here:
//  - unique tracking numbers, status<->custody consistency (CHECK)
//  - only legal status transitions (trigger + status_transitions table)
//  - immutable history tables (triggers block UPDATE/DELETE)

const TRANSITIONS = {
  IN_WAREHOUSE: ['ASSIGNED', 'UNACCOUNTED'],
  ASSIGNED: ['DELIVERED', 'CANCELLED', 'RETURN_PENDING', 'RETURNED_TO_WAREHOUSE', 'IN_WAREHOUSE', 'UNACCOUNTED'],
  CANCELLED: ['RETURN_PENDING', 'RETURNED_TO_WAREHOUSE', 'UNACCOUNTED'],
  RETURN_PENDING: ['RETURNED_TO_WAREHOUSE', 'UNACCOUNTED'],
  RETURNED_TO_WAREHOUSE: ['ASSIGNED', 'UNACCOUNTED'],
  UNACCOUNTED: ['ASSIGNED', 'IN_WAREHOUSE', 'RETURNED_TO_WAREHOUSE'],
  DELIVERED: [],
};

const STATUS_LIST = Object.keys(TRANSITIONS);
const q = (arr) => arr.map((s) => `'${s}'`).join(',');

const IMMUTABLE = ['parcel_events', 'assignments', 'warehouse_receipts', 'daily_closings', 'audit_log'];

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS distributors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ADMIN','DISTRIBUTOR')),
  distributor_id INTEGER UNIQUE REFERENCES distributors(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  CHECK ((role = 'DISTRIBUTOR' AND distributor_id IS NOT NULL) OR (role = 'ADMIN' AND distributor_id IS NULL))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS status_transitions (
  from_status TEXT NOT NULL, to_status TEXT NOT NULL, PRIMARY KEY (from_status, to_status)
);

CREATE TABLE IF NOT EXISTS parcels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tracking_number TEXT NOT NULL UNIQUE,
  current_status TEXT NOT NULL CHECK (current_status IN (${q(STATUS_LIST)})),
  custody TEXT NOT NULL CHECK (custody IN ('WAREHOUSE','DISTRIBUTOR','CUSTOMER','UNKNOWN')),
  current_distributor_id INTEGER REFERENCES distributors(id),
  current_assignment_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (current_status IN ('IN_WAREHOUSE','RETURNED_TO_WAREHOUSE') AND custody = 'WAREHOUSE' AND current_distributor_id IS NULL)
    OR (current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING') AND custody = 'DISTRIBUTOR' AND current_distributor_id IS NOT NULL)
    OR (current_status = 'DELIVERED' AND custody = 'CUSTOMER' AND current_distributor_id IS NOT NULL)
    OR (current_status = 'UNACCOUNTED' AND custody = 'UNKNOWN')
  )
);
CREATE INDEX IF NOT EXISTS idx_parcels_status ON parcels(current_status);
CREATE INDEX IF NOT EXISTS idx_parcels_dist ON parcels(current_distributor_id, current_status);

CREATE TABLE IF NOT EXISTS assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parcel_id INTEGER NOT NULL REFERENCES parcels(id),
  distributor_id INTEGER NOT NULL REFERENCES distributors(id),
  assigned_by INTEGER NOT NULL REFERENCES users(id),
  assigned_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assign_dist ON assignments(distributor_id, assigned_at);
CREATE INDEX IF NOT EXISTS idx_assign_parcel ON assignments(parcel_id);

CREATE TABLE IF NOT EXISTS parcel_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parcel_id INTEGER NOT NULL REFERENCES parcels(id),
  assignment_id INTEGER REFERENCES assignments(id),
  event_type TEXT NOT NULL,
  previous_status TEXT,
  new_status TEXT NOT NULL CHECK (new_status IN (${q(STATUS_LIST)})),
  performed_by INTEGER NOT NULL REFERENCES users(id),
  distributor_id INTEGER REFERENCES distributors(id),
  note TEXT,
  op_key TEXT UNIQUE,
  client_time TEXT,
  timestamp TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_parcel ON parcel_events(parcel_id, id);
CREATE INDEX IF NOT EXISTS idx_events_assign ON parcel_events(assignment_id, id);
CREATE INDEX IF NOT EXISTS idx_events_dist ON parcel_events(distributor_id, id);
CREATE INDEX IF NOT EXISTS idx_events_ts ON parcel_events(timestamp);

CREATE TABLE IF NOT EXISTS warehouse_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL,
  parcel_id INTEGER NOT NULL REFERENCES parcels(id),
  assignment_id INTEGER REFERENCES assignments(id),
  received_by INTEGER NOT NULL REFERENCES users(id),
  previous_distributor_id INTEGER REFERENCES distributors(id),
  previous_status TEXT NOT NULL,
  received_at TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_receipts_parcel ON warehouse_receipts(parcel_id);

CREATE TABLE IF NOT EXISTS daily_closings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_date TEXT NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  snapshot_data TEXT NOT NULL,
  closing_status TEXT NOT NULL CHECK (closing_status IN ('CLOSED'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  user_id INTEGER,
  action TEXT NOT NULL,
  details TEXT,
  ip TEXT
);

CREATE TRIGGER IF NOT EXISTS trg_parcel_transition
BEFORE UPDATE OF current_status ON parcels
WHEN NEW.current_status <> OLD.current_status
 AND NOT EXISTS (SELECT 1 FROM status_transitions WHERE from_status = OLD.current_status AND to_status = NEW.current_status)
BEGIN SELECT RAISE(ABORT, 'illegal status transition'); END;

CREATE TRIGGER IF NOT EXISTS trg_parcel_no_delete BEFORE DELETE ON parcels
BEGIN SELECT RAISE(ABORT, 'parcels cannot be deleted'); END;

CREATE TRIGGER IF NOT EXISTS trg_parcel_tracking_immutable BEFORE UPDATE OF tracking_number ON parcels
BEGIN SELECT RAISE(ABORT, 'tracking number is immutable'); END;
${IMMUTABLE.map((t) => `
CREATE TRIGGER IF NOT EXISTS trg_${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is immutable'); END;`).join('\n')}
`;

module.exports = { SCHEMA, TRANSITIONS, STATUS_LIST };
