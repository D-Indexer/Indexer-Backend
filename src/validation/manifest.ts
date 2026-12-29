import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';

/**
 * Structured validation error returned by {@link validateManifest}.
 */
export interface ManifestValidationError {
  /** JSON Pointer-ish path to the offending field, e.g. `/tokens/0/symbol`. */
  path: string;
  /** Human readable description of the problem. */
  message: string;
}

/**
 * Result of validating a portfolio manifest.
 */
export interface ManifestValidationResult {
  valid: boolean;
  errors: ManifestValidationError[];
}

/**
 * Stable error codes reported for individual assets referenced by a manifest.
 */
export type AssetErrorCode =
  | 'ASSET_MISSING'
  | 'ASSET_NOT_PINNED'
  | 'ASSET_DENYLISTED'
  | 'ASSET_WRONG_TYPE';

/**
 * Per-asset validation report entry.
 */
export interface AssetValidationReport {
  /** JSON Pointer-ish path to the field referencing the CID. */
  path: string;
  /** The CID referenced by the manifest. */
  cid: string;
  /** Whether the asset passed all checks. */
  ok: boolean;
  /** Stable error code when `ok` is false. */
  code?: AssetErrorCode;
  /** Human readable description of the problem when `ok` is false. */
  message?: string;
}

/**
 * Result of validating a manifest including its referenced assets.
 */
export interface ManifestAssetValidationResult extends ManifestValidationResult {
  assets: AssetValidationReport[];
}

/**
 * Allowed asset kinds for manifest fields.
 */
export type AssetKind = 'image' | 'pdf' | 'any';

/**
 * A CID reference discovered while walking a manifest.
 */
export interface ManifestCidReference {
  path: string;
  cid: string;
  kind: AssetKind;
}

/**
 * Result of inspecting a single CID against the asset store.
 */
export interface CidInspection {
  /** Whether the CID is pinned locally. */
  pinned: boolean;
  /** Whether the CID is retrievable (within the configured timeout). */
  retrievable: boolean;
  /** Whether the CID is denylisted. */
  denylisted: boolean;
  /** Detected media type, when known (e.g. `image/png`, `application/pdf`). */
  mediaType?: string;
}

/**
 * Asset inspection backend used by {@link validateManifestAssets}.
 */
export interface AssetInspector {
  inspect(cid: string, timeoutMs: number): Promise<CidInspection>;
  /** Optional hook to protect assets from GC for a grace period. */
  protect?(cid: string, graceMs: number): Promise<void> | void;
}

/**
 * Options for {@link validateManifestAssets}.
 */
export interface ValidateManifestAssetsOptions {
  /** Inspector used to check each CID. */
  inspector: AssetInspector;
  /** Timeout (ms) for retrievability checks. Defaults to 5000. */
  timeoutMs?: number;
  /** Grace period (ms) for GC protection. Defaults to 15 minutes. */
  gcGraceMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_GC_GRACE_MS = 15 * 60 * 1000;

const CID_PATTERN = /^(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,}|z[1-9A-HJ-NP-Za-km-z]{48,})$/;

function isCidLike(value: string): boolean {
  return CID_PATTERN.test(value);
}

function kindForField(fieldName: string): AssetKind {
  const lower = fieldName.toLowerCase();
  if (lower.includes('pdf')) {
    return 'pdf';
  }
  if (
    lower.includes('image') ||
    lower.includes('img') ||
    lower.includes('thumbnail') ||
    lower.includes('avatar') ||
    lower.includes('logo') ||
    lower.includes('icon') ||
    lower.includes('banner') ||
    lower.includes('cover')
  ) {
    return 'image';
  }
  return 'any';
}

function isAllowedMediaType(kind: AssetKind, mediaType: string | undefined): boolean {
  if (kind === 'any') {
    return true;
  }
  if (!mediaType) {
    // Unknown media type cannot be proven wrong; treat as allowed.
    return true;
  }
  const lower = mediaType.toLowerCase();
  if (kind === 'image') {
    return lower.startsWith('image/');
  }
  if (kind === 'pdf') {
    return lower === 'application/pdf';
  }
  return true;
}

/**
 * Walks a manifest and collects every CID reference along with the field kind.
 */
