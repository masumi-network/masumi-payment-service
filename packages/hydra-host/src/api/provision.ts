/**
 * Two-phase node provisioning.
 *
 * The Host generates a node's keys and discloses them exactly once, in the
 * `POST /v1/nodes` response, while holding the node in `PendingEscrow` and
 * NOT starting it. The payment service persists them encrypted and then calls
 * escrow-ack, which starts the node and permanently seals the disclosure path.
 *
 * The idempotency key closes the window that would otherwise exist: if the
 * provision response is lost in transit, the caller retries with the same key
 * and gets the same material back, because the node is still un-acked. Without
 * that, a lost response would leave a node whose keys exist only on the Host —
 * precisely the orphan the escrow design is meant to prevent.
 *
 * After escrow-ack, no endpoint returns key material again, and a retry with
 * the original idempotency key gets the record without secrets.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mainnetPeriodFloorViolation } from '../config.js';
import { fsyncDir, writeFileAtomic } from '../registry/atomic-write.js';
import { isPeerKeyGeneration, peerKeyDirectory } from '../registry/peer-key-directory.js';
import {
	generateCardanoKeyPair,
	generateHydraKeyPair,
	hydraKeyPairFromSigningKey,
	KeyGenerationError,
	serializeEnvelope,
} from '../keys.js';
import { parsePeerAdvertise } from '../peer-address.js';
import type { PeerTargetCheck } from '../peer-target-policy.js';
import type { PortAllocator } from '../registry/ports.js';
import type { SupervisorLogger } from '../supervisor/supervisor.js';
import type { NodeRegistryStore } from '../registry/store.js';
import type { NodeRecord, PeerRecord } from '../registry/types.js';
import { HostApiError, type HttpErrorStatus } from './http-error.js';
import { assertQuiescentForPeerChange } from './transitions.js';

export class ProvisionError extends HostApiError {
	constructor(message: string, status: HttpErrorStatus) {
		super(message, status);
		this.name = 'ProvisionError';
	}
}

export type ProvisionRequest = {
	idempotencyKey: string;
	network: 'preprod' | 'mainnet';
	contestationPeriodSeconds: number;
	depositPeriodSeconds: number;
	unsyncedPeriodSeconds: number;
	/**
	 * hydra-node 2.4's `--deposit-activation`, LOCAL to this node — not one of
	 * the on-chain-checked `HeadParameters` (contestationPeriod, depositPeriod,
	 * parties), so unlike `depositPeriodSeconds` it is never compared against an
	 * InitTx. Still checked for idempotency-replay consistency below, same as
	 * the other periods.
	 */
	depositActivationSeconds: number;
	/**
	 * Optional reusable Hydra Ed25519 signing key (text envelope or 32-byte seed hex).
	 * Used by guarded wallets so every head they open shares one stable Hydra party
	 * verification key registered with Exchain. When omitted, a fresh key pair is generated.
	 */
	hydraSigningKey?: string;
};

export type ProvisionSecrets = {
	hydraSigningKey: string;
	cardanoSigningKey: string;
};

export type ProvisionResult = {
	record: NodeRecord;
	/** Present only while the node is un-acked. */
	secrets: ProvisionSecrets | null;
	/** True when an existing un-acked node was returned instead of a new one. */
	replayed: boolean;
};

export type ProvisionDeps = {
	store: NodeRegistryStore;
	ports: PortAllocator;
	advertiseFor: (peerPort: number) => string;
	newNodeId: () => string;
	now: () => Date;
	/** Why a peer address may not be dialled, or null. See `peer-target-policy.ts`. */
	checkPeerTarget: PeerTargetCheck;
	/**
	 * Optional, and used only to report a rollback that could not finish.
	 * Optional so existing callers and tests are unaffected; a silent failure
	 * here is the one below that leaves key material on disk.
	 */
	logger?: Pick<SupervisorLogger, 'error'>;
	/**
	 * Why a node that has no head yet must not become startable, or null. Set at
	 * boot from the L2 ledger params (`../ledger-params.ts`). Such a node is one
	 * not acked or without peers (`couldHoldHeadState` in `./transitions.ts`). A
	 * node that may hold a head is never refused: an open head's node must stay
	 * up to contest a close.
	 */
	ledgerParamsRefusal?: string | null;
};

/** Key material is readable only before escrow-ack, and only then. */
export function mayDiscloseSecrets(record: NodeRecord): boolean {
	return record.state === 'PendingEscrow' && record.escrowAckedAt === null;
}

