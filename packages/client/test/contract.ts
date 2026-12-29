/**
 * Compile-only contract test: the response shapes consumers rely on. When a
 * response loses a field or changes a type, `npm run typecheck` fails here.
 * Adding a field is not breaking. Edit this file only for an intended breaking
 * change, together with a new major version.
 */
import type { paths } from '../src/index.js';

type Ok<
  Path extends keyof paths,
  Method extends keyof paths[Path],
  Status extends number = 200,
> = paths[Path][Method] extends { responses: Record<Status, { content: { 'application/json': infer Body } }> }
  ? Body
  : never;

/** Resolves to `Actual` only if consumers written against `Expected` still work. */
type Provides<Expected, Actual extends Expected> = [Actual] extends [never] ? never : Actual;
/** `never` satisfies every constraint, so a removed endpoint has to be caught separately. */
type Present<T> = [T] extends [never] ? false : true;
type Check<T extends true> = T;

type Folder = {
  owner: string;
  name: string;
  templateId: number | null;
  claimedAt: string;
  updatedAt: string;
  archival?: { liveUntilLedger: number | null; archived: boolean };
  moderation?: { hidden: boolean; flagged?: boolean; reason?: string };
};
type Portfolio = {
  tokenId: number;
  owner: string;
  templateId: number;
  ipfsCid: string | null;
  ipfsCidRaw: string;
  cidValid: boolean;
  mintedAt: string;
  updatedAt: string;
  archival?: { liveUntilLedger: number | null; archived: boolean };
  moderation?: { hidden: boolean; flagged?: boolean; reason?: string };
  contentRemoved?: boolean;
};
type Template = {
  id: number;
  metadataUri: string;
  creator: string | null;
  registeredAt: string;
  archival?: { liveUntilLedger: number | null; archived: boolean };
};
type PortfolioVersion = {
  version: number;
  ipfsCid: string | null;
  templateId: number;
  ledger: number;
  at: string;
};
type ErrorBody = { error: string; message?: string; details?: unknown; requestId?: string };
type Dependency = { status: 'ok' | 'unreachable' | 'skipped'; latencyMs: number | null };

export type Contract = [
  Provides<{ name: string; status: string; docs: string }, Ok<'/', 'get'>>,
  Provides<
    {
      status: 'ok' | 'degraded' | 'shutting_down';
      db: 'ok' | 'unreachable';
      indexer: {
        status: string;
        stale: boolean;
        lagSeconds?: number | null;
        lastLedger: number | null;
        lastSuccessAt: string | null;
        lastError: string | null;
      };
      requestId: string;
    },
    Ok<'/health', 'get'>
  >,
  Provides<{ status: 'ok'; requestId: string }, Ok<'/health/live', 'get'>>,
  Provides<
    {
      status: 'ok' | 'degraded' | 'shutting_down';
      dependencies: { db: Dependency; ipfs: Dependency };
      requestId: string;
    },
    Ok<'/health/ready', 'get'>
  >,
  Provides<{ items: Folder[]; nextCursor: string | null }, Ok<'/folders', 'get'>>,
  Provides<Folder, Ok<'/folders/{address}', 'get'>>,
  Provides<Folder, Ok<'/folders/name/{name}', 'get'>>,
  Provides<Record<string, Folder | null>, Ok<'/folders/lookup', 'post'>>,
  Provides<{ items: Portfolio[]; nextCursor: string | null }, Ok<'/portfolios', 'get'>>,
  Provides<Portfolio, Ok<'/portfolios/{address}', 'get'>>,
  Provides<
    { versions: PortfolioVersion[]; nextCursor: string | null },
    Ok<'/portfolios/{address}/versions', 'get'>
  >,
  Provides<
    {
      cid: string;
      current: { owner: string; templateId: number; updatedAt: string }[];
      historical?: { owner: string; version: number; at: string }[];
    },
    Ok<'/portfolios/by-cid/{cid}', 'get'>
  >,
  Provides<Record<string, Portfolio | null>, Ok<'/portfolios/lookup', 'post'>>,
  Provides<{ valid: true; schemaVersion: number }, Ok<'/portfolios/validate', 'post'>>,
  Provides<
    { error: string; valid: false; errors: { path: string; message: string }[]; requestId: string },
    Ok<'/portfolios/validate', 'post', 422>
  >,
  Provides<Template[], Ok<'/templates', 'get'>>,
  Provides<Template, Ok<'/templates/{id}', 'get'>>,
  Provides<{ cid: string; size: number }, Ok<'/upload', 'post', 201>>,
  Provides<ErrorBody, Ok<'/folders/{address}', 'get', 400>>,
  Provides<ErrorBody, Ok<'/folders/{address}', 'get', 404>>,
];

// One `true` per entry above. An endpoint or status that disappears turns its entry into `false`.
type AllPresent<T extends unknown[]> = { [K in keyof T]: Present<T[K]> }[number];
export type NothingRemoved = Check<AllPresent<Contract>>;
