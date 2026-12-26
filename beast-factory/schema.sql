-- Beast Factory Postgres schema (Phase 0). The local JSON store mirrors
-- these collections 1:1; swap Store for pg queries when DATABASE_URL exists.
CREATE TABLE clients (id uuid PRIMARY KEY, name text NOT NULL, business text, contact text, created_at timestamptz DEFAULT now());
CREATE TABLE projects (id uuid PRIMARY KEY, client_id uuid REFERENCES clients(id), name text NOT NULL, stage text NOT NULL DEFAULT 'intake', intake jsonb, spec jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz);
CREATE TABLE missions (id uuid PRIMARY KEY, client_id uuid, project_id uuid, factory text NOT NULL, title text NOT NULL, objective text NOT NULL,
  status text NOT NULL DEFAULT 'queued', lane text NOT NULL, estimate int NOT NULL DEFAULT 1,
  idempotency_key text UNIQUE NOT NULL, lease_owner text, lease_expires_at timestamptz, attempts int DEFAULT 0,
  checkpoint jsonb, evidence jsonb, result jsonb, blocked_reason text,
  request_count int NOT NULL DEFAULT 0, requests jsonb NOT NULL DEFAULT '[]', injected_skills jsonb NOT NULL DEFAULT '[]', skills_applied jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz);
CREATE TABLE run_log (id uuid PRIMARY KEY, at timestamptz DEFAULT now(), type text NOT NULL, mission_id uuid, detail jsonb); -- append-only: no UPDATE/DELETE grants
CREATE TABLE quota_ledger (id uuid PRIMARY KEY, mission_id uuid, lane text NOT NULL, units int NOT NULL, day date NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved','spent','released')), request_number int NOT NULL DEFAULT 1, reason text NOT NULL DEFAULT 'mission', idempotency_key text UNIQUE NOT NULL, created_at timestamptz DEFAULT now());
CREATE TABLE approvals (id uuid PRIMARY KEY, project_id uuid, gate text NOT NULL, decision text NOT NULL, by_whom text, at timestamptz DEFAULT now());
CREATE TABLE checkpoints (id uuid PRIMARY KEY, mission_id uuid, stage text NOT NULL, data jsonb, at timestamptz DEFAULT now());
CREATE TABLE change_requests (id uuid PRIMARY KEY, project_id uuid, kind text, detail text, status text DEFAULT 'open', created_at timestamptz DEFAULT now());
CREATE TABLE skill_states (id uuid PRIMARY KEY, skill_name text, factory text, state text, updated_at timestamptz);
CREATE INDEX ON missions (status, factory);
CREATE INDEX ON quota_ledger (lane, day);

-- Model switching + voice (2026-12-24): missions gain model_id,
-- resolved_model_id, model_source, voice_notes (jsonb);
-- quota_ledger gains model_id + model; settings gain global_model_id,
-- factory_models (jsonb), voice (jsonb), factory_voice (jsonb).

-- Persistent store actually wired (2026-12-26, src/pg-store.js): the whole
-- state document in one jsonb row via Neon HTTP, optimistic version check.
-- Auto-created on first request when DATABASE_URL is set; the per-collection
-- tables above remain the future design if state outgrows one document.
CREATE TABLE IF NOT EXISTS beast_store (
  key text PRIMARY KEY, value jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now());
