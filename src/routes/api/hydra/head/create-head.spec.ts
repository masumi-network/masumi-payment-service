import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Mock } from 'jest-mock';
import createHttpError from 'http-errors';

type AnyMock = Mock<(...args: any[]) => any>;

const mockTransaction = jest.fn() as AnyMock;
const mockQueryRaw = jest.fn() as AnyMock;
const mockFindRelation = jest.fn() as AnyMock;
const mockFindActiveHead = jest.fn() as AnyMock;
const mockFindFinalHeads = jest.fn() as AnyMock;
const mockFindSettlingHeads = jest.fn() as AnyMock;
const mockTransactionCount = jest.fn() as AnyMock;
const mockHydraTopupCount = jest.fn() as AnyMock;
const mockHydraDecommitCount = jest.fn() as AnyMock;
const mockGuardedHydraTransferCount = jest.fn() as AnyMock;
const mockHydraLocalParticipantFindFirst = jest.fn() as AnyMock;
const mockObserveHydraHeadSettlementOnChain = jest.fn() as AnyMock;
const mockPaymentHandoffCount = jest.fn() as AnyMock;
const mockPurchaseHandoffCount = jest.fn() as AnyMock;
const mockPaymentRequests = jest.fn() as AnyMock;
const mockPurchaseRequests = jest.fn() as AnyMock;
const mockCreateHead = jest.fn() as AnyMock;
const mockFindCreatedHead = jest.fn() as AnyMock;
const mockFindLocalParticipant = jest.fn() as AnyMock;
const mockClaimLocalParticipant = jest.fn() as AnyMock;
const mockFindRemoteParticipant = jest.fn() as AnyMock;
const mockClaimRemoteParticipant = jest.fn() as AnyMock;
const mockFindRelationForFanoutVerification = jest.fn() as AnyMock;
const mockLookupConfirmedChainTx = jest.fn() as AnyMock;

const transactionClient = {
	$queryRaw: mockQueryRaw,
	hydraRelation: { findUnique: mockFindRelation },
	hydraHead: {
		// The prior-head check asks for live, settling, and Final heads in one query (OR);
		// the evidence rechecks ask for Final heads (status: 'Final') or settling heads (status: { in }).
		findMany: async (args: { where: { OR?: unknown; status?: unknown } }) => {
			const finalHeads = (await mockFindFinalHeads(args)) as Array<Record<string, unknown>>;
			const settlingHeads = (await mockFindSettlingHeads(args)) as Array<Record<string, unknown>>;
			if (args.where.OR !== undefined) {
				const active = (await mockFindActiveHead()) as Record<string, unknown> | null;
				return [
					...(active === null ? [] : [{ ...active, status: 'Open' }]),
					...settlingHeads.map((head) => ({ status: 'Closed', ...head })),
					...finalHeads.map((head) => ({ ...head, status: 'Final' })),
				];
			}
			if (args.where.status === 'Final') return finalHeads;
			return settlingHeads;
		},
		create: mockCreateHead,
		findUniqueOrThrow: mockFindCreatedHead,
	},
	transaction: { count: mockTransactionCount },
	hydraTopup: { count: mockHydraTopupCount },
	hydraDecommit: { count: mockHydraDecommitCount },
	guardedHydraTransfer: { count: mockGuardedHydraTransferCount },
	paymentRequest: { count: mockPaymentHandoffCount, findMany: mockPaymentRequests },
	purchaseRequest: { count: mockPurchaseHandoffCount, findMany: mockPurchaseRequests },
	hydraLocalParticipant: {
		findFirst: mockHydraLocalParticipantFindFirst,
		findUnique: mockFindLocalParticipant,
		updateMany: mockClaimLocalParticipant,
	},
	hydraRemoteParticipant: {
		findUnique: mockFindRemoteParticipant,
		updateMany: mockClaimRemoteParticipant,
	},
};

jest.unstable_mockModule('@masumi/payment-core/auth', () => ({
	adminAuthenticatedEndpointFactory: { build: (definition: unknown) => definition },
}));

jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	prisma: {
		$transaction: mockTransaction,
		hydraRelation: { findUnique: mockFindRelationForFanoutVerification },
	},
}));

