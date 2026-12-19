import { HydraHeadStatus } from '@/generated/prisma/client';
import type { HydraAccumulatorComputer } from './snapshot-accumulator-worker-client';
import type { HydraSnapshotProtocol } from './snapshot-limits';
import type { HydraSnapshotVerificationFrame } from './snapshot-verification';

export enum MessageTag {
	Greetings = 'Greetings',
	Init = 'Init',
	Abort = 'Abort',
	NewTx = 'NewTx',
	Recover = 'Recover',
	Decommit = 'Decommit',
	Close = 'Close',
	Contest = 'Contest',
	Fanout = 'Fanout',

	NetworkConnected = 'NetworkConnected',
	NetworkDisconnected = 'NetworkDisconnected',
	PeerConnected = 'PeerConnected',
	PeerDisconnected = 'PeerDisconnected',

	// Hydra 2.4 replaced the removed `SyncedStatusReport` output with these two
	// chain-sync transitions. Distinct from the four above: those are cluster
	// membership (can this node talk to its peer), these are chain-follower
	// progress (has it caught up with L1). A node can be connected and unsynced.
	NodeSynced = 'NodeSynced',
	NodeUnsynced = 'NodeUnsynced',

	HeadIsInitializing = 'HeadIsInitializing',
	Committed = 'Committed',
	HeadIsOpen = 'HeadIsOpen',
	HeadIsClosed = 'HeadIsClosed',
	HeadIsContested = 'HeadIsContested',
	ReadyToFanout = 'ReadyToFanout',
	HeadIsAborted = 'HeadIsAborted',
	HeadIsFinalized = 'HeadIsFinalized',

	TxValid = 'TxValid',
	TxInvalid = 'TxInvalid',
	SnapshotConfirmed = 'SnapshotConfirmed',

	CommitFinalized = 'CommitFinalized',
	CommitRecovered = 'CommitRecovered',

	InvalidInput = 'InvalidInput',
	PostTxOnChainFailed = 'PostTxOnChainFailed',
	CommandFailed = 'CommandFailed',
}

export enum HydraHeadEvent {
	MainNodeConnected = 'MainNodeConnected',
	MainNodeDisconnected = 'MainNodeDisconnected',
	StatusChange = 'StatusChange',
}

export enum HydraNodeEvent {
	StatusChange = 'StatusChange',
	TxConfirmed = 'TxConfirmed',
	HistoryReplayFailed = 'HistoryReplayFailed',
	/**
	 * The node reports snapshot state this service does not model.
	 *
	 * A warning, not a failure: the head keeps running. It exists so a Hydra
	 * upgrade is noticed while everything still works, instead of the first
	 * sign being a rejected history that takes the head offline.
	 */
	ProtocolDriftDetected = 'ProtocolDriftDetected',
	/**
	 * The head's net L2 mint balance is not zero: a token minted inside it is
	 * still unburned, which blocks its final fanout, or a committed token was
	 * burned there. Carries the `L2MintIncident`. Raised for every verified
	 * snapshot while the replay is current and the incident open, and at the end
	 * of every replay pass that finds it open, so a listener has to deduplicate
	 * by `txHash`.
	 */
	L2MintOutstanding = 'L2MintOutstanding',
	/**
	 * A deposit finished folding in, so its funds are spendable at last.
	 *
	 * Worth an event rather than a poll: work that was waiting on those funds
	 * would otherwise sit until the next batch tick, which is the difference
	 * between a payment settling now and settling in half a minute.
	 */
	IncrementFinalized = 'IncrementFinalized',
	/**
	 * A withdrawal reached a durable outcome in the head.
	 *
	 * Carries the decommit transaction's id and which outcome it reached, because
	 * unlike a deposit a withdrawal is identified from the moment it is requested
	 * and several may be recorded over a head's life. The value has already left
	 * the head at `Approved`; `Finalized` only adds that L1 has it.
	 */
	DecommitSettled = 'DecommitSettled',
	/**
	 * The head has observed a deposit on chain and stated the deadline it holds
	 * it to.
	 *
	 * Emitted for the head's own top-ups and the counterparty's alike; a listener
	 * matches on the deposit transaction id and ignores what it does not know.
	 * The deadline is set from the drafting node's chain time and is not
	 * derivable from anything this service holds, so it is only ever learned
	 * here.
	 */
	DepositRecorded = 'DepositRecorded',
	/**
	 * The node tried to post an L1 transaction and could not.
	 *
	 * Some of these the node posts on its own, a contest above all: when a peer
	 * closes on an old snapshot it answers with `ContestTx` unasked. No command is
	 * waiting on that, so nothing else would ever say it failed. A failure of the
	 * transaction a waiting command posts is also reported here, marked
	 * `answersCommand`; that caller sees it as well. A failure that names no
	 * transaction is never marked, even when it also fails a waiting command.
	 *
	 * Proof that one post failed, not that the head is undefended: another party
	 * may have contested with the same snapshot first. Whether a contest landed
	 * is judged from chain state by the contest watch.
	 */
	PostTxFailed = 'PostTxFailed',
}

/** `postChainTxTag` when the frame did not say which transaction failed. */
export const UNKNOWN_POST_CHAIN_TX_TAG = 'unknown';

/** An L1 transaction the node could not post, and why. */
export interface PostTxFailure {
	/** Which transaction, such as `ContestTx`; `UNKNOWN_POST_CHAIN_TX_TAG` when the frame did not say. */
	postChainTxTag: string;
	/** The node's own reason, in words an operator can act on. */
	reason: string;
	/**
	 * What a fanout step tried to distribute (`utxoToDistribute` on
	 * `PartialFanoutTx` and `FinalPartialFanoutTx` in hydra-node 2.4.1), as each
	 * output's reference and canonical content. Absent when the frame has none.
	 */
	utxoToDistribute?: Array<{ reference: string; content: string }>;
}

