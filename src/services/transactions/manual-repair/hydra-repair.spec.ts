import { jest } from '@jest/globals';
import {
	HydraHeadStatus,
	OnChainState,
	PaymentAction,
	PurchasingAction,
	TransactionLayer,
	TransactionStatus,
} from '@/generated/prisma/client';

const updatedAt = new Date('2026-09-15T14:21:46Z');
const txHash = 'a'.repeat(64);
const continuationHash = 'b'.repeat(64);

const makeRequest = () => ({
	id: 'request',
	paymentSourceId: 'source',
	updatedAt,
	nextActionId: 'old-action',
	onChainState: OnChainState.FundsOrDatumInvalid as OnChainState | null,
	resultHash: null as string | null,
	layer: TransactionLayer.L2 as TransactionLayer,
	currentTransactionId: 'transaction' as string | null,
	currentHydraUtxoTxHash: txHash as string | null,
	currentHydraUtxoOutputIndex: 0 as number | null,
	unresolvedHydraTerminalTxHash: null as string | null,
	hydraFanoutHandoffHeadId: null as string | null,
	CurrentTransaction: {
		txHash,
		layer: TransactionLayer.L2 as TransactionLayer,
		hydraHeadId: 'head',
		status: TransactionStatus.Confirmed as TransactionStatus,
	} as {
		txHash: string;
		layer: TransactionLayer;
		hydraHeadId: string | null;
		status: TransactionStatus;
	} | null,
	TransactionHistory: [] as Array<{ hydraHeadId: string | null }>,
	NextAction: {
		requestedAction: PurchasingAction.WaitingForManualAction as PurchasingAction | PaymentAction,
		resultHash: null as string | null,
	},
});
let request = makeRequest();
const updatePurchase = jest.fn<(...args: any[]) => Promise<any>>();
const updatePayment = jest.fn<(...args: any[]) => Promise<any>>();
const head = jest.fn<(...args: any[]) => Promise<any>>();
const admission = jest.fn<(...args: any[]) => Promise<boolean>>();
const fresh = jest.fn<() => void>();
const makeEvidence = () => ({
	txHash,
	outputIndex: 0,
	derivedOnChainState: OnChainState.FundsLocked as OnChainState,
	resultHash: null as string | null,
	buyerCooldownTime: 0n,
	sellerCooldownTime: 0n,
	headId: 'head',
	buyerWallet: { walletVkey: 'buyer', walletAddress: 'buyer-address' },
	previousHydraUtxoRef: { txHash: txHash as string | null, outputIndex: 0 as number | null },
	currentHydraUtxoRef: { txHash, outputIndex: 0 },
	currentTransactionId: 'transaction' as string | null,
	requestUpdatedAt: updatedAt,
	ownerEpoch: 1n,
	outputAmounts: [{ unit: 'lovelace', quantity: '4460850' }],
	assertFresh: fresh,
});
const validate = jest.fn<(...args: any[]) => Promise<any>>();
const createObservation = jest.fn(async () => ({ id: 'repaired-observation' }));
const updateObservation = jest.fn();
const tx = {
	transaction: { findFirst: jest.fn(async () => null), create: createObservation, update: updateObservation },
	hydraHead: { findUnique: head },
	purchaseRequest: { findUnique: jest.fn(async () => request), update: updatePurchase },
	paymentRequest: { findUnique: jest.fn(async () => request), update: updatePayment },
};
const transaction = jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
class Conflict extends Error {}
jest.unstable_mockModule('./index', () => ({
	RepairConflictError: Conflict,
	RepairValidationError: class extends Error {},
}));

const actualValidationHelpers = await import('./hydra-validation');
jest.unstable_mockModule('./hydra-validation', () => ({
	validateHydraRepair: validate,
	isAllowedHydraRepairAction: actualValidationHelpers.isAllowedHydraRepairAction,
	isTerminalOnChainState: actualValidationHelpers.isTerminalOnChainState,
	resolveHydraRepairHeadId: actualValidationHelpers.resolveHydraRepairHeadId,
}));
jest.unstable_mockModule('@masumi/payment-core/db', () => ({ prisma: { $transaction: transaction } }));
jest.unstable_mockModule('@masumi/payment-core/db-retry', () => ({
	retryOnSerializationConflict: async (fn: () => Promise<unknown>) => fn(),
}));
jest.unstable_mockModule('@masumi/payment-core/logger', () => ({ logger: { warn: jest.fn() } }));
jest.unstable_mockModule('@/services/hydra-connection-manager/hydra-datum-guards', () => ({
	lockHydraMutationAdmission: admission,
	persistedHydraValue: (value: unknown) => value,
}));
const { repairHydraRequest } = await import('./hydra-repair');
const params = {
	kind: 'purchase' as const,
	requestId: 'request',
	txHash,
	expectedVersion: {
		updatedAt,
		currentTransactionId: 'transaction' as string | null,
		onChainState: OnChainState.FundsOrDatumInvalid as OnChainState | null,
		resultHash: null as string | null,
	},
};

