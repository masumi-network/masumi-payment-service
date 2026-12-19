import { HydraHeadStatus, HydraHostStatus, Network } from '@/generated/prisma/client';
import {
	classifyBlockingHeadAction,
	computeHostMigrationReadiness,
	expectedHydraMigrationTarget,
	type HydraMigrationBlockingHead,
} from './migration-readiness';
import { DEFAULT_EXPECTED_HYDRA_VERSION, DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH } from './compatibility';

const EXPECTED_VERSION = '2.5.0-d72a30e6445006ad50510fc2a1a9358dc9cb163e';
const EXPECTED_CATALOGUE = 'sha256:b4d1c416d631d9375ad9590963d9269206f0373574837ab58fc1fcd3a460163f';
const OLD_VERSION = '2.4.1-099f5dd775d8640047d0074edef294c1b39a600d';
const OLD_CATALOGUE = 'sha256:5dad151a3623da9c04a981971763164a18b58c44ac18963a7df814a56eadc14a';

const EMPTY_IN_FLIGHT = { l2Transactions: 0, topups: 0, withdrawals: 0, closingHeads: 0 };

function makeHost(overrides: Partial<Parameters<typeof computeHostMigrationReadiness>[0]['host']> = {}) {
	return {
		id: 'host-1',
		name: 'preprod-1',
		network: Network.Preprod,
		status: HydraHostStatus.Active,
		hasAdminToken: true,
		hydraVersion: OLD_VERSION,
		scriptCatalogueHash: OLD_CATALOGUE,
		lastHealthAt: new Date('2026-12-18T10:00:00.000Z'),
		pausedAt: null,
		...overrides,
	};
}

function makeBlockingHead(overrides: Partial<HydraMigrationBlockingHead> = {}): HydraMigrationBlockingHead {
	return {
		id: 'head-1',
		headIdentifier: 'aa'.repeat(28),
		status: HydraHeadStatus.Open,
		isEnabled: true,
		isClosing: false,
		initTxHash: 'bb'.repeat(32),
		contestationDeadline: null,
		walletAddress: 'addr_test1qq',
		recommendedAction: 'close',
		hasReplacementHead: false,
		canOpenReplacementHead: false,
		replacementHeadBlockerReason: null,
		...overrides,
	};
}

describe('expectedHydraMigrationTarget', () => {
	it('always targets the reviewed release and reports no stale pins when env is unset or matches', () => {
		expect(expectedHydraMigrationTarget({})).toEqual({
			expectedHydraVersion: DEFAULT_EXPECTED_HYDRA_VERSION,
			expectedScriptCatalogueHash: DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH,
			staleEnvPins: [],
		});
		expect(
			expectedHydraMigrationTarget({
				HYDRA_EXPECTED_VERSION: ` ${DEFAULT_EXPECTED_HYDRA_VERSION} `,
				HYDRA_EXPECTED_SCRIPT_CATALOGUE_HASH: DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH.toUpperCase(),
			}),
		).toEqual({
			expectedHydraVersion: DEFAULT_EXPECTED_HYDRA_VERSION,
			expectedScriptCatalogueHash: DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH,
			staleEnvPins: [],
		});
	});

	it('ignores stale env overrides and flags them in staleEnvPins', () => {
		expect(
			expectedHydraMigrationTarget({
				HYDRA_EXPECTED_VERSION: OLD_VERSION,
				HYDRA_EXPECTED_SCRIPT_CATALOGUE_HASH: OLD_CATALOGUE,
			}),
		).toEqual({
			expectedHydraVersion: DEFAULT_EXPECTED_HYDRA_VERSION,
			expectedScriptCatalogueHash: DEFAULT_EXPECTED_SCRIPT_CATALOGUE_HASH,
			staleEnvPins: ['HYDRA_EXPECTED_VERSION', 'HYDRA_EXPECTED_SCRIPT_CATALOGUE_HASH'],
		});
	});
});

