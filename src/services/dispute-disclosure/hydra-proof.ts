import { FixedTransaction } from '@emurgo/cardano-serialization-lib-nodejs';
import { type Network, prisma } from '@masumi/payment-core/db';
import { SmartContractState } from '@masumi/payment-core/smart-contract-state';
import { deserializeDatum } from '@meshsdk/core';
import createHttpError from 'http-errors';
import { parseHydraJson } from '@/lib/hydra/hydra/json';
import { snapshotConfirmedMessageSchema } from '@/lib/hydra/hydra/schemas';
import { createWorkerAccumulatorComputer } from '@/lib/hydra/hydra/snapshot-accumulator-worker-client';
import { hydraAccumulatorHashOfCommitment } from '@/lib/hydra/hydra/snapshot-accumulator';
import {
	canonicalSnapshotPartitions,
	hydraSnapshotSignableBytes,
	serializeCardanoTransactionOutput,
	type HydraSnapshotVerificationFrame,
} from '@/lib/hydra/hydra/snapshot-verification';
import { getHydraConnectionManager } from '@/services/hydra-connection-manager/hydra-connection-manager.service';
import { parseHydraTransactionEvidence } from '@/services/hydra-connection-manager/hydra-transaction-evidence';
import { convertNetwork } from '@/utils/converter/network-convert';
import { decodeV2ContractDatum } from '@/utils/converter/string-datum-convert';
import { archivedEscrowTransaction } from './archive';
import type { confirmedDispute } from './observation';

const proofWorker = createWorkerAccumulatorComputer();

type Observed = Awaited<ReturnType<typeof confirmedDispute>>;
type Reference = { txHash: string; outputIndex: number };
type Step = { cborHex: string; outputIndex: number };
const maxProofBytes = 4 * 1024 * 1024;

function unavailable(): never {
	throw createHttpError(409, 'Verified Hydra escrow history unavailable');
}

/** Include only this escrow's producers, following signed body inputs backwards.
 * Script redeemer pointers and snapshot reference maps alone are insufficient.
 */
export async function escrowHistory(
	network: Network,
	contract: string,
	identifier: string,
	current: Reference,
	load: (hash: string) => Promise<string | undefined>,
) {
	const history: Step[] = [];
	let size = 0;
	function decode(cborHex: string | undefined, ref: Reference) {
		if (!cborHex || cborHex.length > 512 * 1024) return null;
		const tx = parseHydraTransactionEvidence(cborHex);
		if (!tx || tx.txHash !== ref.txHash) return null;
		const output = tx.outputs[ref.outputIndex];
		if (output?.address !== contract || !output.plutusData) return null;
		const datum = decodeV2ContractDatum(deserializeDatum(output.plutusData), convertNetwork(network), contract);
		if (!datum || datum.blockchainIdentifier !== identifier) return null;
		return { tx, datum, step: { cborHex: cborHex.toLowerCase(), outputIndex: ref.outputIndex } };
	}
	let entry = decode(await load(current.txHash), current);
	if (entry?.datum.state !== SmartContractState.Disputed) unavailable();
	while (entry && history.length < 64) {
		size += entry.step.cborHex.length;
		if (size > maxProofBytes) unavailable();
		history.push(entry.step);
		if (entry.datum.state === SmartContractState.FundsLocked) {
			if (!entry.tx.signerVkeys.includes(entry.datum.buyerVkey)) unavailable();
			return history.reverse();
		}
		const predecessors: Array<NonNullable<ReturnType<typeof decode>>> = [];
		for (const input of entry.tx.inputs) {
			const candidate = decode(await load(input.txHash), input);
			if (candidate) {
				if (
					candidate.datum.buyerAddress !== entry.datum.buyerAddress ||
					candidate.datum.sellerAddress !== entry.datum.sellerAddress ||
					candidate.datum.inputHash !== entry.datum.inputHash
				)
					unavailable();
				predecessors.push(candidate);
			}
		}
		if (predecessors.length !== 1) unavailable();
		entry = predecessors[0];
	}
	return unavailable();
}

