import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import networks from '../config/networks.json';

/**
 * Request headers that can change the selected network. `X-Forwarded-Host` is
 * listed because `req.hostname` reads it when `trust proxy` is enabled. `Host`
 * is not: it is already part of the URL every cache keys on.
 */
const NETWORK_HEADERS = 'X-Stellar-Network, X-Forwarded-Host';

const NETWORK_ID_PATTERN = /^[0-9a-f]{64}$/i;

/** Network id used in the database and in cache keys: SHA-256 of the passphrase. */
export function networkId(passphrase: string): string {
  return createHash('sha256').update(passphrase).digest('hex');
}

/** Accepts a network name (`testnet`), a network id or a passphrase. */
function resolveNetwork(value: string): string {
  if (NETWORK_ID_PATTERN.test(value)) return value.toLowerCase();
  const profile = Object.entries(networks).find(([name]) => name === value.toLowerCase());
  return networkId(profile ? profile[1].networkPassphrase : value);
}

/**
 * Selects the network for a request and stores its id in `res.locals.network`.
 * Order: `?network=`, `X-Stellar-Network`, `testnet.` subdomain or `/testnet/`
 * path, then the default.
 *
 * `Vary` is set on every response, including those that sent no header:
 * otherwise a cache could reuse the default network's response for a request
 * that does send one.
 */
export function networkMiddleware(defaultPassphrase: string) {
  const defaultNetwork = networkId(defaultPassphrase);
  const testnet = networkId(networks.testnet.networkPassphrase);

  return (req: Request, res: Response, next: NextFunction) => {
    res.vary(NETWORK_HEADERS);

    const query = req.query['network'];
    const requested = (typeof query === 'string' && query) || req.header('x-stellar-network');
    const subdomain = (req.hostname || '').split('.')[0]?.toLowerCase();

    let network = defaultNetwork;
    if (requested) network = resolveNetwork(requested);
    else if (subdomain === 'testnet' || req.path.startsWith('/testnet/')) network = testnet;

    res.locals['network'] = network;
    next();
  };
}
