-- Folder indexer schema. Idempotent: safe to apply on every start.
-- Source of truth for both `npm run db:migrate` and the docker-compose Postgres init.
-- Tables mirror the events in Indexer-Contract docs/EVENTS.md.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Global event-id registry provides the uniqueness and FK target that a
-- ledger-partitioned table cannot provide on its own.
CREATE TABLE IF NOT EXISTS contract_event_keys (
  id TEXT PRIMARY KEY,
  ledger INTEGER NOT NULL
);

-- Every contract event the indexer has seen, keyed by the RPC event id
-- (a TOID encoding ledger, transaction, operation and event index).
--
-- Declaratively range-partitioned on `ledger` (one partition per
-- CONTRACT_EVENTS_PARTITION_SIZE ledgers, see src/indexer/stellar.ts). The
-- primary key must include the partition key, so it is (ledger, id); a
-- global id registry keeps idempotent inserts working. A DEFAULT partition is the safety net for any
-- ledger range that has not had a partition created ahead of time.
CREATE TABLE IF NOT EXISTS contract_events (
  id                TEXT NOT NULL,
  ledger            INTEGER NOT NULL,
  ledger_closed_at  TIMESTAMPTZ NOT NULL,
  tx_hash           TEXT NOT NULL,
  contract_id       TEXT NOT NULL,
  toid              NUMERIC(20),
  tx_order          INTEGER,
  op_order          INTEGER,
  event_index       INTEGER,
  topic             TEXT NOT NULL,
  topic_xdr         TEXT[] NOT NULL,
  value_xdr         TEXT NOT NULL,
  data              JSONB,
  status            TEXT NOT NULL CHECK (status IN ('applied', 'ignored', 'rejected', 'orphaned')),
  error             TEXT,
  indexed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ledger, id)
) PARTITION BY RANGE (ledger);


-- Safety net: rows whose ledger has no dedicated partition land here.
CREATE TABLE IF NOT EXISTS contract_events_default
  PARTITION OF contract_events DEFAULT WITH (fillfactor = 100);

CREATE INDEX IF NOT EXISTS idx_contract_events_ledger_brin
  ON contract_events USING BRIN (ledger, ledger_closed_at) WITH (pages_per_range = 64);
DROP INDEX IF EXISTS idx_contract_events_ledger;
-- Canonical event ordering: matches RPC getEvents delivery order.
CREATE INDEX IF NOT EXISTS idx_contract_events_toid_event_index
  ON contract_events (toid, event_index);
CREATE INDEX IF NOT EXISTS idx_contract_events_rejected
  ON contract_events (indexed_at) WHERE status = 'rejected';
CREATE INDEX IF NOT EXISTS idx_contract_events_topic_ledger
  ON contract_events (topic, ledger);

-- folder_cl (owner <-> folder_name); template_id tracks tmpl_set / port_mint.
-- live_until_ledger is the TTL of the folder's persistent storage entry as
-- reported by getLedgerEntries; NULL means not yet probed.
CREATE TABLE IF NOT EXISTS folders (
  owner          TEXT PRIMARY KEY,
  name           TEXT UNIQUE NOT NULL,
  template_id    BIGINT,
  claimed_at     TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL,
  last_event_id  TEXT NOT NULL REFERENCES contract_event_keys (id)
);

ALTER TABLE folders ADD COLUMN IF NOT EXISTS name_canonical TEXT
  GENERATED ALWAYS AS (lower(normalize(name, NFKC))) STORED;
CREATE INDEX IF NOT EXISTS idx_folders_name_canonical ON folders (name_canonical);

-- On-chain names are authoritative and may collide under case/Unicode
-- normalization. Keep both claims and expose collisions to operators.
CREATE TABLE IF NOT EXISTS folder_name_collisions (
  name_canonical TEXT NOT NULL,
  owner          TEXT NOT NULL,
  name           TEXT NOT NULL,
  first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (name_canonical, owner)
);

CREATE OR REPLACE FUNCTION record_folder_name_collisions() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO folder_name_collisions (name_canonical, owner, name)
  SELECT NEW.name_canonical, f.owner, f.name
    FROM folders f
   WHERE f.name_canonical = NEW.name_canonical AND f.owner <> NEW.owner
  ON CONFLICT (name_canonical, owner) DO NOTHING;
  IF EXISTS (
    SELECT 1 FROM folders f
     WHERE f.name_canonical = NEW.name_canonical AND f.owner <> NEW.owner
  ) THEN
    INSERT INTO folder_name_collisions (name_canonical, owner, name)
    VALUES (NEW.name_canonical, NEW.owner, NEW.name)
    ON CONFLICT (name_canonical, owner) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_folder_name_collisions ON folders;
