import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv, rpcHeaders, rpcUrls, TESTNET_CONTRACT_ID } from '../config/env';

const validEnv = {
  NODE_ENV: 'test',
  STELLAR_NETWORK: 'testnet',
  PORT: '3000',
  DATABASE_URL: 'postgresql://user:password@localhost:5432/folder_test',
  STELLAR_RPC_URL: 'https://soroban-testnet.stellar.org',
  STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  FOLDER_CONTRACT_ID: TESTNET_CONTRACT_ID,
  IPFS_API_URL: 'http://localhost:5001',
  IPFS_GATEWAY: 'https://ipfs.io/ipfs',
};

describe('environment configuration', () => {
  it('parses required runtime configuration', () => {
    const env = loadEnv(validEnv);

    expect(env.PORT).toBe(3000);
    expect(env.NODE_ENV).toBe('test');
    expect(env.INDEXER_POLL_INTERVAL_MS).toBe(5000);
    expect(env.INDEXER_MAX_PAGES_PER_TICK).toBe(50);
    expect(env.INDEXER_ON_RETENTION_GAP).toBe('halt');
    expect(env.INDEXER_MAX_GAP_RESUME_ATTEMPTS).toBe(5);
    expect(env.INDEXER_START_LEDGER).toBeUndefined();
    expect(env.IPFS_VERIFY_CID).toBe(true);
  });

  it('validates the indexer tick and Postgres statement timeouts', () => {
    expect(loadEnv({ ...validEnv, INDEXER_TICK_TIMEOUT_MS: '5000' }).INDEXER_TICK_TIMEOUT_MS).toBe(5000);
    expect(() => loadEnv({ ...validEnv, INDEXER_TICK_TIMEOUT_MS: '0' })).toThrow(/INDEXER_TICK_TIMEOUT_MS/);
    expect(() => loadEnv({ ...validEnv, DB_STATEMENT_TIMEOUT_MS: '-1' })).toThrow(/DB_STATEMENT_TIMEOUT_MS/);
    expect(() => loadEnv({ ...validEnv, DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '0' })).toThrow(
      /DB_IDLE_IN_TRANSACTION_TIMEOUT_MS/
    );
  });

  it('validates INDEXER_MAX_PAGES_PER_TICK', () => {
    expect(loadEnv({ ...validEnv, INDEXER_MAX_PAGES_PER_TICK: '10' }).INDEXER_MAX_PAGES_PER_TICK).toBe(10);
    expect(() => loadEnv({ ...validEnv, INDEXER_MAX_PAGES_PER_TICK: '0' })).toThrow(
      /INDEXER_MAX_PAGES_PER_TICK/
    );
    expect(() => loadEnv({ ...validEnv, INDEXER_MAX_PAGES_PER_TICK: '1001' })).toThrow(
      /INDEXER_MAX_PAGES_PER_TICK/
    );
  });

  it('rejects invalid urls', () => {
    expect(() => loadEnv({ ...validEnv, STELLAR_RPC_URL: 'not-a-url' })).toThrow(/STELLAR_RPC_URL/);
  });

  it('accepts a comma-separated STELLAR_RPC_URLS list', () => {
    const env = loadEnv({
      ...validEnv,
      STELLAR_RPC_URLS: 'https://a.example.org, https://b.example.org',
    });
    expect(rpcUrls(env)).toEqual(['https://a.example.org', 'https://b.example.org']);
    expect(rpcUrls(loadEnv(validEnv))).toEqual(['https://soroban-testnet.stellar.org']);
  });

  it('maps a deprecated RPC_URL alias and warns only once', () => {
    const warn = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      const legacy = { ...validEnv, RPC_URL: validEnv.STELLAR_RPC_URL } as Record<string, string>;
      delete legacy['STELLAR_RPC_URL'];
      expect(loadEnv(legacy).STELLAR_RPC_URL).toBe(validEnv.STELLAR_RPC_URL);
      expect(loadEnv(legacy).STELLAR_RPC_URL).toBe(validEnv.STELLAR_RPC_URL);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('RPC_URL is deprecated');
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['IPFS_URL', 'KUBO_URL', 'IPFS_API'])('maps deprecated %s to IPFS_API_URL', (alias) => {
    const legacy: Record<string, string> = { ...validEnv, [alias]: validEnv.IPFS_API_URL };
    delete legacy['IPFS_API_URL'];
    expect(loadEnv(legacy).IPFS_API_URL).toBe(validEnv.IPFS_API_URL);
  });

  it('maps the deprecated RPC timeout alias', () => {
    expect(loadEnv({ ...validEnv, RPC_TIMEOUT_MS: '1500' }).STELLAR_RPC_TIMEOUT_MS).toBe(1500);
  });

  it('converts deprecated split database settings to the canonical URL and pool size', () => {
    const legacy: Record<string, string> = {
      ...validEnv,
      DB_HOST: 'db.example.org',
      DB_PORT: '5433',
      DB_USER: 'folder',
      DB_PASSWORD: 'secret',
      DB_NAME: 'folder_test',
      DB_POOL_MAX: '6',
    };
    delete legacy['DATABASE_URL'];
    const env = loadEnv(legacy);
    expect(env.DATABASE_URL).toBe('postgresql://folder:secret@db.example.org:5433/folder_test');
    expect(env.DB_MAX_CONNECTIONS).toBe(6);
  });

  it('rejects an invalid URL inside STELLAR_RPC_URLS', () => {
    expect(() => loadEnv({ ...validEnv, STELLAR_RPC_URLS: 'https://a.example.org,nope' })).toThrow(
      /STELLAR_RPC_URLS/
    );
  });

  it('defaults TRUST_PROXY to false', () => {
    expect(loadEnv(validEnv).TRUST_PROXY).toBe(false);
    expect(loadEnv({ ...validEnv, TRUST_PROXY: '' }).TRUST_PROXY).toBe(false);
    expect(loadEnv({ ...validEnv, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
  });

  it('parses TRUST_PROXY hop counts and CIDR lists', () => {
    expect(loadEnv({ ...validEnv, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
    expect(loadEnv({ ...validEnv, TRUST_PROXY: '2' }).TRUST_PROXY).toBe(2);
    expect(loadEnv({ ...validEnv, TRUST_PROXY: '10.0.0.0/8, ::1/128' }).TRUST_PROXY).toEqual([
      '10.0.0.0/8',
      '::1/128',
    ]);
  });

  it.each(['true', '0', 'loopback', '10.0.0.0', '10.0.0.0/8, nope'])(
    'rejects invalid TRUST_PROXY %p',
    (value) => {
      expect(() => loadEnv({ ...validEnv, TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
    }
  );

  it.each(['FOLDER_CONTRACT_ID', 'STELLAR_RPC_URL'])('fails fast with a hint when %s is missing', (key) => {
    const env: Record<string, string> = { ...validEnv };
    delete env[key];
    expect(() => loadEnv(env)).toThrow(new RegExp(`${key} is required \\(testnet: `));
  });

  it('parses RPC headers from JSON and rejects invalid configuration without echoing values', () => {
    expect(rpcHeaders({ STELLAR_RPC_HEADERS: '{"Authorization":"Bearer abc"}' })).toEqual({
      Authorization: 'Bearer abc',
    });
    expect(rpcHeaders({})).toEqual({});
    expect(() => rpcHeaders({ STELLAR_RPC_HEADERS: 'not-json' })).toThrow(/STELLAR_RPC_HEADERS/);
    expect(() => rpcHeaders({ STELLAR_RPC_HEADERS: '["Bearer abc"]' })).toThrow(/STELLAR_RPC_HEADERS/);
    expect(() => rpcHeaders({ STELLAR_RPC_HEADERS: '{"Bad Header":"Bearer abc"}' })).toThrow(
      /invalid header name/
    );
    expect(() => rpcHeaders({ STELLAR_RPC_HEADERS: '{"Authorization":""}' })).toThrow(/non-empty/);
    expect(() => loadEnv({ ...validEnv, STELLAR_RPC_HEADERS: 'nope' })).toThrow(/STELLAR_RPC_HEADERS/);
  });

  it('merges STELLAR_RPC_HEADERS_FILE over STELLAR_RPC_HEADERS', () => {
    const headers = rpcHeaders(
      { STELLAR_RPC_HEADERS: '{"Authorization":"Bearer env"}', STELLAR_RPC_HEADERS_FILE: '/run/h.json' },
      () => '{"Authorization":"Bearer file","X-Api-Key":"k"}'
    );
    expect(headers).toEqual({ Authorization: 'Bearer file', 'X-Api-Key': 'k' });
    expect(() =>
      rpcHeaders({ STELLAR_RPC_HEADERS_FILE: '/missing.json' }, () => {
        throw new Error('ENOENT');
      })
    ).toThrow(/STELLAR_RPC_HEADERS_FILE/);
  });

  it('rejects a FOLDER_CONTRACT_ID that is not a contract address', () => {
    expect(() => loadEnv({ ...validEnv, FOLDER_CONTRACT_ID: 'CCONTRACT' })).toThrow(/contract address/);
    expect(() =>
      loadEnv({ ...validEnv, FOLDER_CONTRACT_ID: 'GCFADTAQUXYFXUW7G65YXIQTTDORMT72FFTUYFEEUXJZDNAYTD2RXMBZ' })
    ).toThrow(/contract address/);
  });

  it('parses an ordered multi-contract list and per-contract starts', () => {
    const env = loadEnv({
      ...validEnv,
      FOLDER_CONTRACT_ID: '',
      FOLDER_CONTRACT_IDS: `${TESTNET_CONTRACT_ID}:5647760`,
    });
    expect(env.FOLDER_CONTRACT_IDS).toContain(TESTNET_CONTRACT_ID);
  });

  it('parses indexer tuning', () => {
    const env = loadEnv({ ...validEnv, INDEXER_START_LEDGER: '5647760', INDEXER_ON_RETENTION_GAP: 'skip' });
    expect(env.INDEXER_START_LEDGER).toBe(5647760);
    expect(env.INDEXER_ON_RETENTION_GAP).toBe('skip');
    expect(loadEnv({ ...validEnv, INDEXER_START_LEDGER: '' }).INDEXER_START_LEDGER).toBeUndefined();
    expect(() => loadEnv({ ...validEnv, INDEXER_ON_RETENTION_GAP: 'ignore' })).toThrow();
    expect(
      loadEnv({ ...validEnv, INDEXER_MAX_GAP_RESUME_ATTEMPTS: '2' }).INDEXER_MAX_GAP_RESUME_ATTEMPTS
    ).toBe(2);
    expect(() => loadEnv({ ...validEnv, INDEXER_MAX_GAP_RESUME_ATTEMPTS: '0' })).toThrow();
  });

  it('applies upload and pdf parsing defaults', () => {
    const env = loadEnv(validEnv);

    expect(env.UPLOAD_MAX_IMAGE_PIXELS).toBe(40_000_000);
    expect(env.UPLOAD_MAX_IMAGE_SIDE).toBe(10_000);
    expect(env.UPLOAD_MAX_CONCURRENT).toBeGreaterThan(0);
    expect(env.UPLOAD_BUNDLE_MAX_FILES).toBeGreaterThan(0);
    expect(env.UPLOAD_BUNDLE_MAX_BYTES).toBeGreaterThan(0);
    expect(env.PDF_PARSE_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('parses upload and pdf parsing overrides', () => {
    const env = loadEnv({
      ...validEnv,
      UPLOAD_MAX_IMAGE_PIXELS: '1000000',
      UPLOAD_MAX_IMAGE_SIDE: '4096',
      UPLOAD_MAX_CONCURRENT: '2',
      UPLOAD_BUNDLE_MAX_FILES: '5',
      UPLOAD_BUNDLE_MAX_BYTES: '1048576',
      PDF_PARSE_TIMEOUT_MS: '1500',
    });

    expect(env.UPLOAD_MAX_IMAGE_PIXELS).toBe(1_000_000);
    expect(env.UPLOAD_MAX_IMAGE_SIDE).toBe(4096);
    expect(env.UPLOAD_MAX_CONCURRENT).toBe(2);
    expect(env.UPLOAD_BUNDLE_MAX_FILES).toBe(5);
    expect(env.UPLOAD_BUNDLE_MAX_BYTES).toBe(1_048_576);
    expect(env.PDF_PARSE_TIMEOUT_MS).toBe(1500);
  });

  it('rejects non-positive upload limits', () => {
    expect(() => loadEnv({ ...validEnv, UPLOAD_MAX_CONCURRENT: '0' })).toThrow(/UPLOAD_MAX_CONCURRENT/);
    expect(() => loadEnv({ ...validEnv, UPLOAD_MAX_IMAGE_PIXELS: '-1' })).toThrow(/UPLOAD_MAX_IMAGE_PIXELS/);
    expect(() => loadEnv({ ...validEnv, PDF_PARSE_TIMEOUT_MS: '0' })).toThrow(/PDF_PARSE_TIMEOUT_MS/);
  });

  it('requires CORS_ORIGIN in production', () => {
    expect(() => loadEnv({ ...validEnv, NODE_ENV: 'production' })).toThrow(/CORS_ORIGIN is required/);
    expect(
      loadEnv({ ...validEnv, NODE_ENV: 'production', CORS_ORIGIN: 'https://folder.app' }).CORS_ORIGIN
    ).toBe('https://folder.app');
  });

  describe('secret files', () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'folder-env-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const writeSecret = (name: string, content: string): string => {
      const file = join(dir, name);
      writeFileSync(file, content);
      return file;
    };

    it('loads DATABASE_URL from DATABASE_URL_FILE using trimmed content', () => {
      const secret = 'postgresql://user:file-password@localhost:5432/folder_test';
      const file = writeSecret('database_url', `  ${secret}\n`);
      const env: Record<string, string> = { ...validEnv };
      delete env['DATABASE_URL'];

      expect(loadEnv({ ...env, DATABASE_URL_FILE: file }).DATABASE_URL).toBe(secret);
    });

    it('loads IPFS_API_AUTH from IPFS_API_AUTH_FILE using trimmed content', () => {
      const file = writeSecret('ipfs_auth', 'Bearer file-token\n');
      expect(loadEnv({ ...validEnv, IPFS_API_AUTH_FILE: file }).IPFS_API_AUTH).toBe('Bearer file-token');
    });

    it('errors when both the env var and the file are set', () => {
      const file = writeSecret('database_url', 'postgresql://user:file@localhost:5432/folder_test');
      expect(() => loadEnv({ ...validEnv, DATABASE_URL_FILE: file })).toThrow(/DATABASE_URL/);
      expect(() => loadEnv({ ...validEnv, DATABASE_URL_FILE: file })).toThrow(/both/i);
    });

    it('errors when the secret file does not exist', () => {
      const env: Record<string, string> = { ...validEnv };
      delete env['DATABASE_URL'];
      expect(() => loadEnv({ ...env, DATABASE_URL_FILE: join(dir, 'missing') })).toThrow(/DATABASE_URL_FILE/);
    });

    it('never includes secret values in validation errors', () => {
      const secret = 'postgresql://user:super-secret-password@localhost:5432/folder_test';
      let message = '';
      try {
        loadEnv({ ...validEnv, DATABASE_URL: secret, STELLAR_RPC_URL: 'not-a-url' });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/STELLAR_RPC_URL/);
      expect(message).not.toContain('super-secret-password');
      expect(message).not.toContain(secret);
    });
  });
});