describe('classifyBlockingHeadAction', () => {
	it('recommends close for an enabled Open head with verified initTxHash', () => {
		expect(
			classifyBlockingHeadAction({
				status: HydraHeadStatus.Open,
				isEnabled: true,
				isClosing: false,
				initTxHash: 'aa'.repeat(32),
			}),
		).toBe('close');
	});

	it('recommends wait when an Open head is already closing or Closed / FanningOut', () => {
		expect(
			classifyBlockingHeadAction({
				status: HydraHeadStatus.Open,
				isEnabled: true,
				isClosing: true,
				initTxHash: 'aa'.repeat(32),
			}),
		).toBe('wait');
		expect(
			classifyBlockingHeadAction({
				status: HydraHeadStatus.Closed,
				isEnabled: true,
				isClosing: true,
				initTxHash: 'aa'.repeat(32),
			}),
		).toBe('wait');
		expect(
			classifyBlockingHeadAction({
				status: HydraHeadStatus.FanningOut,
				isEnabled: true,
				isClosing: true,
				initTxHash: 'aa'.repeat(32),
			}),
		).toBe('wait');
	});

	it('recommends fanout for an enabled FanoutPossible head', () => {
		expect(
			classifyBlockingHeadAction({
				status: HydraHeadStatus.FanoutPossible,
				isEnabled: true,
				isClosing: true,
				initTxHash: 'aa'.repeat(32),
			}),
		).toBe('fanout');
	});

	it('recommends inspect for disabled, unverified-init, Initializing, or disconnected heads', () => {
		expect(
			classifyBlockingHeadAction({
				status: HydraHeadStatus.Open,
				isEnabled: false,
				isClosing: false,
				initTxHash: 'aa'.repeat(32),
			}),
		).toBe('inspect');
		expect(
			classifyBlockingHeadAction({
				status: HydraHeadStatus.Open,
				isEnabled: true,
				isClosing: false,
				initTxHash: null,
			}),
		).toBe('inspect');
		expect(
			classifyBlockingHeadAction({
				status: HydraHeadStatus.Initializing,
				isEnabled: true,
				isClosing: false,
				initTxHash: null,
			}),
		).toBe('inspect');
	});
});

