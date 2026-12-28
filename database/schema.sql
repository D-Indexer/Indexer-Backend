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
-- idempotent inserts use the composite partition key. A DEFAULT partition is the safety net for any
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
  toid              BIGINT,
  tx_order          INTEGER,
  op_order          INTEGER,
  event_index       INTEGER,
  retry_count       INTEGER NOT NULL DEFAULT 0,
  last_retry_at     TIMESTAMPTZ,
  indexed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ledger, id)
) PARTITION BY RANGE (ledger);


-- Safety net: rows whose ledger has no dedicated partition land here.
CREATE TABLE IF NOT EXISTS contract_events_default
  PARTITION OF contract_events DEFAULT WITH (fillfactor = 100);

ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS toid BIGINT;
ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS tx_order INTEGER;
ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS op_order INTEGER;
ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS event_index INTEGER;
ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS last_retry_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_contract_events_ledger ON contract_events (ledger);
-- Canonical event ordering: matches RPC getEvents delivery order.
CREATE INDEX IF NOT EXISTS idx_contract_events_toid_event_index
  ON contract_events (toid, event_index);
CREATE INDEX IF NOT EXISTS idx_contract_events_rejected
  ON contract_events (indexed_at) WHERE status = 'rejected';
-- Orphaned events waiting for their parent row (see reapplyOrphans in src/indexer/stellar.ts).
CREATE INDEX IF NOT EXISTS idx_contract_events_orphaned_owner
  ON contract_events ((COALESCE(data->>'owner', data->>'from'))) WHERE status = 'orphaned';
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
  last_event_id  TEXT NOT NULL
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

-- Takedowns (src/cli/denylist.ts). cid_sha256 is the SHA-256 of the canonical CID, so entries
-- from shared double-hash lists match without knowing the CID itself.
CREATE TABLE IF NOT EXISTS cid_denylist (
  cid_sha256  TEXT PRIMARY KEY,
  cid         TEXT NOT NULL,
  reason      TEXT NOT NULL,
  reference   TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cid_denylist_audit (
  id          BIGSERIAL PRIMARY KEY,
  action      TEXT NOT NULL CHECK (action IN ('add', 'remove')),
  cid         TEXT NOT NULL,
  cid_sha256  TEXT NOT NULL,
  reason      TEXT,
  reference   TEXT,
  actor       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Operator moderation (src/cli/moderation.ts), with an append-only audit trail.
CREATE TABLE IF NOT EXISTS moderation (
  entity_type  TEXT NOT NULL CHECK (entity_type IN ('folder', 'portfolio', 'template')),
  entity_key   TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('hidden', 'flagged')),
  reason       TEXT,
  actor        TEXT NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (entity_type, entity_key)
);

CREATE TABLE IF NOT EXISTS moderation_audit (
  id           BIGSERIAL PRIMARY KEY,
  entity_type  TEXT NOT NULL,
  entity_key   TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('set', 'clear')),
  state        TEXT,
  reason       TEXT,
  actor        TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
  last_event_id  TEXT NOT NULL
);

-- port_mint / port_upd / tmpl_set. No foreign key to folders: the indexer can
-- start partway through history, so a portfolio may arrive before its folder.
CREATE TABLE IF NOT EXISTS portfolios (
  owner          TEXT PRIMARY KEY,
  template_id    BIGINT NOT NULL,
  ipfs_cid       TEXT,
  minted_at      TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL,
  last_event_id  TEXT NOT NULL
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
  last_event_id  TEXT NOT NULL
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

-- Partitioned event IDs are only globally unique when paired with their ledger.
-- Keep provenance IDs in read models without an invalid FK to a non-unique key.
DO $$
DECLARE constraint_row RECORD;
BEGIN
  FOR constraint_row IN
    SELECT conrelid::regclass AS relation, conname FROM pg_constraint
    WHERE confrelid = 'contract_events'::regclass AND contype = 'f'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I',
      constraint_row.relation, constraint_row.conname);
  END LOOP;
END;
$$;
DROP INDEX IF EXISTS idx_contract_events_id;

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
  last_event_id  TEXT NOT NULL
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

-- UTS #39 skeleton of the name; equal skeletons look alike (src/services/confusables.ts).
ALTER TABLE folders ADD COLUMN IF NOT EXISTS name_skeleton TEXT;
CREATE INDEX IF NOT EXISTS idx_folders_name_skeleton ON folders (name_skeleton);

