import { FixedTransaction } from '@emurgo/cardano-serialization-lib-nodejs';
import { deserializeDatum } from '@meshsdk/core';
import { SmartContractState } from '@masumi/payment-core/smart-contract-state';
import { OnChainState } from '@/generated/prisma/client';
import { serializeCardanoTransactionOutput } from '@/lib/hydra/hydra/snapshot-verification';
import {
	continuationHasAuthorizedActor,
	headParticipantsMatch,
	validateCanonicalInitialLock,
} from '@/services/hydra-connection-manager/hydra-datum-guards';
import {
	canonicalizeHydraAmounts,
	hydraValidityUpperBoundTimeMs,
	parseHydraTransactionEvidence,
	type HydraAmount,
	type HydraOutputEvidence,
	type HydraTransactionEvidence,
} from '@/services/hydra-connection-manager/hydra-transaction-evidence';
import { decodeV2ContractDatum, type DecodedV1ContractDatum } from '@/utils/converter/string-datum-convert';
import { resolveHydraL2EvidenceSlotConfig } from '@/utils/hydra/l2-slot-context';
import { datumMatchesRequest, smartContractStateToOnChainState } from '@/utils/logic/l2-datum-validation';
import { RepairValidationError, type RepairTargetKind } from './index';

const MAX_LINEAGE_STEPS = 64;

export type HydraRepairLineageStep = {
	txHash: string;
	outputIndex: number;
	cborHex: string;
	confirmedAtMs: number | null;
	evidence: HydraTransactionEvidence;
	output: HydraOutputEvidence;
	decoded: DecodedV1ContractDatum;
	derivedOnChainState: OnChainState;
	canonicalAmounts: HydraAmount[];
};

export type HydraRepairLineageParams = {
	kind: RepairTargetKind;
	targetTxHash: string;
	snapshotNumber: bigint;
	network: 'mainnet' | 'preprod';
	smartContractAddress: string;
	paymentSourceId: string;
	cooldownTimeMs: number;
	head: {
		HydraRelation: {
			LocalHotWallet: { walletVkey: string; walletAddress: string; paymentSourceId: string };
			RemoteWallet: { walletVkey: string; walletAddress: string; paymentSourceId: string };
		};
	};
	request: {
		blockchainIdentifier: string;
		inputHash: string;
		payByTime: bigint | null;
		submitResultTime: bigint;
		unlockTime: bigint;
		externalDisputeUnlockTime: bigint;
		collateralReturnLovelace: bigint | null;
		buyerReturnAddress: string | null;
		sellerReturnAddress: string | null;
		currentHydraUtxoTxHash: string | null;
		currentHydraUtxoOutputIndex: number | null;
		buyerWallet: { walletVkey: string; walletAddress: string } | null;
		sellerWallet: { walletVkey: string; walletAddress: string } | null;
		amounts: Array<{ unit: string; amount: bigint }>;
	};
	getConfirmedTransaction: (txHash: string) => { cborHex: string; confirmedAtMs?: number | null } | null;
	getVerifiedCurrentOutput: (reference: string, expectedSnapshotNumber: bigint) => string | null;
};

export type VerifiedHydraLineage = {
	target: HydraRepairLineageStep;
	root: HydraRepairLineageStep;
	chain: HydraRepairLineageStep[];
	reference: string;
	currentOutput: string;
};

function fail(message: string): never {
	throw new RepairValidationError(message);
}

function tryDecodeEscrowOutput(
	output: HydraOutputEvidence,
	network: 'mainnet' | 'preprod' | 'preview',
	smartContractAddress: string,
	blockchainIdentifier: string,
): DecodedV1ContractDatum | null {
	if (output.address !== smartContractAddress || !output.plutusData) return null;
	try {
		const decoded = decodeV2ContractDatum(deserializeDatum(output.plutusData), network, output.address);
		return decoded?.blockchainIdentifier === blockchainIdentifier ? decoded : null;
	} catch {
		return null;
	}
}

function findUniqueEscrowOutput(
	evidence: HydraTransactionEvidence,
	network: 'mainnet' | 'preprod' | 'preview',
	smartContractAddress: string,
	blockchainIdentifier: string,
	expectedOutputIndex?: number,
): { output: HydraOutputEvidence; decoded: DecodedV1ContractDatum } | null {
	const matching: Array<{ output: HydraOutputEvidence; decoded: DecodedV1ContractDatum }> = [];
	for (const entry of evidence.outputs) {
		const decoded = tryDecodeEscrowOutput(entry, network, smartContractAddress, blockchainIdentifier);
		if (decoded) matching.push({ output: entry, decoded });
	}
	if (matching.length === 0) return null;
	if (matching.length !== 1) fail('Hydra repair target is ambiguous');
	if (expectedOutputIndex != null && matching[0].output.outputIndex !== expectedOutputIndex) return null;
	return matching[0];
}

