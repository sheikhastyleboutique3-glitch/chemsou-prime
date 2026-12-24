'use strict';
// PostgreSQL schema. Rules that must hold even if application code is buggy are enforced here:
//  - unique tracking numbers, status <-> custody consistency (CHECK)
//  - only legal status transitions (trigger + status_transitions table)
//  - immutable history tables (triggers block UPDATE / DELETE / TRUNCATE)
// Timestamps are stored as fixed-format UTC ISO-8601 text (always "YYYY-MM-DDTHH:MM:SS.mmmZ"), so text order = time order.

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
CREATE OR REPLACE FUNCTION cp_immutable_stmt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% cannot be truncated', TG_TABLE_NAME; END $$;
CREATE TABLE IF NOT EXISTS distributors (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_distributors_name ON distributors (lower(name));

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ADMIN','DISTRIBUTOR')),
  distributor_id INTEGER UNIQUE REFERENCES distributors(id),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL,
  CHECK ((role = 'DISTRIBUTOR' AND distributor_id IS NOT NULL) OR (role = 'ADMIN' AND distributor_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_username ON users (lower(username));

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS status_transitions (
  from_status TEXT NOT NULL, to_status TEXT NOT NULL, PRIMARY KEY (from_status, to_status)
);

CREATE TABLE IF NOT EXISTS parcels (
  id SERIAL PRIMARY KEY,
  tracking_number TEXT NOT NULL UNIQUE,
  current_status TEXT NOT NULL CHECK (current_status IN (${q(STATUS_LIST)})),
  custody TEXT NOT NULL CHECK (custody IN ('WAREHOUSE','DISTRIBUTOR','CUSTOMER','UNKNOWN')),
  current_distributor_id INTEGER REFERENCES distributors(id),
  current_assignment_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CONSTRAINT parcel_status_custody CHECK (
    (current_status IN ('IN_WAREHOUSE','RETURNED_TO_WAREHOUSE') AND custody = 'WAREHOUSE' AND current_distributor_id IS NULL)
    OR (current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING') AND custody = 'DISTRIBUTOR' AND current_distributor_id IS NOT NULL)
    OR (current_status = 'DELIVERED' AND custody = 'CUSTOMER' AND current_distributor_id IS NOT NULL)
    OR (current_status = 'UNACCOUNTED' AND custody = 'UNKNOWN')
  )
);
CREATE INDEX IF NOT EXISTS idx_parcels_status ON parcels(current_status);
CREATE INDEX IF NOT EXISTS idx_parcels_dist ON parcels(current_distributor_id, current_status);

CREATE TABLE IF NOT EXISTS assignments (
  id SERIAL PRIMARY KEY,
  parcel_id INTEGER NOT NULL REFERENCES parcels(id),
  distributor_id INTEGER NOT NULL REFERENCES distributors(id),
  assigned_by INTEGER NOT NULL REFERENCES users(id),
  assigned_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assign_dist ON assignments(distributor_id, assigned_at);
CREATE INDEX IF NOT EXISTS idx_assign_parcel ON assignments(parcel_id);
CREATE INDEX IF NOT EXISTS idx_assign_at ON assignments(assigned_at);

CREATE TABLE IF NOT EXISTS parcel_events (
  id SERIAL PRIMARY KEY,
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
  id SERIAL PRIMARY KEY,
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
  id SERIAL PRIMARY KEY,
  report_date TEXT NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  snapshot_data TEXT NOT NULL,
  closing_status TEXT NOT NULL CHECK (closing_status IN ('CLOSED'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  timestamp TEXT NOT NULL,
  user_id INTEGER,
  action TEXT NOT NULL,
  details TEXT,
  ip TEXT
);

-- Daily work session (like a POS "Z report"): one open session at a time; once closed it can never change.
CREATE TABLE IF NOT EXISTS work_sessions (
  id SERIAL PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  business_date TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  opened_by INTEGER NOT NULL REFERENCES users(id),
  opening_snapshot TEXT NOT NULL,
  closed_at TEXT,
  closed_by INTEGER REFERENCES users(id),
  z_report TEXT,
  CONSTRAINT session_close_complete CHECK ((closed_at IS NULL) = (closed_by IS NULL) AND (closed_at IS NULL) = (z_report IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_one_open_session ON work_sessions ((TRUE)) WHERE closed_at IS NULL;

CREATE OR REPLACE FUNCTION cp_session_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('cp.allow_session_delete', true) = 'on' THEN RETURN OLD; END IF; -- only empty sessions, checked by the app
    RAISE EXCEPTION 'work sessions cannot be deleted';
  END IF;
  IF OLD.closed_at IS NOT NULL THEN
    IF NEW.closed_at IS DISTINCT FROM OLD.closed_at OR NEW.closed_by IS DISTINCT FROM OLD.closed_by OR NEW.z_report IS DISTINCT FROM OLD.z_report
       OR NEW.number <> OLD.number OR NEW.opened_at <> OLD.opened_at OR NEW.opening_snapshot <> OLD.opening_snapshot THEN
      RAISE EXCEPTION 'closed session is immutable';
    END IF;
    RETURN NEW; -- only hide / unhide
  END IF;
  IF NEW.number <> OLD.number OR NEW.opened_at <> OLD.opened_at OR NEW.opened_by <> OLD.opened_by
     OR NEW.opening_snapshot <> OLD.opening_snapshot OR NEW.business_date <> OLD.business_date THEN
    RAISE EXCEPTION 'session opening data is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_session_guard BEFORE UPDATE OR DELETE ON work_sessions FOR EACH ROW EXECUTE FUNCTION cp_session_guard();
CREATE OR REPLACE TRIGGER trg_session_no_truncate BEFORE TRUNCATE ON work_sessions FOR EACH STATEMENT EXECUTE FUNCTION cp_immutable_stmt();

-- Quick login (fingerprint / screen lock): one secret token per user per phone. Only its hash is stored. The token is
-- worthless without the phone: on the phone it sits in the Android Keystore and is released only after the user passes
-- the fingerprint / screen-lock prompt. Revoked on password change, reset, deactivation or deletion.
CREATE TABLE IF NOT EXISTS device_tokens (
  id SERIAL PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  device_id TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT NOT NULL,
  UNIQUE (user_id, device_id)
);

-- Chat between the admin side and ONE distributor (a thread per distributor; distributors never see each other's threads).
-- Messages are never edited or deleted (only read_at is set). kind 'call' rows are the call log shown inside the thread.
-- Phones that can receive push notifications (Firebase token), with the user's per-event choices.
CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prefs TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_tokens(user_id);

CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY,
  distributor_id INTEGER NOT NULL REFERENCES distributors(id),
  sender_user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text','call','image','voice','file')),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  meta TEXT,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(distributor_id, id);
-- older databases: allow the attachment kinds (photo, voice message, file)
DO $cp$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_kind_check' AND pg_get_constraintdef(oid) LIKE '%voice%') THEN
    ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_kind_check;
    ALTER TABLE messages ADD CONSTRAINT messages_kind_check CHECK (kind IN ('text','call','image','voice','file'));
  END IF;
END $cp$;
-- Chat attachments (photos, voice messages, files), stored in the database (the free host has no lasting disk).
-- Never edited; the type is decided by the server from the file's own bytes, not from what the phone claims.
CREATE TABLE IF NOT EXISTS chat_files (
  id SERIAL PRIMARY KEY,
  distributor_id INTEGER NOT NULL REFERENCES distributors(id),
  uploader_id INTEGER NOT NULL REFERENCES users(id),
  mime TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BYTEA NOT NULL,
  created_at TEXT NOT NULL
);
CREATE OR REPLACE FUNCTION cp_message_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'messages cannot be deleted'; END IF;
  IF NEW.id <> OLD.id OR NEW.distributor_id <> OLD.distributor_id OR NEW.sender_user_id <> OLD.sender_user_id OR NEW.kind <> OLD.kind
     OR NEW.body <> OLD.body OR NEW.meta IS DISTINCT FROM OLD.meta OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'messages cannot be edited';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_message_guard BEFORE UPDATE OR DELETE ON messages FOR EACH ROW EXECUTE FUNCTION cp_message_guard();
CREATE OR REPLACE TRIGGER trg_message_no_truncate BEFORE TRUNCATE ON messages FOR EACH STATEMENT EXECUTE FUNCTION cp_immutable_stmt();

-- Deleted (voided) operations. The event itself is never removed: a void row hides it from state, lists and reports,
-- with who / when / why. Restoring removes the void row (both actions are also in audit_log).
CREATE TABLE IF NOT EXISTS event_voids (
  event_id INTEGER PRIMARY KEY REFERENCES parcel_events(id),
  voided_by INTEGER NOT NULL REFERENCES users(id),
  voided_at TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(reason) >= 2)
);
CREATE OR REPLACE FUNCTION cp_void_no_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'event voids cannot be edited'; END $$;
CREATE OR REPLACE TRIGGER trg_void_no_update BEFORE UPDATE ON event_voids FOR EACH ROW EXECUTE FUNCTION cp_void_no_update();

ALTER TABLE parcels ADD COLUMN IF NOT EXISTS removed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE distributors ADD COLUMN IF NOT EXISTS deleted_at TEXT;
ALTER TABLE warehouse_receipts ADD COLUMN IF NOT EXISTS event_id INTEGER;
ALTER TABLE work_sessions ADD COLUMN IF NOT EXISTS hidden_at TEXT;
ALTER TABLE work_sessions ADD COLUMN IF NOT EXISTS hidden_by INTEGER;
ALTER TABLE work_sessions ADD COLUMN IF NOT EXISTS hidden_reason TEXT;

CREATE OR REPLACE FUNCTION cp_check_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('cp.correction', true) = 'on' THEN RETURN NEW; END IF; -- state rebuilt from the event log after an admin deletion
  IF NOT EXISTS (SELECT 1 FROM status_transitions WHERE from_status = OLD.current_status AND to_status = NEW.current_status) THEN
    RAISE EXCEPTION 'illegal status transition % -> %', OLD.current_status, NEW.current_status;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_parcel_transition BEFORE UPDATE OF current_status ON parcels
  FOR EACH ROW WHEN (NEW.current_status IS DISTINCT FROM OLD.current_status) EXECUTE FUNCTION cp_check_transition();

CREATE OR REPLACE FUNCTION cp_parcel_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'parcels cannot be deleted'; END $$;
CREATE OR REPLACE TRIGGER trg_parcel_no_delete BEFORE DELETE ON parcels FOR EACH ROW EXECUTE FUNCTION cp_parcel_no_delete();
CREATE OR REPLACE TRIGGER trg_parcel_no_truncate BEFORE TRUNCATE ON parcels FOR EACH STATEMENT EXECUTE FUNCTION cp_parcel_no_delete();

CREATE OR REPLACE FUNCTION cp_tracking_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'tracking number is immutable'; END $$;
-- Tracking numbers are matched without regard to capital / small letters. The unique rule is added only when the
-- existing data has no two numbers that differ just by letter case (otherwise lookups prefer the exact spelling).
CREATE INDEX IF NOT EXISTS idx_parcels_tn_upper ON parcels (upper(tracking_number));
DO $cp$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'ux_parcels_tn_upper')
     AND NOT EXISTS (SELECT 1 FROM parcels GROUP BY upper(tracking_number) HAVING COUNT(*) > 1) THEN
    CREATE UNIQUE INDEX ux_parcels_tn_upper ON parcels (upper(tracking_number));
  END IF;
END $cp$;

CREATE OR REPLACE TRIGGER trg_parcel_tracking_immutable BEFORE UPDATE OF tracking_number ON parcels
  FOR EACH ROW WHEN (NEW.tracking_number IS DISTINCT FROM OLD.tracking_number) EXECUTE FUNCTION cp_tracking_immutable();

CREATE OR REPLACE FUNCTION cp_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is immutable', TG_TABLE_NAME; END $$;
CREATE OR REPLACE FUNCTION cp_immutable_stmt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% cannot be truncated', TG_TABLE_NAME; END $$;
${IMMUTABLE.map((t) => `CREATE OR REPLACE TRIGGER trg_${t}_immutable BEFORE UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION cp_immutable();
CREATE OR REPLACE TRIGGER trg_${t}_no_truncate BEFORE TRUNCATE ON ${t} FOR EACH STATEMENT EXECUTE FUNCTION cp_immutable();`).join('\n')}
`;

module.exports = { SCHEMA, TRANSITIONS, STATUS_LIST };
