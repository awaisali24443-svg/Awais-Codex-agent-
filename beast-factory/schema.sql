-- Beast Factory Postgres schema (Phase 0 design sketch, not a migration).
-- The local JSON store mirrors these collections 1:1; swap Store for pg
-- queries when DATABASE_URL exists. The table actually wired today is
-- beast_store at the bottom (whole state document in one jsonb row); the
-- per-collection tables above it are the future design if state outgrows
-- one document.
--
-- SAFE TO RE-RUN: every statement is idempotent (IF NOT EXISTS / DO blocks
-- that check pg_constraint first), so running this file twice, or against
-- a database created by the older non-idempotent version, is a no-op
-- instead of an error.
--
-- EXISTING DATABASES: CREATE TABLE IF NOT EXISTS does not retrofit new
-- constraints onto tables that already exist, so the DO blocks at the
-- bottom add any missing foreign keys / CHECKs. They add them NOT VALID
-- (enforced for new writes immediately, existing rows unchecked) and then
-- try to VALIDATE; if legacy rows would violate a constraint (e.g. a
-- mission whose project_id points nowhere), validation is skipped with a
-- NOTICE naming the constraint instead of aborting the whole script.
-- Clean up the offending rows, then re-run this file (or run
-- ALTER TABLE <t> VALIDATE CONSTRAINT <name>) to finish validating.
-- Foreign keys use the default ON DELETE NO ACTION on purpose: deleting a
-- client/project/mission must not silently cascade away audit rows.

CREATE TABLE IF NOT EXISTS clients (
  id uuid PRIMARY KEY, name text NOT NULL, business text, contact text,
  created_at timestamptz DEFAULT now());

CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY,
  client_id uuid CONSTRAINT fk_projects_client REFERENCES clients(id),
  name text NOT NULL, stage text NOT NULL DEFAULT 'intake',
  intake jsonb, spec jsonb,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());

CREATE TABLE IF NOT EXISTS missions (
  id uuid PRIMARY KEY,
  client_id uuid CONSTRAINT fk_missions_client REFERENCES clients(id),
  project_id uuid CONSTRAINT fk_missions_project REFERENCES projects(id),
  factory text NOT NULL, title text NOT NULL, objective text NOT NULL,
  status text NOT NULL DEFAULT 'queued', lane text NOT NULL,
  estimate int NOT NULL DEFAULT 1
    CONSTRAINT chk_missions_estimate CHECK (estimate >= 0),
  idempotency_key text UNIQUE NOT NULL, lease_owner text,
  lease_expires_at timestamptz,
  attempts int NOT NULL DEFAULT 0
    CONSTRAINT chk_missions_attempts CHECK (attempts >= 0),
  checkpoint jsonb, evidence jsonb, result jsonb, blocked_reason text,
  request_count int NOT NULL DEFAULT 0
    CONSTRAINT chk_missions_request_count CHECK (request_count >= 0),
  requests jsonb NOT NULL DEFAULT '[]',
  injected_skills jsonb NOT NULL DEFAULT '[]', skills_applied jsonb,
  -- Model switching + voice (2026-12-24).
  model_id text, resolved_model_id text, model_source text, voice_notes jsonb,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());

-- Append-only: enforced by the REVOKE below, not just this comment. Note
-- the table owner can still UPDATE/DELETE; for real enforcement connect
-- the app as a non-owner role and grant it only SELECT/INSERT here.
CREATE TABLE IF NOT EXISTS run_log (
  id uuid PRIMARY KEY, at timestamptz DEFAULT now(), type text NOT NULL,
  mission_id uuid CONSTRAINT fk_run_log_mission REFERENCES missions(id),
  detail jsonb);

