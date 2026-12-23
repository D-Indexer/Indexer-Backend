import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { TESTNET_PASSPHRASE } from '../config/env';

/** Stellar network id: hex SHA-256 of the network passphrase. */
export function networkId(passphrase: string): string {
  return createHash('sha256').update(passphrase).digest('hex');
}

/** Resolves the network a request is about into `res.locals.network` (a network id). */
export function networkMiddleware(defaultPassphrase: string) {
  const defaultNetwork = networkId(defaultPassphrase);
  const testnet = networkId(TESTNET_PASSPHRASE);
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.header('x-stellar-network');
    const subdomain = (req.hostname || '').split('.')[0]?.toLowerCase();
    let network = defaultNetwork;
    if (header) network = /^[0-9a-f]{64}$/i.test(header) ? header.toLowerCase() : networkId(header);
    else if (subdomain === 'testnet' || req.path.startsWith('/testnet/')) network = testnet;
    res.locals['network'] = network;
    next();
  };
}