function assertStepMatchesRequest(decoded: DecodedV1ContractDatum, params: HydraRepairLineageParams): OnChainState {
	const derivedOnChainState = smartContractStateToOnChainState(decoded.state);
	if (!derivedOnChainState) fail('Hydra escrow datum carries an unsupported contract state');
	const datumMatches = datumMatchesRequest(decoded, {
		inputHash: params.request.inputHash,
		payByTime: params.request.payByTime,
		submitResultTime: params.request.submitResultTime,
		unlockTime: params.request.unlockTime,
		externalDisputeUnlockTime: params.request.externalDisputeUnlockTime,
		buyerReturnAddress: params.request.buyerReturnAddress,
		sellerReturnAddress: params.request.sellerReturnAddress,
		buyerVkey: params.request.buyerWallet?.walletVkey ?? null,
		buyerAddress: params.request.buyerWallet?.walletAddress ?? null,
		sellerVkey: params.request.sellerWallet?.walletVkey ?? null,
		sellerAddress: params.request.sellerWallet?.walletAddress ?? null,
	});
	if (
		!datumMatches ||
		params.request.collateralReturnLovelace !== decoded.collateralReturnLovelace ||
		!headParticipantsMatch(decoded, params.kind, params.head, params.paymentSourceId)
	) {
		fail('Hydra repair datum does not match the request or head participants');
	}
	return derivedOnChainState;
}

function loadConfirmedStep(
	params: HydraRepairLineageParams,
	txHash: string,
	expectedOutputIndex?: number,
): { step: HydraRepairLineageStep; transaction: FixedTransaction } | null {
	const confirmed = params.getConfirmedTransaction(txHash);
	if (!confirmed) return null;
	const evidence = parseHydraTransactionEvidence(confirmed.cborHex);
	if (!evidence || evidence.txHash !== txHash) {
		fail('Hydra output does not match its confirmed transaction');
	}
	const matched = findUniqueEscrowOutput(
		evidence,
		params.network,
		params.smartContractAddress,
		params.request.blockchainIdentifier,
		expectedOutputIndex,
	);
	if (!matched) return null;
	let transaction: FixedTransaction;
	try {
		transaction = FixedTransaction.from_hex(confirmed.cborHex);
	} catch {
		fail('Hydra confirmed transaction CBOR is malformed');
	}
	if (!transaction.is_valid()) {
		fail('Hydra confirmed transaction failed script validation');
	}
	const derivedOnChainState = assertStepMatchesRequest(matched.decoded, params);
	const canonicalAmounts = canonicalizeHydraAmounts(matched.output.amount);
	if (!canonicalAmounts || canonicalAmounts.length === 0) {
		fail('Hydra escrow output contains an invalid asset quantity');
	}
	return {
		transaction,
		step: {
			txHash,
			outputIndex: matched.output.outputIndex,
			cborHex: confirmed.cborHex,
			confirmedAtMs: confirmed.confirmedAtMs ?? null,
			evidence,
			output: matched.output,
			decoded: matched.decoded,
			derivedOnChainState,
			canonicalAmounts,
		},
	};
}

/**
 * Verify a live unspent Hydra L2 escrow output by walking its confirmed CBOR
 * inputs back to the buyer-signed canonical `FundsLocked` initial lock and
 * checking every continuing transition with `continuationHasAuthorizedActor`.
 */
