import { beforeEach, expect, it, jest } from '@jest/globals';
import { testEndpoint } from 'express-zod-api';
import {
	ApiKeyStatus,
	Network,
	OnChainState,
	PaymentAction,
	PaymentErrorType,
	TransactionLayer,
	TransactionStatus,
} from '@/generated/prisma/client';
import { paymentResponseSchema } from '../schemas';

type AnyMock = jest.Mock<(...args: any[]) => any>;
const findApiKey = jest.fn() as AnyMock;
const findPayment = jest.fn() as AnyMock;
const findDetachedTx = jest.fn() as AnyMock;
const updatePayment = jest.fn() as AnyMock;
const updateTransaction = jest.fn() as AnyMock;
const transaction = jest.fn() as AnyMock;

jest.unstable_mockModule('..', () => ({ paymentResponseSchema }));
jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	prisma: {
		apiKey: { findUnique: findApiKey },
		paymentRequest: { findFirst: findPayment },
		transaction: { findFirst: findDetachedTx },
		$transaction: transaction,
	},
}));

const { paymentErrorStateRecoveryPost } = await import('./index');
const updatedAt = new Date('2026-10-12T18:55:12.000Z');
const LOCK_TX = {
	id: 'tx-lock',
	txHash: '77'.repeat(32),
	status: TransactionStatus.Confirmed,
	layer: TransactionLayer.L2,
	hydraHeadId: 'head-1',
	createdAt: new Date('2026-10-12T08:11:44.000Z'),
	updatedAt: new Date('2026-10-12T08:11:44.000Z'),
};
const SUBMIT_TX = {
	id: 'tx-submit',
	txHash: '3c'.repeat(32),
	status: TransactionStatus.Confirmed,
	layer: TransactionLayer.L2,
	hydraHeadId: 'head-1',
	createdAt: new Date('2026-10-12T08:12:18.000Z'),
	updatedAt: new Date('2026-10-12T08:12:18.000Z'),
};

function makeRecoveredResponse(currentTransaction: typeof SUBMIT_TX) {
	return {
		id: 'pay-1',
		createdAt: updatedAt,
		updatedAt,
		lastCheckedAt: null,
		blockchainIdentifier: '01'.repeat(32),
		agentName: null,
		pricingType: 'Fixed',
		onChainState: OnChainState.ResultSubmitted,
		forceLayer: null,
		inputHash: 'ab'.repeat(32),
		resultHash: 'cd'.repeat(32),
		requestedById: 'admin',
		submitResultTime: 1n,
		unlockTime: 2n,
		externalDisputeUnlockTime: 3n,
		payByTime: 1n,
		nextActionLastChangedAt: updatedAt,
		onChainStateOrResultLastChangedAt: updatedAt,
		nextActionOrOnChainStateOrResultLastChangedAt: updatedAt,
		sellerCoolDownTime: 0n,
		buyerCoolDownTime: 0n,
		cooldownTime: 0,
		cooldownTimeOtherParty: 0,
		collateralReturnLovelace: 4_500_000n,
		buyerReturnAddress: null,
		sellerReturnAddress: null,
		totalBuyerCardanoFees: 0n,
		totalSellerCardanoFees: 0n,
		metadata: null,
		BuyerWallet: { id: 'bw', walletVkey: 'buyer-vkey' },
		SmartContractWallet: { id: 'sw', walletVkey: 'seller-vkey', walletAddress: 'addr1seller' },
		RequestedFunds: [],
		NextAction: {
			id: 'next-2',
			requestedAction: PaymentAction.WaitingForExternalAction,
			errorType: null,
			errorNote: null,
			resultHash: null,
		},
		PaymentSource: {
			id: 'ps-1',
			network: Network.Mainnet,
			paymentSourceType: 'Web3CardanoV2',
			smartContractAddress: 'addr1contract',
			policyId: 'aa'.repeat(28),
		},
		CurrentTransaction: {
			...currentTransaction,
			fees: null,
			blockHeight: null,
			blockTime: null,
			previousOnChainState: null,
			newOnChainState: OnChainState.ResultSubmitted,
			confirmations: null,
		},
		WithdrawnForSeller: [],
		WithdrawnForBuyer: [],
	};
}

