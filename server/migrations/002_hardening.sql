-- 002_hardening.sql — fix the schema gaps found in the 2026-12-31 bug hunt.
--
-- 001_init.sql is deliberately NOT edited: it is already applied in
-- production, and rewriting an applied migration is exactly the silent
-- drift the runner now detects via checksum. Everything below is additive
-- or corrective and runs in the runner's single transaction.
--
-- Rollback notes (manual, in reverse order, only if 002 must be undone):
--   DROP TRIGGER conversations_touch_on_message ON messages;
--   DROP TRIGGER conversations_touch_on_run ON runs;
--   DROP TRIGGER conversations_touch_updated_at ON conversations;
--   DROP FUNCTION touch_conversation();
--   DROP FUNCTION touch_conversation_row();
--   -- drop the *_nonneg / *_shape / *_length CHECK constraints added below
--   DROP INDEX artifacts_run_path_uniq, memories_content_hash_uniq,
--              memories_key_uniq, runs_started_idx, conversations_source_idx,
--              conversations_updated_idx, memories_list_idx,
--              wa_updates_run_idx, messages_run_idx;
--   CREATE UNIQUE INDEX memories_content_uniq ON memories (lower(content));
--   ALTER TABLE runs DROP COLUMN owner_id, DROP COLUMN heartbeat_at;
--   ALTER TABLE schema_migrations DROP COLUMN checksum;
--   DELETE FROM schema_migrations WHERE version = 2;
-- Data cleanups (empty keys, duplicate artifacts, clamped counters) are
-- not reversible; they only touched rows that violated the intended rules.

