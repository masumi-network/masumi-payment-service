/**
 * Reserving a node for an exchange.
 *
 * Both sides of an invite need the same thing: a node with fresh keys and a
 * peer port, whose material can be signed and sent, and which cannot boot until
 * the other side's material arrives. Issuing an invite reserves one; redeeming
 * one reserves the mirror.
 *
 * The reservation is the cost of the design. A node holds a port, a key pair
 * and a persistence directory from the moment an invite is minted, and because
 * `--peer` is startup configuration it can never be re-pointed at a different
 * counterparty — so an invite that is never redeemed is a node that must be
 * reaped rather than reused.
 */

import createHttpError from 'http-errors';
import { Network } from '@/generated/prisma/client';
import { prisma } from '@masumi/payment-core/db';
import { decrypt, encrypt } from '@/utils/security/encryption';
import { deriveHydraVerificationKeyCborHex, hydraVerificationKeyRawHex } from '@/lib/hydra/hydra/keys';
import {
	HydraHostRequestError,
	acknowledgeEscrowOnHost,
	fetchHostCapabilities,
	hostNodeUrls,
	provisionNodeOnHost,
} from '@/services/hydra-host/client';
import { HostIncompatibleError, assertHostCompatible, selectPlacementHost } from '@/services/hydra-host/placement';
import { expectedHostCapabilitiesForNetwork } from '@/services/hydra-host/compatibility';
import { HOST_LEASE_WAIT_MS, withHostPauseLease } from '@/services/hydra-host/pause';
import { deriveNodeCardanoVkey } from './node-keys';

/** The Host's answer when every node slot is in use (`PortExhaustedError`). */
const HOST_FULL_STATUS = 507;
/**
 * The Host's answer while every free slot waits for its peer firewall refresh
 * (`PeerFirewallPendingError`). A load balancer in front of a Host that is down
 * answers the same, and both pass on their own.
 */
const HOST_UNAVAILABLE_STATUS = 503;
/** The peer firewall timer runs every 30 seconds, so one retry after that finds a slot. */
const HOST_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;
/** The Host's refusal: unsafe L2 ledger params, or an idempotency key reused with different parameters. */
const HOST_REFUSED_STATUS = 409;

export type HeadPeriods = {
	contestationPeriodSeconds: number;
	depositPeriodSeconds: number;
	unsyncedPeriodSeconds: number;
	/**
	 * hydra-node 2.4's `--deposit-activation`: how long a deposit must age before
	 * the head will take it.
	 *
	 * LOCAL, not consensus — verified against `hydra-node/src/Hydra/Chain/Direct/*`
	 * at tag 2.4.1: `HeadParameters` (the on-chain-checked pair) carries only
	 * `{contestationPeriod, depositPeriod, parties}`, and `onIdleChainInitTx`
	 * checks `depositPeriod` equality against the InitTx but has no equivalent
	 * check for `depositActivation`. It therefore does NOT belong in the signed
	 * invite payload or on `HydraHeadInvite` — see `orchestrator.ts`'s explicit
	 * (non-spread) payload/DB field lists, which exist specifically to keep this
	 * field from leaking into either. Both sides still agree on it in practice
	 * because both derive it from the same network default, here.
	 *
	 * Set equal to `depositPeriodSeconds`: hydra-node 2.4.1 derives
	 * usable-from as `deposit + depositActivation` and absorb-by as
	 * `deposit + depositActivation + depositPeriod` (2.3.0 used `deposit + DP`
	 * and `deposit + 2·DP`). Activation == DP reproduces 2.3.0's proven
	 * schedule exactly; upstream's own default (3600s) would silently push a
	 * preprod deposit's usable-from from +10 min to +60 min.
	 */
	depositActivationSeconds: number;
};

