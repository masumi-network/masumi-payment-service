import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { SmartContractState } from '@masumi/payment-core/smart-contract-state';
import {
	Network,
	OnChainState,
	PaymentSourceType,
	TransactionLayer,
	TransactionStatus,
} from '@/generated/prisma/client';

type AnyMock = jest.Mock<(...args: any[]) => any>;
const mockFindPurchase = jest.fn() as AnyMock;
const mockFindPayment = jest.fn() as AnyMock;
const mockFetchAddressUTxOs = jest.fn() as AnyMock;
const mockGetProvider = jest.fn() as AnyMock;
const mockDeserializeDatum = jest.fn() as AnyMock;
const mockDecodeV2ContractDatum = jest.fn() as AnyMock;

jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	prisma: {
		purchaseRequest: { findFirst: mockFindPurchase },
		paymentRequest: { findFirst: mockFindPayment },
	},
}));
jest.unstable_mockModule('@masumi/payment-core/logger', () => ({
	logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.unstable_mockModule('@/services/hydra-connection-manager/hydra-connection-manager.service', () => ({
	getHydraConnectionManager: () => ({ getProvider: mockGetProvider }),
}));
jest.unstable_mockModule('@meshsdk/core', () => ({
	deserializeDatum: mockDeserializeDatum,
}));
jest.unstable_mockModule('@/utils/converter/string-datum-convert', () => ({
	decodeV2ContractDatum: mockDecodeV2ContractDatum,
}));

const { findRepairCandidates } = await import('./candidates');

const LIVE_HASH = 'aa'.repeat(32);
const REWOUND_HASH = 'bb'.repeat(32);
const HISTORY_HASH = 'cc'.repeat(32);

beforeEach(() => {
	jest.clearAllMocks();
	mockGetProvider.mockReturnValue(null);
	mockDeserializeDatum.mockReturnValue({});
});

describe('findRepairCandidates', () => {
	it('prioritizes live Hydra snapshot matches ahead of a rewound CurrentTransaction and deduplicates hashes', async () => {
		mockFindPayment.mockResolvedValue({
			id: 'pay-1',
			layer: TransactionLayer.L2,
			blockchainIdentifier: 'chain-id-1',
			onChainState: OnChainState.ResultSubmitted,
			currentHydraUtxoTxHash: LIVE_HASH,
			currentHydraUtxoOutputIndex: 0,
			CurrentTransaction: {
				txHash: REWOUND_HASH,
				status: TransactionStatus.Confirmed,
				layer: TransactionLayer.L2,
				hydraHeadId: 'head-1',
				createdAt: new Date('2026-10-12T08:11:44Z'),
			},
			TransactionHistory: [
				{
					txHash: REWOUND_HASH,
					status: TransactionStatus.Confirmed,
					layer: TransactionLayer.L2,
					hydraHeadId: 'head-1',
					createdAt: new Date('2026-10-12T08:11:44Z'),
				},
				{
					txHash: HISTORY_HASH,
					status: TransactionStatus.Pending,
					layer: TransactionLayer.L2,
					hydraHeadId: 'head-1',
					createdAt: new Date('2026-10-12T08:11:40Z'),
				},
			],
			PaymentSource: {
				network: Network.Mainnet,
				paymentSourceType: PaymentSourceType.Web3CardanoV2,
				smartContractAddress: 'addr1contract',
			},
		});
		mockGetProvider.mockReturnValue({ fetchAddressUTxOs: mockFetchAddressUTxOs });
		mockFetchAddressUTxOs.mockResolvedValue([
			{
				input: { txHash: LIVE_HASH, outputIndex: 0 },
				output: { address: 'addr1contract', plutusData: 'd87980', amount: [] },
			},
		]);
		mockDecodeV2ContractDatum.mockReturnValue({
			blockchainIdentifier: 'chain-id-1',
			state: SmartContractState.ResultSubmitted,
		});

		const candidates = await findRepairCandidates({
			kind: 'payment',
			network: Network.Mainnet,
			blockchainIdentifier: 'chain-id-1',
		});

		expect(candidates).toEqual([
			{
				txHash: LIVE_HASH,
				source: 'HydraSnapshot',
				label: 'Live Hydra snapshot',
				onChainState: OnChainState.ResultSubmitted,
				outputIndex: 0,
				recommended: true,
			},
			{
				txHash: REWOUND_HASH,
				source: 'CurrentTransaction',
				label: 'Current transaction',
				onChainState: OnChainState.ResultSubmitted,
				outputIndex: null,
				recommended: false,
			},
			{
				txHash: HISTORY_HASH,
				source: 'TransactionHistory',
				label: 'Pending history',
				onChainState: null,
				outputIndex: null,
				recommended: false,
			},
		]);
	});

	it('falls back to tracked and DB hashes when live Hydra snapshot lookup fails', async () => {
		mockFindPurchase.mockResolvedValue({
			id: 'pur-1',
			layer: TransactionLayer.L2,
			blockchainIdentifier: 'chain-id-2',
			onChainState: OnChainState.FundsOrDatumInvalid,
			currentHydraUtxoTxHash: LIVE_HASH,
			currentHydraUtxoOutputIndex: 0,
			CurrentTransaction: {
				txHash: LIVE_HASH,
				status: TransactionStatus.Confirmed,
				layer: TransactionLayer.L2,
				hydraHeadId: 'head-1',
				createdAt: new Date('2026-09-15T14:21:43Z'),
			},
			TransactionHistory: [],
			PaymentSource: {
				network: Network.Mainnet,
				paymentSourceType: PaymentSourceType.Web3CardanoV2,
				smartContractAddress: 'addr1contract',
			},
		});
		mockGetProvider.mockReturnValue({ fetchAddressUTxOs: mockFetchAddressUTxOs });
		mockFetchAddressUTxOs.mockRejectedValue(new Error('hydra unavailable'));

		const candidates = await findRepairCandidates({
			kind: 'purchase',
			network: Network.Mainnet,
			blockchainIdentifier: 'chain-id-2',
		});

		expect(candidates).toEqual([
			{
				txHash: LIVE_HASH,
				source: 'TrackedHydraUtxo',
				label: 'Tracked Hydra UTxO',
				onChainState: OnChainState.FundsOrDatumInvalid,
				outputIndex: 0,
				recommended: true,
			},
		]);
	});

	it('returns null when the request does not exist', async () => {
		mockFindPurchase.mockResolvedValue(null);
		await expect(
			findRepairCandidates({
				kind: 'purchase',
				network: Network.Mainnet,
				blockchainIdentifier: 'missing',
			}),
		).resolves.toBeNull();
	});
});