beforeEach(() => {
	jest.clearAllMocks();
	request = makeRequest();
	validate.mockResolvedValue(makeEvidence());
	admission.mockResolvedValue(true);
	head.mockResolvedValue({ ownerEpoch: 1n, status: HydraHeadStatus.Open, isClosing: false });
	fresh.mockReset();
});

it.each(['purchase', 'payment'] as const)(
	'repairs %s atomically and retains the original L2 transaction',
	async (kind) => {
		const result = await repairHydraRequest({ ...params, kind });
		const update = kind === 'purchase' ? updatePurchase : updatePayment;
		expect(result).toEqual({
			requestId: 'request',
			txHash,
			transactionId: 'repaired-observation',
			previousOnChainState: OnChainState.FundsOrDatumInvalid,
			newOnChainState: OnChainState.FundsLocked,
			forced: false,
		});
		expect(update).toHaveBeenCalledWith({
			where: { id: 'request', updatedAt, nextActionId: 'old-action' },
			data: {
				onChainState: OnChainState.FundsLocked,
				resultHash: null,
				buyerCoolDownTime: 0n,
				sellerCoolDownTime: 0n,
				currentHydraUtxoTxHash: txHash,
				currentHydraUtxoOutputIndex: 0,
				currentHydraUtxoValue: makeEvidence().outputAmounts,
				ActionHistory: { connect: { id: 'old-action' } },
				TransactionHistory: { connect: [{ id: 'transaction' }, { id: 'repaired-observation' }] },
				CurrentTransaction: { connect: { id: 'repaired-observation' } },
				NextAction: { create: { requestedAction: 'WaitingForExternalAction' } },
				...(kind === 'payment'
					? {
							BuyerWallet: {
								connectOrCreate: {
									where: {
										paymentSourceId_walletVkey_walletAddress_type: {
											paymentSourceId: 'source',
											...makeEvidence().buyerWallet,
											type: 'Buyer',
										},
									},
									create: {
										...makeEvidence().buyerWallet,
										type: 'Buyer',
										PaymentSource: { connect: { id: 'source' } },
									},
								},
							},
						}
					: {}),
			},
		});
		expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
		expect(fresh).toHaveBeenCalledTimes(2);
		expect(createObservation).toHaveBeenCalledWith({
			data: {
				txHash,
				status: TransactionStatus.Confirmed,
				layer: TransactionLayer.L2,
				HydraHead: { connect: { id: 'head' } },
				previousOnChainState: OnChainState.FundsOrDatumInvalid,
				newOnChainState: OnChainState.FundsLocked,
			},
			select: { id: true },
		});
		expect(updateObservation).not.toHaveBeenCalled();
	},
);

it('repairs a rewound seller payment to a live ResultSubmitted continuation', async () => {
	request.onChainState = OnChainState.FundsLocked;
	request.NextAction.requestedAction = PaymentAction.WithdrawRequested;
	validate.mockResolvedValue({
		...makeEvidence(),
		txHash: continuationHash,
		outputIndex: 1,
		derivedOnChainState: OnChainState.ResultSubmitted,
		resultHash: 'deadbeef',
		sellerCooldownTime: 900n,
		currentHydraUtxoRef: { txHash: continuationHash, outputIndex: 1 },
	});

	const result = await repairHydraRequest({
		kind: 'payment',
		requestId: 'request',
		txHash: continuationHash,
		expectedVersion: {
			updatedAt,
			currentTransactionId: 'transaction',
			onChainState: OnChainState.FundsLocked,
			resultHash: null,
		},
	});
	expect(result).toEqual({
		requestId: 'request',
		txHash: continuationHash,
		transactionId: 'repaired-observation',
		previousOnChainState: OnChainState.FundsLocked,
		newOnChainState: OnChainState.ResultSubmitted,
		forced: false,
	});
	expect(updatePayment).toHaveBeenCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({
				onChainState: OnChainState.ResultSubmitted,
				resultHash: 'deadbeef',
				sellerCoolDownTime: 900n,
				buyerCoolDownTime: 0n,
				currentHydraUtxoTxHash: continuationHash,
				currentHydraUtxoOutputIndex: 1,
				NextAction: { create: { requestedAction: PaymentAction.WithdrawRequested } },
			}),
		}),
	);
});