export interface PostTxFailedData extends PostTxFailure {
	/** A command waiting on this node posts this transaction, so its caller already hears of the failure. */
	answersCommand: boolean;
}

/** A deposit the head has seen, and the deadline it will hold it to. */
export interface DepositRecordedData {
	/** The deposit transaction's id, which identifies the top-up it belongs to. */
	depositTxId: string;
	/** When the head stops holding the deposit, from the deposit's own datum. */
	deadline: Date;
}

/** What a head decided about a requested withdrawal. */
export type HydraDecommitOutcome = 'approved' | 'finalized' | 'invalid';

/** What landed on L1, as the head described it. Lovelace separated out. */
export interface DecommitDistributedValue {
	lovelace: bigint;
	/** Native assets, as concatenated policy id and asset name to quantity. */
	assets: Record<string, string>;
}

export interface DecommitSettledData {
	/**
	 * DecommitFinalized omits this field. The ordered stream recovers it from
	 * its preceding DecommitApproved; an uncorrelated finalization is ignored.
	 * Distributed output references belong to L1 and cannot identify it.
	 */
	decommitTxId?: string;
	outcome: HydraDecommitOutcome;
	/** The node's own words when it refused, kept verbatim. */
	reason?: string;
	/** What reached L1. Only on finalization, and only when the head reported it. */
	distributed?: DecommitDistributedValue;
	/**
	 * When the head produced the event, as it reported it.
	 *
	 * Preserve the head's event time when an outcome is replayed after a restart,
	 * rather than replacing it with the time this process received the replay.
	 */
	observedAt?: Date;
}

export interface StatusChangeData {
	status: HydraHeadStatus;
	headId?: string;
	snapshotNumber?: number;
	contestationDeadline?: string;
	/** Only a current live L1 close or contest may lower a persisted Closed snapshot. */
	chainEvent?: 'HeadIsClosed' | 'HeadIsContested';
}

export enum HydraTransactionType {
	TxConwayEra = 'Tx ConwayEra',
	UnwitnessedTxConwayEra = 'Unwitnessed Tx ConwayEra',
	WitnessedTxConwayEra = 'Witnessed Tx ConwayEra',
}

export type HydraTransaction = {
	type: HydraTransactionType;
	cborHex: string;
	description: string;
	txId?: string;
};

export type HydraConfirmedTransaction = HydraTransaction & {
	txId: string;
	/** Tx/reference metadata is attested by the configured local node, not Hydra's signed accumulator. */
	metadataSource?: 'ConfiguredLocalHydraNode';
	/** Hydra frame time; null when the confirmation timestamp is unproven. */
	confirmedAtMs: number | null;
	/** TimedServerOutput sequence; null only for live frames (history requires it). */
	snapshotSequence: number | null;
	/** Position inside one SnapshotConfirmed frame. */
	snapshotTransactionIndex: number;
};

export enum HydraScriptLanguage {
	SimpleScript = 'SimpleScript',
	PlutusScriptV1 = 'PlutusScriptV1',
	PlutusScriptV2 = 'PlutusScriptV2',
	PlutusScriptV3 = 'PlutusScriptV3',
}

export type HydraScript = {
	cborHex: string;
	description: string;
	type: HydraScriptLanguage;
};

export type HydraReferenceScript = {
	scriptLanguage: string;
	script: HydraScript;
};

export type HydraQuantity = number | bigint;

export type HydraValue = {
	lovelace?: HydraQuantity;
	[policyId: string]: HydraQuantity | Record<string, HydraQuantity> | undefined;
};

export type HydraUTxO = {
	address: string;
	value: HydraValue;
	referenceScript: HydraReferenceScript | null;
	datumhash: string | null;
	inlineDatum: object | null;
	inlineDatumRaw: string | null;
	inlineDatumhash?: string | null;
	datum: string | null;
};

export type HydraWallet = {
	paymentKey: string;
	verificationKey: string;
	address: string;
};

/**
 * WalletId is the ID from database for the HotWallet.
 */
export type HydraNodeConfig = {
	httpUrl: string;
	wsUrl?: string;
	expectedHeadId?: string;
	reconciledHistoryCursor?: { snapshotSequence: number; snapshotTransactionIndex: number };
	snapshotVerificationKeys?: string[];
	expectedNodeVerificationKey?: string;
	trustLocalNodeSnapshotMetadata?: boolean;
	/**
	 * Bearer token for a node reached through a Hydra Host. Absent for a node on
	 * loopback, which has nothing in front of it to authenticate to. Travels as a
	 * header only — `node-url.ts` rejects credentials embedded in the URL.
	 */
	authToken?: string;
	guardHostDestination?: boolean;
	/** Computes history snapshot accumulators; defaults to the event loop. */
	computeSnapshotAccumulator?: HydraAccumulatorComputer;
	/** Snapshot wire/KZG protocol pinned from the Host's reported Hydra version; defaults to Hydra 2.5.0. */
	snapshotProtocol?: HydraSnapshotProtocol;
	/**
	 * Persist each verified signed snapshot before replay accepts it. Replay also
	 * calls it, without waiting, for a signed snapshot it rejects.
	 */
	persistVerifiedSnapshot?: (frame: HydraSnapshotVerificationFrame) => Promise<void>;
	walletId: string;
};