export function verifyHydraRepairLineage(params: HydraRepairLineageParams): VerifiedHydraLineage {
	const loadedTarget = loadConfirmedStep(params, params.targetTxHash);
	if (!loadedTarget) {
		fail('Current unspent Hydra output or its confirmed transaction evidence is unavailable');
	}
	const { step: target, transaction: targetTransaction } = loadedTarget;
	const reference = `${target.txHash}#${target.outputIndex}`;
	const currentOutput = params.getVerifiedCurrentOutput(reference, params.snapshotNumber);
	if (!currentOutput) {
		fail('Current unspent Hydra output or its confirmed transaction evidence is unavailable');
	}
	if (serializeCardanoTransactionOutput(targetTransaction.body().outputs().get(target.outputIndex)) !== currentOutput) {
		fail('Hydra snapshot output differs from the confirmed transaction');
	}

	const reverseChain: HydraRepairLineageStep[] = [];
	const visited = new Set<string>();
	let current: HydraRepairLineageStep = target;
	let reachedRoot = false;

	while (reverseChain.length < MAX_LINEAGE_STEPS) {
		const refKey = `${current.txHash}#${current.outputIndex}`;
		if (visited.has(refKey)) fail('Hydra escrow lineage contains a cycle');
		visited.add(refKey);
		reverseChain.push(current);

		const predecessors: HydraRepairLineageStep[] = [];
		for (const input of current.evidence.inputs) {
			const confirmedInput = params.getConfirmedTransaction(input.txHash);
			if (!confirmedInput) continue;
			const inputEvidence = parseHydraTransactionEvidence(confirmedInput.cborHex);
			if (!inputEvidence || inputEvidence.txHash !== input.txHash) continue;
			const candidateOutput = inputEvidence.outputs.find((entry) => entry.outputIndex === input.outputIndex);
			if (
				!candidateOutput ||
				!tryDecodeEscrowOutput(
					candidateOutput,
					params.network,
					params.smartContractAddress,
					params.request.blockchainIdentifier,
				)
			) {
				continue;
			}
			const loadedPredecessor = loadConfirmedStep(params, input.txHash, input.outputIndex);
			if (!loadedPredecessor) fail('Hydra continuation predecessor failed verification');
			predecessors.push(loadedPredecessor.step);
		}

		if (current.decoded.state === SmartContractState.FundsLocked) {
			if (predecessors.length > 0) {
				fail('Hydra initial lock unexpectedly spends an existing escrow output');
			}
			reachedRoot = true;
			break;
		}
		if (predecessors.length === 0) {
			fail('Hydra continuation lacks a verified predecessor escrow output');
		}
		if (predecessors.length > 1) {
			fail('Hydra continuation has ambiguous predecessor escrow outputs');
		}
		const predecessor = predecessors[0];
		if (
			predecessor.decoded.buyerVkey !== current.decoded.buyerVkey ||
			predecessor.decoded.buyerAddress !== current.decoded.buyerAddress ||
			predecessor.decoded.sellerVkey !== current.decoded.sellerVkey ||
			predecessor.decoded.sellerAddress !== current.decoded.sellerAddress ||
			predecessor.decoded.buyerReturnAddress !== current.decoded.buyerReturnAddress ||
			predecessor.decoded.sellerReturnAddress !== current.decoded.sellerReturnAddress ||
			predecessor.decoded.inputHash !== current.decoded.inputHash
		) {
			fail('Hydra continuation changed immutable escrow fields');
		}
		current = predecessor;
	}

	if (!reachedRoot) {
		fail('Hydra escrow lineage exceeded maximum depth without reaching initial lock');
	}

	const chain = reverseChain.reverse();
	const root = chain[0];
	const slotConfig = resolveHydraL2EvidenceSlotConfig(params.network);

	// Initial locks create the script output without running a Plutus validator,
	// so Cardano transactions do not carry `required_signers`. Matching
	// `hydra-datum-guards.ts`, the trust boundary is a verified Ed25519 buyer
	// payment-key witness (`signerVkeys`) plus full datum/amount/deadline checks.
	if (!root.evidence.signerVkeys.includes(root.decoded.buyerVkey)) {
		fail("Hydra lock lacks the buyer's witness signature");
	}
	const upper = hydraValidityUpperBoundTimeMs(root.evidence, slotConfig);
	if (
		upper == null ||
		upper > root.decoded.payByTime ||
		root.confirmedAtMs == null ||
		!Number.isSafeInteger(root.confirmedAtMs)
	) {
		fail('Hydra lock lacks safe deadline evidence');
	}
	const initialValidation = validateCanonicalInitialLock(
		root.decoded,
		params.request.amounts,
		root.output.amount,
		root.confirmedAtMs,
	);
	if (!initialValidation.valid) {
		fail(initialValidation.errorNote ?? 'Hydra lock validation failed');
	}

	for (let index = 1; index < chain.length; index += 1) {
		const previous = chain[index - 1];
		const next = chain[index];
		const authorized = continuationHasAuthorizedActor({
			request: {
				onChainState: previous.derivedOnChainState,
				resultHash: previous.decoded.resultHash,
				buyerCoolDownTime: previous.decoded.buyerCooldownTime,
				sellerCoolDownTime: previous.decoded.sellerCooldownTime,
				collateralReturnLovelace: previous.decoded.collateralReturnLovelace,
			},
			decoded: next.decoded,
			newState: next.derivedOnChainState,
			expectedFunds: params.request.amounts,
			inputAmounts: previous.canonicalAmounts,
			outputAmounts: next.canonicalAmounts,
			evidence: next.evidence,
			slotConfig,
			cooldownPeriodMs: params.cooldownTimeMs,
		});
		if (!authorized) {
			fail('Hydra continuation failed authorized actor or state-transition validation');
		}
	}

	// Preserve monotone escrow lineage: once a request already tracks a live L2
	// UTxO reference, repair may only confirm or advance that exact lineage.
	if ((params.request.currentHydraUtxoTxHash != null) !== (params.request.currentHydraUtxoOutputIndex != null)) {
		fail('Hydra request has an incomplete tracked UTxO reference');
	}
	if (params.request.currentHydraUtxoTxHash != null && params.request.currentHydraUtxoOutputIndex != null) {
		const trackedTxHash = params.request.currentHydraUtxoTxHash.toLowerCase();
		const trackedInChain = chain.some(
			(step) => step.txHash === trackedTxHash && step.outputIndex === params.request.currentHydraUtxoOutputIndex,
		);
		if (!trackedInChain) {
			fail("Hydra repair target is not in the lineage of this request's tracked UTxO");
		}
	}

	return { target, root, chain, reference, currentOutput };
}
