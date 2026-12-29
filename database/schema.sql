-- Folder indexer schema. Idempotent: safe to apply on every start.
-- Source of truth for both `npm run db:migrate` and the docker-compose Postgres init.
-- Tables mirror the events in Indexer-Contract docs/EVENTS.md.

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
  toid              BIGINT,
  tx_order          INTEGER,
  op_order          INTEGER,
  event_index       INTEGER,
  ledger_closed_at  TIMESTAMPTZ NOT NULL,
  tx_hash           TEXT NOT NULL,
  contract_id       TEXT NOT NULL,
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

ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS toid BIGINT;
ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS tx_order INTEGER;
ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS op_order INTEGER;
ALTER TABLE contract_events ADD COLUMN IF NOT EXISTS event_index INTEGER;

-- Safety net: rows whose ledger has no dedicated partition land here.
CREATE TABLE IF NOT EXISTS contract_events_default
  PARTITION OF contract_events DEFAULT;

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
CREATE INDEX IF NOT EXISTS idx_portfolios_minted_at ON portfolios (minted_at, owner);
CREATE INDEX IF NOT EXISTS idx_portfolios_updated_at ON portfolios (updated_at, owner);

-- tmpl_reg
CREATE TABLE IF NOT EXISTS templates (
  id             BIGINT PRIMARY KEY,
  metadata_uri   TEXT NOT NULL,
  creator        TEXT,
  registered_at  TIMESTAMPTZ NOT NULL,
  last_event_id  TEXT NOT NULL
);
ALTER TABLE templates ADD COLUMN IF NOT EXISTS from_ledger INTEGER;
ALTER TABLE templates ADD COLUMN IF NOT EXISTS to_ledger INTEGER;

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

-- init / adm_add / adm_rm. `removed_at` is set by adm_rm instead of deleting the
-- row, so the removal keeps its provenance and a stale adm_add can't resurrect it.
CREATE TABLE IF NOT EXISTS admins (
  address        TEXT PRIMARY KEY,
  added_at       TIMESTAMPTZ NOT NULL,
  removed_at     TIMESTAMPTZ,
  last_event_id  TEXT NOT NULL
);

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
UPDATE portfolios SET ipfs_cid_raw = COALESCE(ipfs_cid_raw, ipfs_cid),
  cid_valid = COALESCE(cid_valid, cid_normalized IS NOT NULL),
  ipfs_cid = cid_normalized;
ALTER TABLE portfolios ALTER COLUMN ipfs_cid_raw SET NOT NULL;
ALTER TABLE portfolios ALTER COLUMN cid_valid SET NOT NULL;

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

ALTER TABLE portfolio_versions ADD COLUMN IF NOT EXISTS ipfs_cid_raw TEXT;
ALTER TABLE portfolio_versions ADD COLUMN IF NOT EXISTS cid_valid BOOLEAN;
ALTER TABLE portfolio_versions ALTER COLUMN ipfs_cid DROP NOT NULL;
UPDATE portfolio_versions SET ipfs_cid_raw = COALESCE(ipfs_cid_raw, ipfs_cid),
  cid_valid = COALESCE(cid_valid, cid_normalized IS NOT NULL),
  ipfs_cid = cid_normalized;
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

-- Precomputed portfolio-card projection: every display field needed to render a
-- portfolio card or page, keyed by owner, so hot reads are a single-row index
-- lookup instead of a multi-table join. Maintained inside the page transaction
-- by the indexer projection (and by the moderation CLI for visibility), and
-- fully rebuildable from the read model via
-- `folderctl projections rebuild portfolio_cards`.
--
-- `version` is bumped on every projection write and is used for ETags.
CREATE TABLE IF NOT EXISTS portfolio_cards (
  owner              TEXT PRIMARY KEY,
  folder_name        TEXT,
  template_id        BIGINT,
  template_metadata_uri TEXT,
  template_creator   TEXT,
  ipfs_cid           TEXT,
  cid_normalized     TEXT,
  minted_at          TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ,
  hidden             BOOLEAN NOT NULL DEFAULT FALSE,
  hidden_at          TIMESTAMPTZ,
  version            BIGINT NOT NULL DEFAULT 1,
  projected_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Listing orderings served straight from the projection.
CREATE INDEX IF NOT EXISTS idx_portfolio_cards_minted_at
  ON portfolio_cards (minted_at, owner);
CREATE INDEX IF NOT EXISTS idx_portfolio_cards_updated_at
  ON portfolio_cards (updated_at, owner);
-- Visible-only listing index (moderation filter applied in the index).
CREATE INDEX IF NOT EXISTS idx_portfolio_cards_visible_minted_at
  ON portfolio_cards (minted_at, owner) WHERE hidden = FALSE;
CREATE INDEX IF NOT EXISTS idx_portfolio_cards_visible_updated_at
  ON portfolio_cards (updated_at, owner) WHERE hidden = FALSE;
-- Reverse CID lookup from the projection.
CREATE INDEX IF NOT EXISTS idx_portfolio_cards_cid_normalized
  ON portfolio_cards (cid_normalized) WHERE cid_normalized IS NOT NULL;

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

-- Membership as of the end of `ledger`: the last change per address at or
-- before that ledger, keeping only addresses whose last change was an add.
CREATE OR REPLACE VIEW admins_at_ledger AS
SELECT DISTINCT ON (target) target AS address, ledger, action, actor, at
FROM admin_changes
WHERE ledger <= $1
ORDER BY target, ledger DESC, event_id DESC;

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

-- Marks the provenance of the indexed dataset: 'testnet' for real chain data,
-- 'synthetic' for databases populated by `folderctl dev seed`. The API and
-- `folderctl doctor` surface this so seeded stacks are never mistaken for real.
ALTER TABLE indexer_state
  ADD COLUMN IF NOT EXISTS dataset TEXT NOT NULL DEFAULT 'testnet';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'indexer_state_dataset_check'
  ) THEN
    ALTER TABLE indexer_state
      ADD CONSTRAINT indexer_state_dataset_check
      CHECK (dataset IN ('testnet', 'synthetic'));
  END IF;
