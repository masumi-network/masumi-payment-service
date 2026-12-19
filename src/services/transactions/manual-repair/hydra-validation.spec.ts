import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
	HydraHeadStatus,
	Network,
	OnChainState,
	PaymentAction,
	PaymentSourceType,
	PurchasingAction,
	TransactionLayer,
	TransactionStatus,
} from '@/generated/prisma/client';

const lockHash = 'ab'.repeat(32);
const resultHashTx = 'bc'.repeat(32);
const unit = 'cd'.repeat(28);
const buyer = { walletVkey: 'buyer', walletAddress: 'buyer-address', paymentSourceId: 'source' };
const seller = { walletVkey: 'seller', walletAddress: 'seller-address', paymentSourceId: 'source' };

const makeRequest = () => ({
	id: 'request',
	updatedAt: new Date(0),
	paymentSourceId: 'source',
	blockchainIdentifier: 'identifier',
	onChainState: OnChainState.FundsOrDatumInvalid as OnChainState | null,
	layer: TransactionLayer.L2,
	currentHydraUtxoTxHash: lockHash as string | null,
	currentHydraUtxoOutputIndex: 0 as number | null,
	unresolvedHydraTerminalTxHash: null as string | null,
	hydraFanoutHandoffHeadId: null as string | null,
	NextAction: { requestedAction: PurchasingAction.WaitingForManualAction as PurchasingAction | PaymentAction },
	CurrentTransaction: {
		id: 'transaction',
		txHash: lockHash,
		layer: TransactionLayer.L2,
		status: TransactionStatus.Confirmed,
		hydraHeadId: 'head' as string | null,
	} as {
		id: string;
		txHash: string;
		layer: TransactionLayer;
		status: TransactionStatus;
		hydraHeadId: string | null;
	} | null,
	TransactionHistory: [] as Array<{ hydraHeadId: string | null }>,
	PaymentSource: {
		network: Network.Mainnet,
		paymentSourceType: PaymentSourceType.Web3CardanoV2,
		smartContractAddress: 'escrow',
		cooldownTime: 300_000,
	},
	SmartContractWallet: buyer,
	SellerWallet: seller,
	PaidFunds: [{ unit, amount: 900000n }],
	inputHash: 'input',
	payByTime: 100n,
	submitResultTime: 200n,
	unlockTime: 300n,
	externalDisputeUnlockTime: 400n,
	collateralReturnLovelace: 2000000n,
	buyerReturnAddress: null,
	sellerReturnAddress: null,
});

let request = makeRequest();
const makeHead = () => ({
	id: 'head',
	isEnabled: true,
	isClosing: false,
	initTxHash: 'init',
	headIdentifier: 'onchain-head',
	reconciliationCompletedAt: null,
	status: HydraHeadStatus.Open,
	ownerEpoch: 3n,
	// Production reality: snapshot confirmations never advance the DB tip of an Open head.
	latestSnapshotNumber: 0n,
	HydraRelation: { LocalHotWallet: buyer, RemoteWallet: seller },
});
let head = makeHead();
const findRequest = jest.fn(async () => request);
const findHead = jest.fn(async () => head);

const makeLockOutput = () => ({
	outputIndex: 0,
	address: 'escrow',
	plutusData: 'lock-datum',
	amount: [
		{ unit, quantity: '900000' },
		{ unit: 'lovelace', quantity: '2000000' },
	],
});
const makeResultOutput = () => ({
	outputIndex: 0,
	address: 'escrow',
	plutusData: 'result-datum',
	amount: [
		{ unit, quantity: '900000' },
		{ unit: 'lovelace', quantity: '2000000' },
	],
});

let lockOutput = makeLockOutput();
let resultOutput = makeResultOutput();

const makeLockEvidence = () => ({
	txHash: lockHash,
	inputs: [] as Array<{ txHash: string; outputIndex: number; bodyIndex: number }>,
	outputs: [lockOutput],
	signerVkeys: ['buyer'],
	requiredSignerVkeys: ['buyer'],
});
const makeResultEvidence = () => ({
	txHash: resultHashTx,
	inputs: [{ txHash: lockHash, outputIndex: 0, bodyIndex: 0 }],
	outputs: [resultOutput],
	signerVkeys: ['seller'],
	requiredSignerVkeys: ['seller'],
});

let evidenceByCbor: Record<string, ReturnType<typeof makeLockEvidence>>;
let confirmedByHash: Record<string, { cborHex: string; confirmedAtMs: number } | null>;
let decodedByDatum: Record<string, Record<string, unknown>>;