async function readSecrets(store: NodeRegistryStore, nodeId: string): Promise<ProvisionSecrets> {
	const keysDir = path.join(store.nodeDir(nodeId), 'keys');
	const [hydraSigningKey, cardanoSigningKey] = await Promise.all([
		fs.readFile(path.join(keysDir, 'hydra.sk'), 'utf8'),
		fs.readFile(path.join(keysDir, 'cardano.sk'), 'utf8'),
	]);
	return { hydraSigningKey, cardanoSigningKey };
}

/**
 * In-flight provisions, keyed by idempotency key.
 *
 * The key check is a read-modify-write across the whole registry: scan every
 * record for the key, then write a new one. Two requests carrying the same key —
 * which is exactly what a caller does when the first response is lost, and it
 * does not wait for a response that may still be in flight — both scanned before
 * either wrote, both found nothing, and both provisioned. That leaves two nodes,
 * two ports and two key pairs under one key, of which the caller stores one; the
 * other holds key material on disk for a node nobody will ever acknowledge.
 *
 * Chained rather than rejected, because a retry is a legitimate request: the
 * second call waits for the first, then takes the normal replay path and returns
 * the same node and the same keys.
 */
const inFlightProvisions = new Map<string, Promise<unknown>>();

export function provisionNode(request: ProvisionRequest, deps: ProvisionDeps): Promise<ProvisionResult> {
	// Before the idempotency replay too: a replayed node runs on these params as
	// well, and its ack is refused anyway.
	if (deps.ledgerParamsRefusal) {
		return Promise.reject(new ProvisionError(deps.ledgerParamsRefusal, 409));
	}
	const periodViolation = request.network === 'mainnet' ? mainnetPeriodFloorViolation(request) : null;
	if (periodViolation) return Promise.reject(new ProvisionError(periodViolation, 400));
	const key = request.idempotencyKey.trim();
	if (key.length === 0) {
		return Promise.reject(
			new ProvisionError('an Idempotency-Key header is required so a lost response can be retried safely', 400),
		);
	}

	const previous = inFlightProvisions.get(key) ?? Promise.resolve();
	// Both arms run the provision: a predecessor that failed must not prevent the
	// retry it is being retried by.
	const result = previous.then(
		() => runProvision(request, deps),
		() => runProvision(request, deps),
	);
	const settled = result.then(
		() => undefined,
		() => undefined,
	);
	inFlightProvisions.set(key, settled);
	void settled.then(() => {
		// Only the tail clears the entry, so a key that is being retried again
		// keeps its chain.
		if (inFlightProvisions.get(key) === settled) {
			inFlightProvisions.delete(key);
		}
	});
	return result;
}