/**
 * The three periods a head runs on, and why they differ by network.
 *
 * They answer different questions and pull in opposite directions, so one set
 * of numbers for both networks would be wrong twice over.
 *
 * **Settle time** is how long a deposit must age before the head will take it,
 * which is exactly how long a rollback has to be ruled out before those funds
 * count on L2. It is a cost on every top-up, so it wants to be short — but on
 * mainnet the funds are real, so twenty minutes buys meaningful confidence
 * against a reorg for a wait an operator will tolerate. Ten on a testnet, where
 * a rollback costs nothing.
 *
 * **Dispute window** is the opposite: it is how long after closing either side
 * may contest a stale final state, and the only protection against a
 * counterparty closing on an outdated snapshot while your node is down. Closing
 * is not always one clean step either — a head can settle across several
 * transactions — so the window has to cover a node being unavailable for a
 * realistic outage, not just a slow block. Five days on mainnet, twelve hours on
 * a testnet. The cost of a long window is only that funds settle later; the cost
 * of a short one is a close nobody was awake to contest.
 *
 * **Out-of-sync limit** is how long a node keeps signing after it stops seeing
 * blocks. Hydra derives it as half the dispute window, which is the largest
 * value that is still safe rather than the one to pick — see
 * DEFAULT_UNSYNCED_PERIOD_CAP_SECONDS. Half an hour on both networks, since
 * what trips it is a stalled chain backend rather than the dispute window, and
 * that has nothing to do with which network is underneath.
 */
/**
 * The shortest out-of-sync limit a head may run with.
 *
 * A node that sees no block for this long stops accepting commands. Preprod
 * blocks arrive a median 13s apart, but the tail decides the floor: over 60
 * consecutive blocks the p90 gap was 55s and the widest 71s, so anything near a
 * minute is crossed by ordinary jitter. Shared with the invite input so the
 * field bound and the derived-pair check cannot drift apart.
 */
export const MIN_UNSYNCED_PERIOD_SECONDS = 120;

/**
 * How long a head will keep signing while blind to L1, by default.
 *
 * Hydra derives this as half the dispute window when the flag is omitted, and
 * that is a **ceiling, not a recommendation**: it is the largest value that
 * still leaves an in-sync node time to contest, which its own documentation
 * warns against sitting on ("setting it too large may cause the node to
 * continue processing L2 transactions when it can no longer safely enforce
 * them on L1"). Taking the ceiling as the default meant a mainnet head signed
 * payments for two and a half days without seeing a block, and a preprod one
 * for six hours.
 *
 * Thirty minutes instead, because the two things that can trip it both sit far
 * below it:
 *
 * - **Block production cannot.** Cardano's slot coefficient puts the mean gap
 *   at 20s and the distribution is exponential, so a half-hour gap runs about
 *   e^-90. The widest gap measured over 60 consecutive preprod blocks was 71s.
 * - **A backend stall is what actually trips it**, and thirty minutes outlasts
 *   any Blockfrost blip worth waiting through. Beyond that the head stops
 *   signing and resumes when the backend returns — the fail-closed direction,
 *   costing availability rather than the ability to contest.
 *
 * The same number on both networks on purpose: preprod exists to exercise what
 * mainnet will run, and a testnet tuned looser would hide exactly the stalls it
 * is there to surface. It is a cap rather than a fixed value, so a head
 * configured with a short dispute window still derives a legal pair.
 */
export const DEFAULT_UNSYNCED_PERIOD_CAP_SECONDS = 1800;

export function defaultPeriodsFor(network: Network): HeadPeriods {
	const isMainnet = network === Network.Mainnet;
	const contestationPeriodSeconds = isMainnet ? 5 * 24 * 3600 : 12 * 3600;
	const depositPeriodSeconds = isMainnet ? 1200 : 600;
	return {
		contestationPeriodSeconds,
		depositPeriodSeconds,
		unsyncedPeriodSeconds: defaultUnsyncedPeriodFor(contestationPeriodSeconds),
		depositActivationSeconds: depositPeriodSeconds,
	};
}

