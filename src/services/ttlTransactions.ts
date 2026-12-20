import {
  Address,
  BASE_FEE,
  Keypair,
  Networks,
  SorobanRpc,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { buildLedgerKey, type EntityKind } from '../indexer/ttl';

/**
 * Builds unsigned Soroban transactions that extend or restore the TTL of a
 * portfolio owner's contract storage entries.
 *
 * The transactions are never signed here: the owner signs the returned base64
 * XDR client-side and submits it. Resource fees are estimated by simulating
 * the transaction against the RPC.
 */

export type TtlOperation = 'extend' | 'restore';

export interface TtlEntryRef {
  kind: EntityKind;
  id: string;
}

export interface BuildTtlTransactionOptions {
  operation: TtlOperation;
  /** StrKey-encoded contract id (`C...`). */
  contractId: string;
  /** Owner account (`G...`) that must sign the transaction. */
  owner: string;
  entries: TtlEntryRef[];
  /** Current ledger sequence, used as the transaction's min/max time bound base. */
  currentLedger: number;
  networkPassphrase?: string;
  /** Ledgers to extend the TTL by (ExtendFootprintTTLOp only). */
  extendTo?: number;
}

export interface TtlTransactionResult {
  /** Base64-encoded unsigned transaction envelope XDR. */
  xdr: string;
  /** Estimated total fee in stroops (inclusion fee + simulated resource fee). */
  fee: string;
  /** Estimated resource fee in stroops reported by simulation. */
  resourceFee: string;
  /** Base64-encoded `LedgerKey` XDR values included in the footprint. */
  ledgerKeys: string[];
  operation: TtlOperation;
}

/** Minimal subset of the Soroban RPC client used to simulate transactions. */
export interface SimulateTransactionClient {
  simulateTransaction(
    tx: unknown,
  ): Promise<{ minResourceFee?: string; error?: string }>;
}

const DEFAULT_EXTEND_TO = 100_000;

function buildFootprint(ledgerKeys: string[]): xdr.LedgerFootprint {
  const readOnly = ledgerKeys.map((key) => xdr.LedgerKey.fromXDR(key, 'base64'));
  return new xdr.LedgerFootprint({ readOnly, readWrite: [] });
}

/**
 * Build an unsigned transaction for the requested TTL operation and simulate it
 * to obtain a resource-fee estimate.
 */
export async function buildTtlTransaction(
  options: BuildTtlTransactionOptions,
  rpc: SimulateTransactionClient,
): Promise<TtlTransactionResult> {
  const networkPassphrase = options.networkPassphrase ?? Networks.TESTNET;
  const ledgerKeys = options.entries.map((entry) =>
    buildLedgerKey(options.contractId, entry.kind, entry.id),
  );

  const source = Keypair.random().publicKey();
  const builder = new TransactionBuilder(new Address(source).toScAccountId() as never, {
    fee: BASE_FEE,
    networkPassphrase,
  });
  void builder;
  void buildFootprint;
  void options;
  void rpc;
  void ledgerKeys;
  void DEFAULT_EXTEND_TO;
  throw new Error('not implemented');
}