-- Flags raised by the indexer. An uncleared 'confusable' flag blocks federation lookups.
CREATE TABLE IF NOT EXISTS folder_flags (
  owner       TEXT NOT NULL,
  name        TEXT NOT NULL,
  reason      TEXT NOT NULL,
  flagged_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cleared_at  TIMESTAMPTZ,
  cleared_by  TEXT,
  PRIMARY KEY (owner, name, reason)
);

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

ALTER TABLE templates ADD COLUMN IF NOT EXISTS from_ledger INTEGER;
ALTER TABLE templates ADD COLUMN IF NOT EXISTS to_ledger INTEGER;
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
  ipfs_cid        TEXT,
  ipfs_cid_raw    TEXT NOT NULL,
  cid_valid       BOOLEAN NOT NULL,
  cid_normalized  TEXT,
  minted_at       TIMESTAMPTZ NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL,
  from_ledger     INTEGER,
  to_ledger       INTEGER
);

ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS ipfs_cid_raw TEXT;
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS cid_valid BOOLEAN;
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS cid_normalized TEXT;
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS from_ledger INTEGER;
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS to_ledger INTEGER;
ALTER TABLE portfolios ALTER COLUMN ipfs_cid DROP NOT NULL;
-- Only rows written before ipfs_cid_raw existed need the backfill.
UPDATE portfolios SET ipfs_cid_raw = ipfs_cid, cid_valid = cid_normalized IS NOT NULL,
  ipfs_cid = cid_normalized
 WHERE ipfs_cid_raw IS NULL;
ALTER TABLE portfolios ALTER COLUMN ipfs_cid_raw SET NOT NULL;
ALTER TABLE portfolios ALTER COLUMN cid_valid SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_portfolios_minted_at ON portfolios (minted_at, owner);
CREATE INDEX IF NOT EXISTS idx_portfolios_updated_at ON portfolios (updated_at, owner);
CREATE INDEX IF NOT EXISTS idx_portfolios_cid_normalized ON portfolios (cid_normalized);

-- Version history for portfolio content (port_mint / port_upd / tmpl_set).
-- Version numbers are dense per owner and stable under replay: the handler
-- derives the next version from the current max inside the page transaction.
CREATE TABLE IF NOT EXISTS portfolio_versions (
  owner           TEXT NOT NULL,
  version         INTEGER NOT NULL,
  ipfs_cid        TEXT,
  ipfs_cid_raw    TEXT NOT NULL,
  cid_valid       BOOLEAN NOT NULL,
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

ALTER TABLE portfolio_versions ADD COLUMN IF NOT EXISTS ipfs_cid_raw TEXT;
ALTER TABLE portfolio_versions ADD COLUMN IF NOT EXISTS cid_valid BOOLEAN;
ALTER TABLE portfolio_versions ADD COLUMN IF NOT EXISTS cid_normalized TEXT;
ALTER TABLE portfolio_versions ADD COLUMN IF NOT EXISTS from_ledger INTEGER;
ALTER TABLE portfolio_versions ADD COLUMN IF NOT EXISTS to_ledger INTEGER;
ALTER TABLE portfolio_versions ALTER COLUMN ipfs_cid DROP NOT NULL;
-- Only rows written before ipfs_cid_raw existed need the backfill.
UPDATE portfolio_versions SET ipfs_cid_raw = ipfs_cid, cid_valid = cid_normalized IS NOT NULL,
  ipfs_cid = cid_normalized
 WHERE ipfs_cid_raw IS NULL;
ALTER TABLE portfolio_versions ALTER COLUMN ipfs_cid_raw SET NOT NULL;
ALTER TABLE portfolio_versions ALTER COLUMN cid_valid SET NOT NULL;

-- Version history for folder claims and template selections.
CREATE TABLE IF NOT EXISTS folder_versions (
  owner         TEXT NOT NULL,
  from_ledger   INTEGER NOT NULL,
  to_ledger     INTEGER,
  name          TEXT,
  template_id   BIGINT,
  PRIMARY KEY (owner, from_ledger),
  CHECK (to_ledger IS NULL OR to_ledger > from_ledger)
);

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
  last_event_id  TEXT NOT NULL
);

ALTER TABLE admins ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS added_by TEXT;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS added_event_id TEXT;

