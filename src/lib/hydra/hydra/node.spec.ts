import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, sign as signEd25519, type KeyObject } from 'node:crypto';
import { resolveTxHash } from '@meshsdk/core';
import {
	Address,
	AssetName,
	Assets,
	BigNum,
	Int,
	Mint,
	MintAssets,
	MultiAsset,
	ScriptHash,
	Transaction,
	TransactionBody,
	TransactionHash,
	TransactionInput,
	TransactionInputs,
	TransactionOutput,
	TransactionOutputs,
	TransactionWitnessSet,
	Value,
} from '@emurgo/cardano-serialization-lib-nodejs';
import { HydraHeadStatus } from '@/generated/prisma/client';
import { HydraNodeEvent, HydraTransactionType } from './types';
import type { L2MintIncident } from './l2-mint-tally';
import { stringifyHydraJson } from './json';
import {
	HydraCommandRefusedUnsyncedError,
	HydraProtocolError,
	HydraTransactionRejectedError,
	HydraTransportAmbiguousError,
	HydraTransportError,
} from './errors';
import {
	computeHydraAccumulatorHash,
	hydraSnapshotSignableBytes,
	serializeHydraSnapshotOutput,
	type HydraSnapshotVerificationFrame,
} from './snapshot-verification';

// MockConnection must be defined before jest.unstable_mockModule
class MockConnection extends EventEmitter {
	connect = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
	waitUntilOpen = jest.fn(async () => {
		await this.connect();
	});
	disconnect = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
	send = jest
		.fn<(data: unknown, options?: { signal?: AbortSignal; onQueued?: () => void }) => Promise<void>>()
		.mockResolvedValue(undefined);
	isOpen = jest.fn<() => boolean>().mockReturnValue(false);
	invalidate = jest.fn<(error: Error) => void>();
	restart = jest.fn<(error: Error) => void>();
	openCount = 0;

	constructor() {
		super();
		this.on('open', () => {
			this.openCount += 1;
		});
	}
}

let mockConnectionInstance: MockConnection;
const mockConnectionInstances: MockConnection[] = [];
const mockConnectionUrls: string[] = [];
const mockLoggerError = jest.fn();

jest.unstable_mockModule('@masumi/payment-core/logger', () => ({
	logger: { error: mockLoggerError, warn: jest.fn(), info: jest.fn() },
}));

jest.unstable_mockModule('./connection', () => ({
	Connection: jest.fn<(url: string) => MockConnection>().mockImplementation((url) => {
		mockConnectionInstance = new MockConnection();
		mockConnectionInstances.push(mockConnectionInstance);
		mockConnectionUrls.push(url);
		return mockConnectionInstance;
	}),
}));

const mockFetch = jest.fn<typeof fetch>();
(global as unknown as Record<string, unknown>).fetch = mockFetch;

// Import AFTER mock setup
const { HydraNode } = await import('./node');
// Frames here are driven one by one and asserted synchronously; yielding is
// covered by the queue's own spec.
const { historyReplayYieldSettings } = await import('./node-history-frame-queue');
historyReplayYieldSettings.budgetMs = Number.POSITIVE_INFINITY;

function makeHydraTransaction(seed: number, description = '') {
	const body = TransactionBody.new(
		TransactionInputs.new(),
		TransactionOutputs.new(),
		BigNum.from_str(String(seed + 1)),
	);
	const transaction = Transaction.new(body, TransactionWitnessSet.new());
	const cborHex = Buffer.from(transaction.to_bytes()).toString('hex');
	return {
		type: HydraTransactionType.TxConwayEra,
		cborHex,
		description,
		txId: String(resolveTxHash(cborHex)).toLowerCase(),
	};
}

const HEAD_ID_A = 'a'.repeat(56);
const HEAD_ID_B = 'b'.repeat(56);
const TEST_ADDRESS =
	'addr_test1qp6ctf8vcjxzd53et7p0hlqyncn59stnfd4g8mp978v33r6dlzjvt4s2t6wn3v993pu9aea4h3z0jeyn6lsvw6hugtesfx55dd';
const ED25519_PKCS8_SEED_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

type TestSnapshotOutput = {
	address: string;
	value: { lovelace: number };
	referenceScript: null;
	datumhash: null;
	inlineDatum: null;
	inlineDatumRaw: null;
	datum: null;
};

type TestSnapshotUtxo = Record<string, TestSnapshotOutput>;

function makeTestParty(seedByte: number): {
	privateKey: KeyObject;
	rawVerificationKey: string;
	cborVerificationKey: string;
} {
	const privateKey = createPrivateKey({
		key: Buffer.concat([ED25519_PKCS8_SEED_PREFIX, Buffer.alloc(32, seedByte)]),
		format: 'der',
		type: 'pkcs8',
	});
	const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
	const rawVerificationKey = Buffer.from(publicKey).subarray(-32).toString('hex');
	return { privateKey, rawVerificationKey, cborVerificationKey: `5820${rawVerificationKey}` };
}

const TEST_PARTIES = [makeTestParty(1), makeTestParty(2)];

function snapshotOutput(lovelace: number): TestSnapshotOutput {
	return {
		address: TEST_ADDRESS,
		value: { lovelace },
		referenceScript: null,
		datumhash: null,
		inlineDatum: null,
		inlineDatumRaw: null,
		datum: null,
	};
}

function makeSpendingHydraTransaction(inputTxHash: string, inputIndex: number, outputLovelace: number) {
	const inputs = TransactionInputs.new();
	inputs.add(TransactionInput.new(TransactionHash.from_bytes(Buffer.from(inputTxHash, 'hex')), inputIndex));
	const outputs = TransactionOutputs.new();
	outputs.add(
		TransactionOutput.new(Address.from_bech32(TEST_ADDRESS), Value.new(BigNum.from_str(String(outputLovelace)))),
	);
	const body = TransactionBody.new_tx_body(inputs, outputs, BigNum.from_str('1000000'));
	const transaction = Transaction.new(body, TransactionWitnessSet.new());
	const cborHex = Buffer.from(transaction.to_bytes()).toString('hex');
	return {
		type: HydraTransactionType.TxConwayEra,
		cborHex,
		description: '',
		txId: String(resolveTxHash(cborHex)).toLowerCase(),
	};
}

const MINT_POLICY_ID = 'ab'.repeat(28);
const MINT_ASSET_NAME = '6576696c';

/** Spends output 0 of `inputTxHash` and mints (positive) or burns (negative) one asset. */
function makeMintingHydraTransaction(inputTxHash: string, outputLovelace: number, mintQuantity: number) {
	const inputs = TransactionInputs.new();
	inputs.add(TransactionInput.new(TransactionHash.from_bytes(Buffer.from(inputTxHash, 'hex')), 0));
	const value = Value.new(BigNum.from_str(String(outputLovelace)));
	if (mintQuantity > 0) {
		const assets = Assets.new();
		assets.insert(AssetName.new(Buffer.from(MINT_ASSET_NAME, 'hex')), BigNum.from_str(String(mintQuantity)));
		const multiAsset = MultiAsset.new();
		multiAsset.insert(ScriptHash.from_hex(MINT_POLICY_ID), assets);
		value.set_multiasset(multiAsset);
	}
	const outputs = TransactionOutputs.new();
	outputs.add(TransactionOutput.new(Address.from_bech32(TEST_ADDRESS), value));
	const body = TransactionBody.new_tx_body(inputs, outputs, BigNum.from_str('1000000'));
	const mintAssets = MintAssets.new();
	mintAssets.insert(
		AssetName.new(Buffer.from(MINT_ASSET_NAME, 'hex')),
		mintQuantity < 0
			? Int.new_negative(BigNum.from_str(String(-mintQuantity)))
			: Int.new(BigNum.from_str(String(mintQuantity))),
	);
	body.set_mint(Mint.new_from_entry(ScriptHash.from_hex(MINT_POLICY_ID), mintAssets));
	const cborHex = Buffer.from(Transaction.new(body, TransactionWitnessSet.new()).to_bytes()).toString('hex');
	return {
		type: HydraTransactionType.TxConwayEra,
		cborHex,
		description: '',
		txId: String(resolveTxHash(cborHex)).toLowerCase(),
	};
}

/** A snapshot output holding one unit of the test mint. */
function mintedTokenOutput(lovelace: number): TestSnapshotOutput {
	return {
		...snapshotOutput(lovelace),
		value: { lovelace, [MINT_POLICY_ID]: { [MINT_ASSET_NAME]: 1 } },
	} as unknown as TestSnapshotOutput;
}

function signedSnapshotFrame(options: {
	seq: number;
	number: number;
	utxo: TestSnapshotUtxo;
	confirmed: ReturnType<typeof makeSpendingHydraTransaction>[];
	timestamp?: string;
}) {
	const acc = computeHydraAccumulatorHash(
		Object.values(options.utxo).map((output) => serializeHydraSnapshotOutput(output)),
	);
	const frame: HydraSnapshotVerificationFrame & {
		tag: 'SnapshotConfirmed';
		seq: number;
		timestamp?: string;
	} = {
		tag: 'SnapshotConfirmed',
		seq: options.seq,
		headId: HEAD_ID_A,
		...(options.timestamp ? { timestamp: options.timestamp } : {}),
		signatures: { multiSignature: [] },
		snapshot: {
			headId: HEAD_ID_A,
			version: 0,
			number: options.number,
			accumulator: acc,
			appliedAccumulator: acc,
			confirmed: options.confirmed,
			utxo: options.utxo,
			utxoToCommit: null,
			utxoToDecommit: null,
		},
	};
	const signableBytes = hydraSnapshotSignableBytes(frame);
	frame.signatures.multiSignature = TEST_PARTIES.map(({ privateKey }) =>
		signEd25519(null, signableBytes, privateKey).toString('hex'),
	);
	return frame;
}

function signedHistoryChain() {
	const initialReference = `${'11'.repeat(32)}#0`;
	const initialUtxo = { [initialReference]: snapshotOutput(10_000_000) };
	const first = makeSpendingHydraTransaction('11'.repeat(32), 0, 9_000_000);
	const second = makeSpendingHydraTransaction(first.txId, 0, 8_000_000);
	const third = makeSpendingHydraTransaction(second.txId, 0, 7_000_000);
	return {
		transactions: [first, second, third],
		frames: [
			signedSnapshotFrame({ seq: 1, number: 1, utxo: initialUtxo, confirmed: [] }),
			signedSnapshotFrame({
				seq: 2,
				number: 2,
				utxo: { [`${second.txId}#0`]: snapshotOutput(8_000_000) },
				confirmed: [first, second],
				timestamp: '2026-07-22T10:00:02Z',
			}),
			signedSnapshotFrame({
				seq: 3,
				number: 3,
				utxo: { [`${third.txId}#0`]: snapshotOutput(7_000_000) },
				confirmed: [third],
				timestamp: '2026-07-22T10:00:03Z',
			}),
		],
	};
}

function signedTwoOutputHistory(options: { duplicateFinalValues?: boolean } = {}) {
	const firstInitialHash = '31'.repeat(32);
	const secondInitialHash = '32'.repeat(32);
	const firstFinalLovelace = 9_000_000;
	const secondFinalLovelace = options.duplicateFinalValues ? firstFinalLovelace : 19_000_000;
	const first = makeSpendingHydraTransaction(firstInitialHash, 0, firstFinalLovelace);
	const second = makeSpendingHydraTransaction(secondInitialHash, 0, secondFinalLovelace);
	const firstFinalOutput = snapshotOutput(firstFinalLovelace);
	const secondFinalOutput = snapshotOutput(secondFinalLovelace);
	return {
		first,
		second,
		firstFinalOutput,
		secondFinalOutput,
		frames: [
			signedSnapshotFrame({
				seq: 1,
				number: 1,
				utxo: {
					[`${firstInitialHash}#0`]: snapshotOutput(10_000_000),
					[`${secondInitialHash}#0`]: snapshotOutput(options.duplicateFinalValues ? 10_000_000 : 20_000_000),
				},
				confirmed: [],
			}),
			signedSnapshotFrame({
				seq: 2,
				number: 2,
				utxo: {
					// Hydra signatures commit only the output multiset. Deliberately
					// equivocate by assigning each unique value to the other producer.
					[`${first.txId}#0`]: secondFinalOutput,
					[`${second.txId}#0`]: firstFinalOutput,
				},
				confirmed: [first, second],
			}),
		],
	};
}

function liveGreetings() {
	return {
		tag: 'Greetings',
		headStatus: 'Open',
		hydraHeadId: HEAD_ID_A,
		me: { vkey: TEST_PARTIES[0].rawVerificationKey },
		env: {
			party: { vkey: TEST_PARTIES[0].rawVerificationKey },
			otherParties: [{ vkey: TEST_PARTIES[1].rawVerificationKey }],
		},
	};
}

function headIsOpen(utxo?: TestSnapshotUtxo) {
	return {
		tag: 'HeadIsOpen',
		headId: HEAD_ID_A,
		parties: TEST_PARTIES.map(({ rawVerificationKey }) => ({ vkey: rawVerificationKey })),
		...(utxo ? { utxo } : {}),
	};
}

async function startSignedNode(overrides: Partial<ConstructorParameters<typeof HydraNode>[0]> = {}): Promise<{
	node: InstanceType<typeof HydraNode>;
	historyConnection: MockConnection;
	liveConnection: MockConnection;
}> {
	const node = new HydraNode({
		httpUrl: 'http://localhost:4001',
		expectedHeadId: HEAD_ID_A,
		snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
		expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
		trustLocalNodeSnapshotMetadata: true,
		...overrides,
	});
	const connectPromise = node.connect();
	const historyConnection = mockConnectionInstances[0];
	const liveConnection = mockConnectionInstances[1];
	liveConnection.emit('message', JSON.stringify(headIsOpen()));
	liveConnection.emit('message', JSON.stringify(liveGreetings()));
	await connectPromise;
	historyConnection.emit('message', JSON.stringify(headIsOpen()));
	return { node, historyConnection, liveConnection };
}

function finishHistoryReplay(historyConnection: MockConnection): void {
	historyConnection.emit('message', JSON.stringify(liveGreetings()));
}

/** What hydra-node greets with once it is Idle, after a fanout or a rollback through Init. */
function headlessIdleGreetings() {
	return { ...liveGreetings(), headStatus: 'Idle', hydraHeadId: undefined };
}

/** The whole history a node serves after it fanned out the signed chain. */
function finalizedHistory() {
	const chain = signedHistoryChain();
	const fanoutTxHash = '55'.repeat(32);
	return {
		finalReference: `${chain.transactions[2].txId}#0`,
		fanoutTxHash,
		frames: [
			headIsOpen(),
			...chain.frames,
			// Closed on an older snapshot, then contested with the final one.
			{ tag: 'HeadIsClosed', headId: HEAD_ID_A, snapshotNumber: 2, contestationDeadline: '2026-07-22T11:30:00Z' },
			{ tag: 'HeadIsContested', headId: HEAD_ID_A, snapshotNumber: 3, contestationDeadline: '2026-07-22T11:30:00Z' },
			{
				tag: 'HeadIsFinalized',
				headId: HEAD_ID_A,
				finalizedUTxO: { [`${fanoutTxHash}#0`]: snapshotOutput(7_000_000) },
			},
			headlessIdleGreetings(),
		],
	};
}

