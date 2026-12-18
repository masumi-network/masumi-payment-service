// OpenAPI docs for Hydra routes. Node funding docs live in docs-node-funding.ts,
// withdrawal and consolidation docs in docs-withdraw.ts.
import { registerHydraNodeFundingPaths } from './docs-node-funding';
import { registerHydraWithdrawPaths } from './docs-withdraw';
import { registerHydraSnapshotRoundPaths } from './docs-snapshot-round';
import { registerHydraL2ReservationPaths } from './docs-l2-reservations';
import { registerHydraHostPausePaths } from './docs-host-pause';
import { registerHydraHostMigrationReadinessPaths } from './docs-host-migration-readiness';
import { successResponse, type SwaggerRegistrarContext } from '@/utils/generator/swagger-generator/shared';
import { EXPECTED_MAX_TX_SIZE } from '@/lib/hydra/hydra/params-drift';
import {
	getHeadSchemaInput,
	getHeadSchemaOutput,
	updateHeadSchemaInput,
	updateHeadSchemaOutput,
	headBalanceSchemaInput,
	headBalanceSchemaOutput,
	listHeadErrorsSchemaInput,
	listHeadErrorsSchemaOutput,
	clearHeadErrorsSchemaInput,
	clearHeadErrorsSchemaOutput,
} from '@/routes/api/hydra/head';
import { lifecycleInput, lifecycleOutput } from '@/routes/api/hydra/head/lifecycle';
import { commitInput, commitOutput } from '@/routes/api/hydra/head/commit';
import { closeHeadInput } from '@/routes/api/hydra/head/settlement';
import {
	topupInput,
	topupOutput,
	listTopupsInput,
	listTopupsOutput,
	recoverTopupInput,
	recoverTopupOutput,
} from '@/routes/api/hydra/head/topup';
import { headConnectionSchemaInput, headConnectionSchemaOutput } from '@/routes/api/hydra/head/observability';
import { listHeadTransactionsInput, listHeadTransactionsOutput } from '@/routes/api/hydra/head/transactions';
import {
	listHydraLowBalanceRulesSchemaInput,
	listHydraLowBalanceRulesSchemaOutput,
	setHydraLowBalanceRuleSchemaInput,
	setHydraLowBalanceRuleSchemaOutput,
	deleteHydraLowBalanceRuleSchemaInput,
	deleteHydraLowBalanceRuleSchemaOutput,
} from '@/routes/api/hydra/low-balance';
import {
	getLocalParticipantInput,
	getLocalParticipantOutput,
	revealParticipantKeysInput,
	revealParticipantKeysOutput,
	deleteLocalParticipantInput,
	deleteLocalParticipantOutput,
	getRemoteParticipantInput,
	getRemoteParticipantOutput,
	deleteRemoteParticipantInput,
	deleteRemoteParticipantOutput,
} from '@/routes/api/hydra/participant';
import {
	getRelationSchemaInput,
	getRelationSchemaOutput,
	deleteRelationSchemaInput,
	deleteRelationSchemaOutput,
} from '@/routes/api/hydra/relation';
import {
	listWalletBaseSchemaInput,
	listWalletBaseSchemaOutput,
	ensureWalletBaseSchemaInput,
	ensureWalletBaseSchemaOutput,
} from '@/routes/api/hydra/wallet-base';
import {
	checkHydraHostSchemaInput,
	deleteHydraHostSchemaInput,
	deleteHydraHostSchemaOutput,
	hydraHostSchema,
	listHydraHostsSchemaInput,
	listHydraHostsSchemaOutput,
	registerHydraHostSchemaInput,
	updateHydraHostSchemaInput,
} from '@/routes/api/hydra/host';
import {
	createInviteSchemaInput,
	createInviteSchemaOutput,
	deleteInviteSchemaInput,
	deleteInviteSchemaOutput,
	getInviteSchemaInput,
	getInviteSchemaOutput,
	previewInviteSchemaInput,
	previewInviteSchemaOutput,
	redeemInviteSchemaInput,
	redeemInviteSchemaOutput,
} from '@/routes/api/hydra/invite';