/**
 * The cap, or half the dispute window when that is tighter, never below the
 * floor that ordinary block jitter would cross.
 */
export function defaultUnsyncedPeriodFor(contestationPeriodSeconds: number): number {
	const ceiling = Math.floor(contestationPeriodSeconds / 2);
	return Math.max(MIN_UNSYNCED_PERIOD_SECONDS, Math.min(DEFAULT_UNSYNCED_PERIOD_CAP_SECONDS, ceiling));
}

/** For the callers that have no network in hand yet. */
export const DEFAULT_PERIODS: HeadPeriods = defaultPeriodsFor(Network.Preprod);

/**
 * The periods a redeemed invite opens its head with.
 *
 * Every value comes from the issuer's signed payload EXCEPT the activation,
 * which the invite deliberately never carries: it is a per-node local setting
 * (see `HeadPeriods`), so there is nothing to exchange or sign for it.
 *
 * It is derived from the ISSUER'S deposit period rather than from this side's
 * network default, and that distinction is the whole point of this function.
 * The default is only correct when the issuer also used the default. An issuer
 * who set `depositPeriodSeconds` explicitly — public API, min 300 — would
 * otherwise leave the redeemer pairing the issuer's period against the
 * redeemer's activation. Each node evaluates a deposit's absorb window
 * `[created + activation, deadline - depositPeriod]` against its OWN local
 * activation, so the two windows would stop overlapping and no deposit could be
 * co-signed. Silently: both sides' `usableFrom`/`absorbBy` derive from the
 * deadline and would still look normal.
 */
export function periodsFromInvite(payload: {
	contestationPeriodSeconds: number;
	depositPeriodSeconds: number;
	unsyncedPeriodSeconds: number;
}): HeadPeriods {
	return {
		contestationPeriodSeconds: payload.contestationPeriodSeconds,
		depositPeriodSeconds: payload.depositPeriodSeconds,
		unsyncedPeriodSeconds: payload.unsyncedPeriodSeconds,
		depositActivationSeconds: payload.depositPeriodSeconds,
	};
}

/**
 * The shortest dispute window a mainnet head may be created with.
 *
 * Half a day, so a close that has to be contested is contested by an operator
 * who can be woken rather than by one who happens to be watching.
 */
export const MAINNET_MIN_CONTESTATION_PERIOD_SECONDS = 43_200;

/**
 * Refuse a dispute window mainnet will not accept, as early as it can be known.
 *
 * The head-creation endpoint enforces this too, but by then both sides have
 * provisioned a node, generated keys, reserved a peer port and — with autoFund
 * on — sent real ADA to it, and `--peer` is startup configuration so neither
 * node can be reused for anything else. Refusing at the invite is the
 * difference between a 400 and two burnt nodes on an invite that can never
 * produce a head.
 */
export function assertContestationPeriodAllowed(network: Network, contestationPeriodSeconds: number): void {
	if (network === Network.Mainnet && contestationPeriodSeconds < MAINNET_MIN_CONTESTATION_PERIOD_SECONDS) {
		throw createHttpError(
			400,
			`Mainnet Hydra heads require a contestation period of at least ${MAINNET_MIN_CONTESTATION_PERIOD_SECONDS} seconds`,
		);
	}
}

/**
 * The bounds the invite route puts on the deposit and contestation periods.
 * The route explains each number. They live here so a redeemed invite is held
 * to the same bounds as a minted one: the issuer runs its own service, which
 * may not enforce them.
 */
export const DEPOSIT_PERIOD_BOUNDS_SECONDS = { min: 300, max: 86_400 } as const;
export const CONTESTATION_PERIOD_BOUNDS_SECONDS = { min: 300, max: 1_209_600 } as const;

/**
 * Refuse a set of periods no head of ours may run with.
 *
 * Called at mint and at redemption, both times before a node is reserved. A
 * reserved node holds keys, a peer port and possibly funding, and `--peer` is
 * startup configuration, so a node reserved for periods that are later refused
 * can only be reaped.
 */