END
$$;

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

-- Image rendition cache. Keyed by the source CID plus the rendition settings
-- (width, format, quality) so repeated uploads of the same image reuse the
-- already-pinned renditions instead of regenerating them. `rendition_cid` is
-- deterministic for a given source CID and settings.
CREATE TABLE IF NOT EXISTS image_renditions (
  source_cid     TEXT NOT NULL,
  width          INTEGER NOT NULL CHECK (width > 0),
  format         TEXT NOT NULL CHECK (format IN ('webp', 'avif')),
  quality        INTEGER NOT NULL CHECK (quality > 0 AND quality <= 100),
  rendition_cid  TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (source_cid, width, format, quality)
);

CREATE INDEX IF NOT EXISTS idx_image_renditions_source_cid
  ON image_renditions (source_cid);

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

-- ---------------------------------------------------------------------------
-- Off-chain personal data (issue #427)
--
-- Data map of every table/sink that can hold personal data. The privacy CLI
-- (`folderctl privacy export|erase --subject <ip|account|email>`) walks this
-- inventory; keep it in sync with src/cli/privacy.ts and docs/operations.md.
--
--   request_logs        ip, account, path, user_agent        (expires_at)
--   upload_records      uploader_ip, uploader_account, filename (expires_at)
--   quota_records       account, ip                          (expires_at)
--   abuse_records       account, ip, detail
--   api_keys            contact_email, account
--   webhook_subscribers url, contact_email, account
--
-- Erasure deletes or pseudonymises matching rows and records an audit entry
-- that never contains the erased values themselves.
-- ---------------------------------------------------------------------------

-- HTTP request logs. IP-bearing rows expire automatically after the
-- configured retention period (PRIVACY_IP_RETENTION_DAYS).
CREATE TABLE IF NOT EXISTS request_logs (
  id           BIGSERIAL PRIMARY KEY,
  ip           TEXT,
  account      TEXT,
  method       TEXT,
  path         TEXT,
  status       INTEGER,
  user_agent   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_request_logs_ip ON request_logs (ip) WHERE ip IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_request_logs_account ON request_logs (account) WHERE account IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_request_logs_expires_at ON request_logs (expires_at) WHERE expires_at IS NOT NULL;

-- Upload records: uploader IP or account plus the original filename.
CREATE TABLE IF NOT EXISTS upload_records (
  id                BIGSERIAL PRIMARY KEY,
  uploader_ip       TEXT,
  uploader_account  TEXT,
  filename          TEXT,
  cid               TEXT,
  size_bytes        BIGINT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_upload_records_ip ON upload_records (uploader_ip) WHERE uploader_ip IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_upload_records_account ON upload_records (uploader_account) WHERE uploader_account IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_upload_records_expires_at ON upload_records (expires_at) WHERE expires_at IS NOT NULL;

-- Per-subject quota accounting, keyed by account and/or IP.
CREATE TABLE IF NOT EXISTS quota_records (
  id           BIGSERIAL PRIMARY KEY,
  account      TEXT,
  ip           TEXT,
  window_start TIMESTAMPTZ NOT NULL,
  used         BIGINT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_quota_records_account ON quota_records (account) WHERE account IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_quota_records_ip ON quota_records (ip) WHERE ip IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_quota_records_expires_at ON quota_records (expires_at) WHERE expires_at IS NOT NULL;

-- Abuse / rate-limit records. `detail` is free-form and may embed personal data.
CREATE TABLE IF NOT EXISTS abuse_records (
  id           BIGSERIAL PRIMARY KEY,
  account      TEXT,
  ip           TEXT,
  reason       TEXT,
  detail       TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_abuse_records_account ON abuse_records (account) WHERE account IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_abuse_records_ip ON abuse_records (ip) WHERE ip IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_abuse_records_expires_at ON abuse_records (expires_at) WHERE expires_at IS NOT NULL;

-- API keys carry contact details for the key owner.
CREATE TABLE IF NOT EXISTS api_keys (
  id             BIGSERIAL PRIMARY KEY,
  key_hash       TEXT UNIQUE NOT NULL,
  account        TEXT,
  contact_email  TEXT,
  label          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_api_keys_account ON api_keys (account) WHERE account IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_api_keys_contact_email ON api_keys (contact_email) WHERE contact_email IS NOT NULL;

-- Webhook subscribers: delivery URL plus contact details.
CREATE TABLE IF NOT EXISTS webhook_subscribers (
  id             BIGSERIAL PRIMARY KEY,
  account        TEXT,
  contact_email  TEXT,
  url            TEXT NOT NULL,
  secret         TEXT,
  active         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_webhook_subscribers_account ON webhook_subscribers (account) WHERE account IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_webhook_subscribers_contact_email ON webhook_subscribers (contact_email) WHERE contact_email IS NOT NULL;

-- Audit trail for privacy export/erase actions. `subject_hash` is a salted
-- hash of the subject so the audit log itself never stores the erased value.
-- `tables_touched` maps table name -> affected row count.
CREATE TABLE IF NOT EXISTS privacy_audit (
  id             BIGSERIAL PRIMARY KEY,
  subject_hash   TEXT NOT NULL,
  action         TEXT NOT NULL CHECK (action IN ('export', 'erase', 'expire')),
  tables_touched JSONB NOT NULL DEFAULT '{}'::jsonb,
  counts         JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_privacy_audit_subject_hash ON privacy_audit (subject_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_privacy_audit_created_at ON privacy_audit (created_at DESC);

-- LZ4 TOAST compression for the large event payload columns.
--
-- `value_xdr`, `topic_xdr` and `data` are the bulk of every row and compress
-- well (XDR is repetitive, JSONB is text). LZ4 is much cheaper to decompress
-- than the default pglz, which matters because replay reads these columns
-- back for every event. The setting is a per-column storage attribute, so it
-- only affects rows written after it is applied; existing rows keep their
-- current compression until the table is rewritten (see docs/operations.md,
-- "LZ4 TOAST compression").
--
-- Servers built without LZ4 (Postgres < 14, or a build without
-- --with-lz4) reject `SET COMPRESSION lz4` with `feature_not_supported`.
-- The DO block probes for support first and falls back to the default with a
-- NOTICE instead of failing the migration, so the same schema applies on both
-- variants.
DO $$
BEGIN
  -- Probe with the first column: on a build without the codec this raises
  -- `feature_not_supported` (0A000) and the whole block is skipped.
  EXECUTE 'ALTER TABLE contract_events ALTER COLUMN value_xdr SET COMPRESSION lz4';
  EXECUTE 'ALTER TABLE contract_events ALTER COLUMN topic_xdr SET COMPRESSION lz4';
  EXECUTE 'ALTER TABLE contract_events ALTER COLUMN data SET COMPRESSION lz4';
EXCEPTION WHEN feature_not_supported THEN
  RAISE NOTICE 'LZ4 TOAST compression unavailable on this server; contract_events payload columns keep the default (pglz) compression';
END;
$$;

-- Operator action audit log. Every row is chained to its predecessor by
-- `prev_hash` / `hash`, so editing or deleting a row breaks the chain and is
-- detected by `doctor audit-verify`.
CREATE TABLE IF NOT EXISTS operator_actions (
  id          BIGSERIAL PRIMARY KEY,
  action      TEXT NOT NULL,
  target      TEXT,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb,
  at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  prev_hash   TEXT,
  hash        TEXT
);

ALTER TABLE operator_actions ADD COLUMN IF NOT EXISTS prev_hash TEXT;
ALTER TABLE operator_actions ADD COLUMN IF NOT EXISTS hash TEXT;

-- Canonical serialisation of a row, used for hashing. Kept in SQL so the
-- trigger and `doctor audit-verify` compute identical digests.
CREATE OR REPLACE FUNCTION operator_action_canonical(
  p_id BIGINT,
  p_action TEXT,
  p_target TEXT,
  p_details JSONB,
  p_at TIMESTAMPTZ
) RETURNS TEXT AS $$
  SELECT concat_ws(
    '|',
    p_id::text,
    p_action,
    COALESCE(p_target, ''),
    COALESCE(p_details::text, '{}'),
    to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  );
$$ LANGUAGE sql IMMUTABLE;

-- Chain each new row onto the current head. A transaction-scoped advisory
-- lock serialises concurrent writers so the chain stays linear.
CREATE OR REPLACE FUNCTION operator_actions_chain() RETURNS TRIGGER AS $$
DECLARE
  head_hash TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('operator_actions_chain'));
  SELECT hash INTO head_hash FROM operator_actions ORDER BY id DESC LIMIT 1;
  NEW.prev_hash := head_hash;
  NEW.hash := encode(
    digest(
      COALESCE(head_hash, '') || operator_action_canonical(
        NEW.id, NEW.action, NEW.target, NEW.details, NEW.at
      ),
      'sha256'
    ),
    'hex'
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_operator_actions_chain ON operator_actions;
CREATE TRIGGER trg_operator_actions_chain
  BEFORE INSERT ON operator_actions
  FOR EACH ROW EXECUTE FUNCTION operator_actions_chain();
