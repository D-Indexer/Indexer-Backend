import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * Webhook signing-secret helpers: encryption at rest, rotation-aware signing
 * and verification (Standard Webhooks convention).
 *
 * Secrets are stored as `enc:v1:<iv>:<tag>:<ciphertext>` (base64url parts),
 * encrypted with AES-256-GCM using a 32-byte key supplied via
 * WEBHOOK_SECRETS_KEY_FILE (or WEBHOOK_SECRETS_KEY as raw hex/base64).
 * Plaintext values (legacy rows) are still accepted on read.
 */

const ENC_PREFIX = 'enc:v1:';

export interface WebhookSecretEntry {
  secret: string;
  /** ISO timestamp after which the secret is no longer used for signing. */
  expiresAt?: string | null;
}

/** Load the encryption key from `*_FILE` config (or the inline env var). */
export function loadWebhookSecretsKey(
  env: Record<string, string | undefined> = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): Buffer {
  const file = env.WEBHOOK_SECRETS_KEY_FILE?.trim();
  let raw = env.WEBHOOK_SECRETS_KEY?.trim() ?? '';
  if (file) {
    try {
      raw = readFile(file).trim();
    } catch {
      throw new Error('WEBHOOK_SECRETS_KEY_FILE could not be read');
    }
  }
  if (!raw) {
    throw new Error(
      'Webhook secret encryption key is not configured: set WEBHOOK_SECRETS_KEY_FILE',
    );
  }
  const key = /^[0-9a-fA-F]{64}$/.test(raw)
    ? Buffer.from(raw, 'hex')
    : Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error('Webhook secret encryption key must be 32 bytes (64 hex chars or base64)');
  }
  return key;
}

export function encryptSecret(secret: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return (
    ENC_PREFIX +
    [iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join(':')
  );
}

export function decryptSecret(stored: string, key: Buffer): string {
  if (!stored.startsWith(ENC_PREFIX)) return stored;
  const [ivPart, tagPart, dataPart] = stored.slice(ENC_PREFIX.length).split(':');
  if (!ivPart || !tagPart || dataPart === undefined) {
    throw new Error('Malformed encrypted webhook secret');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/** HMAC-SHA256(secret, `${timestamp}.${body}`) as lowercase hex. */
export function signPayload(secret: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/**
 * Build the `Webhook-Signature` header value for one or more secrets:
 * `v1,<sig1> v1,<sig2>` (Standard Webhooks convention).
 */
export function buildSignatureHeader(
  secrets: string[],
  timestamp: string,
  body: string,
): string {
  return secrets
    .filter((s) => s.length > 0)
    .map((s) => `v1,${signPayload(s, timestamp, body)}`)
    .join(' ');
}

/** Parse a `Webhook-Signature` header into its `v1` signatures. */
export function parseSignatureHeader(header: string): string[] {
  return header
    .split(/\s+/)
    .map((part) => part.trim())
    .filter((part) => part.startsWith('v1,'))
    .map((part) => part.slice(3))
    .filter((sig) => sig.length > 0);
}

/** True when any `v1` signature in the header matches one of the secrets. */
export function verifySignature(
  secrets: string[],
  timestamp: string,
  body: string,
  header: string,
): boolean {
  const provided = parseSignatureHeader(header);
  if (provided.length === 0) return false;
  for (const secret of secrets) {
    const expected = Buffer.from(signPayload(secret, timestamp, body), 'utf8');
    for (const sig of provided) {
      const candidate = Buffer.from(sig, 'utf8');
      if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Secrets that should be used for signing right now: the primary secret plus
 * any secondary secret whose overlap window has not expired.
 */
export function activeSigningSecrets(
  primary: string,
  secondary?: string | null,
  secondaryExpiresAt?: string | Date | null,
  now: number = Date.now(),
): string[] {
  const secrets = [primary];
  if (secondary) {
    const expires = secondaryExpiresAt ? new Date(secondaryExpiresAt).getTime() : null;
    if (expires === null || Number.isNaN(expires) || expires > now) {
      secrets.push(secondary);
    }
  }
  return secrets.filter((s) => s.length > 0);
}
