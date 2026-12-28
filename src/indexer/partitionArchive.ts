import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import type { Pool } from 'pg';

export interface PartitionArchiveManifest {
  format: 1;
  partition: string;
  fromLedger: number;
  toLedger: number;
  rowCount: number;
  sha256: string;
  dataFile: string;
}

export function partitionRange(name: string, span = 1_000_000): { fromLedger: number; toLedger: number } {
  const match = /^contract_events_p(\d+)$/.exec(name);
  if (!match) throw new Error(`Invalid contract event partition name: ${name}`);
  const fromLedger = Number(match[1]);
  if (!Number.isSafeInteger(fromLedger) || fromLedger < 0) throw new Error('Invalid partition ledger');
  return { fromLedger, toLedger: fromLedger + span };
}

export async function verifyPartitionArchive(manifestPath: string): Promise<PartitionArchiveManifest> {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as PartitionArchiveManifest;
  if (manifest.format !== 1 || !/^contract_events_p\d+$/.test(manifest.partition)) throw new Error('Unsupported partition archive manifest');
  const dataPath = join(dirname(manifestPath), manifest.dataFile);
  const hash = createHash('sha256');
  await pipeline(createReadStream(dataPath), hash);
  if (hash.digest('hex') !== manifest.sha256) throw new Error('Partition archive checksum mismatch');
  return manifest;
}

const identifier = (value: string) => `"${value.replace(/"/g, '""')}"`;

export async function archivePartition(pool: Pick<Pool, 'query'>, partition: string, directory: string): Promise<string> {
  const { fromLedger, toLedger } = partitionRange(partition);
  const attached = await pool.query<{ attached: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = to_regclass($1) AND inhparent = 'contract_events'::regclass) AS attached`, [partition]);
  if (!attached.rows[0]?.attached) throw new Error(`${partition} is not an attached contract_events partition`);
  await pool.query(`ALTER TABLE contract_events DETACH PARTITION ${identifier(partition)} CONCURRENTLY`);
  await mkdir(directory, { recursive: true });
  const dataFile = `${partition}.jsonl.gz`;
  const dataPath = join(directory, dataFile);
  let rowCount = 0;
  let previousLedger: number | null = null;
  let previousId: string | null = null;
  const hash = createHash('sha256');
  const hashStream = new Transform({ transform(chunk, _encoding, callback) { hash.update(chunk); callback(null, chunk); } });
  async function* jsonLines(): AsyncGenerator<Buffer> {
    for (;;) {
      const page = await pool.query<Record<string, unknown>>(
        `SELECT * FROM ${identifier(partition)}
          WHERE $1::integer IS NULL OR (ledger, id) > ($1::integer, $2::text)
          ORDER BY ledger, id LIMIT 2000`, [previousLedger, previousId]);
      if (page.rows.length === 0) return;
      for (const row of page.rows) {
        previousLedger = Number(row['ledger']); previousId = String(row['id']); rowCount++;
        yield Buffer.from(`${JSON.stringify(row)}\n`);
      }
    }
  }
  await pipeline(Readable.from(jsonLines()), createGzip(), hashStream, createWriteStream(dataPath, { flags: 'wx' }));
  const manifest: PartitionArchiveManifest = {
    format: 1,
    partition,
    fromLedger,
    toLedger,
    rowCount,
    sha256: hash.digest('hex'),
    dataFile,
  };
  const manifestPath = join(directory, `${partition}.manifest.json`);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { flag: 'wx' });
  await pool.query(`DROP TABLE ${identifier(partition)}`);
  return manifestPath;
}

export async function archivePartitionsBefore(
  pool: Pick<Pool, 'query'>,
  beforeLedger: number,
  directory: string,
): Promise<string[]> {
  if (!Number.isSafeInteger(beforeLedger) || beforeLedger <= 0) throw new Error('before-ledger must be a positive integer');
  const result = await pool.query<{ partition: string }>(
    `SELECT child.relname AS partition
       FROM pg_inherits i
       JOIN pg_class child ON child.oid = i.inhrelid
       JOIN pg_class parent ON parent.oid = i.inhparent
       JOIN pg_namespace n ON n.oid = parent.relnamespace
      WHERE parent.relname = 'contract_events' AND n.nspname = current_schema()
        AND child.relname ~ '^contract_events_p[0-9]+$'
      ORDER BY child.relname`,
  );
  const candidates = result.rows.map((row) => row.partition).filter((name) => partitionRange(name).toLedger <= beforeLedger);
  const manifests: string[] = [];
  for (const name of candidates) manifests.push(await archivePartition(pool, name, directory));
  return manifests;
}

export async function restorePartition(pool: Pick<Pool, 'query'>, manifestPath: string): Promise<number> {
  const manifest = await verifyPartitionArchive(manifestPath);
  const alreadyAttached = await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = to_regclass($1) AND inhparent = 'contract_events'::regclass) AS attached`, [manifest.partition]);
  if (alreadyAttached.rows[0]?.attached) throw new Error(`${manifest.partition} is already attached`);
  await pool.query(`CREATE TABLE ${identifier(manifest.partition)} (LIKE contract_events INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
  try {
    let count = 0;
    const input = createInterface({ input: createReadStream(join(dirname(manifestPath), manifest.dataFile)).pipe(createGunzip()), crlfDelay: Infinity });
    let batch: Record<string, unknown>[] = [];
    const insertBatch = async () => {
      for (const row of batch) {
      const columns = Object.keys(row);
      const values = columns.map((column) => row[column]);
      await pool.query(`INSERT INTO ${identifier(manifest.partition)} (${columns.map(identifier).join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, values);
        count++;
      }
      batch = [];
    };
    for await (const line of input) {
      if (!line) continue;
      batch.push(JSON.parse(line) as Record<string, unknown>);
      if (batch.length >= 250) await insertBatch();
    }
    await insertBatch();
    if (count !== manifest.rowCount) throw new Error('Partition archive row count mismatch');
    await pool.query(`ALTER TABLE contract_events ATTACH PARTITION ${identifier(manifest.partition)} FOR VALUES FROM (${manifest.fromLedger}) TO (${manifest.toLedger})`);
    return count;
  } catch (error) {
    await pool.query(`DROP TABLE IF EXISTS ${identifier(manifest.partition)}`).catch(() => undefined);
    throw error;
  }
}