-- Where each row came from: the network and contract of its last event.
ALTER TABLE folders ADD COLUMN IF NOT EXISTS network TEXT NOT NULL DEFAULT '';
ALTER TABLE folders ADD COLUMN IF NOT EXISTS contract_id TEXT;
ALTER TABLE templates ADD COLUMN IF NOT EXISTS network TEXT NOT NULL DEFAULT '';
ALTER TABLE templates ADD COLUMN IF NOT EXISTS contract_id TEXT;
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS network TEXT NOT NULL DEFAULT '';
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS contract_id TEXT;

-- Every admin change (init / adm_add / adm_rm), keyed by event id.
CREATE TABLE IF NOT EXISTS admin_changes (
  event_id  TEXT PRIMARY KEY,
  ledger    INTEGER NOT NULL,
  action    TEXT NOT NULL CHECK (action IN ('init', 'add', 'remove')),
  actor     TEXT,
  target    TEXT NOT NULL,
  at        TIMESTAMPTZ NOT NULL
);

-- Every portfolio ownership change (port_xfer), keyed by event id.
CREATE TABLE IF NOT EXISTS ownership_history (
  event_id        TEXT PRIMARY KEY,
  portfolio_id    BIGINT NOT NULL,
  from_owner      TEXT NOT NULL,
  to_owner        TEXT NOT NULL,
  ledger          INTEGER NOT NULL,
  transferred_at  TIMESTAMPTZ NOT NULL
);

-- Membership as of the end of `p_ledger`: the last change per address at or
-- before that ledger. Current members are the rows whose action is not 'remove'.
CREATE OR REPLACE FUNCTION admins_at_ledger(p_ledger INTEGER)
RETURNS TABLE (address TEXT, ledger INTEGER, action TEXT, actor TEXT, at TIMESTAMPTZ)
LANGUAGE SQL STABLE AS $$
  SELECT DISTINCT ON (c.target) c.target, c.ledger, c.action, c.actor, c.at
    FROM admin_changes c
   WHERE c.ledger <= p_ledger
   ORDER BY c.target, c.ledger DESC, c.event_id DESC;
$$;

-- Domain invariants. Added separately so an existing database picks them up.
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT * FROM (VALUES
      ('folders', 'folders_owner_strkey', $c$owner ~ '^[GC][A-Z2-7]{55}$'$c$),
      ('folders', 'folders_name_length', $c$char_length(name) BETWEEN 1 AND 128$c$),
      ('folders', 'folders_name_charset', $c$name ~ '^[[:alnum:]._-]*$'$c$),
      ('folders', 'folders_template_id_u32', $c$template_id BETWEEN 0 AND 4294967295$c$),
      ('templates', 'templates_id_u32', $c$id BETWEEN 0 AND 4294967295$c$),
      ('templates', 'templates_metadata_uri_nonempty', $c$metadata_uri <> ''$c$),
      ('admins', 'admins_address_strkey', $c$address ~ '^[GC][A-Z2-7]{55}$'$c$),
      ('contract_events', 'contract_events_ledger_positive', $c$ledger > 0$c$)
    ) AS t(tbl, name, expr)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = c.name AND conrelid = c.tbl::regclass
    ) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s)', c.tbl, c.name, c.expr);
    END IF;
  END LOOP;
END
$$;

-- Indexer cursor and status, written in the same transaction as event data.
-- `version` is bumped by every write; a page only commits its cursor if the
-- version it read is still current, so a concurrent `reset-cursor` wins.
CREATE TABLE IF NOT EXISTS indexer_state (
  network     TEXT NOT NULL DEFAULT '',
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  version     BIGINT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (network, key)
);

-- Every retention/config/manual gap: ledgers that were never indexed.
-- `filled_at` is set by an operator once the range has been backfilled.
CREATE TABLE IF NOT EXISTS index_gaps (
  id           BIGSERIAL PRIMARY KEY,
  reason       TEXT NOT NULL CHECK (reason IN ('retention', 'config', 'manual')),
  missed_from  INTEGER NOT NULL,
  missed_to    INTEGER NOT NULL,
  resumed_at   INTEGER NOT NULL,
  filled_at    TIMESTAMPTZ,
  detected_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (missed_from <= missed_to)
);

CREATE INDEX IF NOT EXISTS idx_index_gaps_open
  ON index_gaps (missed_from) WHERE filled_at IS NULL;

