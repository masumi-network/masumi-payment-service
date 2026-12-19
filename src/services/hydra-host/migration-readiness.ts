/**
 * Automated migration readiness check for Hydra Hosts.
 *
 * A Hydra protocol upgrade (e.g. 2.4.1 -> 2.5.0) changes the on-chain head and
 * deposit scripts, the KZG trusted setup, and the snapshot signature payload.
 * Any head still open when its Host upgrades becomes unusable on the new binary.
 *
 * This service evaluates each Host against the payment service's reviewed Hydra
 * release and live database/Host state so operators can see every blocker,
 * close and settle open heads, pause the Host, redeploy in place without
 * reconfiguring from scratch, and verify + resume once the new version is live.
 */

import createHttpError from 'http-errors';
import {
	HydraHeadStatus,
	HydraHostStatus,
	HydraInviteRole,
	HydraInviteStatus,
	Network,
} from '@/generated/prisma/client';
import { prisma } from '@masumi/payment-core/db';
import { DEFAULT_EXPECTED_HYDRA_VERSION, DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH } from './compatibility';
import { findPriorHeadBlocker, isSettlingHydraHeadStatus } from '@/routes/api/hydra/head/prior-head-blocker';
import { verifyPriorHydraFanouts } from '@/routes/api/hydra/head/prior-head-evidence';
import {
	countHostInFlight,
	getHydraHostPauseState,
	type HydraHostPauseInFlight,
	type HydraHostPausePhase,
} from './pause';

export type HydraHostMigrationStage =
	| 'up_to_date'
	| 'needs_probe'
	| 'blocked_by_heads'
	| 'blocked_by_work'
	| 'ready_to_pause'
	| 'pausing'
	| 'ready_to_redeploy'
	| 'verify_after_redeploy';

export type HydraBlockingHeadAction = 'close' | 'fanout' | 'wait' | 'inspect';

export type HydraMigrationBlockingHead = {
	id: string;
	headIdentifier: string | null;
	status: HydraHeadStatus;
	isEnabled: boolean;
	isClosing: boolean;
	initTxHash: string | null;
	contestationDeadline: string | null;
	walletAddress: string | null;
	recommendedAction: HydraBlockingHeadAction;
	hasReplacementHead: boolean;
	canOpenReplacementHead: boolean;
	replacementHeadBlockerReason: string | null;
};

export type HydraHostMigrationReadiness = {
	hostId: string;
	hostName: string;
	network: Network;
	hostStatus: HydraHostStatus;
	hasAdminToken: boolean;
	isDrainingNewHeads: boolean;
	currentHydraVersion: string | null;
	expectedHydraVersion: string;
	currentScriptCatalogueHash: string | null;
	expectedScriptCatalogueHash: string;
	versionMatches: boolean;
	scriptCatalogueMatches: boolean;
	neverProbed: boolean;
	needsMigration: boolean;
	stage: HydraHostMigrationStage;
	pausePhase: HydraHostPausePhase;
	pausedAt: string | null;
	inFlight: HydraHostPauseInFlight;
	blockingHeads: HydraMigrationBlockingHead[];
	openInvites: number;
	readyToPause: boolean;
	readyToRedeploy: boolean;
	canResume: boolean;
	clearsScriptsTxIdsOnPreprod: boolean;
};

export type HydraHostMigrationSummary = {
	expectedHydraVersion: string;
	expectedScriptCatalogueHash: string;
	staleEnvPins: string[];
	hostsNeedingMigration: number;
	hosts: HydraHostMigrationReadiness[];
};

const ALWAYS_BLOCKING_HEAD_STATUSES: HydraHeadStatus[] = [
	HydraHeadStatus.Initializing,
	HydraHeadStatus.Open,
	HydraHeadStatus.Closed,
	HydraHeadStatus.FanoutPossible,
	HydraHeadStatus.FanningOut,
];

const AMBIGUOUS_IF_IDENTIFIED_STATUSES: HydraHeadStatus[] = [
	HydraHeadStatus.Disconnected,
	HydraHeadStatus.Connected,
	HydraHeadStatus.Connecting,
];