CREATE TRIGGER trg_folder_name_collisions
  AFTER INSERT OR UPDATE OF name ON folders
  FOR EACH ROW EXECUTE FUNCTION record_folder_name_collisions();

INSERT INTO folder_name_collisions (name_canonical, owner, name)
SELECT f.name_canonical, f.owner, f.name
  FROM folders f
 WHERE EXISTS (
   SELECT 1 FROM folders other
    WHERE other.name_canonical = f.name_canonical AND other.owner <> f.owner
 )
ON CONFLICT (name_canonical, owner) DO NOTHING;

-- Moderation: a hidden folder/portfolio is excluded from the listing endpoints.
-- Rows are keyed by the same key as the listed table (folders.owner / portfolios.owner).
CREATE TABLE IF NOT EXISTS hidden_folders (
  owner      TEXT PRIMARY KEY,
  hidden_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS hidden_portfolios (
  owner      TEXT PRIMARY KEY,
  hidden_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Keyset listing indexes. The trailing owner column makes each ordering total,
-- so a cursor on (timestamp, owner) never repeats or skips a row.
CREATE INDEX IF NOT EXISTS idx_folders_claimed_at ON folders (claimed_at, owner);

-- tmpl_reg
CREATE TABLE IF NOT EXISTS templates (
  id             BIGINT PRIMARY KEY,
  metadata_uri   TEXT NOT NULL,
  creator        TEXT,
  registered_at  TIMESTAMPTZ NOT NULL,
  last_event_id  TEXT NOT NULL REFERENCES contract_event_keys (id)
);

-- port_mint / port_upd / tmpl_set. No foreign key to folders: the indexer can
-- start partway through history, so a portfolio may arrive before its folder.
CREATE TABLE IF NOT EXISTS portfolios (
  owner          TEXT PRIMARY KEY,
  template_id    BIGINT NOT NULL,
  ipfs_cid       TEXT NOT NULL,
  minted_at      TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL,
  last_event_id  TEXT NOT NULL REFERENCES contract_event_keys (id)
);
CREATE INDEX IF NOT EXISTS idx_portfolios_minted_at ON portfolios (minted_at, owner);
CREATE INDEX IF NOT EXISTS idx_portfolios_updated_at ON portfolios (updated_at, owner);
ALTER TABLE portfolios SET (fillfactor = 80);
ALTER TABLE folders SET (fillfactor = 80);

-- init / adm_add / adm_rm. `removed_at` is set by adm_rm instead of deleting the
-- row, so the removal keeps its provenance and a stale adm_add can't resurrect it.
CREATE TABLE IF NOT EXISTS admins (
  address        TEXT PRIMARY KEY,
  added_at       TIMESTAMPTZ NOT NULL,
  removed_at     TIMESTAMPTZ,
  last_event_id  TEXT NOT NULL REFERENCES contract_event_keys (id)
);

-- Upgrade a database created before last_event_id existed. Rows written by the old
-- indexer have no provenance, so they are dropped and rebuilt from contract_events
-- on the next replay (docs/operations.md). The tables are recreated above.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['folders', 'templates', 'portfolios', 'admins'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = t AND column_name = 'last_event_id'
    ) THEN
      EXECUTE format('DROP TABLE %I CASCADE', t);
    END IF;
  END LOOP;
END
$$;

-- folder_cl (owner <-> folder_name); template_id tracks tmpl_set / port_mint.
CREATE TABLE IF NOT EXISTS folders (
  owner          TEXT PRIMARY KEY,
  name           TEXT UNIQUE NOT NULL,
  template_id    BIGINT,
  claimed_at     TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL,
  last_event_id  TEXT NOT NULL REFERENCES contract_event_keys (id)
);

-- Every folder_cl claim, including names later moved to another owner.
CREATE TABLE IF NOT EXISTS folder_name_history (
  name         TEXT NOT NULL,
  owner        TEXT NOT NULL,
  claimed_at   TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (name, owner, claimed_at)
);
ALTER TABLE folder_name_history SET (fillfactor = 100);
CREATE INDEX IF NOT EXISTS idx_folder_name_history_claimed_brin
  ON folder_name_history USING BRIN (claimed_at) WITH (pages_per_range = 64);

ALTER TABLE folders ADD COLUMN IF NOT EXISTS live_until_ledger INTEGER;
ALTER TABLE folders ADD COLUMN IF NOT EXISTS ttl_checked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_folders_live_until
  ON folders (live_until_ledger) WHERE live_until_ledger IS NOT NULL;

-- tmpl_reg
CREATE TABLE IF NOT EXISTS templates (
  network        TEXT NOT NULL DEFAULT '',
  contract_id    TEXT,
  id             BIGINT NOT NULL,
  metadata_uri   TEXT NOT NULL,
  creator        TEXT,
  registered_at  TIMESTAMPTZ NOT NULL,
  from_ledger    INTEGER,
  to_ledger      INTEGER
);

ALTER TABLE templates ADD COLUMN IF NOT EXISTS live_until_ledger INTEGER;
ALTER TABLE templates ADD COLUMN IF NOT EXISTS ttl_checked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_templates_live_until
  ON templates (live_until_ledger) WHERE live_until_ledger IS NOT NULL;

-- port_mint / port_upd / tmpl_set. No foreign key to folders: the indexer can
-- start partway through history, so a portfolio may arrive before its folder.
-- cid_normalized holds the CIDv1 base32 form for reverse lookups.
CREATE TABLE IF NOT EXISTS portfolios (
  owner           TEXT PRIMARY KEY,
  template_id     BIGINT NOT NULL,
  ipfs_cid        TEXT NOT NULL,
  cid_normalized  TEXT,
  minted_at       TIMESTAMPTZ NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL,
  from_ledger     INTEGER,
  to_ledger       INTEGER
);

-- Version history for portfolio content (port_mint / port_upd / tmpl_set).
-- Version numbers are dense per owner and stable under replay: the handler
-- derives the next version from the current max inside the page transaction.
CREATE TABLE IF NOT EXISTS portfolio_versions (
  owner           TEXT NOT NULL,
  version         INTEGER NOT NULL,
  ipfs_cid        TEXT NOT NULL,
  cid_normalized  TEXT,
  template_id     BIGINT NOT NULL,
  event_id        TEXT,
  at              TIMESTAMPTZ NOT NULL,
  from_ledger     INTEGER,
  to_ledger       INTEGER,
  PRIMARY KEY (owner, version)
);
ALTER TABLE portfolio_versions SET (fillfactor = 100);
CREATE INDEX IF NOT EXISTS idx_portfolio_versions_ledger_brin
  ON portfolio_versions USING BRIN (from_ledger, to_ledger) WITH (pages_per_range = 64);

-- Version history for template metadata (tmpl_reg re-registration).
CREATE TABLE IF NOT EXISTS template_versions (
  id             BIGINT NOT NULL,
  version        INTEGER NOT NULL,
  metadata_uri   TEXT NOT NULL,
  creator        TEXT,
  event_id       TEXT,
  at             TIMESTAMPTZ NOT NULL,
  from_ledger    INTEGER,
  to_ledger      INTEGER,
  PRIMARY KEY (id, version)
);
ALTER TABLE template_versions SET (fillfactor = 100);
CREATE INDEX IF NOT EXISTS idx_template_versions_ledger_brin
  ON template_versions USING BRIN (from_ledger, to_ledger) WITH (pages_per_range = 64);

CREATE TABLE IF NOT EXISTS folder_versions (
  owner       TEXT NOT NULL,
  name        TEXT,
  template_id BIGINT,
  event_id    TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  from_ledger INTEGER NOT NULL,
  to_ledger   INTEGER,
  PRIMARY KEY (owner, from_ledger)
);
ALTER TABLE folder_versions SET (fillfactor = 100);
CREATE INDEX IF NOT EXISTS idx_folder_versions_ledger_brin
  ON folder_versions USING BRIN (from_ledger, to_ledger) WITH (pages_per_range = 64);

-- Repair historical overlaps before enforcing the invariant. Ranges are
-- half-open; the next version's start is a safe upper bound for each prior row.
WITH ordered AS (
  SELECT owner, from_ledger,
         LEAD(from_ledger) OVER (PARTITION BY owner ORDER BY from_ledger, version) AS next_start
    FROM portfolio_versions
   WHERE from_ledger IS NOT NULL
), repairs AS (
  SELECT owner, from_ledger, next_start FROM ordered WHERE next_start IS NOT NULL
)
UPDATE portfolio_versions v
   SET to_ledger = CASE WHEN v.to_ledger IS NULL OR v.to_ledger > r.next_start
                        THEN r.next_start ELSE v.to_ledger END
  FROM repairs r WHERE v.owner = r.owner AND v.from_ledger = r.from_ledger;

WITH ordered AS (
  SELECT id, from_ledger,
         LEAD(from_ledger) OVER (PARTITION BY id ORDER BY from_ledger, version) AS next_start
    FROM template_versions
   WHERE from_ledger IS NOT NULL
), repairs AS (
  SELECT id, from_ledger, next_start FROM ordered WHERE next_start IS NOT NULL
)
UPDATE template_versions v
   SET to_ledger = CASE WHEN v.to_ledger IS NULL OR v.to_ledger > r.next_start
                        THEN r.next_start ELSE v.to_ledger END
  FROM repairs r WHERE v.id = r.id AND v.from_ledger = r.from_ledger;

WITH ordered AS (
  SELECT owner, from_ledger,
         LEAD(from_ledger) OVER (PARTITION BY owner ORDER BY from_ledger) AS next_start
    FROM folder_versions
), repairs AS (
  SELECT owner, from_ledger, next_start FROM ordered WHERE next_start IS NOT NULL
)
UPDATE folder_versions v
   SET to_ledger = CASE WHEN v.to_ledger IS NULL OR v.to_ledger > r.next_start
                        THEN r.next_start ELSE v.to_ledger END
  FROM repairs r WHERE v.owner = r.owner AND v.from_ledger = r.from_ledger;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'folder_versions_no_overlap') THEN
    ALTER TABLE folder_versions ADD CONSTRAINT folder_versions_no_overlap
      EXCLUDE USING gist (owner WITH =, int4range(from_ledger, to_ledger, '[)') WITH &&);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'portfolio_versions_no_overlap') THEN
    ALTER TABLE portfolio_versions ADD CONSTRAINT portfolio_versions_no_overlap
      EXCLUDE USING gist (owner WITH =, int4range(from_ledger, to_ledger, '[)') WITH &&)
      WHERE (from_ledger IS NOT NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'template_versions_no_overlap') THEN
    ALTER TABLE template_versions ADD CONSTRAINT template_versions_no_overlap
      EXCLUDE USING gist (id WITH =, int4range(from_ledger, to_ledger, '[)') WITH &&)
      WHERE (from_ledger IS NOT NULL);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_portfolio_versions_one_open
  ON portfolio_versions (owner) WHERE to_ledger IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_template_versions_one_open
  ON template_versions (id) WHERE to_ledger IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_folder_versions_one_open
  ON folder_versions (owner) WHERE to_ledger IS NULL;

ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS live_until_ledger INTEGER;
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS ttl_checked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_portfolios_live_until
  ON portfolios (live_until_ledger) WHERE live_until_ledger IS NOT NULL;

