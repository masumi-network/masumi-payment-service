import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Credential, EnterpriseAddress, ScriptHash } from '@emurgo/cardano-serialization-lib-nodejs';
import { Network } from '@/generated/prisma/client';
import {
	DEFAULT_HYDRA_HEAD_SCRIPT_HASH,
	HYDRA_241_HEAD_SCRIPT_HASH,
	HYDRA_HEAD_V2_ASSET_NAME_HEX,
} from '@/lib/hydra/hydra/head-init-validation';

type AnyMock = jest.Mock<(...args: any[]) => any>;
const mockFindFirst = jest.fn() as AnyMock;
const mockAssetsTransactions = jest.fn() as AnyMock;
const mockTxsUtxos = jest.fn() as AnyMock;

jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	prisma: { hydraStoredSnapshot: { findFirst: mockFindFirst } },
}));
jest.unstable_mockModule('@masumi/payment-core/logger', () => ({
	logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.unstable_mockModule('@/utils/blockfrost', () => ({
	getBlockfrostInstance: () => ({
		assetsTransactions: mockAssetsTransactions,
		txsUtxos: mockTxsUtxos,
	}),
}));

const { clearVerifiedHeadProtocolCache, resolveHeadSnapshotProtocol } = await import('./head-snapshot-protocol');

const HEAD_ID = 'ab'.repeat(28);
const INIT_TX_HASH = 'cd'.repeat(32);
const STATE_TOKEN = `${HEAD_ID}${HYDRA_HEAD_V2_ASSET_NAME_HEX}`;

function scriptAddress(scriptHashHex: string): string {
	return EnterpriseAddress.new(0, Credential.from_scripthash(ScriptHash.from_hex(scriptHashHex)))
		.to_address()
		.to_bech32();
}

beforeEach(() => {
	jest.clearAllMocks();
	clearVerifiedHeadProtocolCache();
	mockFindFirst.mockResolvedValue(null);
});

describe('resolveHeadSnapshotProtocol', () => {
	it('returns hydra-2.5.0 for pre-init heads without a headIdentifier', async () => {
		await expect(
			resolveHeadSnapshotProtocol({
				hydraHeadId: 'head-1',
				headIdentifier: null,
				initTxHash: null,
				network: Network.Mainnet,
				rpcProviderApiKey: 'key',
			}),
		).resolves.toBe('hydra-2.5.0');
		expect(mockTxsUtxos).not.toHaveBeenCalled();
	});

	it('pins hydra-2.4.1 from the immutable L1 InitTx vHead script hash and caches it', async () => {
		mockTxsUtxos.mockResolvedValue({
			hash: INIT_TX_HASH,
			outputs: [
				{
					address: scriptAddress(HYDRA_241_HEAD_SCRIPT_HASH),
					amount: [{ unit: STATE_TOKEN, quantity: '1' }],
					inline_datum: null,
				},
			],
		});

		const first = await resolveHeadSnapshotProtocol({
			hydraHeadId: 'head-241',
			headIdentifier: HEAD_ID,
			initTxHash: INIT_TX_HASH,
			network: Network.Mainnet,
			rpcProviderApiKey: 'key',
		});
		const second = await resolveHeadSnapshotProtocol({
			hydraHeadId: 'head-241',
			headIdentifier: HEAD_ID,
			initTxHash: INIT_TX_HASH,
			network: Network.Mainnet,
			rpcProviderApiKey: 'key',
		});

		expect(first).toBe('hydra-2.4.1');
		expect(second).toBe('hydra-2.4.1');
		expect(mockTxsUtxos).toHaveBeenCalledTimes(1);
	});

	it('pins hydra-2.5.0 from the L1 InitTx vHead script hash even without consulting Host metadata', async () => {
		mockAssetsTransactions.mockResolvedValue([{ tx_hash: INIT_TX_HASH }]);
		mockTxsUtxos.mockResolvedValue({
			hash: INIT_TX_HASH,
			outputs: [
				{
					address: scriptAddress(DEFAULT_HYDRA_HEAD_SCRIPT_HASH),
					amount: [{ unit: STATE_TOKEN, quantity: '1' }],
					inline_datum: null,
				},
			],
		});

		await expect(
			resolveHeadSnapshotProtocol({
				hydraHeadId: 'head-250',
				headIdentifier: HEAD_ID,
				initTxHash: null,
				network: Network.Mainnet,
				rpcProviderApiKey: 'key',
			}),
		).resolves.toBe('hydra-2.5.0');
		expect(mockAssetsTransactions).toHaveBeenCalledTimes(1);
		expect(mockTxsUtxos).toHaveBeenCalledWith(INIT_TX_HASH);
	});

	it('falls back to previously verified stored snapshots when L1 is temporarily unreachable', async () => {
		mockTxsUtxos.mockRejectedValue(new Error('blockfrost timeout'));
		mockFindFirst.mockResolvedValueOnce({
			signedIdentityJson: JSON.stringify({ headId: HEAD_ID, accumulator: '11'.repeat(32) }),
		});
		await expect(
			resolveHeadSnapshotProtocol({
				hydraHeadId: 'head-241',
				headIdentifier: HEAD_ID,
				initTxHash: INIT_TX_HASH,
				network: Network.Mainnet,
				rpcProviderApiKey: 'key',
			}),
		).resolves.toBe('hydra-2.4.1');

		mockFindFirst.mockResolvedValueOnce({
			signedIdentityJson: JSON.stringify({
				headId: HEAD_ID,
				accumulator: '11'.repeat(32),
				appliedAccumulator: '22'.repeat(32),
			}),
		});
		await expect(
			resolveHeadSnapshotProtocol({
				hydraHeadId: 'head-250',
				headIdentifier: HEAD_ID,
				initTxHash: INIT_TX_HASH,
				network: Network.Mainnet,
				rpcProviderApiKey: 'key',
			}),
		).resolves.toBe('hydra-2.5.0');
	});

	it('fails closed to hydra-2.5.0 when both L1 and stored snapshots are unavailable', async () => {
		mockTxsUtxos.mockRejectedValue(new Error('blockfrost timeout'));
		await expect(
			resolveHeadSnapshotProtocol({
				hydraHeadId: 'head-unknown',
				headIdentifier: HEAD_ID,
				initTxHash: INIT_TX_HASH,
				network: Network.Mainnet,
				rpcProviderApiKey: 'key',
			}),
		).resolves.toBe('hydra-2.5.0');
	});
});