export function expectedHydraMigrationTarget(env: NodeJS.ProcessEnv = process.env): {
	expectedHydraVersion: string;
	expectedScriptCatalogueHash: string;
	staleEnvPins: string[];
} {
	const staleEnvPins: string[] = [];
	const configuredVersion = env.HYDRA_EXPECTED_VERSION?.trim();
	if (configuredVersion && configuredVersion !== DEFAULT_EXPECTED_HYDRA_VERSION) {
		staleEnvPins.push('HYDRA_EXPECTED_VERSION');
	}
	const configuredCatalogueHash = env.HYDRA_EXPECTED_SCRIPT_CATALOGUE_HASH?.trim().toLowerCase();
	if (configuredCatalogueHash && configuredCatalogueHash !== DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH.toLowerCase()) {
		staleEnvPins.push('HYDRA_EXPECTED_SCRIPT_CATALOGUE_HASH');
	}
	return {
		expectedHydraVersion: DEFAULT_EXPECTED_HYDRA_VERSION,
		expectedScriptCatalogueHash: DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH,
		staleEnvPins,
	};
}

export function classifyBlockingHeadAction(head: {
	status: HydraHeadStatus;
	isEnabled: boolean;
	isClosing: boolean;
	initTxHash: string | null;
}): HydraBlockingHeadAction {
	if (head.status === HydraHeadStatus.Open && head.isClosing) return 'wait';
	if (head.status === HydraHeadStatus.Open && head.isEnabled && head.initTxHash !== null) return 'close';
	if (head.status === HydraHeadStatus.FanoutPossible && head.isEnabled) return 'fanout';
	if (head.status === HydraHeadStatus.Closed || head.status === HydraHeadStatus.FanningOut) return 'wait';
	return 'inspect';
}

export function computeHostMigrationReadiness(input: {
	host: {
		id: string;
		name: string;
		network: Network;
		status: HydraHostStatus;
		hasAdminToken: boolean;
		hydraVersion: string | null;
		scriptCatalogueHash: string | null;
		lastHealthAt: Date | null;
		pausedAt: Date | null;
	};
	expectedHydraVersion: string;
	expectedScriptCatalogueHash: string;
	pausePhase: HydraHostPausePhase;
	inFlight: HydraHostPauseInFlight;
	blockingHeads: HydraMigrationBlockingHead[];
	openInvites: number;
}): HydraHostMigrationReadiness {
	const { host, expectedHydraVersion, expectedScriptCatalogueHash, pausePhase, inFlight, blockingHeads, openInvites } =
		input;

	const neverProbed = host.lastHealthAt === null && host.hydraVersion === null && host.scriptCatalogueHash === null;
	const versionMatches = host.hydraVersion === expectedHydraVersion;
	const scriptCatalogueMatches =
		host.scriptCatalogueHash !== null &&
		host.scriptCatalogueHash.toLowerCase() === expectedScriptCatalogueHash.toLowerCase();
	const needsMigration = !neverProbed && (!versionMatches || !scriptCatalogueMatches);

	const hasBlockingWork = inFlight.l2Transactions > 0 || inFlight.topups > 0 || inFlight.withdrawals > 0;
	const hasNoBlockers = blockingHeads.length === 0 && !hasBlockingWork;

	let stage: HydraHostMigrationStage;
	if (neverProbed) {
		stage = 'needs_probe';
	} else if (!needsMigration) {
		stage = pausePhase !== 'Active' ? 'verify_after_redeploy' : 'up_to_date';
	} else if (blockingHeads.length > 0) {
		stage = 'blocked_by_heads';
	} else if (hasBlockingWork) {
		stage = 'blocked_by_work';
	} else if (pausePhase === 'Paused') {
		stage = 'ready_to_redeploy';
	} else if (pausePhase === 'Draining' || pausePhase === 'Stopping') {
		stage = 'pausing';
	} else {
		stage = 'ready_to_pause';
	}

	return {
		hostId: host.id,
		hostName: host.name,
		network: host.network,
		hostStatus: host.status,
		hasAdminToken: host.hasAdminToken,
		isDrainingNewHeads: host.status === HydraHostStatus.Draining,
		currentHydraVersion: host.hydraVersion,
		expectedHydraVersion,
		currentScriptCatalogueHash: host.scriptCatalogueHash,
		expectedScriptCatalogueHash,
		versionMatches,
		scriptCatalogueMatches,
		neverProbed,
		needsMigration,
		stage,
		pausePhase,
		pausedAt: host.pausedAt?.toISOString() ?? null,
		inFlight,
		blockingHeads,
		openInvites,
		readyToPause: needsMigration && hasNoBlockers && pausePhase === 'Active' && host.hasAdminToken,
		readyToRedeploy: needsMigration && hasNoBlockers && pausePhase === 'Paused',
		canResume: !neverProbed && !needsMigration && pausePhase !== 'Active' && host.hasAdminToken,
		clearsScriptsTxIdsOnPreprod: host.network === Network.Preprod,
	};
}

