import type { Pool } from 'pg';
import type { AppDependencies, AppServices } from '../app';
import { loadEnv, TESTNET_CONTRACT_ID } from '../config/env';
import { createLifecycle, type Lifecycle } from '../shutdown';

/** Everything `createApp` needs, in memory: no database, no Kubo, no `process.env`. */
export interface FakeDeps extends AppDependencies {
  services: { [K in keyof AppServices]: jest.MockedObject<AppServices[K]> };
  lifecycle: Lifecycle;
}

export function fakeDeps(env: NodeJS.ProcessEnv = {}): FakeDeps {
  const db: Pick<Pool, 'query' | 'waitingCount'> = {
    query: jest.fn().mockResolvedValue({ rows: [] }),
    waitingCount: 0,
  };

  return {
    env: loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:password@localhost:5432/folder_test',
      STELLAR_RPC_URL: 'https://soroban-testnet.stellar.org',
      FOLDER_CONTRACT_ID: TESTNET_CONTRACT_ID,
      IPFS_API_URL: 'http://localhost:5001',
      IPFS_GATEWAY: 'https://ipfs.io/ipfs',
      ...env,
    }),
    db: db as Pool,
    services: {
      folders: {
        getFolderByAddress: jest.fn().mockResolvedValue(null),
        getFolderByName: jest.fn().mockResolvedValue(null),
        listFolders: jest.fn(),
        checkNameAvailability: jest.fn(),
      },
      portfolios: { getPortfolio: jest.fn().mockResolvedValue(null) },
      templates: {
        listTemplates: jest.fn().mockResolvedValue([]),
        getTemplate: jest.fn().mockResolvedValue(null),
      },
      ipfs: {
        pinFile: jest.fn(),
        pinBundle: jest.fn(),
        resolveUrl: jest.fn(),
        checkReachable: jest.fn().mockResolvedValue(undefined),
      },
      isCidDenylisted: jest.fn().mockResolvedValue(false),
    },
    featureFlags: { isEnabled: jest.fn().mockResolvedValue(true) },
    lifecycle: createLifecycle(),
  };
}