const makeLockDecoded = () => ({
	blockchainIdentifier: 'identifier',
	state: 0,
	buyerVkey: 'buyer',
	buyerAddress: 'buyer-address',
	sellerVkey: 'seller',
	sellerAddress: 'seller-address',
	buyerReturnAddress: null,
	sellerReturnAddress: null,
	inputHash: 'input',
	resultHash: null as string | null,
	buyerCooldownTime: 0n,
	sellerCooldownTime: 0n,
	collateralReturnLovelace: 2000000n,
	payByTime: 100n,
});
const makeResultDecoded = () => ({
	...makeLockDecoded(),
	state: 1,
	resultHash: 'deadbeef',
	sellerCooldownTime: 900n,
});

const currentOutput = jest.fn((_ref: string): string | null => 'serialized-output');
const node = {
	hasVerifiedPinnedSessions: true,
	confirmedTransactionHistoryReady: true,
	verifiedSnapshotNumber: 3n as bigint | undefined,
	l2MintCheck: { unburnedUnits: new Set<string>(), verifiedOutputs: new Map<string, string>() } as
		| { unburnedUnits: Set<string>; verifiedOutputs: Map<string, string> }
		| undefined,
	// Mirrors readVerifiedCurrentOutput: only the node's verified snapshot number yields the output.
	getVerifiedCurrentOutput: jest.fn((reference: string, expected: bigint) =>
		expected === node.verifiedSnapshotNumber ? currentOutput(reference) : null,
	),
	getConfirmedTransaction: jest.fn((txHash: string) => confirmedByHash[txHash] ?? null),
};
const manager = { flushHeadStatus: jest.fn(async () => {}), getNode: jest.fn(() => node) };
const canonicalCheck = jest.fn(() => ({ valid: true, errorNote: null as string | null }));
const continuationCheck = jest.fn(() => true);
const datumMismatch = jest.fn((): string | null => null);
const participants = jest.fn(() => true);
const tokensBacked = jest.fn(
	(_amounts: unknown, check: { unburnedUnits: Set<string> } | undefined) =>
		check != null && !check.unburnedUnits.has(unit),
);
const upper = jest.fn((): bigint | null => 90n);

jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	prisma: {
		purchaseRequest: { findUnique: findRequest },
		paymentRequest: { findUnique: findRequest },
		hydraHead: { findUnique: findHead },
	},
}));
jest.unstable_mockModule('@/services/hydra-connection-manager/hydra-connection-manager.service', () => ({
	getHydraConnectionManager: () => manager,
}));
jest.unstable_mockModule('@/services/hydra-connection-manager/hydra-datum-guards', () => ({
	continuationHasAuthorizedActor: continuationCheck,
	headParticipantsMatch: participants,
	requestedHydraTokensAreBacked: tokensBacked,
	validateCanonicalInitialLock: canonicalCheck,
}));
jest.unstable_mockModule('@/services/hydra-connection-manager/hydra-transaction-evidence', () => ({
	canonicalizeHydraAmounts: (amounts: Array<{ unit: string; quantity: string }>) => amounts,
	hydraValidityUpperBoundTimeMs: upper,
	parseHydraTransactionEvidence: (cborHex: string) => evidenceByCbor[cborHex] ?? null,
}));
jest.unstable_mockModule('@emurgo/cardano-serialization-lib-nodejs', () => ({
	FixedTransaction: {
		from_hex: (cborHex: string) => ({
			is_valid: () => cborHex !== 'invalid-cbor',
			body: () => ({ outputs: () => ({ get: () => lockOutput }) }),
		}),
	},
}));
jest.unstable_mockModule('@/lib/hydra/hydra/snapshot-verification', () => ({
	serializeCardanoTransactionOutput: () => 'serialized-output',
}));
jest.unstable_mockModule('@meshsdk/core', () => ({ deserializeDatum: (value: string) => value }));
jest.unstable_mockModule('@/utils/converter/string-datum-convert', () => ({
	decodeV2ContractDatum: (datum: string) => decodedByDatum[datum] ?? null,
}));
jest.unstable_mockModule('@/utils/hydra/l2-slot-context', () => ({ resolveHydraL2EvidenceSlotConfig: () => ({}) }));
jest.unstable_mockModule('./index', () => ({
	RepairValidationError: class extends Error {},
}));
jest.unstable_mockModule('@/utils/logic/l2-datum-validation', () => ({
	datumMatchesRequest: () => datumMismatch() == null,
	smartContractStateToOnChainState: (state: number) => {
		const map: Record<number, OnChainState> = {
			0: OnChainState.FundsLocked,
			1: OnChainState.ResultSubmitted,
			2: OnChainState.RefundRequested,
			3: OnChainState.Disputed,
			4: OnChainState.WithdrawAuthorized,
			5: OnChainState.RefundAuthorized,
		};
		return map[state] ?? null;
	},
}));