beforeEach(() => {
	jest.clearAllMocks();
	findApiKey.mockResolvedValue({
		id: 'admin',
		canRead: true,
		canPay: true,
		canAdmin: true,
		status: ApiKeyStatus.Active,
		networkLimit: [Network.Mainnet],
		walletScopeEnabled: false,
		WalletScopes: [],
		usageLimited: false,
	});
	findDetachedTx.mockResolvedValue(null);
	transaction.mockImplementation(async (callback) =>
		callback({
			paymentRequest: { update: updatePayment },
			transaction: { update: updateTransaction },
		}),
	);
});

it('preserves a newer Confirmed CurrentTransaction instead of rewinding to an older FundsLocked history row', async () => {
	findPayment.mockResolvedValue({
		id: 'pay-1',
		nextActionId: 'manual',
		updatedAt,
		onChainState: OnChainState.ResultSubmitted,
		smartContractWalletId: 'sw',
		requestedById: 'admin',
		currentTransactionId: SUBMIT_TX.id,
		currentHydraUtxoTxHash: SUBMIT_TX.txHash,
		CurrentTransaction: SUBMIT_TX,
		NextAction: { requestedAction: PaymentAction.WaitingForManualAction, errorType: PaymentErrorType.Unknown },
		ActionHistory: [{ requestedAction: PaymentAction.WithdrawRequested, resultHash: null }],
		TransactionHistory: [LOCK_TX],
	});
	updatePayment.mockResolvedValue(makeRecoveredResponse(SUBMIT_TX));

	const { responseMock } = await testEndpoint({
		endpoint: paymentErrorStateRecoveryPost,
		requestProps: {
			method: 'POST',
			headers: { token: 'valid' },
			body: {
				blockchainIdentifier: '01'.repeat(32),
				network: Network.Mainnet,
				updatedAt: updatedAt.toISOString(),
				retryPreviousAction: false,
			},
		},
	});

	expect(responseMock.statusCode).toBe(200);
	expect(updatePayment).toHaveBeenCalledTimes(1);
	expect(updatePayment.mock.calls[0]?.[0]?.data).not.toHaveProperty('currentTransactionId');
});

it('heals an already-rewound CurrentTransaction back to the tracked Confirmed Hydra UTxO transaction', async () => {
	findPayment.mockResolvedValue({
		id: 'pay-1',
		nextActionId: 'manual',
		updatedAt,
		onChainState: OnChainState.ResultSubmitted,
		smartContractWalletId: 'sw',
		requestedById: 'admin',
		currentTransactionId: LOCK_TX.id,
		currentHydraUtxoTxHash: SUBMIT_TX.txHash,
		CurrentTransaction: LOCK_TX,
		NextAction: { requestedAction: PaymentAction.WaitingForManualAction, errorType: PaymentErrorType.Unknown },
		ActionHistory: [{ requestedAction: PaymentAction.WithdrawRequested, resultHash: null }],
		TransactionHistory: [LOCK_TX],
	});
	findDetachedTx.mockResolvedValue(SUBMIT_TX);
	updatePayment.mockResolvedValueOnce({}).mockResolvedValueOnce(makeRecoveredResponse(SUBMIT_TX));

	const { responseMock } = await testEndpoint({
		endpoint: paymentErrorStateRecoveryPost,
		requestProps: {
			method: 'POST',
			headers: { token: 'valid' },
			body: {
				blockchainIdentifier: '01'.repeat(32),
				network: Network.Mainnet,
				updatedAt: updatedAt.toISOString(),
				retryPreviousAction: false,
			},
		},
	});

	expect(responseMock.statusCode).toBe(200);
	expect(updatePayment).toHaveBeenCalledTimes(2);
	expect(updatePayment.mock.calls[0]?.[0]?.data).toEqual(
		expect.objectContaining({
			currentTransactionId: SUBMIT_TX.id,
			TransactionHistory: { connect: { id: LOCK_TX.id } },
		}),
	);
});