it('preserves SubmitResultRequested and its resultHash when the requested result is not yet on-chain', async () => {
	request.onChainState = OnChainState.FundsLocked;
	request.NextAction = {
		requestedAction: PaymentAction.SubmitResultRequested,
		resultHash: 'pending-result-hash',
	};
	validate.mockResolvedValue({
		...makeEvidence(),
		derivedOnChainState: OnChainState.FundsLocked,
		resultHash: null,
	});

	await repairHydraRequest({
		kind: 'payment',
		requestId: 'request',
		txHash,
		expectedVersion: {
			updatedAt,
			currentTransactionId: 'transaction',
			onChainState: OnChainState.FundsLocked,
			resultHash: null,
		},
	});
	expect(updatePayment).toHaveBeenCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({
				NextAction: {
					create: {
						requestedAction: PaymentAction.SubmitResultRequested,
						resultHash: 'pending-result-hash',
					},
				},
			}),
		}),
	);
});

it('clears SubmitResultRequested to WaitingForExternalAction when the repaired output already carries that resultHash', async () => {
	request.onChainState = OnChainState.FundsLocked;
	request.NextAction = {
		requestedAction: PaymentAction.SubmitResultRequested,
		resultHash: 'deadbeef',
	};
	validate.mockResolvedValue({
		...makeEvidence(),
		txHash: continuationHash,
		derivedOnChainState: OnChainState.ResultSubmitted,
		resultHash: 'deadbeef',
	});

	await repairHydraRequest({
		kind: 'payment',
		requestId: 'request',
		txHash: continuationHash,
		expectedVersion: {
			updatedAt,
			currentTransactionId: 'transaction',
			onChainState: OnChainState.FundsLocked,
			resultHash: null,
		},
	});
	expect(updatePayment).toHaveBeenCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({
				NextAction: { create: { requestedAction: PaymentAction.WaitingForExternalAction } },
			}),
		}),
	);
});

it('preserves valid queued purchase actions and clears superseded ones', async () => {
	request.onChainState = OnChainState.FundsLocked;
	request.NextAction = { requestedAction: PurchasingAction.WithdrawRefundRequested, resultHash: null };
	validate.mockResolvedValue({ ...makeEvidence(), derivedOnChainState: OnChainState.FundsLocked });

	await repairHydraRequest({
		...params,
		expectedVersion: { ...params.expectedVersion, onChainState: OnChainState.FundsLocked },
	});
	expect(updatePurchase).toHaveBeenLastCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({
				NextAction: { create: { requestedAction: PurchasingAction.WithdrawRefundRequested } },
			}),
		}),
	);

	// If the seller already submitted a result on-chain, WithdrawRefundRequested is no longer valid.
	validate.mockResolvedValue({
		...makeEvidence(),
		txHash: continuationHash,
		derivedOnChainState: OnChainState.ResultSubmitted,
		resultHash: 'deadbeef',
	});
	await repairHydraRequest({
		...params,
		txHash: continuationHash,
		expectedVersion: { ...params.expectedVersion, onChainState: OnChainState.FundsLocked },
	});
	expect(updatePurchase).toHaveBeenLastCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({
				NextAction: { create: { requestedAction: PurchasingAction.WaitingForExternalAction } },
			}),
		}),
	);
});

it('repairs a request whose CurrentTransaction is null using TransactionHistory head binding', async () => {
	request.currentTransactionId = null;
	request.CurrentTransaction = null;
	request.currentHydraUtxoTxHash = null;
	request.currentHydraUtxoOutputIndex = null;
	request.TransactionHistory = [{ hydraHeadId: 'head' }];
	validate.mockResolvedValue({
		...makeEvidence(),
		currentTransactionId: null,
		previousHydraUtxoRef: { txHash: null, outputIndex: null },
	});

	const result = await repairHydraRequest({
		...params,
		expectedVersion: { ...params.expectedVersion, currentTransactionId: null },
	});
	expect(result.newOnChainState).toBe(OnChainState.FundsLocked);
	expect(updatePurchase).toHaveBeenCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({
				TransactionHistory: { connect: [{ id: 'repaired-observation' }] },
			}),
		}),
	);
});