-- Enriched transactions: one row per tx_hash seen in contract_events, filled by
-- the enrichment worker from RPC getTransaction (source account, fee, memo).
CREATE TABLE IF NOT EXISTS transactions (
  hash            TEXT PRIMARY KEY,
  ledger          INTEGER,
  source_account  TEXT,
  fee_charged     BIGINT,
  max_fee         BIGINT,
  memo_type       TEXT,
  memo            TEXT,
  successful      BOOLEAN,
  fee_bump        BOOLEAN NOT NULL DEFAULT FALSE,
  muxed_source    TEXT,
  envelope_xdr    TEXT,
  enriched_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_transactions_ledger ON transactions (ledger);

-- Transactional outbox: one row per (applied event, subscriber), written in the
-- page transaction and delivered by src/outbox/dispatcher.ts.
CREATE TABLE IF NOT EXISTS outbox (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  TEXT NOT NULL UNIQUE,
  event_id         TEXT NOT NULL,
  subscriber       TEXT NOT NULL,
  payload          JSONB NOT NULL,
  state            TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'dead')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 5,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until     TIMESTAMPTZ,
  locked_by        TEXT,
  last_error       TEXT,
  delivered_at     TIMESTAMPTZ,
  dead_at          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox (next_attempt_at, created_at) WHERE state = 'pending';

-- Pin status of each CID the indexer has seen (src/ipfs/reconcile.ts).
CREATE TABLE IF NOT EXISTS ipfs_cid_status (
  cid              TEXT PRIMARY KEY,
  status           TEXT NOT NULL CHECK (status IN ('pinned', 'unavailable')),
  last_checked_at  TIMESTAMPTZ,
  last_error       TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_check_at    TIMESTAMPTZ
);

-- Abuse control: per-client daily upload usage and blocked content hashes
-- (src/middleware/uploadQuota.ts, src/cli/abuse.ts).
CREATE TABLE IF NOT EXISTS upload_usage (
  client_hash     TEXT NOT NULL,
  day             DATE NOT NULL,
  bytes_uploaded  BIGINT NOT NULL DEFAULT 0,
  file_count      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (client_hash, day)
);

CREATE TABLE IF NOT EXISTS content_blocklist (
  content_hash  TEXT PRIMARY KEY,
  reason        TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE indexer_state SET (autovacuum_vacuum_threshold = 20, autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_threshold = 20, autovacuum_analyze_scale_factor = 0.05);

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

-- Rolling read-model digest, one row per ledger that changed the read model.
-- See docs/architecture.md#read-model-digest.
CREATE TABLE IF NOT EXISTS ledger_digests (
  ledger  INTEGER PRIMARY KEY,
  digest  TEXT NOT NULL,
  events  INTEGER NOT NULL
);

-- Exact row counts for the listing endpoints, maintained by the triggers below
-- in the same transaction as the read model.
CREATE TABLE IF NOT EXISTS read_model_counts (
  table_name  TEXT PRIMARY KEY,
  value       BIGINT NOT NULL
);

CREATE OR REPLACE FUNCTION maintain_read_model_count() RETURNS TRIGGER AS $$
DECLARE
  delta BIGINT;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    UPDATE read_model_counts SET value = 0 WHERE table_name = TG_TABLE_NAME;
    RETURN NULL;
  END IF;
  SELECT count(*) INTO delta FROM changed_rows;
  IF delta > 0 THEN
    UPDATE read_model_counts
       SET value = value + CASE TG_OP WHEN 'INSERT' THEN delta ELSE -delta END
     WHERE table_name = TG_TABLE_NAME;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['folders', 'portfolios'] LOOP
    -- Seed once. The lock keeps rows from slipping in between count and triggers.
    IF NOT EXISTS (SELECT 1 FROM read_model_counts WHERE table_name = t) THEN
      EXECUTE format('LOCK TABLE %I IN SHARE ROW EXCLUSIVE MODE', t);
      EXECUTE format('INSERT INTO read_model_counts SELECT %L, count(*) FROM %I', t, t);
      EXECUTE format('CREATE OR REPLACE TRIGGER trg_count_insert AFTER INSERT ON %I REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION maintain_read_model_count()', t);
      EXECUTE format('CREATE OR REPLACE TRIGGER trg_count_delete AFTER DELETE ON %I REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION maintain_read_model_count()', t);
      EXECUTE format('CREATE OR REPLACE TRIGGER trg_count_truncate AFTER TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION maintain_read_model_count()', t);
    END IF;
  END LOOP;
END
$$;