export function assertHeadPeriodsAllowed(
	network: Network,
	periods: { contestationPeriodSeconds: number; depositPeriodSeconds: number; unsyncedPeriodSeconds: number },
): void {
	const bounded = [
		['depositPeriodSeconds', periods.depositPeriodSeconds, DEPOSIT_PERIOD_BOUNDS_SECONDS],
		['contestationPeriodSeconds', periods.contestationPeriodSeconds, CONTESTATION_PERIOD_BOUNDS_SECONDS],
	] as const;
	for (const [field, value, { min, max }] of bounded) {
		if (!Number.isInteger(value) || value < min || value > max) {
			throw createHttpError(400, `${field} must be a whole number of seconds from ${min} to ${max}; got ${value}`);
		}
	}
	if (!Number.isInteger(periods.unsyncedPeriodSeconds)) {
		throw createHttpError(
			400,
			`unsyncedPeriodSeconds must be a whole number of seconds; got ${periods.unsyncedPeriodSeconds}`,
		);
	}

	assertContestationPeriodAllowed(network, periods.contestationPeriodSeconds);

	// Half the dispute window is a ceiling, not a preference. Hydra's guarantee is
	// that an in-sync node always has at least that long to observe an on-chain
	// event and react to it; a node allowed to go quiet for longer can still
	// believe it is in sync while it has already lost the time it needs to
	// contest. Raising it trades away the only protection the dispute window
	// provides, so it is refused rather than warned about.
	const syncCeiling = Math.floor(periods.contestationPeriodSeconds / 2);
	if (periods.unsyncedPeriodSeconds > syncCeiling) {
		throw createHttpError(
			400,
			`the out-of-sync limit cannot exceed half the dispute window (${syncCeiling}s here). Past that a node can think it is in sync while it has already run out of time to contest a close`,
		);
	}
	// The floor matters as much as the ceiling, and it is the one that bit us.
	// The out-of-sync limit is usually derived rather than given, so a short
	// dispute window silently produces a short limit: two minutes of dispute
	// window gives a sixty-second limit, and preprod block gaps reach 71s. The
	// head then declares itself out of sync several times an hour and refuses
	// commands, which reads as a broken node rather than a chosen setting.
	if (periods.unsyncedPeriodSeconds < MIN_UNSYNCED_PERIOD_SECONDS) {
		throw createHttpError(
			400,
			`the out-of-sync limit works out at ${periods.unsyncedPeriodSeconds}s, below the ${MIN_UNSYNCED_PERIOD_SECONDS}s floor. It is half the dispute window unless set, so raise the dispute window to at least ${MIN_UNSYNCED_PERIOD_SECONDS * 2}s. Ordinary block gaps cross a shorter limit and the head stops accepting commands`,
		);
	}
}

export type ReservedNode = {
	hostId: string;
	hostBaseUrl: string;
	/** Public redemption URL reported by this Host. */
	hostExchangeUrl: string | null;
	allowInsecureHttp: boolean;
	adminToken: string;
	nodeId: string;
	advertise: string;
	hydraVerificationKey: string;
	cardanoVerificationKey: string;
	ledgerParamsHash: string | null;
	/** The participant row created for it, which the head later adopts. */
	localParticipantId: string;
};