async function runProvision(request: ProvisionRequest, deps: ProvisionDeps): Promise<ProvisionResult> {
	let requestedHydra = null;
	if (request.hydraSigningKey !== undefined) {
		try {
			requestedHydra = hydraKeyPairFromSigningKey(request.hydraSigningKey);
		} catch (error) {
			if (error instanceof KeyGenerationError) throw new ProvisionError(error.message, 400);
			throw error;
		}
	}

	// The scan below deliberately uses the strict listing, which throws on a
	// damaged record. Failing closed is correct here: if we cannot read every
	// record we cannot prove this idempotency key is unused, and guessing would
	// double-allocate a node and its port.
	const existing = (await deps.store.list()).find((record) => record.idempotencyKey === request.idempotencyKey);
	if (existing !== undefined) {
		// A replay must be a replay of the *same* request. Silently returning a
		// node provisioned with different periods would leave the caller believing
		// it configured something it did not.
		const mismatched = (
			[
				['network', existing.network, request.network],
				['contestationPeriodSeconds', existing.contestationPeriodSeconds, request.contestationPeriodSeconds],
				['depositPeriodSeconds', existing.depositPeriodSeconds, request.depositPeriodSeconds],
				['unsyncedPeriodSeconds', existing.unsyncedPeriodSeconds, request.unsyncedPeriodSeconds],
				['depositActivationSeconds', existing.depositActivationSeconds, request.depositActivationSeconds],
				...(requestedHydra !== null
					? ([['hydraSigningKey', existing.hydraVerificationKey, requestedHydra.verificationKey.cborHex]] as const)
					: []),
			] as const
		).filter(([, stored, requested]) => stored !== requested);

		if (mismatched.length > 0) {
			const fields = mismatched.map(([field]) => field).join(', ');
			throw new ProvisionError(
				`idempotency key ${request.idempotencyKey} was already used with different parameters (${fields}); ` +
					'use a fresh key for a different request',
				409,
			);
		}

		if (!mayDiscloseSecrets(existing)) {
			// Already acknowledged. The node is real, but its keys are sealed.
			return { record: existing, secrets: null, replayed: true };
		}
		return { record: existing, secrets: await readSecrets(deps.store, existing.nodeId), replayed: true };
	}

	const nodeId = deps.newNodeId();
	const triple = deps.ports.allocate();

	try {
		const nodeDir = await deps.store.ensureLayout(nodeId);
		const keysDir = path.join(nodeDir, 'keys');

		const hydra = requestedHydra ?? generateHydraKeyPair();
		const cardano = generateCardanoKeyPair();

		// All writers must finish before rollback removes the directory. Promise.all
		// rejects on the first failure while its other writes are still in flight.
		const keyWrites = await Promise.allSettled([
			writeFileAtomic(path.join(keysDir, 'hydra.sk'), serializeEnvelope(hydra.signingKey), { mode: 0o600 }),
			writeFileAtomic(path.join(keysDir, 'hydra.vk'), serializeEnvelope(hydra.verificationKey), { mode: 0o600 }),
			writeFileAtomic(path.join(keysDir, 'cardano.sk'), serializeEnvelope(cardano.signingKey), { mode: 0o600 }),
			writeFileAtomic(path.join(keysDir, 'cardano.vk'), serializeEnvelope(cardano.verificationKey), { mode: 0o600 }),
		]);
		const failedKeyWrite = keyWrites.find((result): result is PromiseRejectedResult => result.status === 'rejected');
		if (failedKeyWrite) throw failedKeyWrite.reason;

		const createdAt = deps.now().toISOString();
		const record: NodeRecord = {
			nodeId,
			state: 'PendingEscrow',
			desired: 'Stopped',
			network: request.network,
			apiPort: triple.apiPort,
			peerPort: triple.peerPort,
			monitoringPort: triple.monitoringPort,
			advertise: deps.advertiseFor(triple.peerPort),
			peers: [],
			contestationPeriodSeconds: request.contestationPeriodSeconds,
			depositPeriodSeconds: request.depositPeriodSeconds,
			unsyncedPeriodSeconds: request.unsyncedPeriodSeconds,
			depositActivationSeconds: request.depositActivationSeconds,
			hydraVerificationKey: hydra.verificationKey.cborHex,
			cardanoVerificationKey: cardano.verificationKey.cborHex,
			escrowAckedAt: null,
			idempotencyKey: request.idempotencyKey,
			createdAt,
			updatedAt: createdAt,
			startAttempts: 0,
			lastStopUndrained: false,
		};
		await deps.store.write(record);

		return {
			record,
			secrets: {
				hydraSigningKey: serializeEnvelope(hydra.signingKey),
				cardanoSigningKey: serializeEnvelope(cardano.signingKey),
			},
			replayed: false,
		};
	} catch (error) {
		// Never leave key material behind for a node that does not exist, and
		// never leak the port. Cleanup order matters: remove the directory (which
		// holds hydra.sk / cardano.sk) before releasing the slot.
		let keyCleanupError: unknown;
		let directoryCleanupError: unknown;
		try {
			await deps.store.remove(nodeId);
		} catch (cleanupError) {
			directoryCleanupError = cleanupError;
			// If registry cleanup fails, remove the signing-key directory on its
			// own. Plain unlink is not secure erasure; the volume must be encrypted.
			try {
				await fs.rm(path.join(deps.store.nodeDir(nodeId), 'keys'), { recursive: true, force: true });
			} catch (errorRemovingKeys) {
				keyCleanupError = errorRemovingKeys;
			}
			deps.logger?.error(
				`[provision] could not remove node ${nodeId} after a failed provision: ${
					cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
				}; signing keys ${keyCleanupError === undefined ? 'removed by fallback' : 'may remain on disk'}`,
			);
		}
		// The record never had peers, so no ruleset opened this port.
		deps.ports.releaseUnpeered(triple.peerPort);
		if (keyCleanupError !== undefined) {
			throw new AggregateError(
				[error, directoryCleanupError, keyCleanupError],
				`failed to provision node ${nodeId} and remove its signing keys; key material may remain on disk`,
			);
		}
		throw error;
	}
}

/**
 * Seal the disclosure path and hand the node to the supervisor.
 *
 * The node still does not start until its peers are configured, because
 * `--initial-cluster` is fixed at boot and a node started before the handshake
 * would bootstrap a cluster the counterparty cannot join.
 */
export async function acknowledgeEscrow(nodeId: string, deps: ProvisionDeps): Promise<NodeRecord> {
	const updated = await deps.store.update(nodeId, (current) => {
		// Check under the write queue so a delayed duplicate cannot reset a live node.
		if (current.escrowAckedAt !== null) return current;
		// The ack is what starts a node, and a node never acked has no head.
		if (deps.ledgerParamsRefusal) throw new ProvisionError(deps.ledgerParamsRefusal, 409);
		return {
			...current,
			state: 'Stopped',
			desired: 'Running',
			escrowAckedAt: deps.now().toISOString(),
		};
	});
	if (updated === null) {
		throw new ProvisionError(`no such node: ${nodeId}`, 404);
	}
	return updated;
}

