\set ON_ERROR_STOP on
INSERT INTO portfolio_versions(owner, version, ipfs_cid, template_id, at, from_ledger, to_ledger)
VALUES ('owner-range', 1, 'raw', 1, NOW(), 10, 20);

DO $$ BEGIN
  BEGIN
    INSERT INTO portfolio_versions(owner, version, ipfs_cid, template_id, at, from_ledger, to_ledger)
    VALUES ('owner-range', 2, 'raw', 1, NOW(), 15, 25);
    RAISE EXCEPTION 'overlapping portfolio range was accepted';
  EXCEPTION WHEN exclusion_violation THEN
    RAISE NOTICE 'overlapping portfolio range correctly rejected with SQLSTATE 23P01';
  END;
END $$;

INSERT INTO template_versions(id, version, metadata_uri, at, from_ledger, to_ledger)
VALUES (7, 1, 'uri:one', NOW(), 10, 20);
DO $$ BEGIN
  BEGIN
    INSERT INTO template_versions(id, version, metadata_uri, at, from_ledger, to_ledger)
    VALUES (7, 2, 'uri:two', NOW(), 15, 25);
    RAISE EXCEPTION 'overlapping template range was accepted';
  EXCEPTION WHEN exclusion_violation THEN
    RAISE NOTICE 'overlapping template range correctly rejected with SQLSTATE 23P01';
  END;
END $$;

INSERT INTO folder_versions(owner, name, at, from_ledger, to_ledger)
VALUES ('owner-folder-range', 'first', NOW(), 10, 20);
DO $$ BEGIN
  BEGIN
    INSERT INTO folder_versions(owner, name, at, from_ledger, to_ledger)
    VALUES ('owner-folder-range', 'second', NOW(), 15, 25);
    RAISE EXCEPTION 'overlapping folder range was accepted';
  EXCEPTION WHEN exclusion_violation THEN
    RAISE NOTICE 'overlapping folder range correctly rejected with SQLSTATE 23P01';
  END;
END $$;

INSERT INTO contract_event_keys(id, ledger) VALUES ('collision-e1', 1), ('collision-e2', 2);
INSERT INTO folders(owner, name, claimed_at, updated_at, last_event_id)
VALUES ('GOWNER1', 'Alice', NOW(), NOW(), 'collision-e1'),
       ('GOWNER2', 'Ａlice', NOW(), NOW(), 'collision-e2');

DO $$ BEGIN
  IF (SELECT count(*) FROM folder_name_collisions
       WHERE name_canonical = lower(normalize('Alice', NFKC))) <> 2 THEN
    RAISE EXCEPTION 'normalized name collision was not recorded for both owners';
  END IF;
  IF (SELECT count(*) FROM folders WHERE owner IN ('GOWNER1', 'GOWNER2')) <> 2 THEN
    RAISE EXCEPTION 'on-chain name collision unexpectedly removed a folder';
  END IF;
END $$;
