import networksJson from './networks.json';

export const STELLAR_NETWORKS = ['testnet', 'mainnet', 'futurenet', 'local'] as const;
export type StellarNetwork = (typeof STELLAR_NETWORKS)[number];

export interface NetworkProfile {
  rpcUrl: string;
  passphrase: string;
  contractId: string;
}

type NetworksJson = Record<
  StellarNetwork,
  { networkPassphrase: string; defaultRpcUrl: string; contractId: string }
>;

const raw = networksJson as NetworksJson;

export const networkProfiles: Record<StellarNetwork, NetworkProfile> = STELLAR_NETWORKS.reduce(
  (acc, network) => {
    acc[network] = {
      rpcUrl: raw[network].defaultRpcUrl,
      passphrase: raw[network].networkPassphrase,
      contractId: raw[network].contractId,
    };
    return acc;
  },
  {} as Record<StellarNetwork, NetworkProfile>
);