it('recovers the old unsupported locking retry without queuing another lock', async () => {
	request.NextAction.requestedAction = PurchasingAction.FundsLockingRequested;
	await expect(repairHydraRequest(params)).resolves.toMatchObject({ newOnChainState: OnChainState.FundsLocked });
});

it.each([
	[
		'version',
		() => {
			request.updatedAt = new Date(updatedAt.getTime() + 1);
		},
	],
	[
		'current transaction',
		() => {
			request.currentTransactionId = 'other';
		},
	],
	[
		'state',
		() => {
			request.onChainState = OnChainState.ResultSubmitted;
		},
	],
	[
		'terminal state',
		() => {
			request.onChainState = OnChainState.Withdrawn;
		},
	],
	[
		'layer',
		() => {
			request.layer = TransactionLayer.L1;
		},
	],
	[
		'output hash',
		() => {
			request.currentHydraUtxoTxHash = 'b'.repeat(64);
		},
	],
	[
		'output index',
		() => {
			request.currentHydraUtxoOutputIndex = 1;
		},
	],
	[
		'transaction head',
		() => {
			request.CurrentTransaction!.hydraHeadId = 'other';
		},
	],
	[
		'transaction layer',
		() => {
			request.CurrentTransaction!.layer = TransactionLayer.L1;
		},
	],
	[
		'pending transaction',
		() => {
			request.CurrentTransaction!.status = TransactionStatus.Pending;
		},
	],
	[
		'terminal spend',
		() => {
			request.unresolvedHydraTerminalTxHash = 'terminal';
		},
	],
	[
		'fanout handoff',
		() => {
			request.hydraFanoutHandoffHeadId = 'head';
		},
	],
	[
		'active action',
		() => {
			request.NextAction.requestedAction = PurchasingAction.FundsLockingInitiated;
		},
	],
	[
		'terminal action',
		() => {
			request.NextAction.requestedAction = PurchasingAction.None;
		},
	],
] as const)('rejects changed %s without updating the request', async (_name, change) => {
	change();
	await expect(repairHydraRequest(params)).rejects.toBeInstanceOf(Conflict);
	expect(updatePurchase).not.toHaveBeenCalled();
	expect(updatePayment).not.toHaveBeenCalled();
});

it('rejects a validator snapshot newer than the preview', async () => {
	validate.mockResolvedValue({ ...makeEvidence(), requestUpdatedAt: new Date(updatedAt.getTime() + 1) });
	await expect(repairHydraRequest(params)).rejects.toBeInstanceOf(Conflict);
	expect(transaction).not.toHaveBeenCalled();
});

it.each([
	['admission revoked', () => admission.mockResolvedValue(false)],
	[
		'closing',
		() =>
			head.mockResolvedValue({
				ownerEpoch: 1n,
				status: HydraHeadStatus.Open,
				isClosing: true,
			}),
	],
	['owner changed', () => head.mockResolvedValue({ ownerEpoch: 2n, status: HydraHeadStatus.Open, isClosing: false })],
	[
		'head closed',
		() =>
			head.mockResolvedValue({
				ownerEpoch: 1n,
				status: HydraHeadStatus.Closed,
				isClosing: false,
			}),
	],
	[
		'output spent',
		() =>
			fresh.mockImplementation(() => {
				throw new Conflict();
			}),
	],
] as const)('rejects %s before writing', async (_name, change) => {
	change();
	await expect(repairHydraRequest(params)).rejects.toBeInstanceOf(Conflict);
	expect(updatePurchase).not.toHaveBeenCalled();
});

it('aborts the transaction if evidence changes during the update', async () => {
	fresh
		.mockImplementationOnce(() => {})
		.mockImplementationOnce(() => {
			throw new Conflict();
		});
	await expect(repairHydraRequest(params)).rejects.toBeInstanceOf(Conflict);
	expect(updatePurchase).toHaveBeenCalledTimes(1);
});
