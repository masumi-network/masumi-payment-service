/**
 * Automated migration readiness endpoint for Hydra Hosts.
 *
 * Evaluates whether each connected Hydra Host matches this payment service's
 * expected Hydra release and lists every blocker (open heads, in-flight work,
 * pause phase) before an in-place Host redeploy.
 */

import { adminAuthenticatedEndpointFactory, type AuthContext } from '@masumi/payment-core/auth';
import { checkIsAllowedNetworkOrThrowUnauthorized } from '@masumi/payment-core/auth-middleware';
import { z } from '@masumi/payment-core/zod';
import { HydraHeadStatus, HydraHostStatus, Network } from '@/generated/prisma/client';
import { readHydraHostNetwork } from '@/services/hydra-host/registry';
import { getHydraHostMigrationReadiness } from '@/services/hydra-host/migration-readiness';

export const hydraMigrationBlockingHeadSchema = z
	.object({
		id: z.string(),
		headIdentifier: z.string().nullable(),
		status: z.nativeEnum(HydraHeadStatus),
		isEnabled: z.boolean(),
		isClosing: z.boolean(),
		initTxHash: z.string().nullable(),
		contestationDeadline: z.string().nullable(),
		walletAddress: z.string().nullable(),
		recommendedAction: z.enum(['close', 'fanout', 'wait', 'inspect']),
		hasReplacementHead: z.boolean(),
		canOpenReplacementHead: z.boolean(),
		replacementHeadBlockerReason: z.string().nullable(),
	})
	.openapi('HydraMigrationBlockingHead');

export const hydraHostMigrationReadinessSchema = z
	.object({
		hostId: z.string(),
		hostName: z.string(),
		network: z.nativeEnum(Network),
		hostStatus: z.nativeEnum(HydraHostStatus),
		hasAdminToken: z.boolean(),
		isDrainingNewHeads: z.boolean(),
		currentHydraVersion: z.string().nullable(),
		expectedHydraVersion: z.string(),
		currentScriptCatalogueHash: z.string().nullable(),
		expectedScriptCatalogueHash: z.string(),
		versionMatches: z.boolean(),
		scriptCatalogueMatches: z.boolean(),
		neverProbed: z.boolean(),
		needsMigration: z.boolean(),
		stage: z.enum([
			'up_to_date',
			'needs_probe',
			'blocked_by_heads',
			'blocked_by_work',
			'ready_to_pause',
			'pausing',
			'ready_to_redeploy',
			'verify_after_redeploy',
		]),
		pausePhase: z.enum(['Active', 'Draining', 'Stopping', 'Paused']),
		pausedAt: z.string().nullable(),
		inFlight: z.object({
			l2Transactions: z.number().int(),
			topups: z.number().int(),
			withdrawals: z.number().int(),
			closingHeads: z.number().int(),
		}),
		blockingHeads: z.array(hydraMigrationBlockingHeadSchema),
		openInvites: z.number().int(),
		readyToPause: z.boolean(),
		readyToRedeploy: z.boolean(),
		canResume: z.boolean(),
		clearsScriptsTxIdsOnPreprod: z.boolean(),
	})
	.openapi('HydraHostMigrationReadiness');

export const hydraHostMigrationReadinessInput = z.object({
	id: z.string().optional().describe('Restrict to one Hydra Host id'),
	network: z.nativeEnum(Network).optional().describe('Restrict to one network'),
});

export const hydraHostMigrationReadinessOutput = z.object({
	expectedHydraVersion: z.string(),
	expectedScriptCatalogueHash: z.string(),
	staleEnvPins: z.array(z.string()),
	hostsNeedingMigration: z.number().int(),
	hosts: z.array(hydraHostMigrationReadinessSchema),
});

export const hydraHostMigrationReadinessGet = adminAuthenticatedEndpointFactory.build({
	method: 'get',
	input: hydraHostMigrationReadinessInput,
	output: hydraHostMigrationReadinessOutput,
	handler: async ({ input, ctx }: { input: z.infer<typeof hydraHostMigrationReadinessInput>; ctx: AuthContext }) => {
		if (input.id) {
			const hostNetwork = await readHydraHostNetwork(input.id);
			await checkIsAllowedNetworkOrThrowUnauthorized(ctx.networkLimit, hostNetwork);
			if (input.network && input.network !== hostNetwork) {
				return {
					...(await getHydraHostMigrationReadiness({ allowedNetworks: [] })),
				};
			}
			return getHydraHostMigrationReadiness({ allowedNetworks: [hostNetwork], hostId: input.id });
		}
		const allowedNetworks = input.network
			? ctx.networkLimit.filter((network) => network === input.network)
			: ctx.networkLimit;
		return getHydraHostMigrationReadiness({ allowedNetworks });
	},
});