/** Remove only inactive generation directories made by this implementation. */
async function pruneUnusedPeerKeyGenerations(peersDir: string, activeGeneration?: string): Promise<void> {
	for (const entry of await fs.readdir(peersDir, { withFileTypes: true })) {
		if (!entry.isDirectory() || !isPeerKeyGeneration(entry.name) || entry.name === activeGeneration) continue;
		await fs.rm(path.join(peersDir, entry.name), { recursive: true, force: true });
	}
}

/**
 * Set the counterparty's peers. Only permitted while the node is stopped: the
 * peer set becomes etcd's `--initial-cluster`, which is fixed at process start.
 */
export async function setPeers(
	nodeId: string,
	peers: PeerRecord[],
	deps: ProvisionDeps,
	options: { onlyIfUnconfigured?: boolean } = {},
): Promise<NodeRecord> {
	if (peers.length === 0) {
		throw new ProvisionError('at least one peer is required', 400);
	}
	if (peers.some((peer) => parsePeerAdvertise(peer.advertise) === null)) {
		throw new ProvisionError('every peer advertise address must be a valid host:port', 400);
	}
	if (new Set(peers.map((peer) => peer.advertise)).size !== peers.length) {
		throw new ProvisionError('duplicate peer advertise addresses', 400);
	}
	for (const peer of peers) {
		const rejection = await deps.checkPeerTarget(peer.advertise);
		if (rejection !== null) {
			throw new ProvisionError(rejection, 400);
		}
	}

	const nodeDir = deps.store.nodeDir(nodeId);
	const peersDir = path.join(nodeDir, 'peers');

	// The queue keeps peer changes and start claims in order. Key files for each
	// change go into a new directory; node.json selects it only after every file
	// is durable. A failed write cannot alter the keys selected by the old record.
	const updated = await deps.store.updateAsync(nodeId, async (current) => {
		// Recovery must not replace a peer change or removal that won this queue.
		if (
			options.onlyIfUnconfigured &&
			(current.peers.length > 0 || current.removalRequested || current.state === 'Removing')
		) {
			return current;
		}
		// Peers make an acked node startable, and a node without peers has no head.
		// Redemption recovery comes through here too.
		if (deps.ledgerParamsRefusal && current.peers.length === 0) {
			throw new ProvisionError(deps.ledgerParamsRefusal, 409);
		}
		// Enforced, not merely documented: the peer set becomes --initial-cluster,
		// which is fixed at process start and determines the content-addressed etcd
		// data directory.
		assertQuiescentForPeerChange(current);
		if (peers.some((peer) => peer.advertise === current.advertise)) {
			throw new ProvisionError('a node cannot list its own advertise address as a peer', 400);
		}
		await fs.mkdir(peersDir, { recursive: true });
		if ((await fs.lstat(peersDir)).isSymbolicLink()) {
			throw new ProvisionError('peer key directory cannot be a symlink', 409);
		}
		// Only UUID directories made by this code are removable. Keep the
		// generation selected by node.json and any older flat legacy keys.
		await pruneUnusedPeerKeyGenerations(peersDir, current.peerKeysGeneration);
		const generation = randomUUID();
		const generationDir = peerKeyDirectory(nodeDir, generation);
		const keyFiles = peers.flatMap((peer, index) => [
			{
				fileName: `${index}-hydra.vk`,
				contents: serializeEnvelope({
					type: 'HydraVerificationKey_ed25519',
					description: '',
					cborHex: peer.hydraVerificationKey,
				}),
			},
			{
				fileName: `${index}-cardano.vk`,
				contents: serializeEnvelope({
					type: 'PaymentVerificationKeyShelley_ed25519',
					description: 'Payment Verification Key',
					cborHex: peer.cardanoVerificationKey,
				}),
			},
		]);
		// A non-recursive leaf create rejects an existing directory or symlink.
		await fs.mkdir(generationDir, { mode: 0o700 });
		const writes = keyFiles.map(({ fileName, contents }) =>
			writeFileAtomic(path.join(generationDir, fileName), contents, { mode: 0o600 }),
		);
		// Promise.all rejects before sibling writes finish. Keep the queue held
		// until every write settles, even if one has failed.
		const results = await Promise.allSettled(writes);
		const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
		if (failure) throw failure.reason;
		await fsyncDir(peersDir);

		return { ...current, peers, peerKeysGeneration: generation };
	});
	if (updated === null) {
		throw new ProvisionError(`no such node: ${nodeId}`, 404);
	}
	return updated;
}