/** The Host chosen for a network, with its admin token already decrypted. */
export async function selectHostForNetwork(network: Network): Promise<{
	id: string;
	baseUrl: string;
	allowInsecureHttp: boolean;
	adminToken: string;
	ledgerParamsHash: string | null;
	exchangePort: number | null;
}> {
	// Oldest first, so first-fit picks the same Host on every call.
	const hosts = await prisma.hydraHost.findMany({ where: { network }, orderBy: { createdAt: 'asc' } });
	const chosen = selectPlacementHost(
		hosts.map((row) => ({
			id: row.id,
			name: row.name,
			network: row.network,
			status: row.status,
			hasAdminToken: row.encryptedAdminToken !== null,
			isPaused: row.pausedAt !== null,
		})),
		network,
	);

	const row = hosts.find((candidate) => candidate.id === chosen.id);
	if (!row || row.encryptedAdminToken === null) {
		throw createHttpError(409, 'the selected hydra host has no admin token, so nothing can be provisioned on it');
	}
	return {
		id: row.id,
		baseUrl: row.baseUrl,
		allowInsecureHttp: row.allowInsecureHttp,
		adminToken: decrypt(row.encryptedAdminToken),
		ledgerParamsHash: row.ledgerParamsHash,
		exchangePort: row.exchangePort,
	};
}

/**
 * Provision a node and record its keys, ready to be named in an invite.
 *
 * The nonce doubles as the idempotency key: a retried mint reuses the same node
 * rather than stranding one, which matters more here than it did for offers
 * because an invite's whole life is spent holding this reservation.
 */
export async function reserveNodeForExchange(
	network: Network,
	localHotWalletId: string,
	nonce: string,
	periods: HeadPeriods,
	/**
	 * Whether this service keeps the node's L1 fuel topped up. Recorded on the
	 * participant, because the scheduled funding cycle runs long after the
	 * invite that asked us not to fund it is gone.
	 */
	autoFund = true,
): Promise<ReservedNode> {
	const host = await selectHostForNetwork(network);
	let reserved: ReservedNode | null = null;
	const acted = await withHostPauseLease(
		host.id,
		async () => {
			// Read again under the lease: a user token update may have run while this
			// call waited for it. Status and admin token updates do not take the lease,
			// so for them this is a point-in-time check, not a fence.
			const current = await prisma.hydraHost.findUnique({
				where: { id: host.id },
				select: { status: true, pausedAt: true, baseUrl: true, allowInsecureHttp: true, encryptedAdminToken: true },
			});
			if (!current) throw createHttpError(404, 'the selected hydra host no longer exists');
			if (current.status !== 'Active') {
				throw createHttpError(
					409,
					'the selected hydra host is no longer active; retry to place the node on another host',
				);
			}
			if (current.pausedAt !== null) {
				throw createHttpError(409, 'the selected hydra host is paused; resume it before provisioning a node');
			}
			if (current.encryptedAdminToken === null) {
				throw createHttpError(409, 'the selected hydra host has no admin token, so nothing can be provisioned on it');
			}
			const currentHost = {
				...host,
				baseUrl: current.baseUrl,
				allowInsecureHttp: current.allowInsecureHttp,
				adminToken: decrypt(current.encryptedAdminToken),
			};
			reserved = await reserveNodeOnSelectedHost(currentHost, network, localHotWalletId, nonce, periods, autoFund);
		},
		HOST_LEASE_WAIT_MS,
	);
	if (!acted) throw createHttpError(409, 'another Host pause action is running; retry provisioning shortly');
	if (reserved === null) throw createHttpError(503, 'Hydra node reservation did not complete');
	return reserved;
}

