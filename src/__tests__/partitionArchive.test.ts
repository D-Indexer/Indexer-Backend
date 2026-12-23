import { partitionRange } from '../indexer/partitionArchive';
import { archivePartitionsBefore, restorePartition, verifyPartitionArchive } from '../indexer/partitionArchive';
import { Pool } from 'pg';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

describe('contract event partition archives', () => {
  it('derives the ledger range from the managed partition name', () => {
    expect(partitionRange('contract_events_p2000000')).toEqual({ fromLedger: 2_000_000, toLedger: 3_000_000 });
  });

  it('rejects arbitrary identifiers before SQL interpolation', () => {
    expect(() => partitionRange('contract_events_p1; DROP TABLE folders')).toThrow('Invalid contract event partition name');
  });
});

const databaseUrl = process.env['TEST_DATABASE_URL'];
const describeWithDatabase = databaseUrl ? describe : describe.skip;

describeWithDatabase('partition archive PostgreSQL round trip', () => {
  it('archives and restores rows and rejects a tampered archive', async () => {
    const schema = `archive_test_${randomUUID().replace(/-/g, '')}`;
    const admin = new Pool({ connectionString: databaseUrl });
    const db = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    const directory = await mkdtemp(join(tmpdir(), 'partition-archive-'));
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await db.query('CREATE TABLE contract_events (id text NOT NULL, ledger integer NOT NULL, payload jsonb, PRIMARY KEY (ledger,id)) PARTITION BY RANGE (ledger)');
      await db.query('CREATE TABLE contract_events_p0 PARTITION OF contract_events FOR VALUES FROM (0) TO (1000000)');
      await db.query('INSERT INTO contract_events VALUES ($1,$2,$3),($4,$5,$6)', ['a', 10, { x: 1 }, 'b', 20, { x: 2 }]);
      const before = await db.query('SELECT * FROM contract_events ORDER BY ledger,id');
      const manifests = await archivePartitionsBefore(db, 1_000_000, directory);
      expect(manifests).toHaveLength(1);
      expect((await db.query('SELECT * FROM contract_events')).rows).toHaveLength(0);
      expect(await restorePartition(db, manifests[0]!)).toBe(2);
      const after = await db.query('SELECT * FROM contract_events ORDER BY ledger,id');
      expect(after.rows).toEqual(before.rows);

      const manifest = await verifyPartitionArchive(manifests[0]!);
      const archivePath = join(directory, manifest.dataFile);
      const bytes = await readFile(archivePath);
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
      await writeFile(archivePath, bytes);
      await expect(verifyPartitionArchive(manifests[0]!)).rejects.toThrow('checksum mismatch');
    } finally {
      await db.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