const HEAD_ID = 'cuid_v2_auto_generated';
const TAG = ['hydra'];
const jsonBody = (schema: Parameters<typeof successResponse>[1], example: unknown) => ({
	content: { 'application/json': { schema: schema.openapi({ example }) } },
});

export function registerHydraPaths({ registry, apiKeyAuth }: SwaggerRegistrarContext) {
	const secured = [{ [apiKeyAuth.name]: [] }];
	const unauthorized = { 401: { description: 'Unauthorized' } } as const;
	const notFound = { 404: { description: 'Hydra head not found' } } as const;

	// ---- invite ----
	registry.registerPath({
		method: 'get',
		path: '/hydra/invite',
		summary: 'List head invites. (admin access required)',
		description:
			'Invites this service has issued or redeemed. An issued invite holds a provisioned node and a peer port until it is redeemed, revoked or expires.',
		tags: TAG,
		security: secured,
		request: { query: getInviteSchemaInput },
		responses: { 200: successResponse('Head invites', getInviteSchemaOutput, { invites: [] }), ...unauthorized },
	});

	registry.registerPath({
		method: 'post',
		path: '/hydra/invite',
		summary: 'Mint a head invite. (admin access required)',
		description:
			"Provisions a node on a Hydra Host and signs its full public material with the given wallet, producing a code to hand a counterparty out of band. The node and its peer port are reserved from this moment and cannot be re-pointed, because --peer is fixed at boot — so an invite that is never redeemed must be revoked or left to expire. Redeeming it is what supplies the counterparty's material and lets the node start.",
		tags: TAG,
		security: secured,
		request: { body: jsonBody(createInviteSchemaInput, {}) },
		responses: {
			200: successResponse('Invite minted', createInviteSchemaOutput, {}),
			409: { description: 'No usable Hydra Host, or the host has no admin token' },
			...unauthorized,
		},
	});

	registry.registerPath({
		method: 'post',
		path: '/hydra/invite/preview',
		summary: 'Inspect an invite without acting on it. (admin access required)',
		description:
			'Decodes an invite code and reports whether its signature matches the wallet it claims to be from. Nothing is provisioned and no counterparty is contacted, so this is safe to call on an invite of unknown provenance. A false `signatureValid` is reported rather than thrown, because an operator looking at a forged invite is better served by being told so.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(previewInviteSchemaInput, {}) },
		responses: {
			200: successResponse('Invite contents', previewInviteSchemaOutput, {}),
			400: { description: 'Not a well-formed invite code' },
			...unauthorized,
		},
	});

	registry.registerPath({
		method: 'post',
		path: '/hydra/invite/redeem',
		summary: 'Redeem a counterparty invite. (admin access required)',
		description:
			"Requires an expected issuer wallet address, verifies the invite signature, provisions our node, sends our material to the issuer's Exchange Plane and records the head. The address comparison checks the operator's claim, not how they obtained it. Redemption spends a node and a peer port.",
		tags: TAG,
		security: secured,
		request: { body: jsonBody(redeemInviteSchemaInput, {}) },
		responses: {
			200: successResponse('Invite redeemed', redeemInviteSchemaOutput, {}),
			400: { description: 'Expected issuer wallet address is missing or does not match the invite' },
			409: { description: 'Wrong network, already redeemed, expired, or our own invite' },
			502: { description: "The counterparty's exchange plane refused or could not be reached" },
			...unauthorized,
		},
	});

	registry.registerPath({
		method: 'delete',
		path: '/hydra/invite',
		summary: 'Revoke an unredeemed invite. (admin access required)',
		description:
			'Stops the Host honouring the nonce and releases the node and peer port it reserved. Refused once redeemed: by then the reservation is a running node with a peer, and removing that is closing a head. Set `discardRedemption` to cancel a redemption this service could not adopt; its node is removed unless a head here claims it.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(deleteInviteSchemaInput, {}) },
		responses: {
			200: successResponse('Invite revoked', deleteInviteSchemaOutput, {}),
			409: { description: 'Already redeemed without discardRedemption, adopted meanwhile, or not an invite we issued' },
			502: { description: 'Revoked here, but the Host refused to remove the node or forget the redemption' },
			...unauthorized,
		},
	});

	// ---- host ----
	registry.registerPath({
		method: 'get',
		path: '/hydra/host',
		summary: 'List registered Hydra Hosts. (admin access required)',
		description:
			'Lists the Hydra Host deployments that can run hydra-node processes for this service. Tokens are never returned; `hasAdminToken` reports whether a Host can be provisioned on.',
		tags: TAG,
		security: secured,
		request: { query: listHydraHostsSchemaInput },
		responses: {
			200: successResponse('Registered hosts', listHydraHostsSchemaOutput, undefined),
			...unauthorized,
		},
	});

	registry.registerPath({
		method: 'post',
		path: '/hydra/host',
		summary: 'Register a Hydra Host. (admin access required)',
		description:
			'Registers a Hydra Host control plane. The user token grants runtime access to the proxied node API; the optional admin token additionally allows provisioning nodes on this Host. Both are stored encrypted and never returned.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(registerHydraHostSchemaInput, undefined) },
		responses: {
			200: successResponse('Registered host', hydraHostSchema, undefined),
			409: { description: 'A host for this network and base URL is already registered' },
			...unauthorized,
		},
	});

	registry.registerPath({
		method: 'patch',
		path: '/hydra/host',
		summary: 'Update a Hydra Host. (admin access required)',
		description:
			'Updates a Host label, status or tokens. Setting status to Draining keeps existing heads served while accepting no new placements, which matters because a head cannot be moved to another Host.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(updateHydraHostSchemaInput, undefined) },
		responses: {
			200: successResponse('Updated host', hydraHostSchema, undefined),
			404: { description: 'Hydra host not found' },
			...unauthorized,
		},
	});

	registry.registerPath({
		method: 'delete',
		path: '/hydra/host',
		summary: 'Remove a Hydra Host. (admin access required)',
		description:
			'Removes a Host registration. Refused while the Host still runs nodes, because their heads cannot be relocated.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(deleteHydraHostSchemaInput, undefined) },
		responses: {
			200: successResponse('Removed host', deleteHydraHostSchemaOutput, undefined),
			409: { description: 'Host still runs nodes' },
			404: { description: 'Hydra host not found' },
			...unauthorized,
		},
	});

	registry.registerPath({
		method: 'post',
		path: '/hydra/host/check',
		summary: 'Probe a Hydra Host and record its capabilities. (admin access required)',
		description:
			'Asks the Host which hydra-node version, script catalogue and ledger parameters it runs, and records the answer. A failed probe marks the Host Unreachable, which stops new placements without disturbing the heads already on it. Every check runs, and `lastHealthError` holds one failed check per line. A Host with no free node slots still passes: only a new placement needs a free slot.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(checkHydraHostSchemaInput, undefined) },
		responses: {
			200: successResponse('Host capabilities', hydraHostSchema, undefined),
			409: { description: 'Host has no admin token' },
			404: { description: 'Hydra host not found' },
			...unauthorized,
		},
	});

	// ---- wallet-base ----
	registry.registerPath({
		method: 'get',
		path: '/hydra/wallet-base',
		summary: 'List candidate wallets for Hydra participants. (admin access required)',
		description:
			'Lists the WalletBase entries eligible to back a Hydra participant, optionally filtered by network and payment source.',
		tags: TAG,
		security: secured,
		request: { query: listWalletBaseSchemaInput },
		responses: {
			200: successResponse('Candidate wallets', listWalletBaseSchemaOutput, { wallets: [] }),
			...unauthorized,
		},
	});
	registry.registerPath({
		method: 'post',
		path: '/hydra/wallet-base',
		summary: 'Ensure a WalletBase exists for a Hydra counterparty. (admin access required)',
		description:
			'Idempotently records a counterparty wallet (vkey + address) so it can be referenced as a remote Hydra participant.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(ensureWalletBaseSchemaInput, {}) },
		responses: {
			200: successResponse('WalletBase ensured', ensureWalletBaseSchemaOutput, {}),
			...unauthorized,
		},
	});

	// ---- relation ----
	registry.registerPath({
		method: 'get',
		path: '/hydra/relation',
		summary: 'List Hydra relations. (admin access required)',
		description: 'Lists the local↔remote wallet pairings that Hydra heads are created from.',
		tags: TAG,
		security: secured,
		request: { query: getRelationSchemaInput },
		responses: { 200: successResponse('Hydra relations', getRelationSchemaOutput, { relations: [] }), ...unauthorized },
	});
	registry.registerPath({
		method: 'delete',
		path: '/hydra/relation',
		summary: 'Delete a Hydra relation. (admin access required)',
		description: 'Deletes a relation that has no active (non-final) head.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(deleteRelationSchemaInput, { id: HEAD_ID }) },
		responses: {
			200: successResponse('Hydra relation deleted', deleteRelationSchemaOutput, { id: HEAD_ID, deleted: true }),
			...unauthorized,
			409: { description: 'Relation still has an active head' },
		},
	});

	// ---- head: CRUD ----
	registry.registerPath({
		method: 'get',
		path: '/hydra/head',
		summary: 'List or get Hydra heads. (admin access required)',
		description:
			'Lists Hydra heads with lifecycle status, participants and reconciliation state. Filter by id, relationId, status, or isEnabled.',
		tags: TAG,
		security: secured,
		request: { query: getHeadSchemaInput },
		responses: { 200: successResponse('Hydra heads', getHeadSchemaOutput, { heads: [] }), ...unauthorized },
	});
	registry.registerPath({
		method: 'patch',
		path: '/hydra/head',
		summary: 'Enable or disable a Hydra head. (admin access required)',
		description:
			'Enabling re-verifies the head/participants/InitTx on L1 before re-admitting it. Disabling drops its InitTx admission. A Closed or FanoutPossible head cannot be disabled while contest monitoring is required.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(updateHeadSchemaInput, { id: HEAD_ID, isEnabled: true }) },
		responses: {
			200: successResponse('Hydra head updated', updateHeadSchemaOutput, { id: HEAD_ID }),
			...unauthorized,
			...notFound,
			409: { description: 'The head is retired or requires contest monitoring' },
			502: { description: 'On-chain verification failed' },
			503: { description: 'Independent L1 evidence not yet available' },
		},
	});

	// ---- head: lifecycle ----
	// `close` is registered on its own below: it takes an extra acknowledgement
	// field the other two do not, and documenting it from this loop published a
	// body that could never close a head holding escrows.
	for (const action of ['init', 'fanout'] as const) {
		registry.registerPath({
			method: 'post',
			path: `/hydra/head/${action}`,
			summary: `Run the Hydra head ${action} lifecycle action. (admin access required)`,
			description: `Submits the ${action} transaction for the head through the local Hydra node.`,
			tags: TAG,
			security: secured,
			request: { body: jsonBody(lifecycleInput, { headId: HEAD_ID }) },
			responses: {
				200: successResponse(`Head ${action} result`, lifecycleOutput, { headId: HEAD_ID, status: 'Open' }),
				...unauthorized,
				...notFound,
				...(action === 'init'
					? {
							409: {
								description:
									'Head is disabled, is not Idle, has its Hydra Host paused, is opened by the counterparty, ' +
									`or its L2 ledger parameters are invalid or unsafe for fanout on current L1 (maxTxSize above ${EXPECTED_MAX_TX_SIZE})`,
							},
							400: { description: 'Invalid input, or the head has no local participant' },
							502: { description: 'The Hydra node could not be reached, or the InitTx could not be verified' },
							503: {
								description:
									'The node is behind the chain and did not post Init, current L1 protocol parameters could not be read, ' +
									'or independent L1 evidence is not available yet',
							},
							504: {
								description:
									'The node failed to post the InitTx, Init did not confirm in time, or its outcome waits on the node catching up',
							},
						}
					: {
							409: { description: `Head is not in a state that permits ${action}` },
							503: { description: 'The node is behind the chain and did not post the fanout' },
						}),
			},
		});
	}
	registry.registerPath({
		method: 'post',
		path: '/hydra/head/close',
		summary: 'Run the Hydra head close lifecycle action. (admin access required)',
		description:
			'Submits the close transaction for the head through the local Hydra node. Refused while the head still holds escrows or unconfirmed L2 work unless `acknowledgeActiveEscrows` is set, which accepts that those escrows move to L1 and must be collected there.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(closeHeadInput, { headId: HEAD_ID }) },
		responses: {
			200: successResponse('Head close result', lifecycleOutput, { headId: HEAD_ID, status: 'Closed' }),
			...unauthorized,
			...notFound,
			409: { description: 'Head is not in a state that permits close, or still holds active escrows' },
		},
	});
	registry.registerPath({
		method: 'post',
		path: '/hydra/head/commit',
		summary: 'Commit the local participant funds into the head. (admin access required)',
		description:
			"Funds the head from the local participant's own L1 wallet UTxOs: builds and validates the node's commit draft, signs it, and submits it to L1.",
		tags: TAG,
		security: secured,
		request: { body: jsonBody(commitInput, { headId: HEAD_ID, lovelace: '10000000' }) },
		responses: {
			200: successResponse('Commit result', commitOutput, { headId: HEAD_ID, committed: true, commitTxHash: null }),
			...unauthorized,
			...notFound,
			409: { description: 'Head not committable, or the local participant already committed' },
			502: { description: 'The node returned an unsafe or invalid commit draft' },
		},
	});
	registry.registerPath({
		method: 'post',
		path: '/hydra/head/topup',
		summary: 'Top up additional funds into an open head. (admin access required)',
		description:
			"Repeatable incremental commit into an already-Open head, reusing the same draft/validate/sign safety path as the initial commit. Each top-up is its own L1 deposit. With `exactAmount`, that amount is first carved into its own L1 UTxO and only that UTxO is deposited, so everything else in the wallet — an agent's registry NFT included — stays on L1; this is the way to top up from a mixed wallet. Without it, Hydra commits WHOLE UTxOs, so every wallet UTxO matching `assetFilter`/`assetUnit` goes into the head.",
		tags: TAG,
		security: secured,
		request: { body: jsonBody(topupInput, { headId: HEAD_ID, assetFilter: 'ada-only', exactAmount: '50000000' }) },
		responses: {
			// The endpoint answers once the top-up has a row and its first L1
			// transaction is signed; its progress is read from GET /hydra/head/topup.
			200: successResponse('Top-up accepted', topupOutput, { headId: HEAD_ID, accepted: true }),
			...unauthorized,
			...notFound,
			// What fails after the answer (the carve not confirming, the node
			// refusing the deposit) is reported against the top-up row and the
			// head's errors. These are decided before it.
			400: {
				description:
					'Head has no local participant, `exactAmount` is below the minimum a UTxO can hold, the wallet holds less than `exactAmount` on L1, or no wallet UTxO matches the filter',
			},
			409: {
				description:
					'Head not open, disabled, closing, on a paused Hydra Host, not yet identified on chain, or its node is still catching up; the wallet is busy with another transaction; or an earlier top-up is still being prepared, pending, or confirmed but not yet absorbed',
			},
			500: {
				description:
					'Preparing the top-up failed for another reason, such as a payment source without an RPC provider or an L1 read that failed',
			},
			502: {
				description:
					'No live connection to the head, the head could not be verified on chain, or the first L1 transaction could not be built',
			},
			503: { description: "The Hydra Host has not recently confirmed the node's chain state; retry shortly" },
			504: { description: 'The node did not answer while the deposit was drafted. Nothing was submitted on L1' },
		},
	});
	registerHydraWithdrawPaths({ registry, apiKeyAuth });
	registerHydraSnapshotRoundPaths({ registry, apiKeyAuth });
	registerHydraL2ReservationPaths({ registry, apiKeyAuth });
	registerHydraHostPausePaths({ registry, apiKeyAuth });
	registerHydraHostMigrationReadinessPaths({ registry, apiKeyAuth });
	registry.registerPath({
		method: 'get',
		path: '/hydra/head/balance',
		summary: "Read this node's own in-head balance. (admin access required)",
		description:
			"Reports the local participant's own funds currently inside the head (ADA + native tokens), aggregated per asset. Excludes the counterparty. Requires an open/connected head.",
		tags: TAG,
		security: secured,
		request: { query: headBalanceSchemaInput },
		responses: {
			200: successResponse('Own in-head balance', headBalanceSchemaOutput, {
				hydraHeadId: HEAD_ID,
				address: 'addr_test1...',
				connected: true,
				utxoCount: 1,
				unbackedLovelace: '0',
				hasUnbackedUtxos: false,
				l2MintedUtxoCount: 0,
				l2MintedLovelace: '0',
				l2MintChecked: true,
				balance: [{ unit: '', quantity: '10000000' }],
				spendableBalance: [{ unit: '', quantity: '10000000' }],
			}),
			...unauthorized,
			404: { description: 'Hydra head or its local participant wallet not found' },
		},
	});
	registry.registerPath({
		method: 'get',
		path: '/hydra/head/transactions',
		summary: "List a Hydra head's transactions. (admin access required)",
		description:
			'Every transaction recorded against this head, newest first: L1 for on-chain and L2 for inside the head. The head record itself carries only the Init, Close and Fanout hashes.',
		tags: TAG,
		security: secured,
		request: { query: listHeadTransactionsInput },
		responses: {
			200: successResponse('Hydra head transactions', listHeadTransactionsOutput, { transactions: [] }),
			...unauthorized,
			...notFound,
		},
	});
	registry.registerPath({
		method: 'get',
		path: '/hydra/head/topup',
		summary: 'List the deposits made into a head. (admin access required)',
		description:
			'Every top-up of this head, newest first, with the status of its L1 deposit. This is where a top-up is followed after POST /hydra/head/topup returns.',
		tags: TAG,
		security: secured,
		request: { query: listTopupsInput },
		responses: {
			200: successResponse('Head top-ups', listTopupsOutput, { topups: [] }),
			...unauthorized,
			...notFound,
		},
	});
	registry.registerPath({
		method: 'post',
		path: '/hydra/head/topup/recover',
		summary: 'Recover a deposit the head never absorbed. (admin access required)',
		description:
			'A hydra-node only considers a deposit while it is inside its window, so a deposit can confirm on L1 and never reach the head. This asks the node to return it to the wallet it came from; it is refused before the deposit deadline has passed. Without a live node (head closed, disabled or quarantined) the service posts the recover on L1 itself and the participant hot wallet pays the fee. After a prior attempt, the operator must inspect wallet, L1, and mempool and set acknowledgePendingRecoveryRisk. The server checks fresh L1 and node state, but cannot prove the earlier recovery is absent from the mempool.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(recoverTopupInput, { topupId: 'cuid_v2_auto_generated' }) },
		responses: {
			200: successResponse('Recovery request', recoverTopupOutput, {
				depositTxHash: 'a'.repeat(64),
				requested: true,
				reason: null,
			}),
			...unauthorized,
			...notFound,
			409: { description: 'The deposit is not recoverable yet, or has already been absorbed or recovered' },
			502: { description: 'The recover could not be built or submitted on L1' },
		},
	});
	registry.registerPath({
		method: 'get',
		path: '/hydra/head/connection',
		summary: "Read the state of this service's connection to the head's node. (admin access required)",
		description:
			'Whether a verified live session exists for this head, and what the node last reported. The first thing to read when a head is Open but L2 operations are failing.',
		tags: TAG,
		security: secured,
		request: { query: headConnectionSchemaInput },
		responses: {
			200: successResponse('Head connection', headConnectionSchemaOutput, { headId: HEAD_ID }),
			...unauthorized,
			...notFound,
		},
	});
	registry.registerPath({
		method: 'get',
		path: '/hydra/head/errors',
		summary: 'List recorded Hydra head errors. (admin access required)',
		description: 'Lists the most recent errors recorded for a head (lifecycle command failures, etc.).',
		tags: TAG,
		security: secured,
		request: { query: listHeadErrorsSchemaInput },
		responses: {
			200: successResponse('Hydra head errors', listHeadErrorsSchemaOutput, { errors: [] }),
			...unauthorized,
			...notFound,
		},
	});
	registry.registerPath({
		method: 'delete',
		path: '/hydra/head/errors',
		summary: 'Clear the recorded errors for a head. (admin access required)',
		description:
			'Acknowledges diagnostic errors recorded against a head. Close nonexecution proof rows remain while recovery needs them, then the reaper removes them. The head status and close admission do not change.',
		tags: TAG,
		security: secured,
		// Body, not query: `src/app.ts` sets `delete: ['body', 'params']`, so a
		// DELETE handler never sees query at all. Documenting these as query
		// endpoints produced a client that could only ever get a 400 back.
		request: { body: jsonBody(clearHeadErrorsSchemaInput, { headId: HEAD_ID }) },
		responses: {
			200: successResponse('Cleared head errors', clearHeadErrorsSchemaOutput, { cleared: 0 }),
			...unauthorized,
			...notFound,
		},
	});

	registerHydraNodeFundingPaths({ registry, apiKeyAuth });

	// ---- low-balance rules ----
	registry.registerPath({
		method: 'get',
		path: '/hydra/low-balance',
		summary: 'List Hydra in-head low-balance rules. (admin access required)',
		description: "Lists low-balance monitoring rules for local participants' own in-head balances.",
		tags: TAG,
		security: secured,
		request: { query: listHydraLowBalanceRulesSchemaInput },
		responses: {
			200: successResponse('Hydra low-balance rules', listHydraLowBalanceRulesSchemaOutput, { rules: [] }),
			...unauthorized,
		},
	});
	registry.registerPath({
		method: 'post',
		path: '/hydra/low-balance',
		summary: 'Create or update a Hydra in-head low-balance rule. (admin access required)',
		description:
			"Upserts a rule (keyed by participant + asset) that alerts when the participant's own spendable in-head balance for the asset falls below the threshold, and optionally auto-tops-up from its assigned funding wallet.",
		tags: TAG,
		security: secured,
		request: {
			body: jsonBody(setHydraLowBalanceRuleSchemaInput, {
				hydraLocalParticipantId: HEAD_ID,
				assetUnit: 'lovelace',
				thresholdAmount: '50000000',
				enabled: true,
				topupEnabled: false,
			}),
		},
		responses: {
			200: successResponse('Upserted rule', setHydraLowBalanceRuleSchemaOutput, {
				rule: {
					id: HEAD_ID,
					createdAt: new Date(0).toISOString(),
					updatedAt: new Date(0).toISOString(),
					hydraLocalParticipantId: HEAD_ID,
					assetUnit: 'lovelace',
					thresholdAmount: '50000000',
					enabled: true,
					topupEnabled: false,
					topupAmount: null,
					status: 'Unknown',
					lastKnownAmount: null,
					lastCheckedAt: null,
					lastAlertedAt: null,
				},
			}),
			...unauthorized,
			404: { description: 'Hydra local participant not found' },
		},
	});
	registry.registerPath({
		method: 'delete',
		path: '/hydra/low-balance',
		summary: 'Delete a Hydra in-head low-balance rule. (admin access required)',
		description: 'Removes a low-balance rule by id.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(deleteHydraLowBalanceRuleSchemaInput, { id: 'cuid_v2_auto_generated' }) },
		responses: {
			200: successResponse('Deleted rule', deleteHydraLowBalanceRuleSchemaOutput, { id: HEAD_ID }),
			...unauthorized,
			404: { description: 'Hydra low-balance rule not found' },
		},
	});

	// ---- participant: local ----
	registry.registerPath({
		method: 'get',
		path: '/hydra/participant/local',
		summary: 'List local Hydra participants. (admin access required)',
		description: "Lists this server's Hydra participants, optionally filtered by wallet or assignment state.",
		tags: TAG,
		security: secured,
		request: { query: getLocalParticipantInput },
		responses: {
			200: successResponse('Local participants', getLocalParticipantOutput, { participants: [] }),
			...unauthorized,
		},
	});
	registry.registerPath({
		method: 'post',
		path: '/hydra/participant/local/keys',
		summary: "Back up a node's signing keys, once. (admin access required)",
		description:
			'Returns the node Hydra and Cardano signing keys a single time, then seals the path: every later call is refused. The keys are generated by the Hydra Host and disclosed by it once at provisioning, so this is the only way to take an off-site copy.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(revealParticipantKeysInput, { id: HEAD_ID }) },
		responses: {
			200: successResponse('Node signing keys', revealParticipantKeysOutput, { id: HEAD_ID }),
			...unauthorized,
			404: { description: 'Local participant not found' },
			409: { description: 'The keys have already been handed out once' },
		},
	});
	registry.registerPath({
		method: 'delete',
		path: '/hydra/participant/local',
		summary: 'Delete a local Hydra participant. (admin access required)',
		description: 'Deletes an unassigned local participant, or one whose head is safely finalized/quiesced.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(deleteLocalParticipantInput, { id: HEAD_ID }) },
		responses: {
			200: successResponse('Local participant deleted', deleteLocalParticipantOutput, { id: HEAD_ID, deleted: true }),
			...unauthorized,
			404: { description: 'Local participant not found' },
		},
	});

	// ---- participant: remote ----
	registry.registerPath({
		method: 'get',
		path: '/hydra/participant/remote',
		summary: 'List remote Hydra participants. (admin access required)',
		description: 'Lists counterparty participants, optionally filtered by wallet or assignment state.',
		tags: TAG,
		security: secured,
		request: { query: getRemoteParticipantInput },
		responses: {
			200: successResponse('Remote participants', getRemoteParticipantOutput, { participants: [] }),
			...unauthorized,
		},
	});
	registry.registerPath({
		method: 'delete',
		path: '/hydra/participant/remote',
		summary: 'Delete a remote Hydra participant. (admin access required)',
		description: 'Deletes an unassigned remote participant, or one whose head is safely finalized/quiesced.',
		tags: TAG,
		security: secured,
		request: { body: jsonBody(deleteRemoteParticipantInput, { id: HEAD_ID }) },
		responses: {
			200: successResponse('Remote participant deleted', deleteRemoteParticipantOutput, { id: HEAD_ID, deleted: true }),
			...unauthorized,
			404: { description: 'Remote participant not found' },
		},
	});
}