/** The stored row comes from verified replay. Reconstruct the signed slots
 * without exposing other UTxOs. Commit and decommit slots are the last two
 * definite-length 32-byte CBOR strings of Hydra 2.5's signable payload.
 */
export async function disputeMembership(frame: HydraSnapshotVerificationFrame, member: string) {
	const { number, version, accumulator, appliedAccumulator } = frame.snapshot;
	if (appliedAccumulator === undefined) unavailable();
	const { outputs, appliedOutputs, preAppliedOutputs } = canonicalSnapshotPartitions(frame.snapshot);
	if (
		[...outputs.values()].filter((value) => value === member).length !== 1 ||
		!Object.keys(frame.snapshot.utxo).some((ref) => outputs.get(ref.toLowerCase()) === member)
	)
		unavailable();
	const witness = async (set: Map<string, string>, hash: string) => {
		const proof = await proofWorker.membership([...set.values()], member);
		if (hydraAccumulatorHashOfCommitment(Buffer.from(proof.commitment, 'hex')) !== hash) unavailable();
		return proof;
	};
	const applied = await witness(appliedOutputs, appliedAccumulator);
	const pre = accumulator === appliedAccumulator ? undefined : await witness(preAppliedOutputs, accumulator);
	const signable = hydraSnapshotSignableBytes(frame);
	return {
		number,
		version,
		signatures: frame.signatures.multiSignature,
		accumulator,
		appliedAccumulator,
		...applied,
		...(pre ? { preCommitment: pre.commitment, preWitness: pre.witness } : {}),
		commitHash: signable.subarray(-32).toString('hex'),
		decommitHash: signable.subarray(-66, -34).toString('hex'),
	};
}

export type HydraDisputeProof = Awaited<ReturnType<typeof disputeMembership>> & { history: Step[] };

export async function buildDisputeProof(network: Network, observed: Observed): Promise<HydraDisputeProof> {
	const { headId, headIdentifier, utxo, decoded } = observed;
	const ref = utxo.txHash + '#' + utxo.outputIndex;
	const node = getHydraConnectionManager().getNode(headId);
	const number = node?.verifiedSnapshotNumber;
	if (!node || number == null || !node.confirmedTransactionHistoryReady) unavailable();
	const member = node.getVerifiedCurrentOutput(ref, number);
	if (!member) unavailable();
	const rows = await prisma.hydraStoredSnapshot.findMany({
		where: { hydraHeadId: headId, headIdentifier, snapshotNumber: number },
		select: { signedSnapshotJson: true },
		take: 2,
	});
	if (rows.length !== 1) unavailable();
	const stored = parseHydraJson(rows[0].signedSnapshotJson);
	if (!stored || typeof stored !== 'object' || Array.isArray(stored) || !('signatures' in stored)) unavailable();
	const frame = snapshotConfirmedMessageSchema.parse({
		tag: 'SnapshotConfirmed',
		headId: headIdentifier,
		signatures: { multiSignature: stored.signatures },
		snapshot: { ...stored, confirmed: [] },
	});
	if (frame.snapshot.headId !== headIdentifier || BigInt(frame.snapshot.number) !== number) unavailable();
	const history = await escrowHistory(network, utxo.address, decoded.blockchainIdentifier, utxo, async (txHash) => {
		return node.getConfirmedTransaction(txHash)?.cborHex ?? (await archivedEscrowTransaction(headId, txHash));
	});
	const producer = FixedTransaction.from_hex(history[history.length - 1].cborHex);
	if (serializeCardanoTransactionOutput(producer.body().outputs().get(utxo.outputIndex)) !== member) unavailable();
	const proof = { ...(await disputeMembership(frame, member)), history };
	const latest = node.verifiedSnapshotNumber;
	if (
		Buffer.byteLength(JSON.stringify(proof)) > maxProofBytes ||
		latest == null ||
		node.getVerifiedCurrentOutput(ref, latest) !== member
	)
		unavailable();
	return proof;
}