export function collectManifestCidReferences(input: unknown): ManifestCidReference[] {
  const refs: ManifestCidReference[] = [];
  const seen = new Set<string>();

  const walk = (value: unknown, path: string, fieldName: string): void => {
    if (typeof value === 'string') {
      if (isCidLike(value)) {
        const key = `${path}::${value}`;
        if (!seen.has(key)) {
          seen.add(key);
          refs.push({ path, cid: value, kind: kindForField(fieldName) });
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}/${index}`, fieldName));
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        walk(child, `${path}/${key}`, key);
      }
    }
  };

  walk(input, '', '');
  return refs;
}

/**
 * Validates a manifest against its schema and then checks every referenced CID.
 *
 * Each referenced asset is checked for existence/retrievability, pinning,
 * denylisting and media type compatibility with its field. A per-asset report
 * with stable error codes is returned alongside schema errors. Validated assets
 * are protected from GC for a grace period when the inspector supports it.
 */
export async function validateManifestAssets(
  input: unknown,
  options: ValidateManifestAssetsOptions,
): Promise<ManifestAssetValidationResult> {
  const schemaResult = validateManifest(input);
  const errors: ManifestValidationError[] = [...schemaResult.errors];
  const assets: AssetValidationReport[] = [];

  if (!schemaResult.valid) {
    return { valid: false, errors, assets };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const gcGraceMs = options.gcGraceMs ?? DEFAULT_GC_GRACE_MS;
  const refs = collectManifestCidReferences(input);

  for (const ref of refs) {
    let inspection: CidInspection;
    try {
      inspection = await options.inspector.inspect(ref.cid, timeoutMs);
    } catch {
      inspection = { pinned: false, retrievable: false, denylisted: false };
    }

    if (inspection.denylisted) {
      assets.push({
        path: ref.path,
        cid: ref.cid,
        ok: false,
        code: 'ASSET_DENYLISTED',
        message: 'asset is denylisted',
      });
      continue;
    }

    if (!inspection.pinned && !inspection.retrievable) {
      assets.push({
        path: ref.path,
        cid: ref.cid,
        ok: false,
        code: 'ASSET_MISSING',
        message: 'asset is missing or not retrievable',
      });
      continue;
    }

    if (!inspection.pinned) {
      assets.push({
        path: ref.path,
        cid: ref.cid,
        ok: false,
        code: 'ASSET_NOT_PINNED',
        message: 'asset is retrievable but not pinned',
      });
      continue;
    }

    if (!isAllowedMediaType(ref.kind, inspection.mediaType)) {
      assets.push({
        path: ref.path,
        cid: ref.cid,
        ok: false,
        code: 'ASSET_WRONG_TYPE',
        message: `asset type ${inspection.mediaType} is not allowed for this field`,
      });
      continue;
    }

    assets.push({ path: ref.path, cid: ref.cid, ok: true });

    if (options.inspector.protect) {
      try {
        await options.inspector.protect(ref.cid, gcGraceMs);
      } catch {
        // GC protection is best-effort; do not fail validation.
      }
    }
  }

  for (const asset of assets) {
    if (!asset.ok) {
      errors.push({
        path: asset.path,
        message: `${asset.code}: ${asset.message ?? 'invalid asset'}`,
      });
    }
  }

  return { valid: errors.length === 0, errors, assets };
}

/**
 * Policy for evolving the portfolio manifest schema.
 *
 * - The schema is versioned by filename: `schemas/portfolio-manifest.v<N>.json`.
 * - `schemaVersion` in a manifest MUST be an integer matching the schema file it
 *   is validated against (e.g. `1` -> `portfolio-manifest.v1.json`).
 * - Backwards-compatible additions (new optional fields) MAY be introduced within
 *   the same major version, but consumers MUST ignore unknown fields.
 * - Breaking changes (removing/renaming fields, tightening types, making optional
 *   fields required) REQUIRE a new major version file (`v2`, `v3`, ...) and a new
 *   entry in `SUPPORTED_SCHEMA_VERSIONS`.
 * - Older versions remain supported until explicitly deprecated; deprecation is
 *   announced in `docs/api.md` and the version is removed from
 *   `SUPPORTED_SCHEMA_VERSIONS` only after a deprecation window.
 * - The frontend repo must be updated in lockstep when a new version is added.
 */
export const SCHEMA_VERSION_POLICY = {
  /** Current schema version emitted by tooling and accepted by default. */
  current: 1,
  /** All schema versions this service can validate. */
  supported: [1] as readonly number[],
  /** Filename pattern for versioned schema files. */
  filePattern: (version: number) => `portfolio-manifest.v${version}.json`,
} as const;

/** Schema versions this service can validate. */
export const SUPPORTED_SCHEMA_VERSIONS: readonly number[] = SCHEMA_VERSION_POLICY.supported;

/**
 * Schema files live in `<repo>/schemas` in source and in `/app/schemas` in the
 * bundled Docker image (`__dirname` is `dist/` there). Check the likely roots
 * so validation works in both layouts.
 */
function resolveSchemaDir(): string {
  const candidates = [
    join(__dirname, '..', '..', 'schemas'),
    join(__dirname, '..', 'schemas'),
    join(process.cwd(), 'schemas'),
  ];
  const found = candidates.find((dir) => existsSync(dir));
  return found ?? candidates[0];
}

const SCHEMA_DIR = resolveSchemaDir();

const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
  // Allow `$schema` draft 2020-12 declarations in the schema files.
  validateSchema: false,
});
addFormats(ajv);

const validatorCache = new Map<number, ValidateFunction>();

function loadSchema(version: number): ValidateFunction {
  const cached = validatorCache.get(version);
  if (cached) {
    return cached;
  }

  const schemaPath = join(SCHEMA_DIR, SCHEMA_VERSION_POLICY.filePattern(version));
  let schema: unknown;
  try {
    schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Unable to load portfolio manifest schema v${version} from ${schemaPath}: ${(err as Error).message}`
    );
  }

  const validate = ajv.compile(schema as object);
  validatorCache.set(version, validate);
  return validate;
}

function toPath(error: ErrorObject): string {
  const base = error.instancePath || '';
  if (error.keyword === 'required' && error.params && 'missingProperty' in error.params) {
    const missing = (error.params as { missingProperty: string }).missingProperty;
    return `${base}/${missing}`;
  }
  if (error.keyword === 'additionalProperties' && error.params && 'additionalProperty' in error.params) {
    const extra = (error.params as { additionalProperty: string }).additionalProperty;
    return `${base}/${extra}`;
  }
  return base || '/';
}

function toErrors(errors: ErrorObject[] | null | undefined): ManifestValidationError[] {
  if (!errors || errors.length === 0) {
    return [];
  }
  return errors.map((error) => ({
    path: toPath(error),
    message: error.message ?? 'is invalid',
  }));
}

/**
 * Returns true when the given value is a supported `schemaVersion`.
 */
export function isSupportedSchemaVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && SUPPORTED_SCHEMA_VERSIONS.includes(value);
}