-- init / adm_add / adm_rm
CREATE TABLE IF NOT EXISTS admins (
  address        TEXT PRIMARY KEY,
  added_at       TIMESTAMPTZ NOT NULL,
  removed_at     TIMESTAMPTZ,
  last_event_id  TEXT NOT NULL REFERENCES contract_event_keys (id)
);

CREATE TABLE IF NOT EXISTS admin_changes (
  event_id TEXT PRIMARY KEY REFERENCES contract_event_keys (id),
  ledger INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('init', 'add', 'remove')),
  actor TEXT,
  target TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL
);

-- Membership as of the end of `ledger`: the last change per address at or
-- before that ledger, keeping only addresses whose last change was an add.
CREATE OR REPLACE FUNCTION admins_at_ledger(p_ledger INTEGER)
RETURNS TABLE (address TEXT, ledger INTEGER, action TEXT, actor TEXT, at TIMESTAMPTZ)
LANGUAGE SQL STABLE AS $$
  SELECT DISTINCT ON (target) target AS address, ledger, action, actor, at
    FROM admin_changes
   WHERE ledger <= p_ledger
   ORDER BY target, ledger DESC, event_id DESC;
$$;

-- Indexer cursor and status, written in the same transaction as event data.
-- `version` is bumped by every write; a page only commits its cursor if the
-- version it read is still current, so a concurrent `reset-cursor` wins.
CREATE TABLE IF NOT EXISTS indexer_state (
  network     TEXT NOT NULL DEFAULT '',
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  version     BIGINT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Runtime feature flags for incident response. Read by the API and indexer
-- with a short cache TTL; changes are audited via updated_by / updated_at /
-- note. Rows are upserted by the `flags set` CLI command.
CREATE TABLE IF NOT EXISTS feature_flags (
  key         TEXT PRIMARY KEY,
  enabled     BOOLEAN NOT NULL,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note        TEXT
);

-- NOTIFY-based cache invalidation: every insert/update/delete on feature_flags
-- broadcasts the affected key on the `feature_flags_changed` channel so
-- replicas can drop their cached value immediately instead of waiting for the
-- TTL to expire. Listeners should treat the payload as a hint and re-read.
CREATE OR REPLACE FUNCTION notify_feature_flags_changed() RETURNS TRIGGER AS $$
BEGIN
  PERFORM pg_notify(
    'feature_flags_changed',
    COALESCE(NEW.key, OLD.key)
  );
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_feature_flags_changed ON feature_flags;
CREATE TRIGGER trg_feature_flags_changed
  AFTER INSERT OR UPDATE OR DELETE ON feature_flags
  FOR EACH ROW EXECUTE FUNCTION notify_feature_flags_changed();
