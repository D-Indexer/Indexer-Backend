-- Run against a disposable database with psql -f scripts/bench/append-only-indexes.sql.
-- Uses 10M rows so index size and scan latency reflect production-sized ranges.
\timing on
DROP TABLE IF EXISTS bench_append_only;
CREATE UNLOGGED TABLE bench_append_only (
  id BIGINT NOT NULL,
  ledger INTEGER NOT NULL,
  ledger_closed_at TIMESTAMPTZ NOT NULL,
  payload TEXT NOT NULL
);
INSERT INTO bench_append_only
SELECT n, n, TIMESTAMPTZ '2024-01-01 00:00:00+00' + n * INTERVAL '5 seconds', repeat('x', 32)
  FROM generate_series(1, 10000000) AS n;
ANALYZE bench_append_only;

-- Baseline B-tree index size and p95 range scan latency.
CREATE INDEX bench_append_only_btree ON bench_append_only (ledger, ledger_closed_at);
SELECT 'btree' AS method, pg_size_pretty(pg_relation_size('bench_append_only_btree')) AS index_size;
CREATE TEMP TABLE bench_latency(method TEXT, sample INTEGER, elapsed_ms DOUBLE PRECISION);
DO $$ DECLARE i INTEGER; t TIMESTAMPTZ; BEGIN
  FOR i IN 1..30 LOOP
    t := clock_timestamp();
    PERFORM count(*) FROM bench_append_only
     WHERE ledger BETWEEN 9000000 AND 9001000;
    INSERT INTO bench_latency VALUES ('btree', i, EXTRACT(EPOCH FROM clock_timestamp() - t) * 1000);
  END LOOP;
END $$;
DROP INDEX bench_append_only_btree;

-- Compare representative BRIN ranges. Query and row ordering remain identical.
DO $$ DECLARE ppr INTEGER; i INTEGER; t TIMESTAMPTZ; method TEXT; idx TEXT; size_text TEXT; BEGIN
  FOREACH ppr IN ARRAY ARRAY[32, 64, 128] LOOP
    method := 'brin_' || ppr;
    idx := 'bench_append_only_' || method;
    EXECUTE format('CREATE INDEX %I ON bench_append_only USING BRIN (ledger, ledger_closed_at) WITH (pages_per_range = %s)', idx, ppr);
    SELECT pg_size_pretty(pg_relation_size(idx::regclass)) INTO size_text;
    RAISE NOTICE '% index_size=%', method, size_text;
    FOR i IN 1..30 LOOP
      t := clock_timestamp();
      PERFORM count(*) FROM bench_append_only
       WHERE ledger BETWEEN 9000000 AND 9001000;
      INSERT INTO bench_latency VALUES (method, i, EXTRACT(EPOCH FROM clock_timestamp() - t) * 1000);
    END LOOP;
    EXECUTE format('DROP INDEX %I', idx);
  END LOOP;
END $$;

SELECT method, round(percentile_cont(0.95) WITHIN GROUP (ORDER BY elapsed_ms)::numeric, 3) AS p95_ms
  FROM bench_latency GROUP BY method ORDER BY method;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM bench_append_only WHERE ledger BETWEEN 9000000 AND 9001000;
DROP TABLE bench_append_only;
