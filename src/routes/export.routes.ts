import { Router, Request, Response } from 'express';
import { Readable, Transform, pipeline } from 'node:stream';
import type { Pool, PoolClient } from 'pg';
import defaultPool from '../db/client';

export type ExportResource = 'folders' | 'portfolios' | 'templates';
export type ExportFormat = 'ndjson' | 'csv';

interface ResourceExportSpec {
  readonly query: string;
  readonly columns: readonly string[];
}

const RESOURCE_EXPORT_SPECS: Record<ExportResource, ResourceExportSpec> = {
  folders: {
    query: 'SELECT owner, name, template_id, claimed_at, updated_at FROM folders ORDER BY claimed_at ASC, owner ASC',
    columns: ['owner', 'name', 'template_id', 'claimed_at', 'updated_at'],
  },
  portfolios: {
    query:
      'SELECT token_id, owner, template_id, ipfs_cid, ipfs_cid_raw, cid_valid, minted_at, updated_at FROM portfolios ORDER BY minted_at ASC, token_id ASC',
    columns: ['token_id', 'owner', 'template_id', 'ipfs_cid', 'ipfs_cid_raw', 'cid_valid', 'minted_at', 'updated_at'],
  },
  templates: {
    query: 'SELECT id, metadata_uri, creator, registered_at FROM templates ORDER BY id ASC',
    columns: ['id', 'metadata_uri', 'creator', 'registered_at'],
  },
};

const DEFAULT_FETCH_BATCH_SIZE = 500;

/** Escape a single CSV cell per RFC 4180. */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = value instanceof Date ? value.toISOString() : String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/** Create a Transform stream that formats row objects as NDJSON or CSV. */
export function createExportFormatter(format: ExportFormat, columns: readonly string[]): Transform {
  let headerWritten = false;

  return new Transform({
    writableObjectMode: true,
    transform(row: Record<string, unknown>, _encoding, callback) {
      try {
        if (format === 'ndjson') {
          callback(null, `${JSON.stringify(row)}\n`);
          return;
        }

        let chunk = '';
        if (!headerWritten) {
          chunk += `${columns.join(',')}\n`;
          headerWritten = true;
        }
        chunk += `${columns.map((col) => escapeCsvCell(row[col])).join(',')}\n`;
        callback(null, chunk);
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
    flush(callback) {
      if (format === 'csv' && !headerWritten) {
        headerWritten = true;
        callback(null, `${columns.join(',')}\n`);
        return;
      }
      callback();
    },
  });
}

/** Negotiate export format from the `Accept` header. */
export function negotiateExportFormat(acceptHeader: string | undefined): ExportFormat | null {
  if (!acceptHeader || acceptHeader.trim() === '' || acceptHeader.includes('*/*')) {
    return 'ndjson';
  }
  const lower = acceptHeader.toLowerCase();
  const ndjsonIdx = lower.indexOf('application/x-ndjson');
  const csvIdx = lower.indexOf('text/csv');

  if (ndjsonIdx === -1 && csvIdx === -1) return null;
  if (ndjsonIdx !== -1 && (csvIdx === -1 || ndjsonIdx <= csvIdx)) return 'ndjson';
  return 'csv';
}

function getClientKey(req: Request): string {
  const apiKey = req.header('x-api-key');
  if (apiKey && apiKey.trim().length > 0) return `key:${apiKey.trim()}`;
  return `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
}

export interface ExportRoutesDeps {
  db?: Pick<Pool, 'connect'>;
  batchSize?: number;
}

/**
 * Create `/exports` routes supporting streaming NDJSON and CSV exports
 * backed by a PostgreSQL server-side cursor inside a REPEATABLE READ transaction.
 */
export function createExportRoutes(deps: ExportRoutesDeps = {}): Router {
  const router = Router();
  const db = deps.db ?? defaultPool;
  const batchSize = deps.batchSize ?? DEFAULT_FETCH_BATCH_SIZE;
  const activeClients = new Set<string>();

  router.get('/:resource', async (req: Request, res: Response) => {
    const resourceParam = req.params.resource;
    if (
      resourceParam !== 'folders' &&
      resourceParam !== 'portfolios' &&
      resourceParam !== 'templates'
    ) {
      res.status(404).json({
        error: `Unknown export resource '${resourceParam}'. Supported resources: folders, portfolios, templates`,
      });
      return;
    }

    const format = negotiateExportFormat(req.header('accept'));
    if (!format) {
      res.status(406).json({
        error: 'Unsupported Accept header. Supported media types: application/x-ndjson, text/csv',
      });
      return;
    }

    const clientKey = getClientKey(req);
    if (activeClients.has(clientKey)) {
      res.setHeader('Retry-After', '5');
      res.status(429).json({
        error: 'Concurrent export limit exceeded (maximum 1 active export per client)',
      });
      return;
    }

    activeClients.add(clientKey);
    const spec = RESOURCE_EXPORT_SPECS[resourceParam];
    const cursorName = 'export_cursor';
    let client: PoolClient | null = null;
    let cleanedUp = false;
    let aborted = false;

    const cleanup = async (destroyClient = false) => {
      if (cleanedUp) return;
      cleanedUp = true;
      activeClients.delete(clientKey);

      if (client) {
        const pgClient = client;
        client = null;
        try {
          if (!destroyClient) {
            await pgClient.query('ROLLBACK').catch(() => undefined);
          }
        } finally {
          pgClient.release(destroyClient);
        }
      }
    };

    try {
      client = await db.connect();
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');

      const ledgerResult = await client.query<{ value: string }>(
        `SELECT value FROM indexer_state WHERE key = 'lastLedger'`,
      );
      const indexedLedger = ledgerResult.rows[0]?.value ?? '0';

      await client.query(`DECLARE ${cursorName} NO SCROLL CURSOR FOR ${spec.query}`);

      res.status(200);
      res.setHeader(
        'Content-Type',
        format === 'ndjson' ? 'application/x-ndjson; charset=utf-8' : 'text/csv; charset=utf-8',
      );
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Indexed-Ledger', indexedLedger);
      res.setHeader('Trailer', 'X-Indexed-Ledger');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${resourceParam}.${format === 'ndjson' ? 'ndjson' : 'csv'}"`,
      );

      let reading = false;
      const pgClient = client;

      const cursorStream = new Readable({
        objectMode: true,
        highWaterMark: batchSize,
        read() {
          if (reading || aborted) return;
          reading = true;
          pgClient
            .query(`FETCH ${batchSize} FROM ${cursorName}`)
            .then((result) => {
              reading = false;
              if (aborted) return;
              if (result.rows.length === 0) {
                this.push(null);
                return;
              }
              for (const row of result.rows) {
                this.push(row);
              }
            })
            .catch((err) => {
              reading = false;
              if (!aborted) {
                this.destroy(err instanceof Error ? err : new Error(String(err)));
              }
            });
        },
      });

      const formatter = createExportFormatter(format, spec.columns);

      req.on('close', () => {
        if (!res.writableEnded) {
          aborted = true;
          cursorStream.destroy();
          formatter.destroy();
          void cleanup(true);
        }
      });

      await new Promise<void>((resolve) => {
        pipeline(cursorStream, formatter, res, () => {
          if (!aborted && !res.writableEnded) {
            try {
              res.addTrailers({ 'X-Indexed-Ledger': indexedLedger });
            } catch {
              // Trailers may not be supported on non-chunked or HTTP/1.0 responses.
            }
          }
          void cleanup(aborted).finally(resolve);
        });
      });
    } catch (err) {
      await cleanup(true);
      if (!res.headersSent) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Export failed',
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return router;
}

export default createExportRoutes;