CREATE TABLE IF NOT EXISTS quota_ledger (
  id uuid PRIMARY KEY,
  mission_id uuid CONSTRAINT fk_quota_ledger_mission REFERENCES missions(id),
  lane text NOT NULL,
  units int NOT NULL CONSTRAINT chk_quota_units CHECK (units >= 0),
  day date NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved','spent','released')),
  request_number int NOT NULL DEFAULT 1
    CONSTRAINT chk_quota_request_number CHECK (request_number >= 1),
  reason text NOT NULL DEFAULT 'mission',
  idempotency_key text UNIQUE NOT NULL,
  -- Model switching (2026-12-24).
  model_id text, model text,
  created_at timestamptz DEFAULT now());

CREATE TABLE IF NOT EXISTS approvals (
  id uuid PRIMARY KEY,
  project_id uuid CONSTRAINT fk_approvals_project REFERENCES projects(id),
  gate text NOT NULL, decision text NOT NULL, by_whom text,
  at timestamptz DEFAULT now());

CREATE TABLE IF NOT EXISTS checkpoints (
  id uuid PRIMARY KEY,
  mission_id uuid CONSTRAINT fk_checkpoints_mission REFERENCES missions(id),
  stage text NOT NULL, data jsonb, at timestamptz DEFAULT now());

CREATE TABLE IF NOT EXISTS change_requests (
  id uuid PRIMARY KEY,
  project_id uuid CONSTRAINT fk_change_requests_project REFERENCES projects(id),
  kind text, detail text, status text DEFAULT 'open',
  created_at timestamptz DEFAULT now());

CREATE TABLE IF NOT EXISTS skill_states (
  id uuid PRIMARY KEY, skill_name text NOT NULL, factory text NOT NULL,
  state text, updated_at timestamptz DEFAULT now(),
  CONSTRAINT uq_skill_states_name_factory UNIQUE (skill_name, factory));

CREATE INDEX IF NOT EXISTS idx_missions_status_factory ON missions (status, factory);
CREATE INDEX IF NOT EXISTS idx_quota_ledger_lane_day ON quota_ledger (lane, day);

-- Columns added after the first version of this file. ADD COLUMN IF NOT
-- EXISTS retrofits existing databases and is a no-op on fresh ones.
-- (Settings such as global_model_id / factory_models / voice /
-- factory_voice live in the beast_store document today, so there is no
-- settings table to add them to.)
ALTER TABLE missions
  ADD COLUMN IF NOT EXISTS model_id text,
  ADD COLUMN IF NOT EXISTS resolved_model_id text,
  ADD COLUMN IF NOT EXISTS model_source text,
  ADD COLUMN IF NOT EXISTS voice_notes jsonb;
ALTER TABLE quota_ledger
  ADD COLUMN IF NOT EXISTS model_id text,
  ADD COLUMN IF NOT EXISTS model text;

-- updated_at maintenance for the design tables (beast_store sets its own
-- updated_at explicitly in modules/storage/persist.js, so it is excluded).
CREATE OR REPLACE FUNCTION beast_touch_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_projects_updated_at ON projects;
CREATE TRIGGER trg_projects_updated_at BEFORE UPDATE ON projects
  FOR EACH ROW EXECUTE FUNCTION beast_touch_updated_at();
DROP TRIGGER IF EXISTS trg_missions_updated_at ON missions;
CREATE TRIGGER trg_missions_updated_at BEFORE UPDATE ON missions
  FOR EACH ROW EXECUTE FUNCTION beast_touch_updated_at();
DROP TRIGGER IF EXISTS trg_skill_states_updated_at ON skill_states;
CREATE TRIGGER trg_skill_states_updated_at BEFORE UPDATE ON skill_states
  FOR EACH ROW EXECUTE FUNCTION beast_touch_updated_at();