const { validateHydraRepair } = await import('./hydra-validation');
const validate = (txHash = lockHash, kind: 'purchase' | 'payment' = 'purchase') =>
	validateHydraRepair({ kind, requestId: 'request', txHash });

beforeEach(() => {
	jest.clearAllMocks();
	request = makeRequest();
	head = makeHead();
	lockOutput = makeLockOutput();
	resultOutput = makeResultOutput();
	evidenceByCbor = {
		'lock-cbor': makeLockEvidence(),
		'result-cbor': makeResultEvidence(),
	};
	confirmedByHash = {
		[lockHash]: { cborHex: 'lock-cbor', confirmedAtMs: 50 },
		[resultHashTx]: { cborHex: 'result-cbor', confirmedAtMs: 120 },
	};
	decodedByDatum = {
		'lock-datum': makeLockDecoded(),
		'result-datum': makeResultDecoded(),
	};
	node.hasVerifiedPinnedSessions = true;
	node.confirmedTransactionHistoryReady = true;
	node.verifiedSnapshotNumber = 3n;
	node.l2MintCheck = { unburnedUnits: new Set(), verifiedOutputs: new Map() };
	currentOutput.mockReturnValue('serialized-output');
	manager.getNode.mockReturnValue(node);
	canonicalCheck.mockReturnValue({ valid: true, errorNote: null });
	continuationCheck.mockReturnValue(true);
	datumMismatch.mockReturnValue(null);
	participants.mockReturnValue(true);
	upper.mockReturnValue(90n);
});