/**
 * Asserts that `schemaVersion` is present and supported.
 *
 * Returns a structured error list (empty when valid) so callers can merge it
 * with schema validation errors.
 */
export function assertSupportedSchemaVersion(input: unknown): ManifestValidationError[] {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return [{ path: '/', message: 'must be an object' }];
  }

  const version = (input as Record<string, unknown>)['schemaVersion'];

  if (version === undefined) {
    return [{ path: '/schemaVersion', message: 'is required' }];
  }

  if (!isSupportedSchemaVersion(version)) {
    return [
      {
        path: '/schemaVersion',
        message: `must be one of the supported schema versions: ${SUPPORTED_SCHEMA_VERSIONS.join(', ')}`,
      },
    ];
  }

  return [];
}

/**
 * Validates a portfolio manifest against the versioned JSON schema.
 *
 * The schema version is read from the manifest's `schemaVersion` field. When the
 * version is missing or unsupported, a structured error is returned without
 * attempting schema validation.
 */
export function validateManifest(input: unknown): ManifestValidationResult {
  const versionErrors = assertSupportedSchemaVersion(input);
  if (versionErrors.length > 0) {
    return { valid: false, errors: versionErrors };
  }

  const version = (input as { schemaVersion: number }).schemaVersion;
  const validate = loadSchema(version);
  // The public HTTP format uses numeric versions and CID shorthand.
  const body = input as { items?: unknown };
  const valid = validate({
    ...body, schemaVersion: String(version),
    items: Array.isArray(body.items) ? body.items.map(entry => {
      if (!entry || typeof entry !== 'object' || !('cid' in entry) || 'uri' in entry) return entry;
      const {cid, ...rest} = entry;
      return { ...rest, uri: typeof cid === 'string' && cidSchema.safeParse(cid).success ? 'ipfs://' + cid : null };
    }) : body.items,
  });

  if (valid) {
    return { valid: true, errors: [] };
  }

  return { valid: false, errors: toErrors(validate.errors) };
}
