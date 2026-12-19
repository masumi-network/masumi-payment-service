import {
	GuardedHydraTransferStatus,
	HydraDecommitStatus,
	HydraHeadStatus,
	type Prisma,
} from '@/generated/prisma/client';
import { countHydraHeadActiveWork } from '@/utils/hydra/active-work';
import { hasUnsettledHydraRequestState, unsettledL2TransactionWhere } from '../deletion-guard';

const FANOUT_TX_HASH_PATTERN = /^[0-9a-f]{64}$/;

export const SETTLING_HYDRA_HEAD_STATUSES = [
	HydraHeadStatus.Closed,
	HydraHeadStatus.FanoutPossible,
	HydraHeadStatus.FanningOut,
] as const;

const SETTLING_STATUS_SET = new Set<HydraHeadStatus>(SETTLING_HYDRA_HEAD_STATUSES);

const IN_FLIGHT_DECOMMIT_STATUSES: HydraDecommitStatus[] = [
	HydraDecommitStatus.Preparing,
	HydraDecommitStatus.Pending,
	HydraDecommitStatus.Approved,
];

const IN_FLIGHT_GUARDED_TRANSFER_STATUSES: GuardedHydraTransferStatus[] = [
	GuardedHydraTransferStatus.Prepared,
	GuardedHydraTransferStatus.Submitted,
];

export function isSettlingHydraHeadStatus(status: HydraHeadStatus): boolean {
	return SETTLING_STATUS_SET.has(status);
}

export type PriorHeadBlocker =
	| { kind: 'live'; status: HydraHeadStatus }
	| { kind: 'settling'; status: HydraHeadStatus; reason: string }
	| { kind: 'unsettled' }
	| { kind: 'handoffs' };

export type SettlingHeadCandidate = {
	id: string;
	status: HydraHeadStatus;
	headIdentifier: string | null;
	contestGapSince: Date | null;
	contestWatchIssueSince: Date | null;
};

/**
 * Checks whether a settling head (`Closed`, `FanoutPossible`, `FanningOut`)
 * still blocks creating a replacement head on the same relation. Returns a
 * concise operator-facing reason when blocked, or null when the database side
 * is clear (caller must still run the independent L1 settlement check).
 */
export async function evaluateSettlingHeadReplacementBlocker(
	client: Prisma.TransactionClient,
	head: SettlingHeadCandidate,
): Promise<string | null> {
	if (!isSettlingHydraHeadStatus(head.status)) {
		return `head is ${head.status.toLowerCase()}, not settling`;
	}
	if (head.headIdentifier == null) {
		return 'settling head has no verified on-chain identifier';
	}
	if (head.contestGapSince != null) {
		return 'settling head has an unresolved contest snapshot gap';
	}
	if (head.contestWatchIssueSince != null) {
		return 'settling head has an active contest-watch outage';
	}

	const [
		activeWork,
		inFlightDecommits,
		inFlightGuardedTransfers,
		paymentHandoffs,
		purchaseHandoffs,
		unsettledRequests,
	] = await Promise.all([
		countHydraHeadActiveWork(client, head.id),
		client.hydraDecommit.count({
			where: { hydraHeadId: head.id, status: { in: IN_FLIGHT_DECOMMIT_STATUSES } },
		}),
		client.guardedHydraTransfer.count({
			where: { hydraHeadId: head.id, status: { in: IN_FLIGHT_GUARDED_TRANSFER_STATUSES } },
		}),
		client.paymentRequest.count({ where: { hydraFanoutHandoffHeadId: head.id } }),
		client.purchaseRequest.count({ where: { hydraFanoutHandoffHeadId: head.id } }),
		hasUnsettledHydraRequestState(client, [head.id]),
	]);

	if (activeWork.pendingL2Transactions > 0) {
		return 'settling head still has pending L2 transactions';
	}
	if (activeWork.activeEscrows > 0 || unsettledRequests) {
		return 'settling head still has active escrows that must finish settling on L1 first';
	}
	if (activeWork.unrecoveredDeposits > 0) {
		return 'settling head still has unrecovered deposits that must be recovered first';
	}
	if (inFlightDecommits > 0) {
		return 'settling head still has an in-flight withdrawal';
	}
	if (inFlightGuardedTransfers > 0) {
		return 'settling head still has an in-flight guarded wallet transfer';
	}
	if (paymentHandoffs > 0 || purchaseHandoffs > 0) {
		return 'settling head still has unadopted fanout handoffs';
	}
	return null;
}

/**
 * Why a relation cannot get a new head yet, as far as the database shows, or
 * null when it can.
 *
 * createBoundHydraHead refuses on exactly this, inside its transaction. Callers
 * that ask before something is spent (an invite nonce, a node start) use the
 * same function, so their answer can never be stricter than head creation and
 * hold a pair back that head creation would allow, and never looser and burn a
 * nonce head creation then refuses. verifyPriorHydraFanouts adds the L1 half.
 */
export async function findPriorHeadBlocker(
	client: Prisma.TransactionClient,
	relation: Prisma.HydraRelationWhereInput,
): Promise<PriorHeadBlocker | null> {
	const heads = await client.hydraHead.findMany({
		where: {
			HydraRelation: relation,
			// A retired head can never reach Final; it no longer holds the relation.
			OR: [{ status: HydraHeadStatus.Final }, { retiredAt: null }],
		},
		select: {
			id: true,
			status: true,
			headIdentifier: true,
			fanoutTxHash: true,
			reconciliationCompletedAt: true,
			contestGapSince: true,
			contestWatchIssueSince: true,
			_count: { select: { Transactions: { where: unsettledL2TransactionWhere } } },
		},
	});

	const preClose = heads.find(
		(head) => head.status !== HydraHeadStatus.Final && !isSettlingHydraHeadStatus(head.status),
	);
	if (preClose !== undefined) return { kind: 'live', status: preClose.status };

	const settlingHeads = heads.filter((head) => isSettlingHydraHeadStatus(head.status));
	for (const head of settlingHeads) {
		const reason = await evaluateSettlingHeadReplacementBlocker(client, head);
		if (reason !== null) {
			return { kind: 'settling', status: head.status, reason };
		}
	}

	const finalHeads = heads.filter((head) => head.status === HydraHeadStatus.Final);
	if (finalHeads.length === 0) return null;

	const unsettled = finalHeads.some(
		(head) =>
			head.fanoutTxHash == null ||
			!FANOUT_TX_HASH_PATTERN.test(head.fanoutTxHash) ||
			head.reconciliationCompletedAt == null ||
			head._count.Transactions !== 0,
	);
	if (unsettled) return { kind: 'unsettled' };

	const finalHeadIds = finalHeads.map(({ id }) => id);
	const [paymentHandoffs, purchaseHandoffs, hasUnsettledRequests] = await Promise.all([
		client.paymentRequest.count({ where: { hydraFanoutHandoffHeadId: { in: finalHeadIds } } }),
		client.purchaseRequest.count({ where: { hydraFanoutHandoffHeadId: { in: finalHeadIds } } }),
		hasUnsettledHydraRequestState(client, finalHeadIds),
	]);
	if (paymentHandoffs !== 0 || purchaseHandoffs !== 0 || hasUnsettledRequests) return { kind: 'handoffs' };
	return null;
}
