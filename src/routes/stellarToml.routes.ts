import { Router } from 'express';

export interface StellarTomlOptions {
  /** Absolute URL of the SEP-2 federation endpoint. */
  federationServer: string;
  networkPassphrase: string;
  orgName?: string;
  orgUrl?: string;
  orgEmail?: string;
  orgDescription?: string;
}

/**
 * SEP-1 stellar.toml
 *
 * Served at /.well-known/stellar.toml so wallets can discover the
 * federation server (SEP-2) for `.folder` names.
 *
 * Spec: https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0001.md
 */
function buildStellarToml(options: StellarTomlOptions): string {
  const lines: string[] = [];

  // Organisation info
  lines.push('# Stellar.toml for .folder names');
  lines.push('# SEP-1: https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0001.md');
  lines.push('');

  if (options.orgName) {
    lines.push(`ORG_NAME="${escapeTomlString(options.orgName)}"`);
  }
  if (options.orgUrl) {
    lines.push(`ORG_URL="${escapeTomlString(options.orgUrl)}"`);
  }
  if (options.orgEmail) {
    lines.push(`ORG_EMAIL="${escapeTomlString(options.orgEmail)}"`);
  }
  if (options.orgDescription) {
    lines.push(`ORG_DESCRIPTION="${escapeTomlString(options.orgDescription)}"`);
  }

  // Federation server (SEP-2)
  lines.push(`FEDERATION_SERVER="${escapeTomlString(options.federationServer)}"`);

  // Network passphrase
  lines.push(`NETWORK_PASSPHRASE="${escapeTomlString(options.networkPassphrase)}"`);

  lines.push('');
  return lines.join('\n');
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export function createStellarTomlRoutes(options: StellarTomlOptions): Router {
  const router = Router();
  const body = buildStellarToml(options);

  router.get('/.well-known/stellar.toml', (_req, res) => {
    // SEP-1 requires permissive CORS so browser-based wallets can fetch the toml.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).send(body);
  });

  return router;
}