async function evaluateHostReadiness(
	host: {
		id: string;
		name: string;
		network: Network;
		status: HydraHostStatus;
		encryptedAdminToken: string | null;
		hydraVersion: string | null;
		scriptCatalogueHash: string | null;
		lastHealthAt: Date | null;
		pausedAt: Date | null;
	},
	target: { expectedHydraVersion: string; expectedScriptCatalogueHash: string },
): Promise<HydraHostMigrationReadiness> {
	const [blockingHeadRows, inFlight, openInvites, pausePhase] = await Promise.all([
		prisma.hydraHead.findMany({
			where: {
				LocalParticipant: { hydraHostId: host.id },
				retiredAt: null,
				OR: [
					{ status: { in: ALWAYS_BLOCKING_HEAD_STATUSES } },
					{
						status: { in: AMBIGUOUS_IF_IDENTIFIED_STATUSES },
						headIdentifier: { not: null },
					},
				],
			},
			select: {
				id: true,
				hydraRelationId: true,
				headIdentifier: true,
				status: true,
				isEnabled: true,
				isClosing: true,
				initTxHash: true,
				contestationDeadline: true,
				contestGapSince: true,
				contestWatchIssueSince: true,
				LocalParticipant: {
					select: {
						Wallet: { select: { walletAddress: true } },
					},
				},
			},
			orderBy: [{ createdAt: 'asc' }],
		}),
		countHostInFlight(host.id),
		prisma.hydraHeadInvite.count({
			where: {
				hydraHostId: host.id,
				OR: [
					{ role: HydraInviteRole.Issuer, status: HydraInviteStatus.Issued },
					{
						role: HydraInviteRole.Redeemer,
						status: { in: [HydraInviteStatus.Redeemed, HydraInviteStatus.Started] },
						redeemedAt: { not: null },
					},
				],
			},
		}),
		// Only query live Host node health when a pause is actually active, so
		// unpaused fleet polls hit Postgres alone without N HTTP probes.
		host.pausedAt !== null
			? getHydraHostPauseState(host.id).then((state) => state.phase)
			: Promise.resolve<HydraHostPausePhase>('Active'),
	]);

	const relationReplacementCheck = new Map<
		string,
		Promise<{ hasReplacementHead: boolean; canOpenReplacementHead: boolean; reason: string | null }>
	>();
	const checkRelationReplacement = (hydraRelationId: string) => {
		let pending = relationReplacementCheck.get(hydraRelationId);
		if (!pending) {
			pending = (async () => {
				const blocker = await findPriorHeadBlocker(prisma, { id: hydraRelationId });
				if (blocker?.kind === 'live') {
					return { hasReplacementHead: true, canOpenReplacementHead: false, reason: null };
				}
				if (blocker?.kind === 'settling') {
					return { hasReplacementHead: false, canOpenReplacementHead: false, reason: blocker.reason };
				}
				if (blocker?.kind === 'unsettled') {
					return {
						hasReplacementHead: false,
						canOpenReplacementHead: false,
						reason: 'a previous Final head on this pair is not yet reconciled',
					};
				}
				if (blocker?.kind === 'handoffs') {
					return {
						hasReplacementHead: false,
						canOpenReplacementHead: false,
						reason: 'a previous head on this pair still has unadopted L1 handoffs',
					};
				}
				try {
					await verifyPriorHydraFanouts(hydraRelationId);
					return { hasReplacementHead: false, canOpenReplacementHead: true, reason: null };
				} catch (error) {
					const reason = createHttpError.isHttpError(error)
						? error.message
						: 'L1 close confirmation could not be verified yet';
					return { hasReplacementHead: false, canOpenReplacementHead: false, reason };
				}
			})();
			relationReplacementCheck.set(hydraRelationId, pending);
		}
		return pending;
	};

	const blockingHeads: HydraMigrationBlockingHead[] = await Promise.all(
		blockingHeadRows.map(async (row) => {
			let hasReplacementHead = false;
			let canOpenReplacementHead = false;
			let replacementHeadBlockerReason: string | null = null;
			if (isSettlingHydraHeadStatus(row.status)) {
				const replacement = await checkRelationReplacement(row.hydraRelationId);
				hasReplacementHead = replacement.hasReplacementHead;
				canOpenReplacementHead = replacement.canOpenReplacementHead;
				replacementHeadBlockerReason = replacement.reason;
			}
			return {
				id: row.id,
				headIdentifier: row.headIdentifier,
				status: row.status,
				isEnabled: row.isEnabled,
				isClosing: row.isClosing,
				initTxHash: row.initTxHash,
				contestationDeadline: row.contestationDeadline?.toISOString() ?? null,
				walletAddress: row.LocalParticipant?.Wallet?.walletAddress ?? null,
				recommendedAction: classifyBlockingHeadAction(row),
				hasReplacementHead,
				canOpenReplacementHead,
				replacementHeadBlockerReason,
			};
		}),
	);

	return computeHostMigrationReadiness({
		host: {
			id: host.id,
			name: host.name,
			network: host.network,
			status: host.status,
			hasAdminToken: host.encryptedAdminToken !== null,
			hydraVersion: host.hydraVersion,
			scriptCatalogueHash: host.scriptCatalogueHash,
			lastHealthAt: host.lastHealthAt,
			pausedAt: host.pausedAt,
		},
		expectedHydraVersion: target.expectedHydraVersion,
		expectedScriptCatalogueHash: target.expectedScriptCatalogueHash,
		pausePhase,
		inFlight,
		blockingHeads,
		openInvites,
	});
}

