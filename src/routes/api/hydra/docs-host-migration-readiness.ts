// OpenAPI docs for Hydra Host automated migration readiness checks.
import { successResponse, type SwaggerRegistrarContext } from '@/utils/generator/swagger-generator/shared';
import {
	hydraHostMigrationReadinessInput,
	hydraHostMigrationReadinessOutput,
} from '@/routes/api/hydra/host/migration-readiness';
import {
	DEFAULT_EXPECTED_HYDRA_VERSION,
	DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH,
} from '@/services/hydra-host/compatibility';

const HOST_ID = 'cuid_v2_auto_generated';
const TAG = ['hydra'];

const READINESS_EXAMPLE = {
	expectedHydraVersion: DEFAULT_EXPECTED_HYDRA_VERSION,
	expectedScriptCatalogueHash: DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH,
	staleEnvPins: [],
	hostsNeedingMigration: 1,
	hosts: [
		{
			hostId: HOST_ID,
			hostName: 'preprod-1',
			network: 'Preprod',
			hostStatus: 'Active',
			hasAdminToken: true,
			isDrainingNewHeads: false,
			currentHydraVersion: '2.4.1-099f5dd775d8640047d0074edef294c1b39a600d',
			expectedHydraVersion: DEFAULT_EXPECTED_HYDRA_VERSION,
			currentScriptCatalogueHash: 'sha256:5dad151a3623da9c04a981971763164a18b58c44ac18963a7df814a56eadc14a',
			expectedScriptCatalogueHash: DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH,
			versionMatches: false,
			scriptCatalogueMatches: false,
			neverProbed: false,
			needsMigration: true,
			stage: 'blocked_by_heads',
			pausePhase: 'Active',
			pausedAt: null,
			inFlight: { l2Transactions: 0, topups: 0, withdrawals: 0, closingHeads: 0 },
			blockingHeads: [
				{
					id: 'head_cuid_1',
					headIdentifier: '14fede3dd4ab7ac181c15286dadb448bafa9d297e1c29200d7301400',
					status: 'Open',
					isEnabled: true,
					isClosing: false,
					initTxHash: 'c327339a68a63cef92511c6ad62488c741a9303578b83cf0ffd8a65a7ac35260',
					contestationDeadline: null,
					walletAddress: 'addr_test1...',
					recommendedAction: 'close',
					hasReplacementHead: false,
					canOpenReplacementHead: false,
					replacementHeadBlockerReason: null,
				},
			],
			openInvites: 0,
			readyToPause: false,
			readyToRedeploy: false,
			canResume: false,
			clearsScriptsTxIdsOnPreprod: true,
		},
	],
};

export function registerHydraHostMigrationReadinessPaths({ registry, apiKeyAuth }: SwaggerRegistrarContext) {
	const secured = [{ [apiKeyAuth.name]: [] }];

	registry.registerPath({
		method: 'get',
		path: '/hydra/host/migration-readiness',
		summary: 'Check automated Hydra Host migration readiness. (admin access required)',
		description:
			'Compares each connected Hydra Host against this service’s reviewed Hydra release and reports blocking open heads, in-flight L2 work, open invites, pause phase, and whether the Host is ready to pause or redeploy in place.',
		tags: TAG,
		security: secured,
		request: { query: hydraHostMigrationReadinessInput },
		responses: {
			200: successResponse('Migration readiness summary', hydraHostMigrationReadinessOutput, READINESS_EXAMPLE),
			401: { description: 'Unauthorized' },
			404: { description: 'Hydra host not found' },
		},
	});
}