describe('computeHostMigrationReadiness', () => {
	it('reports needs_probe and does not claim migration is needed before the first probe', () => {
		const readiness = computeHostMigrationReadiness({
			host: makeHost({ hydraVersion: null, scriptCatalogueHash: null, lastHealthAt: null }),
			expectedHydraVersion: EXPECTED_VERSION,
			expectedScriptCatalogueHash: EXPECTED_CATALOGUE,
			pausePhase: 'Active',
			inFlight: EMPTY_IN_FLIGHT,
			blockingHeads: [],
			openInvites: 0,
		});
		expect(readiness.neverProbed).toBe(true);
		expect(readiness.needsMigration).toBe(false);
		expect(readiness.stage).toBe('needs_probe');
		expect(readiness.readyToPause).toBe(false);
		expect(readiness.readyToRedeploy).toBe(false);
	});

	it('reports blocked_by_heads when an older Host still has open or settling heads', () => {
		const readiness = computeHostMigrationReadiness({
			host: makeHost(),
			expectedHydraVersion: EXPECTED_VERSION,
			expectedScriptCatalogueHash: EXPECTED_CATALOGUE,
			pausePhase: 'Active',
			inFlight: EMPTY_IN_FLIGHT,
			blockingHeads: [makeBlockingHead()],
			openInvites: 1,
		});
		expect(readiness.needsMigration).toBe(true);
		expect(readiness.stage).toBe('blocked_by_heads');
		expect(readiness.readyToPause).toBe(false);
		expect(readiness.readyToRedeploy).toBe(false);
		expect(readiness.openInvites).toBe(1);
	});

	it('reports blocked_by_work when heads are settled but a top-up, withdrawal, or L2 tx is still pending', () => {
		const readiness = computeHostMigrationReadiness({
			host: makeHost(),
			expectedHydraVersion: EXPECTED_VERSION,
			expectedScriptCatalogueHash: EXPECTED_CATALOGUE,
			pausePhase: 'Active',
			inFlight: { ...EMPTY_IN_FLIGHT, topups: 1 },
			blockingHeads: [],
			openInvites: 0,
		});
		expect(readiness.stage).toBe('blocked_by_work');
		expect(readiness.readyToPause).toBe(false);
		expect(readiness.readyToRedeploy).toBe(false);
	});

	it('reports ready_to_pause when blockers are zero, Host is active, and admin token is stored', () => {
		const readiness = computeHostMigrationReadiness({
			host: makeHost(),
			expectedHydraVersion: EXPECTED_VERSION,
			expectedScriptCatalogueHash: EXPECTED_CATALOGUE,
			pausePhase: 'Active',
			inFlight: EMPTY_IN_FLIGHT,
			blockingHeads: [],
			openInvites: 0,
		});
		expect(readiness.stage).toBe('ready_to_pause');
		expect(readiness.readyToPause).toBe(true);
		expect(readiness.readyToRedeploy).toBe(false);
		expect(readiness.clearsScriptsTxIdsOnPreprod).toBe(true);
	});

	it('keeps readyToPause false when the Host lacks an admin token', () => {
		const readiness = computeHostMigrationReadiness({
			host: makeHost({ hasAdminToken: false }),
			expectedHydraVersion: EXPECTED_VERSION,
			expectedScriptCatalogueHash: EXPECTED_CATALOGUE,
			pausePhase: 'Active',
			inFlight: EMPTY_IN_FLIGHT,
			blockingHeads: [],
			openInvites: 0,
		});
		expect(readiness.stage).toBe('ready_to_pause');
		expect(readiness.readyToPause).toBe(false);
	});

	it('tracks pausing -> ready_to_redeploy -> verify_after_redeploy -> up_to_date', () => {
		const pausing = computeHostMigrationReadiness({
			host: makeHost({ pausedAt: new Date('2026-12-18T10:05:00.000Z') }),
			expectedHydraVersion: EXPECTED_VERSION,
			expectedScriptCatalogueHash: EXPECTED_CATALOGUE,
			pausePhase: 'Stopping',
			inFlight: EMPTY_IN_FLIGHT,
			blockingHeads: [],
			openInvites: 0,
		});
		expect(pausing.stage).toBe('pausing');
		expect(pausing.readyToRedeploy).toBe(false);

		const readyToRedeploy = computeHostMigrationReadiness({
			host: makeHost({ pausedAt: new Date('2026-12-18T10:05:00.000Z') }),
			expectedHydraVersion: EXPECTED_VERSION,
			expectedScriptCatalogueHash: EXPECTED_CATALOGUE,
			pausePhase: 'Paused',
			inFlight: EMPTY_IN_FLIGHT,
			blockingHeads: [],
			openInvites: 0,
		});
		expect(readyToRedeploy.stage).toBe('ready_to_redeploy');
		expect(readyToRedeploy.readyToRedeploy).toBe(true);

		const verifyAfterRedeploy = computeHostMigrationReadiness({
			host: makeHost({
				hydraVersion: EXPECTED_VERSION,
				scriptCatalogueHash: EXPECTED_CATALOGUE,
				pausedAt: new Date('2026-12-18T10:05:00.000Z'),
			}),
			expectedHydraVersion: EXPECTED_VERSION,
			expectedScriptCatalogueHash: EXPECTED_CATALOGUE,
			pausePhase: 'Paused',
			inFlight: EMPTY_IN_FLIGHT,
			blockingHeads: [],
			openInvites: 0,
		});
		expect(verifyAfterRedeploy.needsMigration).toBe(false);
		expect(verifyAfterRedeploy.stage).toBe('verify_after_redeploy');
		expect(verifyAfterRedeploy.canResume).toBe(true);

		const upToDate = computeHostMigrationReadiness({
			host: makeHost({
				network: Network.Mainnet,
				hydraVersion: EXPECTED_VERSION,
				scriptCatalogueHash: EXPECTED_CATALOGUE,
				pausedAt: null,
			}),
			expectedHydraVersion: EXPECTED_VERSION,
			expectedScriptCatalogueHash: EXPECTED_CATALOGUE,
			pausePhase: 'Active',
			inFlight: EMPTY_IN_FLIGHT,
			blockingHeads: [],
			openInvites: 0,
		});
		expect(upToDate.needsMigration).toBe(false);
		expect(upToDate.stage).toBe('up_to_date');
		expect(upToDate.canResume).toBe(false);
		expect(upToDate.clearsScriptsTxIdsOnPreprod).toBe(false);
	});
});