-- Retrofit foreign keys onto pre-existing tables (no-op when the inline
-- constraint from CREATE TABLE already exists). See header for NOT VALID /
-- VALIDATE behaviour on legacy rows.
DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN
    SELECT * FROM (VALUES
      ('projects',        'fk_projects_client',        'client_id',  'clients'),
      ('missions',        'fk_missions_client',        'client_id',  'clients'),
      ('missions',        'fk_missions_project',       'project_id', 'projects'),
      ('run_log',         'fk_run_log_mission',        'mission_id', 'missions'),
      ('quota_ledger',    'fk_quota_ledger_mission',   'mission_id', 'missions'),
      ('approvals',       'fk_approvals_project',      'project_id', 'projects'),
      ('checkpoints',     'fk_checkpoints_mission',    'mission_id', 'missions'),
      ('change_requests', 'fk_change_requests_project','project_id', 'projects')
    ) AS v(tbl, con, col, ref)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = fk.con) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I(id) NOT VALID',
        fk.tbl, fk.con, fk.col, fk.ref);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint
               WHERE conname = fk.con AND NOT convalidated) THEN
      BEGIN
        EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', fk.tbl, fk.con);
      EXCEPTION WHEN others THEN
        RAISE NOTICE 'constraint % on % left NOT VALID (legacy rows violate it); clean them up and re-run schema.sql', fk.con, fk.tbl;
      END;
    END IF;
  END LOOP;
END $$;

-- Retrofit CHECKs the same way. No CHECK on status/lane text values: the
-- allowed sets are not fixed anywhere in code yet, and inventing an enum
-- here would reject legitimate future values. Add one when they settle.
DO $$
DECLARE
  chk record;
BEGIN
  FOR chk IN
    SELECT * FROM (VALUES
      ('missions',     'chk_missions_estimate',      'estimate >= 0'),
      ('missions',     'chk_missions_attempts',      'attempts >= 0'),
      ('missions',     'chk_missions_request_count', 'request_count >= 0'),
      ('quota_ledger', 'chk_quota_units',            'units >= 0'),
      ('quota_ledger', 'chk_quota_request_number',   'request_number >= 1')
    ) AS v(tbl, con, expr)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = chk.con) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s) NOT VALID',
        chk.tbl, chk.con, chk.expr);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint
               WHERE conname = chk.con AND NOT convalidated) THEN
      BEGIN
        EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', chk.tbl, chk.con);
      EXCEPTION WHEN others THEN
        RAISE NOTICE 'constraint % on % left NOT VALID (legacy rows violate it); clean them up and re-run schema.sql', chk.con, chk.tbl;
      END;
    END IF;
  END LOOP;
END $$;

-- Retrofit the skill_states uniqueness, missions.attempts NOT NULL, and
-- updated_at defaults onto pre-existing tables. Guarded so legacy
-- duplicates produce a NOTICE instead of aborting the script.
-- (skill_states.skill_name/factory NOT NULL is fresh-install only;
-- forcing it here could fail on legacy NULL rows.)
DO $$
BEGIN
  BEGIN
    -- Skip when the inline UNIQUE constraint already provides the index.
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'uq_skill_states_name_factory') THEN
      CREATE UNIQUE INDEX IF NOT EXISTS uq_skill_states_name_factory_idx
        ON skill_states (skill_name, factory);
    END IF;
  EXCEPTION WHEN others THEN
    RAISE NOTICE 'unique index on skill_states(skill_name, factory) skipped (duplicate legacy rows?); dedupe and re-run schema.sql';
  END;
  UPDATE missions SET attempts = 0 WHERE attempts IS NULL;
  ALTER TABLE missions ALTER COLUMN attempts SET DEFAULT 0;
  ALTER TABLE missions ALTER COLUMN attempts SET NOT NULL;
  ALTER TABLE projects ALTER COLUMN updated_at SET DEFAULT now();
  ALTER TABLE missions ALTER COLUMN updated_at SET DEFAULT now();
  ALTER TABLE skill_states ALTER COLUMN updated_at SET DEFAULT now();
END $$;

-- run_log is append-only (see note at its CREATE TABLE).
REVOKE UPDATE, DELETE ON run_log FROM PUBLIC;

-- Persistent store actually wired (2026-12-26, modules/storage/persist.js):
-- the whole state document in one jsonb row via Neon HTTP, optimistic
-- version check. Auto-created on first request when DATABASE_URL is set;
-- the per-collection tables above remain the future design if state
-- outgrows one document.
CREATE TABLE IF NOT EXISTS beast_store (
  key text PRIMARY KEY, value jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now());
