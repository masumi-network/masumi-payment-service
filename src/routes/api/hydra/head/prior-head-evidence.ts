/**
 * Independent L1 evidence verification for prior heads on a HydraRelation before
 * a replacement head may be created.
 *
 * - Final heads: re-confirm `fanoutTxHash` to `CONFIG.BLOCK_CONFIRMATIONS_THRESHOLD`.
 * - Settling heads (`Closed`, `FanoutPossible`, `FanningOut`): inspect the head
 *   state token directly on L1 (`observeHydraHeadSettlementOnChain`), require a
 *   strictly decoded Closed datum whose on-chain snapshot is at least the head's
 *   recorded `latestSnapshotNumber` (or `fanout_progress` / `gone`), and confirm
 *   that transaction to `CONFIG.BLOCK_CONFIRMATIONS_THRESHOLD`.
 */

import createHttpError from 'http-errors';
import { CONFIG } from '@masumi/payment-core/config';
import { prisma } from '@masumi/payment-core/db';
import { HydraHeadStatus, type Network } from '@/generated/prisma/client';
import {
	HydraHeadInitObservationError,
	observeHydraHeadSettlementOnChain,
} from '@/lib/hydra/hydra/head-init-validation';
import { lookupConfirmedChainTx } from '@/services/shared/chain-tx-lookup';
import { getBlockfrostInstance } from '@/utils/blockfrost';
import { isSettlingHydraHeadStatus, SETTLING_HYDRA_HEAD_STATUSES } from './prior-head-blocker';

export type VerifiedSettlingHeadEvidence = {
	headIdentifier: string;
	latestSnapshotNumber: bigint;
	verifiedTxHash: string;
};

export type VerifiedPriorHydraFanouts = {
	network: Network;
	fanoutTxHashByHeadId: ReadonlyMap<string, string>;
	settlingHeadEvidenceByHeadId: ReadonlyMap<string, VerifiedSettlingHeadEvidence>;
};

export async function verifyPriorHydraFanouts(hydraRelationId: string): Promise<VerifiedPriorHydraFanouts> {
	const relation = await prisma.hydraRelation.findUnique({
		where: { id: hydraRelationId },
		select: {
			network: true,
			LocalHotWallet: {
				select: {
					PaymentSource: {
						select: {
							network: true,
							PaymentSourceConfig: { select: { rpcProviderApiKey: true } },
						},
					},
				},
			},
			Heads: {
				where: {
					OR: [
						{ status: HydraHeadStatus.Final },
						{ status: { in: [...SETTLING_HYDRA_HEAD_STATUSES] }, retiredAt: null },
					],
				},
				select: {
					id: true,
					status: true,
					headIdentifier: true,
					fanoutTxHash: true,
					reconciliationCompletedAt: true,
					latestSnapshotNumber: true,
					contestGapSince: true,
					contestWatchIssueSince: true,
				},
			},
		},
	});
	if (!relation) throw createHttpError(404, 'Hydra relation not found');
	if (relation.Heads.length === 0) {
		return {
			network: relation.network,
			fanoutTxHashByHeadId: new Map(),
			settlingHeadEvidenceByHeadId: new Map(),
		};
	}
	if (relation.LocalHotWallet.PaymentSource.network !== relation.network) {
		throw createHttpError(409, 'Hydra relation and observer payment source use different networks');
	}
	const rpcProviderApiKey = relation.LocalHotWallet.PaymentSource.PaymentSourceConfig?.rpcProviderApiKey;
	if (!rpcProviderApiKey) throw createHttpError(503, 'Cannot independently re-confirm previous Hydra head state');

	const fanoutTxHashByHeadId = new Map<string, string>();
	const settlingHeadEvidenceByHeadId = new Map<string, VerifiedSettlingHeadEvidence>();
	const observer = getBlockfrostInstance(relation.network, rpcProviderApiKey);

	for (const head of relation.Heads) {
		if (head.status === HydraHeadStatus.Final) {
			if (
				head.reconciliationCompletedAt == null ||
				head.fanoutTxHash == null ||
				!/^[0-9a-f]{64}$/.test(head.fanoutTxHash) ||
				fanoutTxHashByHeadId.has(head.id)
			) {
				throw createHttpError(
					409,
					'Previous Hydra head fanout is not independently confirmed or its L2 state is not fully adopted',
				);
			}
			let result: Awaited<ReturnType<typeof lookupConfirmedChainTx>>;
			try {
				result = await lookupConfirmedChainTx({
					network: relation.network,
					rpcProviderApiKey,
					txHash: head.fanoutTxHash,
					requiredConfirmations: CONFIG.BLOCK_CONFIRMATIONS_THRESHOLD,
				});
			} catch {
				throw createHttpError(503, 'Cannot independently re-confirm previous Hydra fanout');
			}
			if (result === 'transient-error') {
				throw createHttpError(503, 'Cannot independently re-confirm previous Hydra fanout');
			}
			if (result !== 'confirmed-valid') {
				throw createHttpError(409, 'Previous Hydra head fanout is no longer durably confirmed on L1');
			}
			fanoutTxHashByHeadId.set(head.id, head.fanoutTxHash);
			continue;
		}

		if (!isSettlingHydraHeadStatus(head.status)) continue;

		if (head.headIdentifier == null || settlingHeadEvidenceByHeadId.has(head.id)) {
			throw createHttpError(409, 'Previous settling Hydra head has no verified on-chain identifier');
		}
		if (head.contestGapSince != null || head.contestWatchIssueSince != null) {
			throw createHttpError(409, 'Previous settling Hydra head has an unresolved contest-watch issue or gap');
		}

		let observation: Awaited<ReturnType<typeof observeHydraHeadSettlementOnChain>>;
		try {
			observation = await observeHydraHeadSettlementOnChain({
				observer,
				headId: head.headIdentifier,
			});
		} catch (error) {
			if (error instanceof HydraHeadInitObservationError) {
				throw createHttpError(503, 'Cannot independently verify settling Hydra head state on L1');
			}
			throw createHttpError(409, 'Previous settling Hydra head state could not be verified on L1');
		}

		if (observation.kind === 'open' || observation.kind === 'unknown') {
			throw createHttpError(409, 'Previous Hydra head is not confirmed Closed on L1 yet');
		}
		if (observation.kind === 'closed' && observation.snapshotNumber < head.latestSnapshotNumber) {
			throw createHttpError(
				409,
				'Previous Hydra head closed on an older snapshot on L1; wait for contestation before opening a replacement head',
			);
		}

		let confirmation: Awaited<ReturnType<typeof lookupConfirmedChainTx>>;
		try {
			confirmation = await lookupConfirmedChainTx({
				network: relation.network,
				rpcProviderApiKey,
				txHash: observation.latestTxHash,
				requiredConfirmations: CONFIG.BLOCK_CONFIRMATIONS_THRESHOLD,
			});
		} catch {
			throw createHttpError(503, 'Cannot independently re-confirm previous Hydra close transaction');
		}
		if (confirmation === 'transient-error') {
			throw createHttpError(503, 'Cannot independently re-confirm previous Hydra close transaction');
		}
		if (confirmation !== 'confirmed-valid') {
			throw createHttpError(409, 'Previous Hydra head close is not yet durably confirmed on L1');
		}

		settlingHeadEvidenceByHeadId.set(head.id, {
			headIdentifier: head.headIdentifier,
			latestSnapshotNumber: head.latestSnapshotNumber,
			verifiedTxHash: observation.latestTxHash,
		});
	}

	return {
		network: relation.network,
		fanoutTxHashByHeadId,
		settlingHeadEvidenceByHeadId,
	};
}