describe('HydraNode', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockConnectionInstances.length = 0;
		mockConnectionUrls.length = 0;
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	// Helper to flush microtask queue
	const flushMicrotasks = async () => {
		await new Promise((resolve) => setImmediate(resolve));
	};

	describe('constructor and getters', () => {
		it('derives wsUrl from http httpUrl', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			expect(node.wsUrl).toBe('ws://localhost:4001');
		});

		it('derives wssUrl from https httpUrl', () => {
			const node = new HydraNode({ httpUrl: 'https://example.com' });
			expect(node.wsUrl).toBe('wss://example.com');
		});

		it('uses explicit wsUrl when provided', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', wsUrl: 'ws://custom:5001' });
			expect(node.wsUrl).toBe('ws://custom:5001');
		});

		it('exposes httpUrl getter', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			expect(node.httpUrl).toBe('http://localhost:4001');
		});

		it('starts with Disconnected status', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			expect(node.status).toBe(HydraHeadStatus.Disconnected);
		});

		it('preserves websocket query params and requests full snapshot UTxO replay', () => {
			new HydraNode({ httpUrl: 'http://localhost:4001', wsUrl: 'ws://custom:5001?foo=bar' });
			expect(mockConnectionUrls).toEqual([
				'ws://custom:5001?foo=bar&history=yes&snapshot-utxo=yes',
				'ws://custom:5001?foo=bar&history=no&snapshot-utxo=yes',
			]);
		});
	});

	describe('connect()', () => {
		it('registers message listeners and calls connection.connect', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			expect(mockConnectionInstance.connect).toHaveBeenCalledTimes(1);
		});

		it('does not attach listeners or start transports twice before Greetings', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			node.connect();
			expect(mockConnectionInstances).toHaveLength(2);
			expect(mockConnectionInstances[0].connect).toHaveBeenCalledTimes(1);
			expect(mockConnectionInstances[1].connect).toHaveBeenCalledTimes(1);
			expect(mockConnectionInstances[0].listenerCount('message')).toBe(1);
			expect(mockConnectionInstances[1].listenerCount('message')).toBe(2);
		});

		it('does not reconnect when already not Disconnected after first connect', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			// Emit HeadIsOpen so status changes away from Disconnected
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_A }));
			expect(node.status).toBe(HydraHeadStatus.Open);

			node.connect(); // second call — status is now Open, not Disconnected
			// connect() was only called once on the mock
			expect(mockConnectionInstance.connect).toHaveBeenCalledTimes(1);
		});

		it('disconnects both live and history transports', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			await node.disconnect();
			expect(mockConnectionInstances[0].disconnect).toHaveBeenCalledTimes(1);
			expect(mockConnectionInstances[1].disconnect).toHaveBeenCalledTimes(1);
			expect(node.status).toBe(HydraHeadStatus.Disconnected);
		});
	});

	describe('status change processing', () => {
		it.each(['PeerConnected', 'PeerDisconnected', 'FutureNotification'])(
			'ignores a forged Idle on %s after an authenticated Open session',
			async (tag) => {
				const { node, historyConnection, liveConnection } = await startSignedNode();
				for (const frame of signedHistoryChain().frames) historyConnection.emit('message', JSON.stringify(frame));
				finishHistoryReplay(historyConnection);
				const statuses: HydraHeadStatus[] = [];
				node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

				liveConnection.emit('message', JSON.stringify({ tag, headStatus: 'Idle' }));

				expect(node.status).toBe(HydraHeadStatus.Open);
				expect(statuses).toEqual([]);
				expect(node.hasVerifiedPinnedSessions).toBe(true);
				expect(liveConnection.invalidate).not.toHaveBeenCalled();

				// Unrelated frames stay compatible, and later lifecycle frames still apply.
				liveConnection.emit('message', JSON.stringify({ tag: 'HeadIsClosed', headId: HEAD_ID_A }));
				expect(statuses).toEqual([HydraHeadStatus.Closed]);
				expect(node.status).toBe(HydraHeadStatus.Closed);
			},
		);

		it('emits StatusChange with Open when HeadIsOpen received', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statusChanges: Array<{ status: HydraHeadStatus }> = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statusChanges.push(data as { status: HydraHeadStatus }));

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_A }));

			expect(statusChanges).toHaveLength(1);
			expect(statusChanges[0].status).toBe(HydraHeadStatus.Open);
			expect(node.status).toBe(HydraHeadStatus.Open);
		});

		it('emits StatusChange with Initializing when HeadIsInitializing received', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsInitializing', headId: HEAD_ID_A }));

			expect(statuses).toEqual([HydraHeadStatus.Initializing]);
		});

		// An abort ends a head before it opens, and the frame carries no
		// `headStatus` — so nothing was emitted at all and the head sat at
		// `Initializing` for the life of the socket: `init()` short-circuits on
		// that status, so even a retry never reached the node.
		it('emits StatusChange with Idle when HeadIsAborted received', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsInitializing', headId: HEAD_ID_A }));
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsAborted', headId: HEAD_ID_A }));

			expect(statuses).toEqual([HydraHeadStatus.Initializing, HydraHeadStatus.Idle]);
			expect(node.status).toBe(HydraHeadStatus.Idle);
		});

		it('emits StatusChange with Closed when HeadIsClosed received', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsClosed', headId: HEAD_ID_A }));

			expect(statuses).toEqual([HydraHeadStatus.Closed]);
		});

		// A contest leaves the head Closed but makes its snapshot the one the fanout
		// must match. The handoff checks the fanout against the persisted number.
		it('emits StatusChange with the contested snapshot when HeadIsContested received', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const changes: unknown[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => changes.push(data));

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'HeadIsClosed', headId: HEAD_ID_A, snapshotNumber: 3 }),
			);
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'HeadIsContested', headId: HEAD_ID_A, snapshotNumber: 5 }),
			);

			expect(changes).toEqual([
				expect.objectContaining({ status: HydraHeadStatus.Closed, snapshotNumber: 3 }),
				expect.objectContaining({ status: HydraHeadStatus.Closed, headId: HEAD_ID_A, snapshotNumber: 5 }),
			]);
			expect(node.status).toBe(HydraHeadStatus.Closed);
		});

		it('emits the lower Close snapshot when a contest rolls back without changing status', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const changes: unknown[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => changes.push(data));

			for (const [tag, snapshotNumber] of [
				['HeadIsClosed', 3],
				['HeadIsContested', 5],
				['HeadIsClosed', 3],
			] as const) {
				mockConnectionInstance.emit('message', JSON.stringify({ tag, headId: HEAD_ID_A, snapshotNumber }));
			}

			expect(changes).toEqual([
				expect.objectContaining({ status: HydraHeadStatus.Closed, snapshotNumber: 3, chainEvent: 'HeadIsClosed' }),
				expect.objectContaining({ status: HydraHeadStatus.Closed, snapshotNumber: 5, chainEvent: 'HeadIsContested' }),
				expect.objectContaining({ status: HydraHeadStatus.Closed, snapshotNumber: 3, chainEvent: 'HeadIsClosed' }),
			]);
		});

		it('hides a replayed close while a newer live contest has not reached history', async () => {
			const { node, historyConnection, liveConnection } = await startSignedNode();
			for (const frame of signedHistoryChain().frames) historyConnection.emit('message', JSON.stringify(frame));
			const close = { tag: 'HeadIsClosed', headId: HEAD_ID_A, snapshotNumber: 3 };
			historyConnection.emit('message', JSON.stringify(close));
			finishHistoryReplay(historyConnection);
			expect(node.closedSnapshotNumber).toBe(3n);

			const contest = { tag: 'HeadIsContested', headId: HEAD_ID_A, snapshotNumber: 5 };
			liveConnection.emit('message', JSON.stringify(contest));
			expect(node.closedSnapshotNumber).toBeUndefined();
			historyConnection.emit('message', JSON.stringify(contest));
			expect(node.closedSnapshotNumber).toBe(5n);
		});

		it('emits StatusChange with FanoutPossible when ReadyToFanout received', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'ReadyToFanout', headId: HEAD_ID_A }));

			expect(statuses).toEqual([HydraHeadStatus.FanoutPossible]);
		});

		it('emits StatusChange with Final when HeadIsFinalized received', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsFinalized', headId: HEAD_ID_A }));

			expect(statuses).toEqual([HydraHeadStatus.Final]);
		});

		it('emits StatusChange with status from headStatus field on Greetings', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Open', hydraHeadId: HEAD_ID_A }),
			);

			expect(statuses).toEqual([HydraHeadStatus.Open]);
		});

		it('does not emit StatusChange when Greetings has invalid headStatus', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'Greetings', headStatus: 'InvalidStatus' }));

			expect(statuses).toHaveLength(0);
		});

		it('does not emit StatusChange for the same status twice (deduplication)', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_A }));
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_A }));

			expect(statuses).toHaveLength(1);
		});

		it('emits StatusChange again when status transitions to a different value', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_A }));
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsClosed', headId: HEAD_ID_A }));

			expect(statuses).toEqual([HydraHeadStatus.Open, HydraHeadStatus.Closed]);
		});

		it('does not emit StatusChange for unknown tags without headStatus', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			// TxValid has no status mapping and won't trigger processConfirmedTx
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'TxValid' }));

			expect(statuses).toHaveLength(0);
		});

		it('includes headId in StatusChange data when present', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const changes: Array<{ status: HydraHeadStatus; headId?: string }> = [];
			node.on(HydraNodeEvent.StatusChange, (data) =>
				changes.push(data as { status: HydraHeadStatus; headId?: string }),
			);

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_A.toUpperCase() }));

			expect(changes[0].headId).toBe(HEAD_ID_A);
		});

		it('includes contestationDeadline in status change data when HeadIsClosed message includes it', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const changes: unknown[] = [];
			node.on(HydraNodeEvent.StatusChange, (d) => changes.push(d));

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({
					tag: 'HeadIsClosed',
					headId: HEAD_ID_A,
					contestationDeadline: '2026-06-01T00:00:00Z',
				}),
			);

			expect((changes[0] as { contestationDeadline: string }).contestationDeadline).toBe('2026-06-01T00:00:00Z');
		});

		it('rejects and invalidates a pinned head-scoped status that omits its head id', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', expectedHeadId: HEAD_ID_A });
			const connectPromise = node.connect();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Open', hydraHeadId: HEAD_ID_A }),
			);
			await connectPromise;
			const statusListener = jest.fn();
			node.on(HydraNodeEvent.StatusChange, statusListener);

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsFinalized' }));

			expect(statusListener).not.toHaveBeenCalled();
			expect(mockConnectionInstance.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
		});
	});

	// The node posts some L1 transactions on its own, a contest above all: when a
	// peer closes on an old snapshot it answers with ContestTx without being
	// asked. If that post fails, no command is waiting on it, so the frame used to
	// be read and dropped and the failure left no trace. Frames below use the real
	// hydra-node shape: no top-level head id, the head named inside postChainTx.
	describe('PostTxOnChainFailed processing', () => {
		function failureEvents(node: { on(event: string, listener: (data: unknown) => void): unknown }) {
			const events: unknown[] = [];
			node.on(HydraNodeEvent.PostTxFailed, (data) => events.push(data));
			return events;
		}

		function postTxFailedFrame(
			postChainTx: { tag: string; headId?: string },
			postTxError: { tag: string; failureReason?: string },
		) {
			return JSON.stringify({ tag: 'PostTxOnChainFailed', postChainTx, postTxError });
		}

		async function pinnedNode() {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', expectedHeadId: HEAD_ID_A });
			const connectPromise = node.connect();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Open', hydraHeadId: HEAD_ID_A }),
			);
			await connectPromise;
			return node;
		}

		it('reports a failed contest with the transaction and the node reason', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const events = failureEvents(node);

			mockConnectionInstance.emit(
				'message',
				postTxFailedFrame({ tag: 'ContestTx', headId: HEAD_ID_A }, { tag: 'NotEnoughFuel' }),
			);

			expect(events).toEqual([
				{ postChainTxTag: 'ContestTx', reason: expect.stringContaining('NotEnoughFuel'), answersCommand: false },
			]);
		});

		it.each(['DecrementTx', 'IncrementTx', 'RecoverTx', 'FanoutTx'])('reports a failed %s too', (tag) => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const events = failureEvents(node);

			mockConnectionInstance.emit('message', postTxFailedFrame({ tag }, { tag: 'FailedToPostTx' }));

			expect(events).toEqual([expect.objectContaining({ postChainTxTag: tag })]);
		});

		// Reported, not dropped: a failure whose shape we cannot read is still a failure.
		it('reports a failure it cannot read as an unknown transaction', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const events = failureEvents(node);

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({
					tag: 'PostTxOnChainFailed',
					postChainTx: { tag: 42 },
					postTxError: { tag: 'FailedToPostTx' },
				}),
			);
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'PostTxOnChainFailed' }));

			expect(events).toEqual([
				expect.objectContaining({ postChainTxTag: 'unknown' }),
				expect.objectContaining({ postChainTxTag: 'unknown', reason: 'no reason given' }),
			]);
		});

		it('reports only the failures that name the pinned head', async () => {
			const node = await pinnedNode();
			const events = failureEvents(node);

			mockConnectionInstance.emit(
				'message',
				postTxFailedFrame({ tag: 'ContestTx', headId: 'b'.repeat(56) }, { tag: 'FailedToPostTx' }),
			);
			mockConnectionInstance.emit(
				'message',
				postTxFailedFrame({ tag: 'ContestTx', headId: HEAD_ID_A.toUpperCase() }, { tag: 'FailedToPostTx' }),
			);

			expect(events).toEqual([expect.objectContaining({ postChainTxTag: 'ContestTx' })]);
		});

		// Held like a settlement outcome: a frame that arrives before the session
		// proves its identity is emitted once it does, not dropped.
		it('holds a failure seen before the session is authenticated until it is', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', expectedHeadId: HEAD_ID_A });
			const events = failureEvents(node);
			// The manager records the failure with the status it reads at this moment.
			const statusAtFailure: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.PostTxFailed, () => statusAtFailure.push(node.status));
			const connectPromise = node.connect();

			mockConnectionInstance.emit('message', postTxFailedFrame({ tag: 'ContestTx' }, { tag: 'NotEnoughFuel' }));
			expect(events).toEqual([]);

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Closed', hydraHeadId: HEAD_ID_A }),
			);
			await connectPromise;

			expect(events).toEqual([expect.objectContaining({ postChainTxTag: 'ContestTx' })]);
			expect(statusAtFailure).toEqual([HydraHeadStatus.Closed]);
		});

		// The node said an L1 post failed but not which. Waiting out the full
		// timeout for a Close that may be the one that failed helps no one.
		it('fails a waiting Close at once on a failure that names no transaction', async () => {
			const node = await pinnedNode();
			const events = failureEvents(node);
			const closePromise = node.close();
			await Promise.resolve();
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'PostTxOnChainFailed' }));
			await expect(closePromise).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
			// The caller's row quotes the node's reason too.
			await expect(closePromise).rejects.toThrow(/unnamed failed L1 transaction/);
			// Not marked as the command's: the Init route can settle an ambiguous Init
			// without a record, so the manager keeps the only sure one.
			expect(events).toEqual([expect.objectContaining({ postChainTxTag: 'unknown', answersCommand: false })]);
		});

		// The live path ignores a failure for another head, so a waiting Close must
		// too: otherwise the Close fails on a frame nothing else records.
		it('keeps a waiting Close for a failure that names another head', async () => {
			const node = await pinnedNode();
			const closePromise = node.close();
			let isSettled = false;
			void closePromise.catch(() => undefined).finally(() => (isSettled = true));
			await Promise.resolve();
			mockConnectionInstance.emit(
				'message',
				postTxFailedFrame({ tag: 'CloseTx', headId: HEAD_ID_B }, { tag: 'NotEnoughFuel' }),
			);
			await new Promise((resolve) => setImmediate(resolve));
			expect(isSettled).toBe(false);
			mockConnectionInstance.emit(
				'message',
				postTxFailedFrame({ tag: 'CloseTx', headId: HEAD_ID_A }, { tag: 'NotEnoughFuel' }),
			);
			await expect(closePromise).rejects.toThrow(/NotEnoughFuel/);
		});

		// The waiting Close reports its own failure, so the event says so and the
		// manager does not write the same failure twice.
		it('marks a failure a waiting command answers, and only that one', async () => {
			const node = await pinnedNode();
			const events = failureEvents(node);

			const closePromise = node.close();
			await Promise.resolve();
			mockConnectionInstance.emit(
				'message',
				postTxFailedFrame({ tag: 'ContestTx', headId: HEAD_ID_A }, { tag: 'NotEnoughFuel' }),
			);
			mockConnectionInstance.emit(
				'message',
				postTxFailedFrame({ tag: 'CloseTx', headId: HEAD_ID_A }, { tag: 'NotEnoughFuel' }),
			);
			await expect(closePromise).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
			// The caller's CommandFailed row is now the only record, so it keeps the reason.
			await expect(closePromise).rejects.toThrow(/NotEnoughFuel/);
			mockConnectionInstance.emit(
				'message',
				postTxFailedFrame({ tag: 'CloseTx', headId: HEAD_ID_A }, { tag: 'NotEnoughFuel' }),
			);

			expect(events).toEqual([
				expect.objectContaining({ postChainTxTag: 'ContestTx', answersCommand: false }),
				expect.objectContaining({ postChainTxTag: 'CloseTx', answersCommand: true }),
				expect.objectContaining({ postChainTxTag: 'CloseTx', answersCommand: false }),
			]);
		});
	});

	describe('unsigned SnapshotConfirmed processing', () => {
		it('fails closed, invalidates the history socket, and retains no evidence', async () => {
			const { node, historyConnection } = await startSignedNode();
			const transaction = makeHydraTransaction(1);

			historyConnection.emit(
				'message',
				JSON.stringify({
					tag: 'SnapshotConfirmed',
					seq: 1,
					headId: HEAD_ID_A,
					snapshot: { confirmed: [transaction] },
				}),
			);

			expect(node.confirmedTransactionHistoryReady).toBe(false);
			expect(node.confirmedTransactionHistoryError).toBeInstanceOf(HydraProtocolError);
			expect(node.getConfirmedTransaction(transaction.txId)).toBeNull();
			expect(historyConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
		});
	});

	describe('signed bounded history replay', () => {
		it('waits for durable snapshot storage before accepting each signed frame', async () => {
			let releaseFirst!: () => void;
			const firstStored = new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			const persisted: number[] = [];
			const { node, historyConnection } = await startSignedNode({
				persistVerifiedSnapshot: async (frame) => {
					persisted.push(frame.snapshot.number);
					if (frame.snapshot.number === 1) await firstStored;
				},
			});
			const chain = signedHistoryChain();
			for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);

			expect(persisted).toEqual([1]);
			expect(node.verifiedSnapshotNumber).toBeUndefined();
			expect(node.confirmedTransactionHistoryReady).toBe(false);

			releaseFirst();
			await new Promise((resolve) => setImmediate(resolve));
			expect(persisted).toEqual([1, 2, 3]);
			expect(node.confirmedTransactionHistoryReady).toBe(true);
			expect(node.verifiedSnapshotNumber).toBe(3n);
			expect(historyConnection.invalidate).not.toHaveBeenCalled();
		});

		it('fails replay when the verified snapshot cannot be stored', async () => {
			const { node, historyConnection } = await startSignedNode({
				persistVerifiedSnapshot: async () => {
					throw new Error('snapshot database unavailable');
				},
			});
			const chain = signedHistoryChain();
			for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			await new Promise((resolve) => setImmediate(resolve));

			expect(historyConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
			// The recorded head error must say storage failed, not that a frame was invalid.
			expect(node.confirmedTransactionHistoryError?.message).toBe('Hydra verified snapshot could not be stored');
			expect((node.confirmedTransactionHistoryError as HydraProtocolError & { cause: Error })?.cause).toEqual(
				expect.objectContaining({
					message: 'snapshot database unavailable',
				}),
			);
			expect(node.verifiedSnapshotNumber).toBeUndefined();
			expect(node.confirmedTransactionHistoryReady).toBe(false);
		});

		it('ignores a late storage failure from a closed history pass', async () => {
			let rejectStorage!: (error: Error) => void;
			const pendingStorage = new Promise<void>((_resolve, reject) => {
				rejectStorage = reject;
			});
			const { node, historyConnection } = await startSignedNode({
				persistVerifiedSnapshot: () => pendingStorage,
			});
			historyConnection.emit('message', JSON.stringify(signedHistoryChain().frames[0]));
			historyConnection.emit('close');
			rejectStorage(new Error('old database write failed'));
			await new Promise((resolve) => setImmediate(resolve));

			expect(historyConnection.invalidate).not.toHaveBeenCalled();
			expect(node.confirmedTransactionHistoryError).toBeUndefined();
		});

		it('retains finalized fanout evidence across non-status frames and clears it on a live regression', async () => {
			const { node, historyConnection, liveConnection } = await startSignedNode();
			const chain = signedHistoryChain();
			for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			const fanoutTxHash = '55'.repeat(32);
			liveConnection.emit(
				'message',
				JSON.stringify({
					tag: 'HeadIsFinalized',
					headId: HEAD_ID_A,
					utxo: { [`${fanoutTxHash}#0`]: snapshotOutput(7_000_000) },
				}),
			);
			const hydraReference = `${chain.transactions[2].txId}#0`;

			expect(node.getVerifiedFanoutReference(hydraReference, 3)).toEqual(
				expect.objectContaining({ txHash: fanoutTxHash, outputIndex: 0, snapshotNumber: 3 }),
			);
			liveConnection.emit(
				'message',
				JSON.stringify({
					tag: 'Tick',
					headId: HEAD_ID_A,
					chainTime: '2026-07-22T10:01:00Z',
					chainSlot: 1,
				}),
			);
			expect(node.getVerifiedFanoutReference(hydraReference, 3)).not.toBeNull();

			liveConnection.emit('message', JSON.stringify(liveGreetings()));
			expect(node.status).toBe(HydraHeadStatus.Open);
			expect(node.getVerifiedFanoutReference(hydraReference, 3)).toBeNull();
		});

		// A peer can mint through its own node, and Hydra cannot finalize a head
		// that still holds the token. Replay has to name the unit so our own
		// spending leaves it alone, name nothing before the whole history is in,
		// and drop the unit once it is burned.
		it('tracks units minted in the head and not burned', async () => {
			const { node, historyConnection } = await startSignedNode();
			const mintTx = makeMintingHydraTransaction('11'.repeat(32), 9_000_000, 1);
			const burnTx = makeMintingHydraTransaction(mintTx.txId, 8_000_000, -1);
			const frames = [
				signedSnapshotFrame({
					seq: 1,
					number: 1,
					utxo: { [`${'11'.repeat(32)}#0`]: snapshotOutput(10_000_000) },
					confirmed: [],
				}),
				signedSnapshotFrame({
					seq: 2,
					number: 2,
					utxo: { [`${mintTx.txId}#0`]: mintedTokenOutput(9_000_000) },
					confirmed: [mintTx],
				}),
				signedSnapshotFrame({
					seq: 3,
					number: 3,
					utxo: { [`${burnTx.txId}#0`]: snapshotOutput(8_000_000) },
					confirmed: [burnTx],
				}),
			];
			for (const frame of frames.slice(0, 2)) historyConnection.emit('message', JSON.stringify(frame));

			expect(node.l2MintCheck).toBeUndefined();
			finishHistoryReplay(historyConnection);
			expect(node.l2MintCheck?.unburnedUnits).toEqual(new Set([`${MINT_POLICY_ID}${MINT_ASSET_NAME}`]));
			expect(node.l2MintCheck?.verifiedOutputs.has(`${mintTx.txId}#0`)).toBe(true);

			// A new history socket replays from the start. Counting the mint again
			// on top of the old pass would leave the unit flagged after its burn.
			historyConnection.emit('close');
			expect(node.l2MintCheck).toBeUndefined();
			historyConnection.emit('message', JSON.stringify(headIsOpen()));
			for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			expect(node.l2MintCheck?.unburnedUnits).toEqual(new Set());
			expect(node.l2MintCheck?.verifiedOutputs.has(`${burnTx.txId}#0`)).toBe(true);
		});

		// The operator record is written from this event. It must not fire for
		// history still being read, must fire again on a later pass so a restart
		// cannot lose it, and must name the transaction that opened the incident.
		it('reports an unburned mint once the replay is current', async () => {
			const { node, historyConnection } = await startSignedNode();
			const reported: string[] = [];
			node.on(HydraNodeEvent.L2MintOutstanding, (incident: L2MintIncident) => reported.push(incident.txHash));
			const mintTx = makeMintingHydraTransaction('11'.repeat(32), 9_000_000, 1);
			const burnTx = makeMintingHydraTransaction(mintTx.txId, 8_000_000, -1);
			const remintTx = makeMintingHydraTransaction(burnTx.txId, 7_000_000, 1);
			const laterTx = makeMintingHydraTransaction(remintTx.txId, 6_000_000, 1);
			const history = [
				signedSnapshotFrame({
					seq: 1,
					number: 1,
					utxo: { [`${'11'.repeat(32)}#0`]: snapshotOutput(10_000_000) },
					confirmed: [],
				}),
				signedSnapshotFrame({
					seq: 2,
					number: 2,
					utxo: { [`${mintTx.txId}#0`]: mintedTokenOutput(9_000_000) },
					confirmed: [mintTx],
				}),
			];
			for (const frame of history) historyConnection.emit('message', JSON.stringify(frame));
			expect(reported).toEqual([]);
			finishHistoryReplay(historyConnection);
			expect(reported).toEqual([mintTx.txId]);

			historyConnection.emit('close');
			historyConnection.emit('message', JSON.stringify(headIsOpen()));
			for (const frame of history) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			expect(reported).toEqual([mintTx.txId, mintTx.txId]);

			// Live from here: the burn closes the incident, the next mint opens a
			// new one, and each later snapshot reports it again while it is open.
			const live = [
				signedSnapshotFrame({
					seq: 3,
					number: 3,
					utxo: { [`${burnTx.txId}#0`]: snapshotOutput(8_000_000) },
					confirmed: [burnTx],
				}),
				signedSnapshotFrame({
					seq: 4,
					number: 4,
					utxo: { [`${remintTx.txId}#0`]: mintedTokenOutput(7_000_000) },
					confirmed: [remintTx],
				}),
				signedSnapshotFrame({
					seq: 5,
					number: 5,
					utxo: { [`${laterTx.txId}#0`]: mintedTokenOutput(6_000_000) },
					confirmed: [laterTx],
				}),
			];
			for (const frame of live) historyConnection.emit('message', JSON.stringify(frame));
			expect(reported).toEqual([mintTx.txId, mintTx.txId, remintTx.txId, remintTx.txId]);
		});

		// A head with no signed snapshot, or a node rebuilt from L1, states its
		// ledger only in Greetings. No transaction behind it was tallied, so a
		// token there must not pass as checked.
		it('vouches for no output on the unsigned Greetings anchor', async () => {
			const { node, historyConnection } = await startSignedNode();
			const snapshotUtxo = { [`${'22'.repeat(32)}#0`]: mintedTokenOutput(9_000_000) };
			historyConnection.emit('message', JSON.stringify({ ...liveGreetings(), snapshotUtxo }));

			expect(node.l2MintCheck).toEqual({ unburnedUnits: new Set(), verifiedOutputs: new Map() });
		});

		// Hydra 2.2.0 renamed HeadIsFinalized's `utxo` to `finalizedUTxO`, and 2.3.0
		// — the version pinned in the Dockerfile — sends only the new name. Reading
		// only the old one meant the fanout map was never recorded on a current
		// node, so no closed head could ever finish reconciling and every escrow
		// stayed marked L2 against a head that no longer existed. Every other test
		// here uses the old name, which is precisely why it went unnoticed.
		// hydra-node reports the peer link on connection EVENTS, and the live
		// socket runs with history=no. A service attaching to an already-peered
		// head therefore never hears one, and reported "not reported yet" for the
		// life of the head — at precisely the times nothing was wrong.
		it('learns the peer link from replay, not just from live frames', async () => {
			const { node, historyConnection } = await startSignedNode();

			expect(node.networkConnected).toBeNull();
			historyConnection.emit('message', JSON.stringify({ tag: 'NetworkConnected', headId: HEAD_ID_A }));

			expect(node.networkConnected).toBe(true);
		});

		// Order matters: a replay that ends in a disconnect must not report the
		// earlier connect.
		it('takes the last peer state in the replayed stream', async () => {
			const { node, historyConnection } = await startSignedNode();

			historyConnection.emit('message', JSON.stringify({ tag: 'NetworkConnected', headId: HEAD_ID_A }));
			historyConnection.emit('message', JSON.stringify({ tag: 'NetworkDisconnected', headId: HEAD_ID_A }));

			expect(node.networkConnected).toBe(false);
		});

		it('records the fanout map under the 2.3.0 field name', async () => {
			const { node, historyConnection, liveConnection } = await startSignedNode();
			const chain = signedHistoryChain();
			for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			const fanoutTxHash = '58'.repeat(32);
			liveConnection.emit(
				'message',
				JSON.stringify({
					tag: 'HeadIsFinalized',
					headId: HEAD_ID_A,
					finalizedUTxO: { [`${fanoutTxHash}#0`]: snapshotOutput(7_000_000) },
				}),
			);

			expect(node.getVerifiedFanoutReference(`${chain.transactions[2].txId}#0`, 3)).toEqual(
				expect.objectContaining({ txHash: fanoutTxHash, outputIndex: 0, snapshotNumber: 3 }),
			);
		});

		it('derives the surviving output from producer CBOR despite an unsigned reference-map permutation', async () => {
			const { node, historyConnection, liveConnection } = await startSignedNode();
			const chain = signedTwoOutputHistory();
			for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			const fanoutTxHash = '56'.repeat(32);
			liveConnection.emit(
				'message',
				JSON.stringify({
					tag: 'HeadIsFinalized',
					headId: HEAD_ID_A,
					utxo: {
						[`${fanoutTxHash}#0`]: chain.firstFinalOutput,
						[`${fanoutTxHash}#1`]: chain.secondFinalOutput,
					},
				}),
			);

			expect(node.getVerifiedFanoutReference(`${chain.first.txId}#0`, 2)).toEqual(
				expect.objectContaining({
					txHash: fanoutTxHash,
					outputIndex: 0,
					snapshotNumber: 2,
				}),
			);
			expect(node.getVerifiedFanoutReference(`${chain.second.txId}#0`, 2)).toEqual(
				expect.objectContaining({
					txHash: fanoutTxHash,
					outputIndex: 1,
					snapshotNumber: 2,
				}),
			);
		});

		// hydra-node 2.4.1 keys the outputs of earlier partial fanout steps by their
		// in-head reference. Resolving one of those as an L1 reference sent the
		// handoff to an output that does not exist on L1.
		describe('a fanout over several L1 steps', () => {
			const partialStepHash = '59'.repeat(32);
			const terminalHash = '5a'.repeat(32);

			async function finalizedOverTwoSteps() {
				const started = await startSignedNode();
				const chain = signedTwoOutputHistory();
				for (const frame of chain.frames) started.historyConnection.emit('message', JSON.stringify(frame));
				finishHistoryReplay(started.historyConnection);
				const finalized = JSON.stringify({
					tag: 'HeadIsFinalized',
					headId: HEAD_ID_A,
					finalizedUTxO: {
						// Distributed by the partial step: still under its in-head key.
						[`${chain.first.txId}#0`]: chain.firstFinalOutput,
						[`${terminalHash}#0`]: chain.secondFinalOutput,
					},
				});
				started.liveConnection.emit('message', finalized);
				return { ...started, chain, finalized };
			}

			it('resolves nothing until the in-head keys are bound to L1', async () => {
				const { node, chain } = await finalizedOverTwoSteps();

				expect(node.getVerifiedFanoutReferences(2)).toBeNull();
				expect(node.getVerifiedFanoutReference(`${chain.second.txId}#0`, 2)).toBeNull();
				expect(node.getFinalizedFanoutBindingInput(2)?.inHeadReferences.has(`${chain.first.txId}#0`)).toBe(true);
			});

			it('reports a head between partial fanout steps as FanningOut', async () => {
				const started = await startSignedNode();
				const chain = signedTwoOutputHistory();
				for (const frame of chain.frames) started.historyConnection.emit('message', JSON.stringify(frame));
				finishHistoryReplay(started.historyConnection);
				const remainingReference = `${chain.second.txId}#0`;
				started.liveConnection.emit(
					'message',
					JSON.stringify({
						tag: 'HeadPartiallyFannedOut',
						headId: HEAD_ID_A,
						seq: 40,
						distributedUTxO: { [`${chain.first.txId}#0`]: chain.firstFinalOutput },
						remainingUTxO: { [remainingReference]: chain.secondFinalOutput },
						fanoutMode: 'AwaitingFanoutSelection',
					}),
				);

				expect(started.node.status).toBe(HydraHeadStatus.FanningOut);
			});

			it('resolves the L1 output the partial step created once a binding is adopted, across a replay', async () => {
				const { node, chain, finalized, historyConnection } = await finalizedOverTwoSteps();
				const input = node.getFinalizedFanoutBindingInput(2)!;
				const bound = new Map([
					[`${partialStepHash}#1`, input.finalizedOutputs.get(`${chain.first.txId}#0`)!],
					[`${terminalHash}#0`, input.finalizedOutputs.get(`${terminalHash}#0`)!],
				]);

				expect(node.adoptFinalizedFanoutL1Binding(2, bound)).toBe(true);
				// Replay re-reports the same map on every reconnect pass.
				historyConnection.emit('message', finalized);

				expect(node.getFinalizedFanoutBindingInput(2)).toBeNull();
				expect(node.getVerifiedFanoutReference(`${chain.first.txId}#0`, 2)).toEqual(
					expect.objectContaining({ txHash: partialStepHash, outputIndex: 1 }),
				);
				expect(node.getVerifiedFanoutReference(`${chain.second.txId}#0`, 2)).toEqual(
					expect.objectContaining({ txHash: terminalHash, outputIndex: 0 }),
				);
			});

			it('refuses a binding that changes anything but the in-head keys', async () => {
				const { node, chain } = await finalizedOverTwoSteps();
				const input = node.getFinalizedFanoutBindingInput(2)!;
				const first = input.finalizedOutputs.get(`${chain.first.txId}#0`)!;
				const second = input.finalizedOutputs.get(`${terminalHash}#0`)!;

				// The terminal step's L1 entry moved.
				expect(
					node.adoptFinalizedFanoutL1Binding(
						2,
						new Map([
							[`${partialStepHash}#1`, first],
							[`${terminalHash}#1`, second],
						]),
					),
				).toBe(false);
				// A partial-step output bound to a different value.
				expect(
					node.adoptFinalizedFanoutL1Binding(
						2,
						new Map([
							[`${partialStepHash}#1`, second],
							[`${terminalHash}#0`, second],
						]),
					),
				).toBe(false);
				// An in-head key left in place.
				expect(node.adoptFinalizedFanoutL1Binding(2, new Map(input.finalizedOutputs))).toBe(false);
				expect(node.getVerifiedFanoutReferences(2)).toBeNull();
			});
		});

		it('refuses candidate ownership when two final outputs have identical serialized values', async () => {
			const { node, historyConnection, liveConnection } = await startSignedNode();
			const chain = signedTwoOutputHistory({ duplicateFinalValues: true });
			for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			const fanoutTxHash = '57'.repeat(32);
			liveConnection.emit(
				'message',
				JSON.stringify({
					tag: 'HeadIsFinalized',
					headId: HEAD_ID_A,
					utxo: {
						[`${fanoutTxHash}#0`]: chain.firstFinalOutput,
						[`${fanoutTxHash}#1`]: chain.secondFinalOutput,
					},
				}),
			);

			expect(node.getVerifiedFanoutReferences(2)).toHaveLength(2);
			expect(node.getVerifiedFanoutReference(`${chain.first.txId}#0`, 2)).toBeNull();
			expect(node.getVerifiedFanoutReference(`${chain.second.txId}#0`, 2)).toBeNull();
		});

		it.each(['history', 'live'] as const)(
			'fails closed permanently when the %s socket observes persistence rotation',
			async (socket) => {
				const { node, historyConnection, liveConnection } = await startSignedNode();
				const selectedConnection = socket === 'history' ? historyConnection : liveConnection;
				const transaction = makeHydraTransaction(47);

				selectedConnection.emit('message', JSON.stringify({ tag: 'EventLogRotated' }));

				expect(node.confirmedTransactionHistoryReady).toBe(false);
				expect(node.hasVerifiedPinnedSessions).toBe(false);
				expect(node.confirmedTransactionHistoryError?.message).toMatch(/event-log rotation is unsupported/);
				expect(node.getConfirmedTransactionsForReconciliation()).toEqual([]);
				expect(historyConnection.disconnect).toHaveBeenCalledTimes(1);
				expect(liveConnection.disconnect).toHaveBeenCalledTimes(1);
				expect(historyConnection.invalidate).not.toHaveBeenCalled();
				expect(liveConnection.invalidate).not.toHaveBeenCalled();
				await expect(node.newTx(transaction)).rejects.toThrow(/event-log rotation is unsupported/);
				await expect(node.cardanoTransaction(transaction)).rejects.toThrow(/event-log rotation is unsupported/);
				await expect(node.snapshotUTxO()).rejects.toThrow(/event-log rotation is unsupported/);
				expect(mockFetch).not.toHaveBeenCalled();
				await expect(node.connect()).rejects.toThrow(/event-log rotation is unsupported/);
			},
		);

		it('does not authenticate an Open replay from unsigned side-load and Greetings frames', async () => {
			const node = new HydraNode({
				httpUrl: 'http://localhost:4001',
				expectedHeadId: HEAD_ID_A,
				snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
				expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
				trustLocalNodeSnapshotMetadata: true,
			});
			const connectPromise = node.connect();
			const historyConnection = mockConnectionInstances[0];
			const liveConnection = mockConnectionInstances[1];
			liveConnection.emit('message', JSON.stringify(headIsOpen()));
			liveConnection.emit('message', JSON.stringify(liveGreetings()));
			await connectPromise;

			historyConnection.emit('message', JSON.stringify({ tag: 'SnapshotSideLoaded', headId: HEAD_ID_A }));
			finishHistoryReplay(historyConnection);

			expect(node.confirmedTransactionHistoryReady).toBe(false);
			expect(node.hasVerifiedPinnedSessions).toBe(false);
			expect(node.confirmedTransactionHistoryError?.message).toMatch(/without an authenticated Open/);
			expect(historyConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
		});

		// The deadline a head holds a deposit to is written into the deposit's
		// datum from the drafting node's chain time. Nothing this service holds
		// can reproduce it, so if this frame is not read the deadline is simply
		// unknown — which is how a listing came to derive it from the deposit
		// transaction's own TTL and report healthy deposits as long expired.
		describe('deposit deadlines', () => {
			const DEPOSIT_TX_ID = 'ab'.repeat(32);
			const DEADLINE = '2026-08-07T11:56:24.073Z';

			function commitRecorded(deadline: string = DEADLINE) {
				return {
					tag: 'CommitRecorded',
					headId: HEAD_ID_A,
					seq: 22,
					pendingDeposit: DEPOSIT_TX_ID,
					deadline,
					utxoToCommit: {},
				};
			}

			it('reports the deadline the head states for a deposit', async () => {
				const { node, liveConnection } = await startSignedNode();
				const seen: Array<{ depositTxId: string; deadline: Date }> = [];
				node.on(HydraNodeEvent.DepositRecorded, (data) => seen.push(data as { depositTxId: string; deadline: Date }));

				liveConnection.emit('message', JSON.stringify(commitRecorded()));

				expect(seen).toEqual([{ depositTxId: DEPOSIT_TX_ID, deadline: new Date(DEADLINE) }]);
			});

			// A deposit sits pending for a deposit period or more, so a service that
			// reconnects in between meets its CommitRecorded only in the replay.
			it('holds a deposit seen during replay until the session authenticates', async () => {
				const node = new HydraNode({
					httpUrl: 'http://localhost:4001',
					expectedHeadId: HEAD_ID_A,
					snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
					expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
					trustLocalNodeSnapshotMetadata: true,
				});
				const connectPromise = node.connect();
				const historyConnection = mockConnectionInstances[0];
				const liveConnection = mockConnectionInstances[1];
				const seen: Array<{ depositTxId: string; deadline: Date }> = [];
				node.on(HydraNodeEvent.DepositRecorded, (data) => seen.push(data as { depositTxId: string; deadline: Date }));

				// Arrives before anything has authenticated the session.
				historyConnection.emit('message', JSON.stringify(commitRecorded()));
				expect(seen).toEqual([]);

				liveConnection.emit('message', JSON.stringify(headIsOpen()));
				liveConnection.emit('message', JSON.stringify(liveGreetings()));
				await connectPromise;
				// Any authenticated frame drains what the replay held back.
				liveConnection.emit('message', JSON.stringify(liveGreetings()));

				expect(seen).toEqual([{ depositTxId: DEPOSIT_TX_ID, deadline: new Date(DEADLINE) }]);
			});

			// A head with nothing happening on it sends no live frames at all —
			// 2.3 does not stream ticks over the API — so "the next authenticated
			// frame drains it" is not a drain on the head this matters most for.
			it('emits a replayed deposit on a quiet head, with no further live frame', async () => {
				const { node, historyConnection } = await startSignedNode();
				const seen: Array<{ depositTxId: string; deadline: Date }> = [];
				node.on(HydraNodeEvent.DepositRecorded, (data) => seen.push(data as { depositTxId: string; deadline: Date }));

				historyConnection.emit('message', JSON.stringify(commitRecorded()));

				expect(seen).toEqual([{ depositTxId: DEPOSIT_TX_ID, deadline: new Date(DEADLINE) }]);
			});

			// Written straight to the database and shown to someone deciding whether
			// to recover funds, so an unusable date is better absent than stored.
			it('reports nothing for a deadline that is not a date', async () => {
				const { node, liveConnection } = await startSignedNode();
				const seen: unknown[] = [];
				node.on(HydraNodeEvent.DepositRecorded, (data) => seen.push(data));

				liveConnection.emit('message', JSON.stringify(commitRecorded('not-a-date')));

				expect(seen).toEqual([]);
			});
		});

		// A withdrawal settles on L1 minutes after the head approves it, and the
		// live socket carries no history. A service that was down for those
		// minutes hears the finalization from the replay or from nowhere — and
		// from nowhere left the row `Approved` for good, which is the state that
		// refuses every later withdrawal for that participant.
		describe('withdrawal settlements met in replay', () => {
			const DECOMMIT_TX_ID = 'cd'.repeat(32);
			const SETTLED_AT = '2026-08-07T12:14:02.000Z';

			it('emits a finalization that only the replay carries', async () => {
				const { node, historyConnection } = await startSignedNode();
				const seen: Array<{ decommitTxId: string; outcome: string }> = [];
				node.on(HydraNodeEvent.DecommitSettled, (data) => seen.push(data as { decommitTxId: string; outcome: string }));

				historyConnection.emit(
					'message',
					JSON.stringify({
						tag: 'DecommitFinalized',
						headId: HEAD_ID_A,
						seq: 31,
						decommitTxId: DECOMMIT_TX_ID,
						timestamp: SETTLED_AT,
					}),
				);

				expect(seen).toEqual([expect.objectContaining({ decommitTxId: DECOMMIT_TX_ID, outcome: 'finalized' })]);
			});

			// Held, not dropped, when the replay runs ahead of the live session's
			// identity proof — the same rule every other persisted transition follows.
			it('holds a replayed finalization until the session authenticates', async () => {
				const node = new HydraNode({
					httpUrl: 'http://localhost:4001',
					expectedHeadId: HEAD_ID_A,
					snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
					expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
					trustLocalNodeSnapshotMetadata: true,
				});
				const connectPromise = node.connect();
				const historyConnection = mockConnectionInstances[0];
				const liveConnection = mockConnectionInstances[1];
				const seen: unknown[] = [];
				node.on(HydraNodeEvent.DecommitSettled, (data) => seen.push(data));

				historyConnection.emit(
					'message',
					JSON.stringify({
						tag: 'DecommitFinalized',
						headId: HEAD_ID_A,
						seq: 31,
						decommitTxId: DECOMMIT_TX_ID,
						timestamp: SETTLED_AT,
					}),
				);
				expect(seen).toEqual([]);

				liveConnection.emit('message', JSON.stringify(headIsOpen()));
				liveConnection.emit('message', JSON.stringify(liveGreetings()));
				await connectPromise;
				liveConnection.emit('message', JSON.stringify(liveGreetings()));

				expect(seen).toEqual([expect.objectContaining({ decommitTxId: DECOMMIT_TX_ID, outcome: 'finalized' })]);
			});

			// A quantity at or above 1e15 — a billion units of an ordinary
			// six-decimal token — arrives from json-bigint as a native bigint, not a
			// number. A schema that took only numbers and strings rejected the frame,
			// and because the history socket replays from the beginning on every
			// reconnect, that one withdrawal rejected forever: no verified session,
			// and every L2 operation on the head failing closed behind it.
			it('accepts a distribution too large to be a JavaScript number', async () => {
				const { node, historyConnection } = await startSignedNode();
				const seen: Array<{ decommitTxId: string; distributed?: { assets: Record<string, string> } }> = [];
				node.on(HydraNodeEvent.DecommitSettled, (data) =>
					seen.push(data as { decommitTxId: string; distributed?: { assets: Record<string, string> } }),
				);
				const policyId = 'ab'.repeat(28);

				historyConnection.emit(
					'message',
					`{"tag":"DecommitFinalized","headId":"${HEAD_ID_A}","seq":31,"decommitTxId":"${DECOMMIT_TX_ID}",` +
						`"timestamp":"${SETTLED_AT}","distributedUTxO":{"${DECOMMIT_TX_ID}#0":{"address":"addr_test1_seller","value":` +
						`{"lovelace":2000000,"${policyId}":{"7465737431":1000000000000000}}}}}`,
				);

				expect(seen).toHaveLength(1);
				expect(seen[0].distributed?.assets[`${policyId}7465737431`]).toBe('1000000000000000');
			});
		});

		// Hydra 2.3 stopped putting the opening ledger on HeadIsOpen and reports it
		// on Greetings.snapshotUtxo instead. A head that opened with no commits
		// never signs a snapshot until its first deposit is absorbed, so this is
		// its only state anchor — without it the head can never form a live
		// session and every L2 operation fails closed for its whole life.
		it('anchors an Open head on Greetings.snapshotUtxo when no snapshot has been signed', async () => {
			const node = new HydraNode({
				httpUrl: 'http://localhost:4001',
				expectedHeadId: HEAD_ID_A,
				snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
				expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
				trustLocalNodeSnapshotMetadata: true,
			});
			const connectPromise = node.connect();
			const historyConnection = mockConnectionInstances[0];
			const liveConnection = mockConnectionInstances[1];
			liveConnection.emit('message', JSON.stringify(headIsOpen()));
			liveConnection.emit('message', JSON.stringify(liveGreetings()));
			await connectPromise;

			// Exactly what a 2.3 node replays for a head opened with empty commits.
			historyConnection.emit('message', JSON.stringify(headIsOpen()));
			historyConnection.emit('message', JSON.stringify({ ...liveGreetings(), snapshotUtxo: {} }));

			expect(node.confirmedTransactionHistoryError).toBeUndefined();
			expect(node.confirmedTransactionHistoryReady).toBe(true);
			expect(historyConnection.invalidate).not.toHaveBeenCalled();
		});

		it('anchors on a non-empty Greetings.snapshotUtxo', async () => {
			const node = new HydraNode({
				httpUrl: 'http://localhost:4001',
				expectedHeadId: HEAD_ID_A,
				snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
				expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
				trustLocalNodeSnapshotMetadata: true,
			});
			const connectPromise = node.connect();
			const historyConnection = mockConnectionInstances[0];
			const liveConnection = mockConnectionInstances[1];
			liveConnection.emit('message', JSON.stringify(headIsOpen()));
			liveConnection.emit('message', JSON.stringify(liveGreetings()));
			await connectPromise;

			const snapshotUtxo = { [`${'11'.repeat(32)}#0`]: snapshotOutput(10_000_000) };
			historyConnection.emit('message', JSON.stringify(headIsOpen()));
			historyConnection.emit('message', JSON.stringify({ ...liveGreetings(), snapshotUtxo }));

			expect(node.confirmedTransactionHistoryError).toBeUndefined();
			expect(node.confirmedTransactionHistoryReady).toBe(true);
		});

		// The unsigned fallback must never displace a signed one: a head that HAS
		// signed snapshots is anchored on a signature, and a node reporting a
		// different ledger on Greetings must not be able to talk it down to its own
		// unsigned word.
		it('keeps a signed snapshot anchor rather than the Greetings ledger', async () => {
			const { node, historyConnection } = await startSignedNode();
			const { frames } = signedHistoryChain();

			for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
			historyConnection.emit(
				'message',
				JSON.stringify({ ...liveGreetings(), snapshotUtxo: { [`${'99'.repeat(32)}#0`]: snapshotOutput(1) } }),
			);

			expect(node.confirmedTransactionHistoryError).toBeUndefined();
			expect(node.confirmedTransactionHistoryReady).toBe(true);
			expect(historyConnection.invalidate).not.toHaveBeenCalled();
		});

		// Untrusted metadata stays untrusted: the fallback is the node's own
		// unsigned word, so it may only be taken where that word is already relied
		// on for everything else.
		it('refuses the Greetings ledger when local node metadata is not trusted', async () => {
			const node = new HydraNode({
				httpUrl: 'http://localhost:4001',
				expectedHeadId: HEAD_ID_A,
				snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
				expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
				trustLocalNodeSnapshotMetadata: false,
			});
			const connectPromise = node.connect();
			const historyConnection = mockConnectionInstances[0];
			const liveConnection = mockConnectionInstances[1];
			liveConnection.emit('message', JSON.stringify(headIsOpen()));
			liveConnection.emit('message', JSON.stringify(liveGreetings()));
			await connectPromise;

			historyConnection.emit('message', JSON.stringify({ ...liveGreetings(), snapshotUtxo: {} }));

			expect(node.confirmedTransactionHistoryReady).toBe(false);
			expect(node.confirmedTransactionHistoryError?.message).toMatch(/without an authenticated Open/);
		});

		it('uses only the history socket and exposes verified positive evidence before Greetings', async () => {
			const { node, historyConnection, liveConnection } = await startSignedNode();
			const { frames, transactions } = signedHistoryChain();

			for (const frame of frames) liveConnection.emit('message', JSON.stringify(frame));
			expect(node.getConfirmedTransaction(transactions[0].txId)).toBeNull();

			for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
			expect(node.confirmedTransactionHistoryReady).toBe(false);
			expect(node.getConfirmedTransactionsForReconciliation().map(({ txId }) => txId)).toEqual(
				transactions.map(({ txId }) => txId),
			);
			expect(node.getConfirmedTransaction(transactions[0].txId)).toEqual(
				expect.objectContaining({
					txId: transactions[0].txId,
					snapshotSequence: 2,
					snapshotTransactionIndex: 0,
					confirmedAtMs: Date.parse('2026-07-22T10:00:02Z'),
				}),
			);

			finishHistoryReplay(historyConnection);
			expect(node.confirmedTransactionHistoryReady).toBe(true);
			expect(node.hasVerifiedPinnedSessions).toBe(true);
		});

		it('buffers history evidence until a head id is explicitly pinned', async () => {
			const node = new HydraNode({
				httpUrl: 'http://localhost:4001',
				snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
				expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
				trustLocalNodeSnapshotMetadata: true,
			});
			const connectPromise = node.connect();
			const historyConnection = mockConnectionInstances[0];
			const liveConnection = mockConnectionInstances[1];
			liveConnection.emit('message', JSON.stringify(headIsOpen()));
			liveConnection.emit('message', JSON.stringify(liveGreetings()));
			await connectPromise;
			const { frames, transactions } = signedHistoryChain();

			historyConnection.emit('message', JSON.stringify(headIsOpen()));
			for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
			expect(node.getConfirmedTransactionsForReconciliation()).toEqual([]);
			expect(node.getConfirmedTransaction(transactions[0].txId)).toBeNull();

			node.pinExpectedHeadId(HEAD_ID_A);

			expect(node.getConfirmedTransactionsForReconciliation().map(({ txId }) => txId)).toEqual(
				transactions.map(({ txId }) => txId),
			);
		});

		it('rejects buffered history from a different head when the expected id is pinned', async () => {
			const node = new HydraNode({
				httpUrl: 'http://localhost:4001',
				snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
				expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
				trustLocalNodeSnapshotMetadata: true,
			});
			const connectPromise = node.connect();
			const historyConnection = mockConnectionInstances[0];
			const liveConnection = mockConnectionInstances[1];
			liveConnection.emit('message', JSON.stringify(headIsOpen()));
			liveConnection.emit('message', JSON.stringify(liveGreetings()));
			await connectPromise;
			historyConnection.emit('message', JSON.stringify({ ...headIsOpen(), headId: HEAD_ID_B }));

			node.pinExpectedHeadId(HEAD_ID_A);

			expect(node.confirmedTransactionHistoryError).toBeInstanceOf(HydraProtocolError);
			expect(node.getConfirmedTransactionsForReconciliation()).toEqual([]);
			expect(historyConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
		});

		/**
		 * The shape every freshly opened head hit: the history socket connects
		 * while the node is still Idle, so its whole page — closing Greetings
		 * included — is buffered with no head to judge it against. HeadIsOpen then
		 * pins the id and flushes that buffer, and the Greetings written before any
		 * head existed was asked to name one. That surfaced as a CommandFailed on
		 * every head, two milliseconds after it opened.
		 */
		it('restarts the replay when the buffered page closed before the head existed', async () => {
			const node = new HydraNode({
				httpUrl: 'http://localhost:4001',
				snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
				expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
				trustLocalNodeSnapshotMetadata: true,
			});
			const connectPromise = node.connect();
			const historyConnection = mockConnectionInstances[0];
			const liveConnection = mockConnectionInstances[1];
			liveConnection.emit('message', JSON.stringify(headIsOpen()));
			liveConnection.emit('message', JSON.stringify(liveGreetings()));
			await connectPromise;

			// A node with no head names none, and says so in its status.
			historyConnection.emit(
				'message',
				JSON.stringify({ ...liveGreetings(), headStatus: 'Idle', hydraHeadId: undefined }),
			);

			node.pinExpectedHeadId(HEAD_ID_A);

			expect(node.confirmedTransactionHistoryError).toBeUndefined();
			expect(historyConnection.restart).toHaveBeenCalledWith(expect.any(HydraTransportError));
		});

		it('still refuses a pinned page whose Greetings omits the head id at Open', async () => {
			const { node, historyConnection } = await startSignedNode();

			historyConnection.emit('message', JSON.stringify({ ...liveGreetings(), hydraHeadId: undefined }));

			expect(node.confirmedTransactionHistoryError).toBeInstanceOf(HydraProtocolError);
			expect(historyConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
		});

		it('verifies and records transactions in the first snapshot from the HeadIsOpen state', async () => {
			const { node, historyConnection } = await startSignedNode();
			const initialReference = `${'22'.repeat(32)}#0`;
			const initialUtxo = { [initialReference]: snapshotOutput(10_000_000) };
			const transaction = makeSpendingHydraTransaction('22'.repeat(32), 0, 9_000_000);
			historyConnection.emit('message', JSON.stringify(headIsOpen(initialUtxo)));
			historyConnection.emit(
				'message',
				JSON.stringify(
					signedSnapshotFrame({
						seq: 1,
						number: 1,
						utxo: { [`${transaction.txId}#0`]: snapshotOutput(9_000_000) },
						confirmed: [transaction],
					}),
				),
			);

			expect(node.getConfirmedTransaction(transaction.txId)).toEqual(
				expect.objectContaining({ txId: transaction.txId, snapshotSequence: 1 }),
			);
		});

		it('fails and reconnects instead of re-anchoring a non-consecutive signed snapshot', async () => {
			const { node, historyConnection } = await startSignedNode();
			const { frames, transactions } = signedHistoryChain();
			historyConnection.emit('message', JSON.stringify(frames[0]));
			historyConnection.emit('message', JSON.stringify(frames[2]));

			expect(node.confirmedTransactionHistoryError).toBeInstanceOf(HydraProtocolError);
			expect(node.getConfirmedTransaction(transactions[2].txId)).toBeNull();
			expect(historyConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
		});

		it('never reports an unverified or non-two-party session as verified', () => {
			const unverifiedNode = new HydraNode({ httpUrl: 'http://localhost:4001', expectedHeadId: HEAD_ID_A });
			const onePartyNode = new HydraNode({
				httpUrl: 'http://localhost:4001',
				expectedHeadId: HEAD_ID_A,
				snapshotVerificationKeys: [TEST_PARTIES[0].cborVerificationKey],
				expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
			});

			expect(unverifiedNode.hasVerifiedPinnedSessions).toBe(false);
			expect(onePartyNode.hasVerifiedPinnedSessions).toBe(false);
		});

		it('advances an exact same-snapshot cursor and preserves the suffix', async () => {
			const { node, historyConnection } = await startSignedNode({
				reconciledHistoryCursor: { snapshotSequence: 2, snapshotTransactionIndex: 0 },
			});
			const { frames, transactions } = signedHistoryChain();

			for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);

			expect(node.getConfirmedTransaction(transactions[0].txId)).toBeNull();
			expect(node.getConfirmedTransactionsForReconciliation()).toEqual([
				expect.objectContaining({
					txId: transactions[1].txId,
					snapshotSequence: 2,
					snapshotTransactionIndex: 1,
				}),
				expect.objectContaining({
					txId: transactions[2].txId,
					snapshotSequence: 3,
					snapshotTransactionIndex: 0,
				}),
			]);
		});

		it('retains only the current signed live-output producer across a restart cursor', async () => {
			const { transactions, frames } = signedHistoryChain();
			const { node, historyConnection } = await startSignedNode({
				reconciledHistoryCursor: { snapshotSequence: 3, snapshotTransactionIndex: 0 },
				maxRetainedTransactionCborBytes: transactions[2].cborHex.length / 2,
			});

			for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);

			expect(node.confirmedTransactionHistoryReady).toBe(true);
			expect(node.getConfirmedTransactionsForReconciliation()).toEqual([]);
			expect(node.getConfirmedTransaction(transactions[0].txId)).toBeNull();
			expect(node.getConfirmedTransaction(transactions[1].txId)).toBeNull();
			expect(node.getConfirmedTransaction(transactions[2].txId)).toEqual(
				expect.objectContaining({ txId: transactions[2].txId, cborHex: transactions[2].cborHex }),
			);
		});

		it.each([{ maxUnreconciledTransactions: 1 }, { maxRetainedTransactionCborBytes: 1 }])(
			'keeps contest evidence current without retaining confirmations: %j',
			async (limits) => {
				const { node, historyConnection, liveConnection } = await startSignedNode({
					retainConfirmedTransactions: false,
					...limits,
				});
				const { frames, transactions } = signedHistoryChain();
				for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
				const close = { tag: 'HeadIsClosed', headId: HEAD_ID_A, snapshotNumber: 2 };
				liveConnection.emit('message', JSON.stringify(close));
				historyConnection.emit('message', JSON.stringify(close));
				historyConnection.emit('message', JSON.stringify({ ...liveGreetings(), headStatus: 'Closed' }));

				expect(node.confirmedTransactionHistoryReady).toBe(true);
				expect(node.verifiedSnapshotNumber).toBe(3n);
				expect(node.closedSnapshotNumber).toBe(2n);
				expect(node.getConfirmedTransactionsForReconciliation()).toEqual([]);
				for (const transaction of transactions) expect(node.getConfirmedTransaction(transaction.txId)).toBeNull();
				expect(historyConnection.restart).not.toHaveBeenCalled();
				expect(historyConnection.invalidate).not.toHaveBeenCalled();
			},
		);

		it('stores each verified snapshot, and no forged one', async () => {
			const persisted: unknown[] = [];
			const { node, historyConnection } = await startSignedNode({
				persistVerifiedSnapshot: async (frame) => {
					persisted.push(JSON.parse(stringifyHydraJson({ snapshot: frame.snapshot, signatures: frame.signatures })));
				},
			});
			const { frames } = signedHistoryChain();
			const [first, second, third] = frames;
			const forged = structuredClone(third);
			forged.signatures.multiSignature[1] = forged.signatures.multiSignature[0];

			for (const frame of [first, second, forged]) historyConnection.emit('message', JSON.stringify(frame));
			await new Promise((resolve) => setImmediate(resolve));

			expect(node.confirmedTransactionHistoryError).toBeDefined();
			expect(persisted).toEqual([
				{ snapshot: first.snapshot, signatures: first.signatures },
				{ snapshot: second.snapshot, signatures: second.signatures },
			]);
		});

		it('stores a signed snapshot even when its transition fails the replay', async () => {
			const persisted: number[] = [];
			const { node, historyConnection } = await startSignedNode({
				persistVerifiedSnapshot: async (frame) => {
					persisted.push(frame.snapshot.number);
				},
			});
			const [first, , third] = signedHistoryChain().frames;

			for (const frame of [first, third]) historyConnection.emit('message', JSON.stringify(frame));
			await new Promise((resolve) => setImmediate(resolve));

			expect(node.confirmedTransactionHistoryError).toBeDefined();
			expect(persisted).toEqual([first.snapshot.number, third.snapshot.number]);
		});

		it('stores a signed first snapshot that the first-snapshot guard rejects', async () => {
			const persisted: number[] = [];
			const { node, historyConnection } = await startSignedNode({
				persistVerifiedSnapshot: async (frame) => {
					persisted.push(frame.snapshot.number);
				},
			});
			const [, second] = signedHistoryChain().frames;

			historyConnection.emit('message', JSON.stringify(second));
			await new Promise((resolve) => setImmediate(resolve));

			expect(node.confirmedTransactionHistoryError?.message).toMatch(/snapshot gap/);
			expect(persisted).toEqual([second.snapshot.number]);
		});

		it('fails the pass without waiting for the rejected snapshot write', async () => {
			const { node, historyConnection } = await startSignedNode({
				persistVerifiedSnapshot: () => new Promise<void>(() => undefined),
			});
			const [, second] = signedHistoryChain().frames;

			historyConnection.emit('message', JSON.stringify(second));
			await new Promise((resolve) => setImmediate(resolve));

			expect(node.confirmedTransactionHistoryError?.message).toMatch(/snapshot gap/);
		});

		it.each([
			{
				label: 'rejects',
				persist: async (number: number) => {
					if (number > 1) throw new Error('database down');
				},
			},
			{
				label: 'throws',
				persist: (number: number) => {
					if (number > 1) throw new Error('database down');
					return Promise.resolve();
				},
			},
		])('keeps the transition error and logs when storing the rejected snapshot $label', async ({ persist }) => {
			const { node, historyConnection } = await startSignedNode({
				persistVerifiedSnapshot: (frame) => persist(frame.snapshot.number),
			});
			const [first, , third] = signedHistoryChain().frames;

			for (const frame of [first, third]) historyConnection.emit('message', JSON.stringify(frame));
			await new Promise((resolve) => setImmediate(resolve));

			expect(node.confirmedTransactionHistoryError?.message).toMatch(/inconsistent signed-state transition/);
			expect(mockLoggerError).toHaveBeenCalledWith(
				'[HydraNode] Could not store a signed snapshot that this replay rejected',
				expect.objectContaining({ headId: third.headId, number: third.snapshot.number, error: 'database down' }),
			);
		});

		it('pages a large replay without trusting a partial prefix as complete', async () => {
			const { node, historyConnection } = await startSignedNode({ maxUnreconciledTransactions: 1 });
			const { frames, transactions } = signedHistoryChain();

			for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
			expect(node.getConfirmedTransactionsForReconciliation()).toEqual([
				expect.objectContaining({
					txId: transactions[0].txId,
					snapshotSequence: 2,
					snapshotTransactionIndex: 0,
				}),
			]);
			node.markConfirmedTransactionReconciled(transactions[0].txId);
			expect(historyConnection.restart).not.toHaveBeenCalled();
			finishHistoryReplay(historyConnection);
			expect(node.confirmedTransactionHistoryReady).toBe(false);
			expect(historyConnection.restart).toHaveBeenCalledTimes(1);
			expect(historyConnection.invalidate).not.toHaveBeenCalled();

			historyConnection.emit('close', new Error('bounded page restart'));
			historyConnection.emit('message', JSON.stringify(headIsOpen()));
			for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			expect(node.getConfirmedTransactionsForReconciliation()).toEqual([
				expect.objectContaining({
					txId: transactions[1].txId,
					snapshotSequence: 2,
					snapshotTransactionIndex: 1,
				}),
			]);
			node.markConfirmedTransactionReconciled(transactions[1].txId);
			expect(historyConnection.restart).toHaveBeenCalledTimes(2);

			historyConnection.emit('close', new Error('bounded page restart'));
			historyConnection.emit('message', JSON.stringify(headIsOpen()));
			for (const frame of frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			expect(node.confirmedTransactionHistoryReady).toBe(true);
			expect(node.getConfirmedTransactionsForReconciliation()).toEqual([
				expect.objectContaining({ txId: transactions[2].txId }),
			]);
		});

		it('preserves verified evidence across an unexpected history reconnect', async () => {
			const { node, historyConnection } = await startSignedNode();
			const { frames, transactions } = signedHistoryChain();
			historyConnection.emit('message', JSON.stringify(frames[0]));
			historyConnection.emit('message', JSON.stringify(frames[1]));
			expect(node.getConfirmedTransactionsForReconciliation()).toHaveLength(2);

			historyConnection.emit('close', new Error('transport reset'));

			expect(node.confirmedTransactionHistoryReady).toBe(false);
			expect(node.getConfirmedTransactionsForReconciliation().map(({ txId }) => txId)).toEqual([
				transactions[0].txId,
				transactions[1].txId,
			]);
		});

		// hydra-node subscribes the socket to live outputs before it streams the
		// history, so an output persisted mid-replay is sent again after Greetings.
		it('drops a live copy of a frame the history already delivered, and keeps recording', async () => {
			const { node, historyConnection } = await startSignedNode();
			const { frames, transactions } = signedHistoryChain();
			historyConnection.emit('message', JSON.stringify(frames[0]));
			historyConnection.emit('message', JSON.stringify(frames[1]));
			finishHistoryReplay(historyConnection);
			historyConnection.emit('message', JSON.stringify(frames[1]));

			expect(node.confirmedTransactionHistoryError).toBeUndefined();
			expect(node.confirmedTransactionHistoryReady).toBe(true);
			expect(historyConnection.invalidate).not.toHaveBeenCalled();

			historyConnection.emit('message', JSON.stringify(frames[2]));
			expect(node.getConfirmedTransaction(transactions[2].txId)).not.toBeNull();
		});

		it('rejects out-of-order durable cursor advancement', async () => {
			const { node, historyConnection } = await startSignedNode();
			const { frames, transactions } = signedHistoryChain();
			historyConnection.emit('message', JSON.stringify(frames[0]));
			historyConnection.emit('message', JSON.stringify(frames[1]));

			expect(() => node.markConfirmedTransactionReconciled(transactions[1].txId)).toThrow(HydraProtocolError);
			expect(node.getConfirmedTransactionsForReconciliation()).toHaveLength(2);
		});

		it('fails closed when one transaction cannot fit in an otherwise empty byte page', async () => {
			const { node, historyConnection } = await startSignedNode({ maxRetainedTransactionCborBytes: 1 });
			const { frames, transactions } = signedHistoryChain();
			historyConnection.emit('message', JSON.stringify(frames[0]));
			historyConnection.emit('message', JSON.stringify(frames[1]));

			expect(node.confirmedTransactionHistoryError).toBeInstanceOf(HydraProtocolError);
			expect(node.getConfirmedTransaction(transactions[0].txId)).toBeNull();
		});

		it('rejects a non-monotonic signed history sequence', async () => {
			const { node, historyConnection } = await startSignedNode();
			const { frames } = signedHistoryChain();
			historyConnection.emit('message', JSON.stringify(frames[0]));
			historyConnection.emit('message', JSON.stringify({ ...frames[1], seq: 1 }));

			expect(node.confirmedTransactionHistoryReady).toBe(false);
			expect(node.confirmedTransactionHistoryError).toBeInstanceOf(HydraProtocolError);
		});
	});

	describe('isTxConfirmed()', () => {
		it('returns false for an unknown txHash', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			expect(node.isTxConfirmed('nonexistent-hash')).toBe(false);
		});
	});

	describe('awaitTx()', () => {
		it('resolves true when tx is already confirmed in buffer', async () => {
			const { node, historyConnection } = await startSignedNode();
			const { frames, transactions } = signedHistoryChain();
			historyConnection.emit('message', JSON.stringify(frames[0]));
			historyConnection.emit('message', JSON.stringify(frames[1]));
			const tx = transactions[0];

			await expect(node.awaitTx(tx.txId, 100)).resolves.toBe(true);
		});

		it.each([0, -1, 1.5, Number.NaN])('rejects invalid polling interval %s', async (interval) => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			await expect(node.awaitTx('a'.repeat(64), interval)).rejects.toBeInstanceOf(HydraProtocolError);
		});

		it('rejects an unknown confirmation when the history socket closes', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', commandTimeoutMs: 100 });
			const confirmation = node.awaitTx('a'.repeat(64), 10);
			const rejection = expect(confirmation).rejects.toBeInstanceOf(HydraTransportAmbiguousError);

			mockConnectionInstances[0].emit('close', new Error('history connection lost'));

			await rejection;
			expect(mockConnectionInstances[0].listenerCount('close')).toBe(0);
			expect(mockConnectionInstances[1].listenerCount('close')).toBe(0);
		});
	});

	describe('newTx transport handling', () => {
		it('rejects a supplied txId that does not match command CBOR before sending', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const transaction = makeHydraTransaction(37);
			const otherTransaction = makeHydraTransaction(38);

			await expect(node.newTx({ ...transaction, txId: otherTransaction.txId })).rejects.toBeInstanceOf(
				HydraProtocolError,
			);
			expect(mockConnectionInstance.send).not.toHaveBeenCalled();
		});

		// The backstop. Consolidate has no earlier check of its own; split,
		// release nudge and decommit check before they record anything.
		it('refuses a NewTx or Decommit above the shipped L2 maxTxSize before sending', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const oversized = { type: HydraTransactionType.TxConwayEra, description: '', cborHex: '00'.repeat(15_001) };

			await expect(node.newTx(oversized)).rejects.toThrow('15001 bytes');
			await expect(node.decommit(oversized)).rejects.toThrow('15001 bytes');
			expect(mockConnectionInstance.send).not.toHaveBeenCalled();
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it('correlates CommandFailed to only the matching concurrent transaction', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const tx1 = makeHydraTransaction(16);
			const tx2 = makeHydraTransaction(17);
			const firstSubmit = node.newTx(tx1);
			const secondSubmit = node.newTx(tx2);
			const firstRejection = expect(firstSubmit).rejects.toBeInstanceOf(HydraTransactionRejectedError);

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'CommandFailed', clientInput: { tag: 'NewTx', transaction: tx1 } }),
			);
			await firstRejection;
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'TxValid', headId: HEAD_ID_A, transactionId: tx2.txId }),
			);

			await expect(secondSubmit).resolves.toBe(tx2.txId);
		});

		// An unnamed L1 failure is no answer to an L2 transaction. Failing it as
		// ambiguous would fail an escrow step closed for nothing.
		it('keeps waiting on a failed L1 post that names no transaction', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const transaction = makeHydraTransaction(19);
			const submit = node.newTx(transaction);
			await Promise.resolve();

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'PostTxOnChainFailed' }));
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'TxValid', headId: HEAD_ID_A, transactionId: transaction.txId }),
			);

			await expect(submit).resolves.toBe(transaction.txId);
		});

		it('rejects only the transaction a sync refusal echoes, instead of timing out ambiguously', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const tx1 = makeHydraTransaction(41);
			const tx2 = makeHydraTransaction(42);
			const firstSubmit = node.newTx(tx1);
			const secondSubmit = node.newTx(tx2);
			const firstRejection = expect(firstSubmit).rejects.toThrow(
				new HydraTransactionRejectedError(
					`Transaction ${tx1.txId} was refused: the node is not synced with the chain (drift 313s)`,
				),
			);

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({
					tag: 'RejectedInputBecauseUnsynced',
					clientInput: { tag: 'NewTx', transaction: tx1 },
					drift: 312.5,
				}),
			);
			await firstRejection;
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'TxValid', headId: HEAD_ID_A, transactionId: tx2.txId }),
			);

			await expect(secondSubmit).resolves.toBe(tx2.txId);
		});

		it('does not accept a matching TxValid that omits the pinned head id', async () => {
			const { node, liveConnection } = await startSignedNode();
			const transaction = makeHydraTransaction(40);
			const submit = node.newTx(transaction);
			await Promise.resolve();

			liveConnection.emit('message', JSON.stringify({ tag: 'TxValid', transactionId: transaction.txId }));

			await expect(submit).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
			expect(liveConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
		});

		it('rejects malformed frames without throwing from the message listener', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const transaction = makeHydraTransaction(18);
			const submit = node.newTx(transaction);
			await Promise.resolve();

			expect(() => mockConnectionInstance.emit('message', '{')).not.toThrow();
			await expect(submit).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
			expect(mockConnectionInstance.listenerCount('message')).toBe(2);
		});

		it('rejects malformed TxInvalid safely instead of dereferencing a missing transaction', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const submit = node.newTx(makeHydraTransaction(19));
			await Promise.resolve();

			expect(() => mockConnectionInstance.emit('message', JSON.stringify({ tag: 'TxInvalid' }))).not.toThrow();
			await expect(submit).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
		});

		it('rejects a queued transaction as ambiguous and cleans listeners when transport closes', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const submit = node.newTx(makeHydraTransaction(20));
			await Promise.resolve();

			mockConnectionInstance.emit('close', new Error('connection lost'));
			await expect(submit).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
			expect(mockConnectionInstance.listenerCount('message')).toBe(2);
			// One permanent close listener resets pinned-session authentication.
			expect(mockConnectionInstance.listenerCount('close')).toBe(1);
		});
	});

	describe('head identity pinning', () => {
		it('normalizes case, is idempotent for one head, and rejects a different head', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', expectedHeadId: HEAD_ID_A.toUpperCase() });
			expect(node.expectedHeadId).toBe(HEAD_ID_A);
			expect(() => node.pinExpectedHeadId(HEAD_ID_A)).not.toThrow();
			expect(() => node.pinExpectedHeadId(HEAD_ID_B)).toThrow(HydraProtocolError);
		});

		it('rejects non-canonical configured and frame head identifiers', () => {
			expect(() => new HydraNode({ httpUrl: 'http://localhost:4001', expectedHeadId: 'head-a' })).toThrow(
				HydraProtocolError,
			);
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const statusListener = jest.fn();
			node.on(HydraNodeEvent.StatusChange, statusListener);

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: 'head-a' }));

			expect(statusListener).not.toHaveBeenCalled();
		});

		it('ignores status and snapshot frames for a different pinned head', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', expectedHeadId: HEAD_ID_A });
			const connectPromise = node.connect();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Open', headId: HEAD_ID_A }),
			);
			await connectPromise;
			const statusListener = jest.fn();
			const confirmedListener = jest.fn();
			const transaction = makeHydraTransaction(21);
			node.on(HydraNodeEvent.StatusChange, statusListener);
			node.on(HydraNodeEvent.TxConfirmed, confirmedListener);

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_B }));
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'SnapshotConfirmed', headId: HEAD_ID_B, snapshot: { confirmed: [transaction] } }),
			);
			await flushMicrotasks();

			expect(statusListener).not.toHaveBeenCalled();
			expect(confirmedListener).not.toHaveBeenCalled();
			expect(node.getConfirmedTransaction(transaction.txId)).toBeNull();
		});

		it('waits for a matching identity-bearing Greetings and gates earlier status', async () => {
			const node = new HydraNode({
				httpUrl: 'http://localhost:4001',
				expectedHeadId: HEAD_ID_A,
				connectTimeoutMs: 100,
			});
			const statusListener = jest.fn();
			node.on(HydraNodeEvent.StatusChange, statusListener);
			let isConnected = false;
			const connectPromise = node.connect().then(() => {
				isConnected = true;
			});

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_A }));
			await Promise.resolve();
			expect(isConnected).toBe(false);
			expect(statusListener).not.toHaveBeenCalled();

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Open', headId: HEAD_ID_A.toUpperCase() }),
			);
			await connectPromise;
			expect(isConnected).toBe(true);
			expect(statusListener).toHaveBeenCalledWith(expect.objectContaining({ headId: HEAD_ID_A }));
		});

		it('rejects startup when pinned Greetings belongs to another head', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', expectedHeadId: HEAD_ID_A });
			const connectPromise = node.connect();
			const rejection = expect(connectPromise).rejects.toBeInstanceOf(HydraProtocolError);

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Open', headId: HEAD_ID_B }),
			);

			await rejection;
		});

		it('rejects a history Greetings that omits the pinned id after signed snapshots', async () => {
			const { node, historyConnection } = await startSignedNode();
			const { frames } = signedHistoryChain();
			historyConnection.emit('message', JSON.stringify(frames[0]));
			historyConnection.emit('message', JSON.stringify({ ...liveGreetings(), hydraHeadId: undefined }));

			expect(node.confirmedTransactionHistoryReady).toBe(false);
			expect(node.confirmedTransactionHistoryError).toBeInstanceOf(HydraProtocolError);
		});

		it('accepts only a party-authenticated headless Idle Greetings as a live rollback', async () => {
			const { node, historyConnection, liveConnection } = await startSignedNode();
			const chain = signedHistoryChain();
			for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
			finishHistoryReplay(historyConnection);
			const statuses: HydraHeadStatus[] = [];
			node.on(HydraNodeEvent.StatusChange, (data) => statuses.push((data as { status: HydraHeadStatus }).status));

			liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));

			// A closed pass cannot tell a fanout still in its queue from a rollback,
			// so the history is read again first.
			expect(statuses).toEqual([]);
			expect(historyConnection.restart).toHaveBeenCalledWith(expect.any(HydraTransportError));
			historyConnection.emit('close');
			historyConnection.emit('open');
			for (const frame of [headIsOpen(), ...chain.frames, headlessIdleGreetings()]) {
				historyConnection.emit('message', JSON.stringify(frame));
			}

			expect(node.status).toBe(HydraHeadStatus.Idle);
			expect(statuses).toContain(HydraHeadStatus.Idle);
			expect(node.hasVerifiedPinnedSessions).toBe(false);
			expect(liveConnection.invalidate).not.toHaveBeenCalled();
		});

		describe('a node that is Idle after the pinned head', () => {
			const signedConfig = {
				httpUrl: 'http://localhost:4001',
				expectedHeadId: HEAD_ID_A,
				snapshotVerificationKeys: TEST_PARTIES.map(({ cborVerificationKey }) => cborVerificationKey),
				expectedNodeVerificationKey: TEST_PARTIES[0].cborVerificationKey,
				trustLocalNodeSnapshotMetadata: true,
				connectTimeoutMs: 100,
			};

			function restartedNode(overrides: Partial<ConstructorParameters<typeof HydraNode>[0]> = {}) {
				const node = new HydraNode({ ...signedConfig, ...overrides });
				const statuses: unknown[] = [];
				node.on(HydraNodeEvent.StatusChange, (data) => statuses.push(data));
				const connectPromise = node.connect();
				const [historyConnection, liveConnection] = mockConnectionInstances;
				return { node, statuses, connectPromise, historyConnection, liveConnection };
			}

			/**
			 * The live Greetings is headless Idle and no closed pass proves why. The
			 * pass streaming now may have read the log before the fanout, so it is
			 * dropped and the history is read again from the start, on a new socket.
			 */
			async function holdHeadlessIdle({
				connectPromise,
				historyConnection,
				liveConnection,
			}: ReturnType<typeof restartedNode>) {
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				await connectPromise;
				expect(historyConnection.restart).toHaveBeenCalledTimes(1);
				expect(historyConnection.invalidate).not.toHaveBeenCalled();
				historyConnection.emit('close', new Error('replaying the history again'));
				historyConnection.emit('open');
			}

			const finalized = { status: HydraHeadStatus.Final, headId: HEAD_ID_A };

			it('binds a restarted session to the finalized head its replay proves', async () => {
				const started = restartedNode();
				const { node, statuses, historyConnection } = started;
				const history = finalizedHistory();
				const signedFrames = history.frames.slice(0, -2);

				// The live Greetings comes first; the history takes longer than the connect timeout.
				await holdHeadlessIdle(started);
				expect(statuses).toEqual([]);
				expect(node.hasVerifiedPinnedSessions).toBe(false);

				// Signed confirmations are not handed out until the verdict: a rollback
				// verdict must close the admission gate before any of them applies.
				for (const frame of signedFrames) historyConnection.emit('message', JSON.stringify(frame));
				expect(node.getConfirmedTransactionsForReconciliation()).toEqual([]);
				expect(node.isTxConfirmed(history.finalReference.split('#')[0])).toBe(false);
				expect(statuses).toEqual([]);

				for (const frame of history.frames.slice(-2)) historyConnection.emit('message', JSON.stringify(frame));
				expect(node.getConfirmedTransactionsForReconciliation()).toHaveLength(3);

				expect(historyConnection.restart).toHaveBeenCalledTimes(1);
				expect(node.confirmedTransactionHistoryError).toBeUndefined();
				expect(node.confirmedTransactionHistoryReady).toBe(true);
				expect(node.status).toBe(HydraHeadStatus.Final);
				// The contest's snapshot, which the handoff checks the fanout against.
				expect(statuses).toEqual([expect.objectContaining({ ...finalized, snapshotNumber: 3 })]);
				expect(node.hasVerifiedPinnedSessions).toBe(true);
				expect(node.getVerifiedFanoutReference(history.finalReference, 3)).toEqual(
					expect.objectContaining({ txHash: history.fanoutTxHash, outputIndex: 0, snapshotNumber: 3 }),
				);
			});

			// The manager records a failure with the status it reads when the event
			// fires, so a failure held through the hold must come after Final.
			it('emits a failure held through the hold after the Final status', async () => {
				const started = restartedNode();
				const { node, historyConnection, liveConnection } = started;
				const statusAtFailure: HydraHeadStatus[] = [];
				node.on(HydraNodeEvent.PostTxFailed, () => statusAtFailure.push(node.status));
				await holdHeadlessIdle(started);
				liveConnection.emit(
					'message',
					JSON.stringify({
						tag: 'PostTxOnChainFailed',
						postChainTx: { tag: 'FanoutTx', headId: HEAD_ID_A },
						postTxError: { tag: 'NotEnoughFuel' },
					}),
				);
				expect(statusAtFailure).toEqual([]);

				for (const frame of finalizedHistory().frames) historyConnection.emit('message', JSON.stringify(frame));

				expect(statusAtFailure).toEqual([HydraHeadStatus.Final]);
			});

			// A pass that started after the hold read the log while the node was Idle.
			// Restarting it on every live re-greet could keep any pass from closing.
			it('keeps the reread pass across a live re-greet', async () => {
				const started = restartedNode();
				const { statuses, historyConnection, liveConnection } = started;
				const history = finalizedHistory();
				await holdHeadlessIdle(started);
				for (const frame of history.frames.slice(0, -2)) historyConnection.emit('message', JSON.stringify(frame));

				liveConnection.emit('close', new Error('live socket dropped'));
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				for (const frame of history.frames.slice(-2)) historyConnection.emit('message', JSON.stringify(frame));

				expect(historyConnection.restart).toHaveBeenCalledTimes(1);
				expect(statuses).toEqual([expect.objectContaining(finalized)]);
			});

			// A pass that closes while the live socket is down gives no verdict, and
			// it may be a rollback. Evidence applied meanwhile would land before it.
			it('keeps replayed evidence held across a live socket close', async () => {
				const started = restartedNode();
				const { node, statuses, historyConnection, liveConnection } = started;
				const history = finalizedHistory();
				const confirmedTxHash = history.finalReference.split('#')[0];
				await holdHeadlessIdle(started);
				for (const frame of history.frames.slice(0, -2)) historyConnection.emit('message', JSON.stringify(frame));

				liveConnection.emit('close', new Error('live socket dropped'));
				expect(node.getConfirmedTransactionsForReconciliation()).toEqual([]);
				expect(node.isTxConfirmed(confirmedTxHash)).toBe(false);

				for (const frame of history.frames.slice(-2)) historyConnection.emit('message', JSON.stringify(frame));
				expect(node.getConfirmedTransactionsForReconciliation()).toEqual([]);
				expect(statuses).toEqual([]);

				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				expect(statuses).toEqual([expect.objectContaining(finalized)]);
				expect(node.getConfirmedTransactionsForReconciliation()).toHaveLength(3);
				expect(node.isTxConfirmed(confirmedTxHash)).toBe(true);
			});

			// A misrouted endpoint can name the head with another party's key.
			it('keeps replayed evidence held across a live Greetings that fails party identity', async () => {
				const started = restartedNode();
				const { node, historyConnection, liveConnection } = started;
				await holdHeadlessIdle(started);
				for (const frame of [headIsOpen(), ...signedHistoryChain().frames]) {
					historyConnection.emit('message', JSON.stringify(frame));
				}

				liveConnection.emit('close', new Error('live socket dropped'));
				const foreignGreetings = { ...liveGreetings(), me: { vkey: TEST_PARTIES[1].rawVerificationKey } };
				liveConnection.emit('message', JSON.stringify(foreignGreetings));

				expect(liveConnection.invalidate).toHaveBeenCalled();
				expect(node.getConfirmedTransactionsForReconciliation()).toEqual([]);
			});

			it('binds at once when the replay proved the finalization before the live Greetings', async () => {
				const { node, statuses, connectPromise, historyConnection, liveConnection } = restartedNode();
				const history = finalizedHistory();

				for (const frame of history.frames) historyConnection.emit('message', JSON.stringify(frame));
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				await connectPromise;

				expect(statuses).toEqual([expect.objectContaining(finalized)]);
				expect(node.hasVerifiedPinnedSessions).toBe(true);
				expect(node.getVerifiedFanoutReference(history.finalReference, 3)).not.toBeNull();
			});

			// A truncated page restarts only once it is drained, and the hold blocks
			// the drain. So the verdict must come from the page itself.
			it('settles a held Idle from a truncated replay page', async () => {
				const started = restartedNode({ maxUnreconciledTransactions: 1 });
				const { node, statuses, historyConnection } = started;
				const history = finalizedHistory();
				await holdHeadlessIdle(started);

				for (const frame of history.frames) historyConnection.emit('message', JSON.stringify(frame));

				expect(node.confirmedTransactionHistoryReady).toBe(false);
				expect(statuses).toEqual([expect.objectContaining(finalized)]);
				const [firstPage] = node.getConfirmedTransactionsForReconciliation();
				expect(firstPage).toBeDefined();
				node.markConfirmedTransactionReconciled(firstPage.txId);
				expect(historyConnection.restart).toHaveBeenCalledTimes(2);
			});

			it('binds at once when a truncated replay page proved the finalization first', async () => {
				const { statuses, connectPromise, historyConnection, liveConnection } = restartedNode({
					maxUnreconciledTransactions: 1,
				});

				for (const frame of finalizedHistory().frames) historyConnection.emit('message', JSON.stringify(frame));
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				await connectPromise;

				expect(statuses).toEqual([expect.objectContaining(finalized)]);
			});

			it('keeps a finalized head and its fanout map across a live Greetings that is Idle', async () => {
				const { node, historyConnection, liveConnection } = await startSignedNode();
				const history = finalizedHistory();
				for (const frame of signedHistoryChain().frames) historyConnection.emit('message', JSON.stringify(frame));
				finishHistoryReplay(historyConnection);
				liveConnection.emit('message', JSON.stringify(history.frames[history.frames.length - 2]));
				const statuses: unknown[] = [];
				node.on(HydraNodeEvent.StatusChange, (data) => statuses.push(data));

				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));

				expect(statuses).toEqual([]);
				expect(node.status).toBe(HydraHeadStatus.Final);
				expect(node.hasVerifiedPinnedSessions).toBe(true);
				expect(node.getVerifiedFanoutReference(history.finalReference, 3)).not.toBeNull();
			});

			it('ignores a held Idle once a live frame names the head again', async () => {
				const started = restartedNode();
				const { statuses, historyConnection, liveConnection } = started;
				await holdHeadlessIdle(started);

				liveConnection.emit('message', JSON.stringify({ ...headIsOpen(), tag: 'HeadIsInitializing' }));
				// The history pass was opened while the node was still Idle.
				historyConnection.emit('message', JSON.stringify({ ...headIsOpen(), tag: 'HeadIsInitializing' }));
				historyConnection.emit('message', JSON.stringify(headlessIdleGreetings()));

				expect(statuses).toEqual([expect.objectContaining({ status: HydraHeadStatus.Initializing })]);
			});

			// The pass reread for the first hold started before any later Idle.
			it('reads the history again for a hold after the live socket named the head', async () => {
				const started = restartedNode();
				const { historyConnection, liveConnection } = started;
				await holdHeadlessIdle(started);

				liveConnection.emit('message', JSON.stringify({ ...headIsOpen(), tag: 'HeadIsInitializing' }));
				liveConnection.emit('close', new Error('live socket dropped'));
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));

				expect(historyConnection.restart).toHaveBeenCalledTimes(2);
			});

			it('greets again when the history names the head the held Idle did not', async () => {
				const started = restartedNode();
				const { node, statuses, historyConnection, liveConnection } = started;
				await holdHeadlessIdle(started);

				for (const frame of [headIsOpen(), ...signedHistoryChain().frames]) {
					historyConnection.emit('message', JSON.stringify(frame));
				}
				finishHistoryReplay(historyConnection);

				expect(liveConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraTransportError));
				expect(statuses).toEqual([]);
				expect(node.hasVerifiedPinnedSessions).toBe(false);

				// That pass closed, so the next held Idle reads the history again.
				liveConnection.emit('close', new Error('greeting again'));
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				expect(historyConnection.restart).toHaveBeenCalledTimes(2);
			});

			// hydra-node reports no undo of a finalization. A head status after it
			// means an L1 rollback of the fanout, so the history disagrees.
			it('greets again when the history names a head status after its finalization', async () => {
				const started = restartedNode();
				const { statuses, historyConnection, liveConnection } = started;
				await holdHeadlessIdle(started);

				for (const frame of finalizedHistory().frames.slice(0, -1)) {
					historyConnection.emit('message', JSON.stringify(frame));
				}
				historyConnection.emit('message', JSON.stringify({ ...liveGreetings(), headStatus: 'Closed' }));

				expect(liveConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraTransportError));
				expect(statuses).toEqual([]);
			});

			// The note that a reread is on its way ends with the transports.
			it('reads the history again for a hold after a disconnect', async () => {
				const started = restartedNode();
				const { node, historyConnection, liveConnection } = started;
				await holdHeadlessIdle(started);

				await node.disconnect();
				const reconnected = node.connect();
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				await reconnected;

				expect(historyConnection.restart).toHaveBeenCalledTimes(2);
			});

			it('does not settle connect on a held Idle after the event log rotated', async () => {
				const { connectPromise, historyConnection, liveConnection } = restartedNode();

				historyConnection.emit('message', JSON.stringify({ tag: 'EventLogRotated' }));
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));

				await expect(connectPromise).rejects.toThrow(/did not provide a matching identity-bearing Greetings/);
			});

			it('does not bind on a finalization from a pass whose Greetings failed party identity', async () => {
				const started = restartedNode();
				const { node, statuses, historyConnection, liveConnection } = started;
				await holdHeadlessIdle(started);

				const frames = finalizedHistory().frames;
				const foreignGreetings = { ...headlessIdleGreetings(), me: { vkey: TEST_PARTIES[1].rawVerificationKey } };
				for (const frame of [...frames.slice(0, -1), foreignGreetings]) {
					historyConnection.emit('message', JSON.stringify(frame));
				}

				expect(node.confirmedTransactionHistoryError).toBeInstanceOf(HydraProtocolError);
				expect(statuses).toEqual([]);
				expect(node.hasVerifiedPinnedSessions).toBe(false);
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				expect(statuses).toEqual([]);
			});

			it('reports a rollback only once a replay that never finalized the head closes Idle', async () => {
				const started = restartedNode();
				const { statuses, historyConnection } = started;

				await holdHeadlessIdle(started);
				expect(statuses).toEqual([]);

				historyConnection.emit('message', JSON.stringify({ ...headIsOpen(), tag: 'HeadIsInitializing' }));
				historyConnection.emit('message', JSON.stringify(headlessIdleGreetings()));

				expect(statuses).toEqual([{ status: HydraHeadStatus.Idle, headId: undefined }]);
				expect(historyConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
			});

			// A disconnecting socket ignores the reread and keeps streaming the pass it
			// began before the hold. That pass can close Idle before it reaches a
			// HeadIsFinalized written after it read the log.
			it('takes no verdict from a pass whose socket ignored the reread', async () => {
				const { statuses, connectPromise, historyConnection, liveConnection } = restartedNode();
				historyConnection.emit('open');
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				await connectPromise;
				expect(historyConnection.restart).toHaveBeenCalledTimes(1);

				historyConnection.emit('message', JSON.stringify({ ...headIsOpen(), tag: 'HeadIsInitializing' }));
				historyConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				expect(statuses).toEqual([]);

				// Every path that drops the history socket drops the live one too.
				liveConnection.emit('close', new Error('disconnected'));
				historyConnection.emit('close', new Error('disconnected'));
				historyConnection.emit('open');
				liveConnection.emit('message', JSON.stringify(headlessIdleGreetings()));
				for (const frame of finalizedHistory().frames) historyConnection.emit('message', JSON.stringify(frame));
				expect(statuses).toEqual([expect.objectContaining(finalized)]);
			});
		});

		it('invalidates an authenticated session after a conflicting identity frame', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', expectedHeadId: HEAD_ID_A });
			const connectPromise = node.connect();
			const transaction = makeHydraTransaction(39);
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Open', headId: HEAD_ID_A }),
			);
			await connectPromise;
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Tick', chainTime: '2026-07-08T07:19:17Z', headId: HEAD_ID_A }),
			);
			expect(node.headClock).toBeDefined();

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_B }));
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'SnapshotConfirmed', snapshot: { confirmed: [transaction] } }),
			);
			await flushMicrotasks();

			expect(node.headClock).toBeUndefined();
			expect(mockConnectionInstance.invalidate).toHaveBeenCalledWith(expect.any(Error));
			expect(node.getConfirmedTransaction(transaction.txId)).toBeNull();
		});
	});

	describe('init()', () => {
		it('uses admitted Init dispatch while the verified live socket observes the answer', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const dispatch = jest.fn(async () => undefined);
			const initPromise = node.init(1000, dispatch);
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(mockConnectionInstance.send).not.toHaveBeenCalled();
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsInitializing', headId: HEAD_ID_A }));
			await expect(initPromise).resolves.toBeUndefined();
		});

		it('sends Init and resolves when HeadIsInitializing is received', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const initPromise = node.init();
			expect(mockConnectionInstance.send).toHaveBeenCalledWith(
				{ tag: 'Init' },
				{ signal: expect.any(AbortSignal), onQueued: expect.any(Function) },
			);

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsInitializing', headId: HEAD_ID_A }));
			await expect(initPromise).resolves.toBeUndefined();
		});

		it('does not resolve Init from a head-scoped frame without a head id', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			const initPromise = node.init(1000);
			await Promise.resolve();

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsInitializing' }));

			await expect(initPromise).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
			expect(mockConnectionInstance.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
		});

		it('resolves when the head fast-forwards straight to HeadIsOpen (hydra-node 2.x)', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const initPromise = node.init();
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_A }));
			await expect(initPromise).resolves.toBeUndefined();
		});

		it('resolves when a Greetings reports the head is already Initializing', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();

			const initPromise = node.init();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Initializing', hydraHeadId: HEAD_ID_A }),
			);
			await expect(initPromise).resolves.toBeUndefined();
		});

		it('returns immediately without sending Init when the head is already open', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			// Drive status to Open first.
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsOpen', headId: HEAD_ID_A }));
			expect(node.status).toBe(HydraHeadStatus.Open);

			mockConnectionInstance.send.mockClear();
			await expect(node.init()).resolves.toBeUndefined();
			expect(mockConnectionInstance.send).not.toHaveBeenCalled();
		});

		/**
		 * hydra-node parks commands while it is catching up with the chain
		 * (`WaitOnNodeInSync`) and is meant to release them on `NodeSynced`.
		 * Observed live 2026-09-07 on preprod: Init sent to a node whose Greetings
		 * said `CatchingUp`, `NodeSynced` 49s later, and then nothing — no InitTx
		 * posted, no `PostTxOnChainFailed`, no frame at all, until the 300s
		 * observe timeout raised an ambiguous error for a transaction that had
		 * never been sent. So Init is not handed to a node that has said it is
		 * behind; it waits for the node to report synced first. Unknown sync
		 * state (no Greetings yet) sends as before — only a positive "behind" holds.
		 */
		it('holds Init while the node reports CatchingUp and sends it on NodeSynced', async () => {
			jest.useFakeTimers();
			try {
				const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
				node.connect();
				mockConnectionInstance.emit(
					'message',
					JSON.stringify({ tag: 'Greetings', headStatus: 'Idle', chainSyncedStatus: 'CatchingUp' }),
				);
				mockConnectionInstance.send.mockClear();

				const initPromise = node.init();
				// Well inside the sync budget: still behind, still held.
				await jest.advanceTimersByTimeAsync(5_000);
				expect(mockConnectionInstance.send).not.toHaveBeenCalledWith(
					{ tag: 'Init' },
					{ signal: expect.any(AbortSignal), onQueued: expect.any(Function) },
				);

				mockConnectionInstance.emit(
					'message',
					JSON.stringify({ tag: 'NodeSynced', chainSlot: 1807, chainTime: '2026-09-07T08:16:46Z', drift: 1.48 }),
				);
				// One poll interval is enough for the watcher to see the transition.
				await jest.advanceTimersByTimeAsync(1_000);
				expect(mockConnectionInstance.send).toHaveBeenCalledWith(
					{ tag: 'Init' },
					{ signal: expect.any(AbortSignal), onQueued: expect.any(Function) },
				);

				mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsInitializing', headId: HEAD_ID_A }));
				await expect(initPromise).resolves.toBeUndefined();
			} finally {
				jest.useRealTimers();
			}
		});

		it('tracks the sync state Init gates on: unknown until Greetings, then the transitions', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			expect(node.isChainSynced()).toBeUndefined();

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Greetings', headStatus: 'Idle', chainSyncedStatus: 'InSync' }),
			);
			expect(node.isChainSynced()).toBe(true);

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'NodeUnsynced', chainSlot: 1790, chainTime: '2026-09-07T08:16:29Z', drift: 18.45 }),
			);
			expect(node.isChainSynced()).toBe(false);

			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'NodeSynced', chainSlot: 1807, chainTime: '2026-09-07T08:16:46Z', drift: 1.48 }),
			);
			expect(node.isChainSynced()).toBe(true);
		});

		it('refuses to send Init to a node that stays behind the chain, as not-dispatched', async () => {
			jest.useFakeTimers();
			try {
				const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
				node.connect();
				mockConnectionInstance.emit(
					'message',
					JSON.stringify({ tag: 'Greetings', headStatus: 'Idle', chainSyncedStatus: 'CatchingUp' }),
				);
				mockConnectionInstance.send.mockClear();

				const initPromise = node.init();
				const outcome = expect(initPromise).rejects.toBeInstanceOf(HydraTransportError);
				await jest.advanceTimersByTimeAsync(HydraNode.INIT_SYNC_WAIT_MS + 1000);
				await outcome;
				// Nothing was ever handed to the socket, so there is nothing to reconcile.
				expect(mockConnectionInstance.send).not.toHaveBeenCalledWith(
					{ tag: 'Init' },
					{ signal: expect.any(AbortSignal), onQueued: expect.any(Function) },
				);
			} finally {
				jest.useRealTimers();
			}
		});
	});

	describe('close()', () => {
		it('sends Close once and still accepts a late HeadIsClosed response', async () => {
			jest.useFakeTimers();
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			void node.connect();

			const closePromise = node.close();
			await Promise.resolve();
			expect(mockConnectionInstance.send).toHaveBeenCalledTimes(1);

			jest.advanceTimersByTime(120_000);
			await Promise.resolve();
			expect(mockConnectionInstance.send).toHaveBeenCalledTimes(1);

			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'HeadIsClosed', headId: HEAD_ID_A }));
			await expect(closePromise).resolves.toBeUndefined();
		});

		it('rejects a lifecycle command the node refused while unsynced', async () => {
			// Pinned head: the refusal carries no headId and must still be accepted.
			const { node, liveConnection } = await startSignedNode();

			const fanoutPromise = node.fanout();
			await Promise.resolve();
			liveConnection.emit(
				'message',
				JSON.stringify({ tag: 'RejectedInputBecauseUnsynced', clientInput: { tag: 'Fanout' }, drift: 90 }),
			);

			await expect(fanoutPromise).rejects.toThrow(
				new HydraCommandRefusedUnsyncedError(
					'Command Fanout was refused: the node is not synced with the chain (drift 90s)',
				),
			);
		});

		it('still rejects clearly when the sync refusal carries an unexpected drift encoding', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			void node.connect();

			const fanoutPromise = node.fanout();
			await Promise.resolve();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'RejectedInputBecauseUnsynced', clientInput: { tag: 'Fanout' }, drift: '90s' }),
			);

			await expect(fanoutPromise).rejects.toThrow(
				new HydraCommandRefusedUnsyncedError(
					'Command Fanout was refused: the node is not synced with the chain (drift unknown)',
				),
			);
		});

		it('keeps an unsynced Close refusal ambiguous but names the refusal as its cause', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			void node.connect();

			const closePromise = node.close();
			await Promise.resolve();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'RejectedInputBecauseUnsynced', clientInput: { tag: 'Close' }, drift: 90 }),
			);

			const error = await closePromise.then(
				() => undefined,
				(rejection: unknown) => rejection,
			);
			expect(error).toBeInstanceOf(HydraTransportAmbiguousError);
			expect((error as HydraTransportAmbiguousError).cause).toBeInstanceOf(HydraCommandRefusedUnsyncedError);
		});

		it('treats a post-dispatch Close rejection as ambiguous', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			void node.connect();

			const closePromise = node.close();
			await Promise.resolve();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'CommandFailed', clientInput: { tag: 'Close' }, headId: HEAD_ID_A }),
			);

			await expect(closePromise).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
			expect(mockConnectionInstance.send).toHaveBeenCalledTimes(1);
		});
	});

	describe('HTTP methods', () => {
		it('get() calls fetch with GET and correct URL', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });

			mockFetch.mockResolvedValue({
				json: async () => ({ key: 'value' }),
			} as Response);

			const result = await node.get('/snapshot/utxo');

			expect(mockFetch).toHaveBeenCalledWith(
				'http://localhost:4001/snapshot/utxo',
				expect.objectContaining({
					method: 'GET',
					headers: { 'Content-Type': 'application/json' },
					redirect: 'error',
					signal: expect.anything(),
				}),
			);
			expect(result).toEqual({ key: 'value' });
		});

		it('post() calls fetch with POST, correct URL, and serialized body', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			const payload = { tag: 'test', data: 42 };

			mockFetch.mockResolvedValue({
				json: async () => ({ submitted: true }),
			} as Response);

			const result = await node.post('/commit', payload);

			expect(mockFetch).toHaveBeenCalledWith(
				'http://localhost:4001/commit',
				expect.objectContaining({
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					redirect: 'error',
					signal: expect.anything(),
				}),
			);
			expect(result).toEqual({ submitted: true });
		});

		it('get() throws when fetch response is not valid JSON', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });

			const syntaxError = new SyntaxError('Unexpected token');
			mockFetch.mockResolvedValue({
				json: async () => {
					throw syntaxError;
				},
				text: async () => 'Internal Server Error',
			} as unknown as Response);

			await expect(node.get('/bad-endpoint')).rejects.toThrow('Hydra HTTP response was not valid JSON');
		});

		it('get() throws with a JSON error body on a non-2xx response', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });

			mockFetch.mockResolvedValue({
				ok: false,
				status: 400,
				statusText: 'Bad Request',
				json: async () => ({ tag: 'InvalidInput', reason: 'bad commit' }),
			} as Response);

			await expect(node.get('/commit')).rejects.toThrow('Hydra HTTP request failed with 400 Bad Request');
		});

		it('post() treats a 5xx response after dispatch as ambiguous', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			const syntaxError = new SyntaxError('Unexpected token');

			mockFetch.mockResolvedValue({
				ok: false,
				status: 502,
				statusText: 'Bad Gateway',
				json: async () => {
					throw syntaxError;
				},
				text: async () => 'upstream unavailable',
			} as unknown as Response);

			await expect(node.post('/cardano-transaction', {})).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
		});

		it('post() keeps an explicit 4xx rejection deterministic', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({
				ok: false,
				status: 400,
				statusText: 'Bad Request',
				json: async () => ({ tag: 'InvalidInput' }),
			} as Response);

			await expect(node.post('/commit', {})).rejects.toThrow('Hydra HTTP request failed with 400 Bad Request');
		});

		// 2.4.1's POST /commit dry-runs the increment and can reject with
		// DepositTooLarge. Without the node's own tag in the message, every 4xx
		// commit refusal read identically as "Hydra HTTP request failed with 400
		// Bad Request" — indistinguishable from an oversized deposit, a stale
		// draft, or a malformed request, and that generic text is exactly what
		// reaches the operator via `HydraTopup`'s recorded head error.
		// The body is the one a real 2.4.1 node returned, not a hand-written {tag}:
		// recorded 2026-09-07 from `POST /commit` on a live devnet head whose
		// merged head output would have exceeded maxValueSize (the deposit carried
		// 120 native assets on top of the 120 already in the head). Keeping the
		// four size fields here proves the reason survives a full body rather than
		// only the one-key shape the modelled test used to assert.
		it('post() names the node-reported reason for a 400 rejection, e.g. DepositTooLarge', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({
				ok: false,
				status: 400,
				statusText: 'Bad Request',
				json: async () => ({
					estimatedTxSize: 12021,
					estimatedValueSize: 8576,
					maximumTxSize: 16384,
					maximumValueSize: 5000,
					tag: 'DepositTooLarge',
				}),
			} as Response);

			await expect(node.post('/commit', {})).rejects.toThrow(
				'Hydra HTTP request failed with 400 Bad Request (DepositTooLarge)',
			);
		});

		it('post() treats response transport failures after dispatch as ambiguous', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			const networkError = new Error('Network failure');

			mockFetch.mockResolvedValue({
				json: async () => {
					throw networkError;
				},
			} as unknown as Response);

			await expect(node.post('/commit', {})).rejects.toBeInstanceOf(HydraTransportAmbiguousError);
		});

		it('bounds HTTP responses before parsing them', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({
				ok: true,
				text: async () => 'x'.repeat(16 * 1024 * 1024 + 1),
			} as unknown as Response);

			await expect(node.get('/oversized')).rejects.toThrow('exceeded its byte limit');
		});

		it('aborts a timed-out POST and reports an ambiguous outcome', async () => {
			jest.useFakeTimers();
			const node = new HydraNode({ httpUrl: 'http://localhost:4001', httpTimeoutMs: 100 });
			mockFetch.mockImplementation(
				(_url, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
					}),
			);
			const request = node.post('/commit', {});
			const rejection = expect(request).rejects.toBeInstanceOf(HydraTransportAmbiguousError);

			jest.advanceTimersByTime(100);

			await rejection;
		});

		it.each([
			['negative', -1],
			['non-integer', 1.5],
			['non-finite', Number.POSITIVE_INFINITY],
			['unsafe', Number.MAX_SAFE_INTEGER + 1],
		])('snapshotUTxO() rejects a %s quantity', async (_description, quantity) => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({
				json: async () => ({
					[`${'a'.repeat(64)}#0`]: {
						address: 'addr_test1_valid',
						value: { lovelace: quantity },
						referenceScript: null,
						datumhash: null,
						inlineDatum: null,
						inlineDatumRaw: null,
						datum: null,
					},
				}),
			} as unknown as Response);

			await expect(node.snapshotUTxO()).rejects.toBeInstanceOf(HydraProtocolError);
		});

		it('snapshotUTxO() preserves a valid uint64 quantity above the JavaScript safe range', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({
				ok: true,
				text: async () =>
					`{"${'a'.repeat(64)}#0":{"address":"addr_test1_valid","value":{"lovelace":9007199254740993},"referenceScript":null,"datumhash":null,"inlineDatum":null,"inlineDatumRaw":null,"datum":null}}`,
			} as unknown as Response);

			await expect(node.snapshotUTxO()).resolves.toEqual([
				expect.objectContaining({
					output: expect.objectContaining({
						amount: [{ unit: 'lovelace', quantity: '9007199254740993' }],
					}),
				}),
			]);
		});

		it.each([`${'a'.repeat(63)}#-1`, `${'a'.repeat(64)}#4294967296`])(
			'snapshotUTxO() rejects malformed output reference %s',
			async (outputReference) => {
				const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
				mockFetch.mockResolvedValue({
					json: async () => ({
						[outputReference]: {
							address: 'addr_test1_valid',
							value: { lovelace: 1 },
							referenceScript: null,
							datumhash: null,
							inlineDatum: null,
							inlineDatumRaw: null,
							datum: null,
						},
					}),
				} as unknown as Response);

				await expect(node.snapshotUTxO()).rejects.toBeInstanceOf(HydraProtocolError);
			},
		);

		it('snapshotUTxO() rejects non-hex datum bytes', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({
				json: async () => ({
					[`${'a'.repeat(64)}#0`]: {
						address: 'addr_test1_valid',
						value: { lovelace: 1 },
						referenceScript: null,
						datumhash: null,
						inlineDatum: null,
						inlineDatumRaw: 'not-hex',
						datum: null,
					},
				}),
			} as unknown as Response);

			await expect(node.snapshotUTxO()).rejects.toBeInstanceOf(HydraProtocolError);
		});
	});

	describe('fetchProtocolParameters()', () => {
		// Builders take maxTxSize from here. A head started before the L2 cap
		// reports 16,384, which would let them build a tx whose output no fanout
		// can move.
		it('caps maxTxSize at the shipped L2 limit for a head on the older ledger', async () => {
			const shipped = JSON.parse(
				readFileSync(new URL('../../../../packages/hydra-host/params/preprod.json', import.meta.url), 'utf8'),
			) as Record<string, unknown>;
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({ json: async () => ({ ...shipped, maxTxSize: 16_384 }) } as unknown as Response);

			await expect(node.fetchProtocolParameters()).resolves.toMatchObject({ maxTxSize: 15_000 });
		});

		it('rejects incomplete or non-finite protocol parameters at runtime', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({ json: async () => ({ maxTxSize: Number.NaN }) } as unknown as Response);

			await expect(node.fetchProtocolParameters()).rejects.toBeInstanceOf(HydraProtocolError);
		});
	});

	describe('fetchRawCostModels()', () => {
		it('extracts the head costModels from /protocol-parameters', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });

			mockFetch.mockResolvedValue({
				json: async () => ({
					costModels: {
						PlutusV1: [1, 2, 3],
						PlutusV2: [4, 5, 6, 7],
						PlutusV3: [8, 9],
					},
				}),
			} as Response);

			const result = await node.fetchRawCostModels();

			expect(mockFetch).toHaveBeenCalledWith(
				'http://localhost:4001/protocol-parameters',
				expect.objectContaining({ method: 'GET', redirect: 'error', signal: expect.anything() }),
			);
			expect(result).toEqual({
				PlutusV1: [1, 2, 3],
				PlutusV2: [4, 5, 6, 7],
				PlutusV3: [8, 9],
			});
		});

		it('coerces numeric-string cost-model entries to numbers', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });

			mockFetch.mockResolvedValue({
				json: async () => ({
					costModels: { PlutusV2: ['100', '200', 300] },
				}),
			} as Response);

			const result = await node.fetchRawCostModels();

			expect(result.PlutusV2).toEqual([100, 200, 300]);
		});

		it('returns undefined per-language when costModels is absent', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });

			mockFetch.mockResolvedValue({
				json: async () => ({ utxoCostPerByte: 4310 }),
			} as Response);

			const result = await node.fetchRawCostModels();

			expect(result).toEqual({ PlutusV1: undefined, PlutusV2: undefined, PlutusV3: undefined });
		});

		it('rejects a present language array containing an invalid entry', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });

			mockFetch.mockResolvedValue({
				json: async () => ({
					costModels: { PlutusV2: [1, 'not-a-number', 3] },
				}),
			} as Response);

			await expect(node.fetchRawCostModels()).rejects.toBeInstanceOf(HydraProtocolError);
		});

		it('rejects an oversized or unsafe present cost model array', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({
				json: async () => ({
					costModels: {
						PlutusV1: new Array(513).fill(1),
						PlutusV2: [Number.MAX_SAFE_INTEGER + 1],
					},
				}),
			} as Response);

			await expect(node.fetchRawCostModels()).rejects.toBeInstanceOf(HydraProtocolError);
		});

		it('rejects an unsafe integer in a present cost model', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			mockFetch.mockResolvedValue({
				json: async () => ({ costModels: { PlutusV2: [Number.MAX_SAFE_INTEGER + 1] } }),
			} as Response);

			await expect(node.fetchRawCostModels()).rejects.toBeInstanceOf(HydraProtocolError);
		});

		it('accepts the 297-entry Plutus V3 cost model', async () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			const plutusV3 = Array.from({ length: 297 }, (_value, index) => index - 100);
			mockFetch.mockResolvedValue({
				json: async () => ({ costModels: { PlutusV3: plutusV3 } }),
			} as Response);

			await expect(node.fetchRawCostModels()).resolves.toEqual({
				PlutusV1: undefined,
				PlutusV2: undefined,
				PlutusV3: plutusV3,
			});
		});
	});

	describe('head clock tracking', () => {
		it('captures chainTime/chainSlot from a Tick message', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Tick', chainTime: '2026-07-08T07:19:17Z', chainSlot: 127811957 }),
			);
			expect(node.headClock).toBeDefined();
			expect(node.headClock!.chainTimeMs).toBe(Date.parse('2026-07-08T07:19:17Z'));
			expect(node.headClock!.chainSlot).toBe(127811957);
			expect(node.headClock!.receivedAtMs).toBeGreaterThan(0);
		});

		it('captures the clock from a SyncedStatusReport message', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({
					tag: 'SyncedStatusReport',
					chainSlot: 127811957,
					chainTime: '2026-07-08T07:19:17Z',
					drift: 7735.89,
					synced: 'CatchingUp',
				}),
			);
			expect(node.headClock!.chainTimeMs).toBe(Date.parse('2026-07-08T07:19:17Z'));
		});

		it('keeps the newest clock and ignores unrelated/invalid messages', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Tick', chainTime: '2026-07-08T07:00:00Z', chainSlot: 1 }),
			);
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'Greetings', headStatus: 'Open' }));
			mockConnectionInstance.emit('message', 'not-json');
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Tick', chainTime: '2026-07-08T07:19:17Z', chainSlot: 2 }),
			);
			expect(node.headClock!.chainSlot).toBe(2);
		});

		it('ignores a clock message with an unparseable chainTime', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'Tick', chainTime: 'not-a-time' }));
			expect(node.headClock).toBeUndefined();
		});

		it('ignores implausibly future-dated clocks', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			mockConnectionInstance.emit('message', JSON.stringify({ tag: 'Tick', chainTime: '2999-01-01T00:00:00Z' }));
			expect(node.headClock).toBeUndefined();
		});

		it('clears the cached clock immediately when the live session closes', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			mockConnectionInstance.emit(
				'message',
				JSON.stringify({ tag: 'Tick', chainTime: '2026-07-08T07:19:17Z', chainSlot: 1 }),
			);
			expect(node.headClock).toBeDefined();

			mockConnectionInstance.emit('close', new Error('session closed'));

			expect(node.headClock).toBeUndefined();
		});

		it('returns undefined before any clock message', () => {
			const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
			node.connect();
			expect(node.headClock).toBeUndefined();
		});

		describe('applyObservedHeadClock()', () => {
			it('sets a fresh clock from an authenticated probed slot', () => {
				const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
				const chainTimeMs = Date.parse('2026-07-08T07:19:17Z');
				node.applyObservedHeadClock(chainTimeMs, 127811957);
				expect(node.headClock).toBeDefined();
				expect(node.headClock!.chainTimeMs).toBe(chainTimeMs);
				expect(node.headClock!.chainSlot).toBe(127811957);
				expect(node.headClock!.receivedAtMs).toBeGreaterThan(0);
			});

			it('rejects an implausibly future-skewed chain time', () => {
				const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
				node.applyObservedHeadClock(Date.now() + 60 * 60 * 1000, 1);
				expect(node.headClock).toBeUndefined();
			});

			it('rejects a chain time before the earliest plausible bound', () => {
				const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
				node.applyObservedHeadClock(Date.parse('2000-01-01T00:00:00Z'), 1);
				expect(node.headClock).toBeUndefined();
			});

			it('rejects a negative or non-integer slot', () => {
				const node = new HydraNode({ httpUrl: 'http://localhost:4001' });
				const chainTimeMs = Date.parse('2026-07-08T07:19:17Z');
				node.applyObservedHeadClock(chainTimeMs, -1);
				expect(node.headClock).toBeUndefined();
				node.applyObservedHeadClock(chainTimeMs, 1.5);
				expect(node.headClock).toBeUndefined();
			});
		});
	});
});