export async function getHydraHostMigrationReadiness(options: {
	allowedNetworks: Network[];
	hostId?: string;
}): Promise<HydraHostMigrationSummary> {
	const target = expectedHydraMigrationTarget();
	if (options.allowedNetworks.length === 0) {
		return { ...target, hostsNeedingMigration: 0, hosts: [] };
	}

	const hostRows = await prisma.hydraHost.findMany({
		where: {
			network: { in: options.allowedNetworks },
			...(options.hostId ? { id: options.hostId } : {}),
		},
		select: {
			id: true,
			name: true,
			network: true,
			status: true,
			encryptedAdminToken: true,
			hydraVersion: true,
			scriptCatalogueHash: true,
			lastHealthAt: true,
			pausedAt: true,
		},
		orderBy: [{ network: 'asc' }, { name: 'asc' }],
	});

	if (options.hostId && hostRows.length === 0) {
		throw createHttpError(404, 'hydra host not found');
	}

	const hosts = await Promise.all(hostRows.map((host) => evaluateHostReadiness(host, target)));
	const hostsNeedingMigration = hosts.filter(
		(host) => host.needsMigration && host.hostStatus !== HydraHostStatus.Disabled,
	).length;

	return {
		...target,
		hostsNeedingMigration,
		hosts,
	};
}