jest.unstable_mockModule('@/services/shared/chain-tx-lookup', () => ({
	lookupConfirmedChainTx: mockLookupConfirmedChainTx,
}));

const actualHeadInitValidation = await import('@/lib/hydra/hydra/head-init-validation');

jest.unstable_mockModule('@/lib/hydra/hydra/head-init-validation', () => ({
	...actualHeadInitValidation,
	observeHydraHeadSettlementOnChain: mockObserveHydraHeadSettlementOnChain,
}));

jest.unstable_mockModule('@/utils/blockfrost', () => ({
	getBlockfrostInstance: jest.fn(() => ({})),
}));

jest.unstable_mockModule('@masumi/payment-core/serializable-semaphore', () => ({
	withSerializableSlotRetry: async (operation: () => Promise<unknown>) => await operation(),
}));

jest.unstable_mockModule('@masumi/payment-core/logger', () => ({
	logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let createBoundHydraHead: typeof import('./create-head').createBoundHydraHead;

beforeAll(async () => {
	({ createBoundHydraHead } = await import('./create-head'));
});

const relation = {
	id: 'relation-1',
	network: 'Preprod',
	localHotWalletId: 'local-wallet-1',
	remoteWalletId: 'remote-wallet-1',
};

const localParticipant = {
	id: 'local-participant-1',
	walletId: relation.localHotWalletId,
	hydraHostId: 'host-1',
	hydraHeadId: null,
	Wallet: {
		deletedAt: null,
		PaymentSource: { id: 'payment-source-1', network: relation.network, deletedAt: null },
	},
};

const remoteParticipant = {
	id: 'remote-participant-1',
	walletId: relation.remoteWalletId,
	hydraHeadId: null,
	Wallet: {
		PaymentSource: { id: 'payment-source-1', network: relation.network, deletedAt: null },
	},
};

const input = {
	hydraRelationId: relation.id,
	contestationPeriod: 86_400n,
	localParticipantId: localParticipant.id,
	remoteParticipantId: remoteParticipant.id,
};

beforeEach(() => {
	jest.clearAllMocks();
	mockTransaction.mockImplementation(
		async (operation: (tx: typeof transactionClient) => Promise<unknown>) => await operation(transactionClient),
	);
	mockFindRelation.mockResolvedValue(relation);
	mockQueryRaw.mockResolvedValue([{ id: relation.id, pausedAt: null }]);
	mockFindActiveHead.mockResolvedValue(null);
	mockFindFinalHeads.mockResolvedValue([]);
	mockFindSettlingHeads.mockResolvedValue([]);
	mockTransactionCount.mockResolvedValue(0);
	mockHydraTopupCount.mockResolvedValue(0);
	mockHydraDecommitCount.mockResolvedValue(0);
	mockGuardedHydraTransferCount.mockResolvedValue(0);
	mockHydraLocalParticipantFindFirst.mockResolvedValue(null);
	mockPaymentHandoffCount.mockResolvedValue(0);
	mockPurchaseHandoffCount.mockResolvedValue(0);
	mockPaymentRequests.mockResolvedValue([]);
	mockPurchaseRequests.mockResolvedValue([]);
	mockFindLocalParticipant.mockResolvedValue(localParticipant);
	mockFindRemoteParticipant.mockResolvedValue(remoteParticipant);
	mockCreateHead.mockResolvedValue({ id: 'head-1' });
	mockClaimLocalParticipant.mockResolvedValue({ count: 1 });
	mockClaimRemoteParticipant.mockResolvedValue({ count: 1 });
	mockFindCreatedHead.mockResolvedValue({ id: 'head-1' });
	mockFindRelationForFanoutVerification.mockImplementation(async () => {
		const finalHeads = ((await mockFindFinalHeads()) as Array<Record<string, unknown>>).map((head) => ({
			status: 'Final',
			...head,
		}));
		const settlingHeads = ((await mockFindSettlingHeads()) as Array<Record<string, unknown>>).map((head) => ({
			status: 'Closed',
			...head,
		}));
		return {
			network: relation.network,
			LocalHotWallet: {
				PaymentSource: {
					network: relation.network,
					PaymentSourceConfig: { rpcProviderApiKey: 'blockfrost-project-key' },
				},
			},
			Heads: [...settlingHeads, ...finalHeads],
		};
	});
	mockObserveHydraHeadSettlementOnChain.mockResolvedValue({
		kind: 'closed',
		latestTxHash: 'c'.repeat(64),
		snapshotNumber: 5n,
		contestationDeadlineMs: BigInt(Date.now() + 3_600_000),
	});
	mockLookupConfirmedChainTx.mockResolvedValue('confirmed-valid');
});

describe('createBoundHydraHead', () => {
	it('does not adopt a reserved node after its Host was paused', async () => {
		mockQueryRaw.mockResolvedValue([{ id: relation.id, pausedAt: new Date() }]);

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({ statusCode: 409 });
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('claims the exact relation participants in one Serializable transaction', async () => {
		await expect(createBoundHydraHead(input)).resolves.toMatchObject({ id: 'head-1' });

		expect(mockTransaction).toHaveBeenCalledWith(
			expect.any(Function),
			expect.objectContaining({ isolationLevel: 'Serializable' }),
		);
		expect(mockCreateHead).toHaveBeenCalledWith({
			data: { hydraRelationId: relation.id, contestationPeriod: input.contestationPeriod },
			select: { id: true },
		});
		expect(mockClaimLocalParticipant).toHaveBeenCalledWith({
			where: {
				id: localParticipant.id,
				walletId: relation.localHotWalletId,
				hydraHeadId: null,
			},
			data: { hydraHeadId: 'head-1' },
		});
		expect(mockClaimRemoteParticipant).toHaveBeenCalledWith({
			where: {
				id: remoteParticipant.id,
				walletId: relation.remoteWalletId,
				hydraHeadId: null,
			},
			data: { hydraHeadId: 'head-1' },
		});
	});

	it('links the invite inside the head transaction, after both participants are claimed', async () => {
		const linkInvite = jest.fn(async (_tx: unknown, _hydraHeadId: string) => {});
		await expect(createBoundHydraHead({ ...input, linkInvite })).resolves.toMatchObject({ id: 'head-1' });

		expect(linkInvite).toHaveBeenCalledWith(transactionClient, 'head-1');
		expect(linkInvite.mock.invocationCallOrder[0]).toBeGreaterThan(
			mockClaimRemoteParticipant.mock.invocationCallOrder[0],
		);
	});

	it('fails the head transaction when the invite cannot be linked', async () => {
		const linkInvite = jest.fn(async () => {
			throw createHttpError(409, 'the invite was adopted or discarded concurrently');
		});
		await expect(createBoundHydraHead({ ...input, linkInvite })).rejects.toMatchObject({ statusCode: 409 });
		expect(mockFindCreatedHead).not.toHaveBeenCalled();
	});

	it('rejects a participant belonging to another relation wallet', async () => {
		mockFindLocalParticipant.mockResolvedValue({ ...localParticipant, walletId: 'different-local-wallet' });
		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 400,
			message: 'Local participant does not belong to the Hydra relation wallet',
		});

		mockFindLocalParticipant.mockResolvedValue(localParticipant);
		mockFindRemoteParticipant.mockResolvedValue({ ...remoteParticipant, walletId: 'different-remote-wallet' });
		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 400,
			message: 'Remote participant does not belong to the Hydra relation wallet',
		});
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects a participant wallet on another network or an inactive source', async () => {
		mockFindLocalParticipant.mockResolvedValue({
			...localParticipant,
			Wallet: {
				...localParticipant.Wallet,
				PaymentSource: { id: 'payment-source-1', network: 'Mainnet', deletedAt: null },
			},
		});
		await expect(createBoundHydraHead(input)).rejects.toMatchObject({ statusCode: 400 });

		mockFindLocalParticipant.mockResolvedValue(localParticipant);
		mockFindRemoteParticipant.mockResolvedValue({
			...remoteParticipant,
			Wallet: {
				PaymentSource: { id: 'payment-source-1', network: relation.network, deletedAt: new Date() },
			},
		});
		await expect(createBoundHydraHead(input)).rejects.toMatchObject({ statusCode: 409 });
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects relation wallets from different payment sources', async () => {
		mockFindRemoteParticipant.mockResolvedValue({
			...remoteParticipant,
			Wallet: {
				PaymentSource: { id: 'payment-source-2', network: relation.network, deletedAt: null },
			},
		});

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 400,
			message: 'Hydra relation wallets must belong to the same payment source',
		});
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects a second non-final head for the relation', async () => {
		mockFindActiveHead.mockResolvedValue({ id: 'existing-head' });

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: 'Hydra relation already has a non-final head',
		});
		expect(mockFindLocalParticipant).not.toHaveBeenCalled();
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects replacement until every prior Final head has durable fanout proof', async () => {
		mockFindFinalHeads.mockResolvedValue([
			{
				id: 'previous-head',
				fanoutTxHash: null,
				reconciliationCompletedAt: new Date(),
				_count: { Transactions: 0 },
			},
		]);

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: 'Previous Hydra head fanout is not independently confirmed or its L2 state is not fully adopted',
		});
		expect(mockFindLocalParticipant).not.toHaveBeenCalled();
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects replacement while a prior Final head still owns live L2 request state', async () => {
		mockFindFinalHeads.mockResolvedValue([
			{
				id: 'previous-head',
				fanoutTxHash: 'f'.repeat(64),
				reconciliationCompletedAt: new Date(),
				_count: { Transactions: 1 },
			},
		]);

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({ statusCode: 409 });
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it.each([
		['payment', mockPaymentHandoffCount],
		['purchase', mockPurchaseHandoffCount],
	] as const)('rejects replacement while a prior %s handoff is not adopted', async (_kind, countMock) => {
		mockFindFinalHeads.mockResolvedValue([
			{
				id: 'previous-head',
				fanoutTxHash: 'f'.repeat(64),
				reconciliationCompletedAt: new Date(),
				_count: { Transactions: 0 },
			},
		]);
		countMock.mockResolvedValue(1);

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: 'Previous Hydra head still has unadopted fanout handoffs',
		});
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('allows replacement after fanout proof and L1 adoption are durable', async () => {
		mockFindFinalHeads.mockResolvedValue([
			{
				id: 'previous-head',
				fanoutTxHash: 'f'.repeat(64),
				reconciliationCompletedAt: new Date(),
				_count: { Transactions: 0 },
			},
		]);

		await expect(createBoundHydraHead(input)).resolves.toMatchObject({ id: 'head-1' });
		expect(mockLookupConfirmedChainTx).toHaveBeenCalledWith({
			network: 'Preprod',
			rpcProviderApiKey: 'blockfrost-project-key',
			txHash: 'f'.repeat(64),
			requiredConfirmations: expect.any(Number),
		});
		expect(mockPaymentHandoffCount).toHaveBeenCalledWith({
			where: { hydraFanoutHandoffHeadId: { in: ['previous-head'] } },
		});
		expect(mockPurchaseHandoffCount).toHaveBeenCalledWith({
			where: { hydraFanoutHandoffHeadId: { in: ['previous-head'] } },
		});
	});

	it('freshly re-confirms every Final predecessor before creating a replacement', async () => {
		mockFindFinalHeads.mockResolvedValue([
			{
				id: 'previous-head-1',
				fanoutTxHash: 'e'.repeat(64),
				reconciliationCompletedAt: new Date(),
				_count: { Transactions: 0 },
			},
			{
				id: 'previous-head-2',
				fanoutTxHash: 'f'.repeat(64),
				reconciliationCompletedAt: new Date(),
				_count: { Transactions: 0 },
			},
		]);

		await expect(createBoundHydraHead(input)).resolves.toMatchObject({ id: 'head-1' });
		expect(mockLookupConfirmedChainTx).toHaveBeenCalledTimes(2);
		expect(mockLookupConfirmedChainTx).toHaveBeenNthCalledWith(1, expect.objectContaining({ txHash: 'e'.repeat(64) }));
		expect(mockLookupConfirmedChainTx).toHaveBeenNthCalledWith(2, expect.objectContaining({ txHash: 'f'.repeat(64) }));
	});

	it.each(['not-found', 'pending', 'confirmed-invalid'] as const)(
		'rejects replacement when fresh L1 evidence reports %s',
		async (lookupResult) => {
			mockFindFinalHeads.mockResolvedValue([
				{
					id: 'previous-head',
					fanoutTxHash: 'f'.repeat(64),
					reconciliationCompletedAt: new Date(),
					_count: { Transactions: 0 },
				},
			]);
			mockLookupConfirmedChainTx.mockResolvedValue(lookupResult);

			await expect(createBoundHydraHead(input)).rejects.toMatchObject({
				statusCode: 409,
				message: 'Previous Hydra head fanout is no longer durably confirmed on L1',
			});
			expect(mockTransaction).not.toHaveBeenCalled();
			expect(mockCreateHead).not.toHaveBeenCalled();
		},
	);

	it('returns a retryable error when fresh L1 fanout observation is transient', async () => {
		mockFindFinalHeads.mockResolvedValue([
			{
				id: 'previous-head',
				fanoutTxHash: 'f'.repeat(64),
				reconciliationCompletedAt: new Date(),
				_count: { Transactions: 0 },
			},
		]);
		mockLookupConfirmedChainTx.mockResolvedValue('transient-error');

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 503,
			message: 'Cannot independently re-confirm previous Hydra fanout',
		});
		expect(mockTransaction).not.toHaveBeenCalled();
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects when the predecessor fanout hash changes after fresh verification but before the locked recheck', async () => {
		mockFindRelationForFanoutVerification.mockResolvedValue({
			network: relation.network,
			LocalHotWallet: {
				PaymentSource: {
					network: relation.network,
					PaymentSourceConfig: { rpcProviderApiKey: 'blockfrost-project-key' },
				},
			},
			Heads: [
				{
					id: 'previous-head',
					status: 'Final',
					fanoutTxHash: 'f'.repeat(64),
					reconciliationCompletedAt: new Date(),
				},
			],
		});
		mockFindFinalHeads.mockResolvedValue([
			{
				id: 'previous-head',
				fanoutTxHash: 'e'.repeat(64),
				reconciliationCompletedAt: new Date(),
				_count: { Transactions: 0 },
			},
		]);

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: 'Previous Hydra head fanout evidence changed during replacement verification',
		});
		expect(mockLookupConfirmedChainTx).toHaveBeenCalledWith(expect.objectContaining({ txHash: 'f'.repeat(64) }));
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects replacement when a prior head still has current L2 request ownership', async () => {
		mockFindFinalHeads.mockResolvedValue([
			{
				id: 'previous-head',
				fanoutTxHash: 'f'.repeat(64),
				reconciliationCompletedAt: new Date(),
				_count: { Transactions: 0 },
			},
		]);
		mockPurchaseRequests.mockResolvedValue([
			{
				layer: 'L1',
				onChainState: 'Withdrawn',
				currentHydraUtxoTxHash: null,
				currentHydraUtxoOutputIndex: null,
				currentHydraUtxoValue: null,
				unresolvedHydraTerminalTxHash: null,
				unresolvedHydraTerminalReason: null,
				hydraFanoutHandoffHeadId: null,
				hydraFanoutHandoffTxHash: null,
				hydraFanoutHandoffOutputIndex: null,
				CurrentTransaction: { status: 'Confirmed', txHash: 'a'.repeat(64) },
			},
		]);

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({ statusCode: 409 });
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects an unsafe mainnet contestation period', async () => {
		mockFindRelation.mockResolvedValue({ ...relation, network: 'Mainnet' });
		mockFindRelationForFanoutVerification.mockResolvedValue({
			network: 'Mainnet',
			LocalHotWallet: {
				PaymentSource: {
					network: 'Mainnet',
					PaymentSourceConfig: { rpcProviderApiKey: 'blockfrost-project-key' },
				},
			},
			Heads: [],
		});

		await expect(createBoundHydraHead({ ...input, contestationPeriod: 43_199n })).rejects.toMatchObject({
			statusCode: 400,
			message: 'Mainnet Hydra heads require a contestation period of at least 43200 seconds',
		});
		expect(mockFindActiveHead).not.toHaveBeenCalled();
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rolls back when a guarded participant claim loses a race', async () => {
		mockClaimLocalParticipant.mockResolvedValue({ count: 0 });

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: 'Local participant was concurrently assigned to another head',
		});
		expect(mockClaimRemoteParticipant).not.toHaveBeenCalled();
		expect(mockFindCreatedHead).not.toHaveBeenCalled();
	});

	it('translates the partial unique-index race into a conflict', async () => {
		mockTransaction.mockRejectedValue(Object.assign(new Error('unique race'), { code: 'P2002' }));

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: 'Hydra relation or participant was concurrently assigned to another head',
		});
	});

	it('allows a replacement head while a prior head is Closed with zero active work and confirmed L1 Close', async () => {
		mockFindSettlingHeads.mockResolvedValue([
			{
				id: 'settling-head',
				status: 'Closed',
				headIdentifier: 'a'.repeat(56),
				latestSnapshotNumber: 5n,
				contestGapSince: null,
				contestWatchIssueSince: null,
				_count: { Transactions: 0 },
			},
		]);

		await expect(createBoundHydraHead(input)).resolves.toMatchObject({ id: 'head-1' });
		expect(mockObserveHydraHeadSettlementOnChain).toHaveBeenCalledWith(
			expect.objectContaining({ headId: 'a'.repeat(56) }),
		);
		expect(mockLookupConfirmedChainTx).toHaveBeenCalledWith(expect.objectContaining({ txHash: 'c'.repeat(64) }));
		expect(mockCreateHead).toHaveBeenCalledTimes(1);
	});

	it('rejects replacement when a Closed predecessor closed on an older snapshot on L1', async () => {
		mockFindSettlingHeads.mockResolvedValue([
			{
				id: 'settling-head',
				status: 'Closed',
				headIdentifier: 'a'.repeat(56),
				latestSnapshotNumber: 6n,
				contestGapSince: null,
				contestWatchIssueSince: null,
				_count: { Transactions: 0 },
			},
		]);
		mockObserveHydraHeadSettlementOnChain.mockResolvedValue({
			kind: 'closed',
			latestTxHash: 'c'.repeat(64),
			snapshotNumber: 5n,
			contestationDeadlineMs: BigInt(Date.now() + 3_600_000),
		});

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: expect.stringContaining('older snapshot'),
		});
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects replacement when a Closed predecessor still has unrecovered deposits or an in-flight withdrawal', async () => {
		mockFindSettlingHeads.mockResolvedValue([
			{
				id: 'settling-head',
				status: 'Closed',
				headIdentifier: 'a'.repeat(56),
				latestSnapshotNumber: 5n,
				contestGapSince: null,
				contestWatchIssueSince: null,
				_count: { Transactions: 0 },
			},
		]);
		mockHydraTopupCount.mockResolvedValueOnce(1);

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: expect.stringContaining('unrecovered deposits'),
		});

		mockHydraDecommitCount.mockResolvedValueOnce(1);
		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: expect.stringContaining('in-flight withdrawal'),
		});
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects replacement when a Closed predecessor has an active contest-watch outage', async () => {
		mockFindSettlingHeads.mockResolvedValue([
			{
				id: 'settling-head',
				status: 'Closed',
				headIdentifier: 'a'.repeat(56),
				latestSnapshotNumber: 5n,
				contestGapSince: null,
				contestWatchIssueSince: new Date(),
				_count: { Transactions: 0 },
			},
		]);

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: expect.stringContaining('contest-watch'),
		});
		expect(mockCreateHead).not.toHaveBeenCalled();
	});

	it('rejects replacement when a settling head changes between L1 check and locked recheck', async () => {
		mockFindRelationForFanoutVerification.mockResolvedValueOnce({
			network: relation.network,
			LocalHotWallet: {
				PaymentSource: {
					network: relation.network,
					PaymentSourceConfig: { rpcProviderApiKey: 'blockfrost-project-key' },
				},
			},
			Heads: [
				{
					id: 'settling-head',
					status: 'Closed',
					headIdentifier: 'a'.repeat(56),
					latestSnapshotNumber: 5n,
					contestGapSince: null,
					contestWatchIssueSince: null,
				},
			],
		});
		mockFindSettlingHeads.mockResolvedValue([
			{
				id: 'settling-head',
				status: 'Closed',
				headIdentifier: 'a'.repeat(56),
				latestSnapshotNumber: 6n,
				contestGapSince: null,
				contestWatchIssueSince: null,
				_count: { Transactions: 0 },
			},
		]);

		await expect(createBoundHydraHead(input)).rejects.toMatchObject({
			statusCode: 409,
			message: 'Previous Hydra head settlement state changed during replacement verification; retry',
		});
		expect(mockCreateHead).not.toHaveBeenCalled();
	});
});