describe('Hydra repair evidence admission', () => {
	it('returns exact existing escrow and rechecks current evidence', async () => {
		const result = await validate();
		expect(result).toMatchObject({
			headId: 'head',
			currentTransactionId: 'transaction',
			outputIndex: 0,
			ownerEpoch: 3n,
			derivedOnChainState: OnChainState.FundsLocked,
			resultHash: null,
			buyerCooldownTime: 0n,
			sellerCooldownTime: 0n,
		});
		expect(canonicalCheck.mock.calls).toContainEqual([
			decodedByDatum['lock-datum'],
			request.PaidFunds,
			lockOutput.amount,
			50,
		]);
		result.assertFresh();
		currentOutput.mockReturnValue(null);
		expect(result.assertFresh).toThrow('evidence changed');
	});

	it('accepts a verified multi-step continuation from a lagging or rewound request', async () => {
		request.onChainState = OnChainState.ResultSubmitted;
		request.NextAction = { requestedAction: PaymentAction.WithdrawRequested };
		// CurrentTransaction was rewound to the older initial lock while live output is resultHashTx.
		const result = await validate(resultHashTx, 'payment');
		expect(result).toMatchObject({
			txHash: resultHashTx,
			outputIndex: 0,
			derivedOnChainState: OnChainState.ResultSubmitted,
			resultHash: 'deadbeef',
			sellerCooldownTime: 900n,
			buyerCooldownTime: 0n,
		});
		expect(continuationCheck).toHaveBeenCalledTimes(1);
	});

	it('accepts CurrentTransaction == null when TransactionHistory uniquely names the L2 head', async () => {
		request.CurrentTransaction = null;
		request.currentHydraUtxoTxHash = null;
		request.currentHydraUtxoOutputIndex = null;
		request.TransactionHistory = [{ hydraHeadId: 'head' }, { hydraHeadId: 'head' }];
		await expect(validate(resultHashTx)).resolves.toMatchObject({
			headId: 'head',
			currentTransactionId: null,
			derivedOnChainState: OnChainState.ResultSubmitted,
		});
	});

	it('rejects ambiguous TransactionHistory head references when CurrentTransaction is null', async () => {
		request.CurrentTransaction = null;
		request.TransactionHistory = [{ hydraHeadId: 'head-a' }, { hydraHeadId: 'head-b' }];
		await expect(validate()).rejects.toThrow('head reference is ambiguous');
	});

	it('rejects a verified snapshot that moved after validation', async () => {
		const result = await validate();
		node.verifiedSnapshotNumber = 4n;
		currentOutput.mockReturnValue('serialized-output');
		expect(result.assertFresh).toThrow('evidence changed');
	});

	it('rejects a node without a verified snapshot', async () => {
		node.verifiedSnapshotNumber = undefined;
		await expect(validate()).rejects.toThrow('Current unspent');
	});

	it.each([OnChainState.Withdrawn, OnChainState.RefundWithdrawn, OnChainState.DisputedWithdrawn])(
		'rejects terminal on-chain state %s',
		async (state) => {
			request.onChainState = state;
			await expect(validate()).rejects.toThrow('terminal');
		},
	);

	it('rejects an in-flight initiated action', async () => {
		request.NextAction = { requestedAction: PurchasingAction.WithdrawRefundInitiated };
		await expect(validate()).rejects.toThrow('in flight');
	});

	it('rejects a pending current transaction', async () => {
		request.CurrentTransaction!.status = TransactionStatus.Pending;
		await expect(validate()).rejects.toThrow('still pending');
	});

	it('rejects fanout handoff and unresolved terminal spend', async () => {
		request.hydraFanoutHandoffHeadId = 'head';
		await expect(validate()).rejects.toThrow('fanout handoff');
		request.hydraFanoutHandoffHeadId = null;
		request.unresolvedHydraTerminalTxHash = 'ff'.repeat(32);
		await expect(validate()).rejects.toThrow('unresolved terminal');
	});

	it('rejects unbacked or unverified L2-minted tokens', async () => {
		node.l2MintCheck = { unburnedUnits: new Set([unit]), verifiedOutputs: new Map() };
		await expect(validate()).rejects.toThrow('L2-minted');
		node.l2MintCheck = undefined;
		await expect(validate()).rejects.toThrow('L2-minted');
	});

	it('rejects a target outside the tracked UTxO lineage', async () => {
		request.currentHydraUtxoTxHash = 'ff'.repeat(32);
		await expect(validate()).rejects.toThrow('tracked UTxO');
	});

	it('rejects a continuation without a verified predecessor', async () => {
		confirmedByHash[lockHash] = null;
		request.currentHydraUtxoTxHash = null;
		request.currentHydraUtxoOutputIndex = null;
		await expect(validate(resultHashTx)).rejects.toThrow('predecessor');
	});

	it('rejects a continuation that fails authorized actor validation', async () => {
		continuationCheck.mockReturnValue(false);
		await expect(validate(resultHashTx)).rejects.toThrow('authorized actor');
	});

	it('rejects a cycle in escrow lineage', async () => {
		evidenceByCbor['result-cbor'].inputs = [{ txHash: resultHashTx, outputIndex: 0, bodyIndex: 0 }];
		await expect(validate(resultHashTx)).rejects.toThrow('cycle');
	});

	it('rejects a closed admission gate', async () => {
		head.isClosing = true;
		await expect(validate()).rejects.toThrow('not open');
	});

	it('rejects unauthenticated sessions', async () => {
		node.hasVerifiedPinnedSessions = false;
		await expect(validate()).rejects.toThrow('Verified Hydra history');
	});

	it('rejects spent outputs', async () => {
		currentOutput.mockReturnValue(null);
		await expect(validate()).rejects.toThrow('Current unspent');
	});

	it('rejects duplicate request outputs', async () => {
		evidenceByCbor['lock-cbor'].outputs.push({ ...lockOutput, outputIndex: 1 });
		await expect(validate()).rejects.toThrow('ambiguous');
	});

	it('rejects mismatched request datum', async () => {
		datumMismatch.mockReturnValue('inputHash');
		await expect(validate()).rejects.toThrow('does not match');
	});

	it('rejects foreign head participants', async () => {
		participants.mockReturnValue(false);
		await expect(validate()).rejects.toThrow('participants');
	});

	it('accepts a verified buyer payment-key witness without required_signers (plain initial lock)', async () => {
		evidenceByCbor['lock-cbor'].requiredSignerVkeys = [];
		await expect(validate()).resolves.toMatchObject({ txHash: lockHash, outputIndex: 0 });
	});

	it('rejects a lock without the buyer witness signature', async () => {
		evidenceByCbor['lock-cbor'].signerVkeys = [];
		await expect(validate()).rejects.toThrow('witness signature');
	});

	it('rejects missing signed deadline', async () => {
		upper.mockReturnValue(null);
		await expect(validate()).rejects.toThrow('deadline');
	});

	it('rejects a signed deadline past payByTime', async () => {
		upper.mockReturnValue(101n);
		await expect(validate()).rejects.toThrow('deadline');
	});

	it('propagates canonical amount or datum rejection', async () => {
		canonicalCheck.mockReturnValue({ valid: false, errorNote: 'Payment amounts do not match' });
		await expect(validate()).rejects.toThrow('Payment amounts');
	});
});