async function reserveNodeOnSelectedHost(
	host: Awaited<ReturnType<typeof selectHostForNetwork>>,
	network: Network,
	localHotWalletId: string,
	nonce: string,
	periods: HeadPeriods,
	autoFund: boolean,
): Promise<ReservedNode> {
	// Checked before provisioning, not at first use: a head placed on a host
	// whose ledger differs fails at commit time, far from the cause.
	//
	// A Host that refuses our credential is the Host's answer, not an internal
	// fault — surfacing it as a 500 sent operators looking for a bug in this
	// service when the stored token was simply wrong for that Host.
	const transport = { allowInsecureHttp: host.allowInsecureHttp };
	let capabilities;
	try {
		capabilities = await fetchHostCapabilities(host.baseUrl, host.adminToken, transport);
	} catch (error) {
		if (error instanceof HydraHostRequestError && (error.status === 401 || error.status === 403)) {
			throw createHttpError(
				502,
				`the hydra host at ${host.baseUrl} rejected our admin key. Reconnect the node with the key that host was started with`,
			);
		}
		throw error;
	}
	// Compared against this service's own expectation, and only that.
	//
	// It used to fall back to `HydraHost.ledgerParamsHash` "when we have one
	// stored", on the theory that a Host may run its own reviewed ledger. But
	// nothing reviews that column: it is written verbatim from every probe,
	// including probes whose compatibility check failed. So the fallback compared
	// the Host against its own last answer and passed by construction — and an
	// operator who cleared a failed Host back to Active (a plain enum field) got a
	// head provisioned on a Host whose cost models differ from the ones the V2
	// builders use, which surfaces as `PPViewHashesDontMatch` at the first in-head
	// script spend, after funds are committed.
	assertHostCompatible(capabilities, expectedHostCapabilitiesForNetwork(network));

	const guardedWallet = await prisma.guardedWallet.findUnique({
		where: { hotWalletId: localHotWalletId },
		select: { hydraPartyVkey: true, hydraSigningKeyEncrypted: true },
	});
	const stableHydraSigningKey =
		guardedWallet?.hydraSigningKeyEncrypted != null ? decrypt(guardedWallet.hydraSigningKeyEncrypted) : undefined;
	const expectedHydraPartyVkey =
		stableHydraSigningKey !== undefined
			? (guardedWallet?.hydraPartyVkey?.toLowerCase() ??
				hydraVerificationKeyRawHex(deriveHydraVerificationKeyCborHex(stableHydraSigningKey)))
			: null;

	// Free slots are left to the Host. It looks up the nonce before it takes a
	// port, so a replay of a node it already holds still succeeds on a full Host.
	// A check here, from the reported slot count, refused that replay: a retried
	// redemption could then never ack the node it had reserved.
	let provisioned;
	try {
		provisioned = await provisionNodeOnHost(
			host.baseUrl,
			host.adminToken,
			nonce,
			stableHydraSigningKey !== undefined ? { ...periods, hydraSigningKey: stableHydraSigningKey } : periods,
			transport,
		);
	} catch (error) {
		if (error instanceof HydraHostRequestError && error.status === HOST_FULL_STATUS) {
			throw new HostIncompatibleError(
				'the hydra host has no free node slots; drain this host so new heads go to another one, raise ' +
					`HYDRA_HOST_PEER_PORT_COUNT on it, or free a slot by removing the node of a finalised head (${error.message})`,
			);
		}
		// Transient, and nothing is reserved yet: the Host refuses before it takes a
		// port or writes a key, and nothing here has written a row. So the caller
		// can simply retry. Exposed, because the default 5xx handling would hide
		// the reason in production.
		if (error instanceof HydraHostRequestError && error.status === HOST_UNAVAILABLE_STATUS) {
			throw createHttpError(
				503,
				`the hydra host cannot provision a node right now; retry in ${HOST_UNAVAILABLE_RETRY_AFTER_SECONDS} seconds (${error.message})`,
				{ expose: true, headers: { 'Retry-After': String(HOST_UNAVAILABLE_RETRY_AFTER_SECONDS) } },
			);
		}
		// The Host's own refusal, such as unsafe L2 ledger params. An HttpError, so
		// the operator reads its fix instead of a bare 500.
		if (error instanceof HydraHostRequestError && error.status === HOST_REFUSED_STATUS) {
			throw createHttpError(409, `the hydra host at ${host.baseUrl} refused to provision a node: ${error.message}`);
		}
		throw error;
	}
	if (
		expectedHydraPartyVkey !== null &&
		hydraVerificationKeyRawHex(provisioned.hydraVerificationKey) !== expectedHydraPartyVkey
	) {
		throw createHttpError(
			409,
			`the hydra host at ${host.baseUrl} ignored the guarded wallet's stable Hydra party key; upgrade hydra-host so Exchain trusts heads opened for this wallet`,
		);
	}
	const urls = hostNodeUrls(host.baseUrl, provisioned.nodeId, transport);

	// A replayed provision returns no secrets, because the Host discloses them
	// exactly once. That is not an error — it means this nonce already reserved a
	// node on a previous attempt, and its participant row already exists.
	const existing = await prisma.hydraLocalParticipant.findFirst({
		where: { hydraHostId: host.id, hostNodeId: provisioned.nodeId },
		select: { id: true, walletId: true },
	});

	let localParticipantId: string;
	if (existing !== null) {
		// Two redemptions of one invite share its nonce, so the second replays the
		// node the first reserved. When they name different wallets, accepting the
		// row recorded a redemption for a node bound to the other wallet; head
		// creation then refused the mismatch with the nonce already spent. Refuse
		// before the ack, so this attempt leaves nothing behind.
		if (existing.walletId !== localHotWalletId) {
			throw createHttpError(409, 'the node reserved for this nonce belongs to a different wallet');
		}
		localParticipantId = existing.id;
	} else if (provisioned.secrets === null) {
		// No secrets and no prior row: the material exists only on the Host, and
		// a participant cannot be represented without it. Failing here keeps the
		// node reapable rather than recording a head we could never operate.
		throw createHttpError(
			409,
			'the hydra host disclosed no keys for this node and none are stored here; delete the node and start again',
		);
	} else {
		const secrets = provisioned.secrets;
		// Written before escrow-ack, which seals the disclosure path on the Host.
		// Our copy first is what makes the material recoverable if anything after
		// this fails.
		const participant = await prisma.hydraLocalParticipant.create({
			data: {
				Wallet: { connect: { id: localHotWalletId } },
				autoFund,
				cardanoVkey: deriveNodeCardanoVkey(provisioned.cardanoVerificationKey),
				nodeUrl: urls.nodeUrl,
				nodeHttpUrl: urls.nodeHttpUrl,
				HydraHost: { connect: { id: host.id } },
				hostNodeId: provisioned.nodeId,
				// Both keys, not just the Hydra one: the Host discloses each exactly
				// once, so a key dropped here survives only on the Host's disk — and
				// the node's on-chain identity would go with it.
				HydraSecretKey: {
					create: {
						hydraSK: encrypt(secrets.hydraSigningKey),
						cardanoSK: encrypt(secrets.cardanoSigningKey),
					},
				},
			},
		});
		localParticipantId = participant.id;
	}

	// Outside the create branch, because the replay path lands here too. It used
	// to ack only when it had just written the row, so a first attempt that died
	// after the create — or whose ack call failed — left the node in
	// `PendingEscrow` forever: the retry found `existing` and returned without
	// ever acking. The Host's supervisor removes an unacknowledged node once
	// `escrowTtlSeconds` (an hour by default) is up, taking the node named by an
	// invite that may be valid for another thirty days, and leaving a participant
	// row pointing at a node that no longer exists. The Host's handler is
	// idempotent, so acking one that is already acked costs a round trip.
	await acknowledgeEscrowOnHost(host.baseUrl, host.adminToken, provisioned.nodeId, transport);

	return {
		hostId: host.id,
		hostBaseUrl: host.baseUrl,
		hostExchangeUrl: capabilities.exchangeUrl,
		allowInsecureHttp: host.allowInsecureHttp,
		adminToken: host.adminToken,
		nodeId: provisioned.nodeId,
		advertise: provisioned.advertise,
		hydraVerificationKey: provisioned.hydraVerificationKey,
		cardanoVerificationKey: provisioned.cardanoVerificationKey,
		ledgerParamsHash: capabilities.ledgerParamsHash,
		localParticipantId,
	};
}