-- ---------------------------------------------------------------------------
-- 0. Verify the 001 shape actually exists. 001 used CREATE ... IF NOT
--    EXISTS everywhere, so a pre-existing drifted table was silently kept
--    and the migration recorded as applied. Fail loudly here instead.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(want.tbl || '.' || want.col, ', ')
    INTO missing
    FROM (VALUES
      ('conversations','id'), ('conversations','updated_at'),
      ('runs','id'), ('runs','status'), ('runs','started_at'), ('runs','finished_at'),
      ('run_events','run_id'), ('run_events','seq'), ('run_events','payload'),
      ('messages','conversation_id'), ('messages','run_id'),
      ('artifacts','run_id'), ('artifacts','path'), ('artifacts','size'),
      ('memories','key'), ('memories','content'), ('memories','tags'),
      ('memory_profile','preferred_frameworks'), ('memory_profile','attributes'),
      ('budgets','day'), ('budgets','count'),
      ('wa_state','poll_offset'),
      ('wa_updates','wamid'), ('wa_updates','payload'), ('wa_updates','processed_at'),
      ('settings','key'), ('secrets','name')
    ) AS want(tbl, col)
   WHERE NOT EXISTS (
     SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema = 'public'
        AND c.table_name = want.tbl
        AND c.column_name = want.col
   );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'schema drift: missing column(s) % — 001 was recorded applied but the shape is wrong', missing;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Migration checksum bookkeeping (runner also ensures this column, since
--    it must record 001's checksum before 002 runs).
-- ---------------------------------------------------------------------------
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text;

-- ---------------------------------------------------------------------------
-- 2. Run ownership / lease heartbeat. Orphan recovery used to fail every
--    in-flight run at boot, including a live mission owned by another
--    instance during a rolling deploy.
-- ---------------------------------------------------------------------------
ALTER TABLE runs ADD COLUMN IF NOT EXISTS owner_id text;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;

-- The inflight index excluded 'queued' although orphan recovery scans it.
DROP INDEX IF EXISTS runs_inflight_idx;
CREATE INDEX runs_inflight_idx
  ON runs (status, started_at)
  WHERE status IN ('queued', 'running', 'paused');

-- ---------------------------------------------------------------------------
-- 3. Memory dedup: lower(content) as a btree key breaks on long content
--    (index row size limit ~2704 bytes) and key='' rows collide.
--    Hash the content instead; empty keys become NULL (no key).
--    NOTE for callers: look up with md5(lower(content)) = md5(lower($1))
--    (plus a lower(content) = lower($1) recheck) or the unique index
--    cannot be used for the lookup. md5 here is a dedup key, not security;
--    sha256(convert_to(...)) cannot be indexed (convert_to is not IMMUTABLE).
-- ---------------------------------------------------------------------------
UPDATE memories SET key = NULL WHERE key = '';
DELETE FROM memories WHERE btrim(content) = '';

DROP INDEX IF EXISTS memories_content_uniq;
DROP INDEX IF EXISTS memories_key_uniq;
CREATE UNIQUE INDEX memories_content_hash_uniq
  ON memories ((md5(lower(content))));
CREATE UNIQUE INDEX memories_key_uniq
  ON memories (lower(key)) WHERE key IS NOT NULL AND key <> '';

-- ---------------------------------------------------------------------------
-- 4. Artifacts: recordArtifact relies on ON CONFLICT DO NOTHING for
--    idempotency, but there was no unique index to conflict on, so
--    concurrent mentions inserted duplicates. Dedupe (keep earliest),
--    then enforce.
-- ---------------------------------------------------------------------------
DELETE FROM artifacts a
 USING artifacts b
 WHERE a.run_id = b.run_id
   AND a.path IS NOT NULL
   AND a.path = b.path
   AND (a.created_at, a.id) > (b.created_at, b.id);
CREATE UNIQUE INDEX artifacts_run_path_uniq
  ON artifacts (run_id, path) WHERE path IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. Indexes for the queries the app actually runs (were seq scans).
-- ---------------------------------------------------------------------------
CREATE INDEX runs_started_idx ON runs (started_at DESC);
CREATE INDEX conversations_source_idx ON conversations (source, created_at DESC);
CREATE INDEX conversations_updated_idx ON conversations (updated_at DESC);
CREATE INDEX memories_list_idx ON memories (updated_at DESC, created_at DESC);
CREATE INDEX wa_updates_run_idx ON wa_updates (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX messages_run_idx ON messages (run_id) WHERE run_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 6. Shape / range checks. Clean up rows that already violate the intended
--    rules first, so adding the constraint cannot brick boot.
-- ---------------------------------------------------------------------------
UPDATE runs SET tokens_in = NULL WHERE tokens_in < 0;
UPDATE runs SET tokens_out = NULL WHERE tokens_out < 0;
UPDATE runs SET finished_at = started_at
 WHERE finished_at IS NOT NULL AND finished_at < started_at;
UPDATE artifacts SET size = NULL WHERE size < 0;
UPDATE memories SET access_count = 0 WHERE access_count < 0;
UPDATE memories SET tags = '[]'::jsonb WHERE jsonb_typeof(tags) <> 'array';
UPDATE memory_profile SET preferred_frameworks = '[]'::jsonb
 WHERE jsonb_typeof(preferred_frameworks) <> 'array';
UPDATE memory_profile SET custom_directives = '[]'::jsonb
 WHERE jsonb_typeof(custom_directives) <> 'array';
UPDATE memory_profile SET attributes = '{}'::jsonb
 WHERE jsonb_typeof(attributes) <> 'object';
UPDATE budgets SET count = 0 WHERE count < 0;
UPDATE wa_state SET poll_offset = 0 WHERE poll_offset < 0;
DELETE FROM run_events WHERE seq < 1;

ALTER TABLE runs ADD CONSTRAINT runs_tokens_nonneg
  CHECK ((tokens_in IS NULL OR tokens_in >= 0) AND (tokens_out IS NULL OR tokens_out >= 0));
ALTER TABLE runs ADD CONSTRAINT runs_finished_after_started
  CHECK (finished_at IS NULL OR finished_at >= started_at);
ALTER TABLE artifacts ADD CONSTRAINT artifacts_size_nonneg
  CHECK (size IS NULL OR size >= 0);
ALTER TABLE memories ADD CONSTRAINT memories_access_nonneg CHECK (access_count >= 0);
ALTER TABLE memories ADD CONSTRAINT memories_key_nonempty CHECK (key IS NULL OR key <> '');
ALTER TABLE memories ADD CONSTRAINT memories_content_nonempty CHECK (btrim(content) <> '');
ALTER TABLE memories ADD CONSTRAINT memories_tags_array CHECK (jsonb_typeof(tags) = 'array');
ALTER TABLE memory_profile ADD CONSTRAINT memory_profile_frameworks_array
  CHECK (jsonb_typeof(preferred_frameworks) = 'array');
ALTER TABLE memory_profile ADD CONSTRAINT memory_profile_directives_array
  CHECK (jsonb_typeof(custom_directives) = 'array');
ALTER TABLE memory_profile ADD CONSTRAINT memory_profile_attributes_object
  CHECK (jsonb_typeof(attributes) = 'object');
ALTER TABLE budgets ADD CONSTRAINT budgets_count_nonneg CHECK (count >= 0);
ALTER TABLE wa_state ADD CONSTRAINT wa_state_poll_offset_nonneg CHECK (poll_offset >= 0);
ALTER TABLE run_events ADD CONSTRAINT run_events_seq_positive CHECK (seq >= 1);

-- Generous sanity caps on previously unbounded text. NOT VALID so a legacy
-- oversized row cannot brick boot; new/updated rows are still checked.
ALTER TABLE memories ADD CONSTRAINT memories_content_length
  CHECK (char_length(content) <= 100000) NOT VALID;
ALTER TABLE runs ADD CONSTRAINT runs_prompt_length
  CHECK (char_length(prompt) <= 1000000) NOT VALID;
ALTER TABLE messages ADD CONSTRAINT messages_content_length
  CHECK (char_length(content) <= 1000000) NOT VALID;
ALTER TABLE wa_updates ADD CONSTRAINT wa_updates_payload_object
  CHECK (jsonb_typeof(payload) = 'object') NOT VALID;

-- ---------------------------------------------------------------------------
-- 7. conversations.updated_at was never maintained, so the sidebar order
--    and timestamps went stale after new messages. Maintain it in the DB
--    so every writer (web, WhatsApp, executor) gets it for free.
--    The runs trigger is limited to INSERT / status / conversation changes
--    so heartbeat updates do not churn the sidebar.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION touch_conversation_row() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION touch_conversation() RETURNS trigger AS $$
DECLARE
  conv text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    conv := OLD.conversation_id;
  ELSE
    conv := NEW.conversation_id;
  END IF;
  IF conv IS NOT NULL THEN
    UPDATE conversations SET updated_at = now() WHERE id = conv;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS conversations_touch_updated_at ON conversations;
CREATE TRIGGER conversations_touch_updated_at
  BEFORE UPDATE ON conversations
  FOR EACH ROW EXECUTE FUNCTION touch_conversation_row();

DROP TRIGGER IF EXISTS conversations_touch_on_message ON messages;
CREATE TRIGGER conversations_touch_on_message
  AFTER INSERT OR UPDATE OR DELETE ON messages
  FOR EACH ROW EXECUTE FUNCTION touch_conversation();

DROP TRIGGER IF EXISTS conversations_touch_on_run ON runs;
CREATE TRIGGER conversations_touch_on_run
  AFTER INSERT OR UPDATE OF status, conversation_id ON runs
  FOR EACH ROW EXECUTE FUNCTION touch_conversation();