// History replay verifies every signed snapshot's KZG accumulator over the
// head's whole UTxO set. On the event loop that held it for seconds per frame,
// back to back, and starved the process; the service computes it on a worker.
describe('HydraNode history replay with an off-loop accumulator', () => {
	type AccumulatorRequest = { outputs: string[]; resolve: (hash: string) => void; reject: (error: Error) => void };

	beforeEach(() => {
		jest.clearAllMocks();
		mockConnectionInstances.length = 0;
		mockConnectionUrls.length = 0;
	});

	const flush = async () => {
		await new Promise((resolve) => setImmediate(resolve));
	};

	async function startNodeWithDeferredAccumulator() {
		const requests: AccumulatorRequest[] = [];
		const started = await startSignedNode({
			computeSnapshotAccumulator: (outputs) =>
				new Promise<string>((resolve, reject) => requests.push({ outputs, resolve, reject })),
		});
		return { ...started, requests };
	}

	const answer = (request: AccumulatorRequest) => request.resolve(computeHydraAccumulatorHash(request.outputs));

	it('judges frames in order, each after its accumulator, and completes the pass', async () => {
		const { node, historyConnection, requests } = await startNodeWithDeferredAccumulator();
		const chain = signedHistoryChain();
		for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
		finishHistoryReplay(historyConnection);

		// Nothing overtakes a frame that waits: the second snapshot is not even
		// asked for, and the closing Greetings is not read.
		expect(requests).toHaveLength(1);
		expect(node.confirmedTransactionHistoryReady).toBe(false);

		for (let index = 0; index < chain.frames.length; index += 1) {
			answer(requests[index]);
			await flush();
		}

		expect(requests).toHaveLength(3);
		expect(node.confirmedTransactionHistoryReady).toBe(true);
		expect(node.getConfirmedTransaction(chain.transactions[2].txId)).not.toBeNull();
		expect(historyConnection.invalidate).not.toHaveBeenCalled();
	});

	it('rejects a snapshot whose accumulator does not match, as on the event loop', async () => {
		const { node, historyConnection, requests } = await startNodeWithDeferredAccumulator();
		const chain = signedHistoryChain();
		for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
		finishHistoryReplay(historyConnection);

		requests[0].resolve('ff'.repeat(32));
		await flush();

		expect(historyConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraProtocolError));
		expect(requests).toHaveLength(1);
		expect(node.confirmedTransactionHistoryReady).toBe(false);
	});

	it('fails the pass when the accumulator cannot be computed', async () => {
		const { node, historyConnection, requests } = await startNodeWithDeferredAccumulator();
		const chain = signedHistoryChain();
		historyConnection.emit('message', JSON.stringify(chain.frames[0]));

		requests[0].reject(new HydraTransportError('Hydra accumulator worker exited with code 1'));
		await flush();

		expect(historyConnection.invalidate).toHaveBeenCalledWith(expect.any(HydraTransportError));
		expect(node.confirmedTransactionHistoryReady).toBe(false);
	});

	// The socket the frame came from is gone. Its verdict, either way, belongs
	// to nobody: a rejection must not tear down the fresh pass, and an
	// acceptance must not anchor it.
	it('drops the verdict on a frame whose pass ended while it waited', async () => {
		const { node, historyConnection, requests } = await startNodeWithDeferredAccumulator();
		const chain = signedHistoryChain();
		historyConnection.emit('message', JSON.stringify(chain.frames[0]));
		historyConnection.emit('message', JSON.stringify(chain.frames[1]));
		historyConnection.emit('close');

		requests[0].resolve('ff'.repeat(32));
		await flush();

		expect(historyConnection.invalidate).not.toHaveBeenCalled();
		// Its queued successor went with the pass.
		expect(requests).toHaveLength(1);

		// The fresh pass replays from the beginning and completes on its own.
		historyConnection.emit('message', JSON.stringify(headIsOpen()));
		for (const frame of chain.frames) historyConnection.emit('message', JSON.stringify(frame));
		finishHistoryReplay(historyConnection);
		for (let index = 1; index < 4; index += 1) {
			answer(requests[index]);
			await flush();
		}
		expect(node.confirmedTransactionHistoryReady).toBe(true);
	});
});
