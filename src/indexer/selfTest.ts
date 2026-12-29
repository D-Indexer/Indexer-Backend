import { isDeepStrictEqual } from 'node:util';
import { decodeEvent, type DecodedEvent } from './decode';
import type { RawEvent } from './rpc';

const OWNER = 'GAPAMTTVHB7RZ5DQHEINZN3GQYRCXXWNCQNQSY5YAU6RKQUYX2QJT2CM';
const ADMIN = 'GCFADTAQUXYFXUW7G65YXIQTTDORMT72FFTUYFEEUXJZDNAYTD2RXMBZ';

type GoldenEvent = Pick<RawEvent, 'topic' | 'value'> & { expected: DecodedEvent };

/**
 * One canonical event per topic, frozen as XDR so a broken XDR library can't
 * encode and decode its own mistake. `port_transfer` is omitted while its shape
 * is still gated by PORTFOLIO_TRANSFERS_ENABLED.
 */
export const GOLDEN_EVENTS: readonly GoldenEvent[] = [
  {
    topic: ['AAAADwAAAARpbml0'],
    value: 'AAAAEAAAAAEAAAABAAAAEgAAAAAAAAAAigHMEKXwW9LfN7uLohOY3RZP+ilnTBSEpdORtBiY9Rs=',
    expected: { topic: 'init', admin: ADMIN },
  },
  {
    topic: ['AAAADwAAAAdhZG1fYWRkAA=='],
    value:
      'AAAAEAAAAAEAAAACAAAAEgAAAAAAAAAAigHMEKXwW9LfN7uLohOY3RZP+ilnTBSEpdORtBiY9RsAAAASAAAAAAAAAAAeBk51OH8c9HA5ENy3ZoYiK97NFBsJY7gFPRVCmL6gmQ==',
    expected: { topic: 'adm_add', admin: ADMIN, newAdmin: OWNER },
  },
  {
    topic: ['AAAADwAAAAZhZG1fcm0AAA=='],
    value:
      'AAAAEAAAAAEAAAACAAAAEgAAAAAAAAAAigHMEKXwW9LfN7uLohOY3RZP+ilnTBSEpdORtBiY9RsAAAASAAAAAAAAAAAeBk51OH8c9HA5ENy3ZoYiK97NFBsJY7gFPRVCmL6gmQ==',
    expected: { topic: 'adm_rm', admin: ADMIN, target: OWNER },
  },
  {
    topic: ['AAAADwAAAAlmb2xkZXJfY2wAAAA='],
    value: 'AAAAEAAAAAEAAAACAAAAEgAAAAAAAAAAHgZOdTh/HPRwORDct2aGIivezRQbCWO4BT0VQpi+oJkAAAAOAAAABWFsaWNlAAAA',
    expected: { topic: 'folder_cl', owner: OWNER, folderName: 'alice' },
  },
  {
    topic: ['AAAADwAAAAh0bXBsX3JlZw=='],
    value:
      'AAAAEAAAAAEAAAADAAAAAwAAAAcAAAAOAAAAC2lwZnM6Ly9tZXRhAAAAABIAAAAAAAAAAB4GTnU4fxz0cDkQ3LdmhiIr3s0UGwljuAU9FUKYvqCZ',
    expected: { topic: 'tmpl_reg', templateId: 7, metadataUri: 'ipfs://meta', creator: OWNER },
  },
  {
    topic: ['AAAADwAAAAh0bXBsX3NldA=='],
    value: 'AAAAEAAAAAEAAAACAAAAEgAAAAAAAAAAHgZOdTh/HPRwORDct2aGIivezRQbCWO4BT0VQpi+oJkAAAADAAAABw==',
    expected: { topic: 'tmpl_set', owner: OWNER, templateId: 7 },
  },
  {
    topic: ['AAAADwAAAAlwb3J0X21pbnQAAAA='],
    value:
      'AAAAEAAAAAEAAAADAAAAEgAAAAAAAAAAHgZOdTh/HPRwORDct2aGIivezRQbCWO4BT0VQpi+oJkAAAADAAAABwAAAA4AAAAFUW1DaWQAAAA=',
    expected: { topic: 'port_mint', owner: OWNER, templateId: 7, ipfsCid: 'QmCid' },
  },
  {
    topic: ['AAAADwAAAAhwb3J0X3VwZA=='],
    value: 'AAAAEAAAAAEAAAACAAAAEgAAAAAAAAAAHgZOdTh/HPRwORDct2aGIivezRQbCWO4BT0VQpi+oJkAAAAOAAAABVFtQ2lkAAAA',
    expected: { topic: 'port_upd', owner: OWNER, ipfsCid: 'QmCid' },
  },
];

/** sysexits.h EX_CONFIG: restarting the same build cannot help. */
export const EXIT_CONFIG = 78;

export type SelfTestResult = { ok: boolean; checked: number; failures: string[] };

export class SelfTestError extends Error {
  constructor(readonly result: SelfTestResult) {
    super(`Decoder self-test failed: ${result.failures.join('; ')}`);
    this.name = 'SelfTestError';
  }
}

let lastResult: SelfTestResult | null = null;

/** Result of the startup self-test, or null when it has not run. */
export function getSelfTestResult(): SelfTestResult | null {
  return lastResult;
}

/** Decode every golden event and throw SelfTestError if any result differs. */
export function runDecoderSelfTest(decode: typeof decodeEvent = decodeEvent): SelfTestResult {
  const failures: string[] = [];
  for (const { expected, ...event } of GOLDEN_EVENTS) {
    try {
      if (!isDeepStrictEqual(decode(event), expected)) failures.push(`${expected.topic}: unexpected result`);
    } catch (err) {
      failures.push(`${expected.topic}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  lastResult = { ok: failures.length === 0, checked: GOLDEN_EVENTS.length, failures };
  if (!lastResult.ok) throw new SelfTestError(lastResult);
  return lastResult;
}
