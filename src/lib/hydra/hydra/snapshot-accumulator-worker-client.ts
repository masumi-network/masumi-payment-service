/**
 * The KZG accumulator, computed on a worker thread.
 *
 * History replay recomputes the accumulator over a head's whole UTxO set for
 * every signed snapshot. On the event loop that is seconds per frame for a busy
 * head, back to back, and nothing else in the process runs meanwhile: database
 * pool connects time out and every request and job fails with them. On a
 * worker the main thread only waits.
 *
 * One worker serves every head; requests queue in it. If the worker cannot be
 * started at all, the computation falls back to the event loop — slower for
 * the process, but a head that replays slowly is better than one that cannot
 * replay.
 */
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

import { logger } from '@masumi/payment-core/logger';
import { HydraProtocolError, HydraTransportError } from './errors';
import { computeHydraAccumulatorHash, computeHydraMembershipWitness } from './snapshot-accumulator';
import type { HydraSnapshotProtocol } from './snapshot-limits';

/** Computes the accumulator hash of serialized outputs, synchronously or not. */
export type HydraAccumulatorComputer = (
	serializedOutputs: string[],
	protocol?: HydraSnapshotProtocol,
) => string | Promise<string>;

/**
 * Generous: a large snapshot (up to 32767 outputs in Hydra 2.5.0) can take
 * several seconds on a developer machine. A worker that answers nothing for
 * this long while it holds requests is wedged, not busy. Measured from its last
 * answer, not from when a request was sent: the worker answers in order, and a
 * request queued behind other heads' snapshots is waiting, not stuck.
 */
const ACCUMULATOR_WORKER_TIMEOUT_MS = 120_000;

type Membership = ReturnType<typeof computeHydraMembershipWitness>;
type AccumulatorReply = { ready: true } | { id: number; hash?: string; proof?: Membership; error?: string };
type PendingRequest = {
	fallback: () => void;
	resolve: (reply: { hash?: string; proof?: Membership }) => void;
	reject: (error: Error) => void;
};
/** One started worker and the requests only it can answer. */
type WorkerSlot = {
	worker: Worker;
	pending: Map<number, PendingRequest>;
	/** The entry loaded: it posts `ready` once every import has resolved. */
	isReady: boolean;
	watchdog: NodeJS.Timeout | undefined;
};

/**
 * The worker entry, resolved against this module's own location. Under `tsx`
 * this module is `src/lib/hydra/hydra/*.ts`; in the build it is bundled into
 * `dist/`, where the entry is emitted beside it.
 */
function accumulatorWorkerUrl(): URL {
	return import.meta.url.endsWith('.ts')
		? new URL('../../../hydra-accumulator-worker.ts', import.meta.url)
		: new URL('./hydra-accumulator-worker.js', import.meta.url);
}

function settleInProcess(request: PendingRequest): void {
	try {
		request.fallback();
	} catch (error) {
		request.reject(error instanceof Error ? error : new HydraProtocolError(String(error)));
	}
}

function rejectAll(slot: WorkerSlot, error: Error): void {
	clearTimeout(slot.watchdog);
	slot.watchdog = undefined;
	for (const request of slot.pending.values()) request.reject(error);
	slot.pending.clear();
}

function startAccumulatorWorker() {
	const entry = accumulatorWorkerUrl();
	if (!entry.pathname.endsWith('.ts')) return new Worker(entry);
	// Under Node 24 the parent tsx loader does not resolve extensionless
	// imports in a worker. Explicitly load the local development entry.
	return new Worker(
		"const file = require('node:worker_threads').workerData; require('tsx/cjs/api').require(file, file)",
		{
			eval: true,
			workerData: fileURLToPath(entry),
			execArgv: [],
		},
	);
}
export function createWorkerAccumulatorComputer(createWorker: () => Worker = startAccumulatorWorker) {
	let current: WorkerSlot | undefined;
	let workerUnavailable = false;
	let nextRequestId = 0;

	const retire = (slot: WorkerSlot) => {
		if (current === slot) current = undefined;
		void slot.worker.terminate().catch(() => undefined);
	};

	/** (Re)arm the slot's watchdog while it holds requests; disarm it otherwise. */
	const watch = (slot: WorkerSlot) => {
		clearTimeout(slot.watchdog);
		slot.watchdog = undefined;
		if (slot.pending.size === 0) return;
		slot.watchdog = setTimeout(() => {
			// Wedged: every later request would wait behind it, so retire the
			// worker and fail what it still holds. The next request starts afresh.
			retire(slot);
			rejectAll(
				slot,
				new HydraTransportError(`Hydra accumulator worker answered nothing for ${ACCUMULATOR_WORKER_TIMEOUT_MS}ms`),
			);
		}, ACCUMULATOR_WORKER_TIMEOUT_MS);
		slot.watchdog.unref();
	};

	const markUnavailable = (error: unknown) => {
		workerUnavailable = true;
		logger.error('[HydraNode] KZG accumulator worker could not start; computing on the event loop', { error });
	};

	const startWorker = (): WorkerSlot | undefined => {
		if (current) return current;
		if (workerUnavailable) return undefined;
		let worker: Worker;
		try {
			worker = createWorker();
		} catch (error) {
			markUnavailable(error);
			return undefined;
		}
		const slot: WorkerSlot = { worker, pending: new Map(), isReady: false, watchdog: undefined };
		worker.on('message', (reply: AccumulatorReply) => {
			if ('ready' in reply) {
				slot.isReady = true;
				return;
			}
			const { id, error } = reply;
			const request = slot.pending.get(id);
			if (!request) return;
			slot.pending.delete(id);
			watch(slot);
			if (error === undefined) request.resolve(reply);
			else request.reject(new HydraProtocolError(error ?? 'Hydra accumulator worker returned no result'));
		});
		worker.on('error', (error) => {
			retire(slot);
			if (!slot.isReady) {
				// Failing before it is ready means the entry itself cannot load (a
				// missing build file, a broken loader): it never will, so stop trying
				// and answer what was already asked on the event loop. A failure after
				// that — out of memory on one huge snapshot — is this worker's alone,
				// and the next request starts a fresh one.
				markUnavailable(error);
				clearTimeout(slot.watchdog);
				for (const request of slot.pending.values()) settleInProcess(request);
				slot.pending.clear();
				return;
			}
			rejectAll(slot, new HydraTransportError('Hydra accumulator worker failed', { cause: error }));
		});
		worker.on('exit', (code) => {
			retire(slot);
			rejectAll(slot, new HydraTransportError(`Hydra accumulator worker exited with code ${code}`));
		});
		// Adding a message listener references the worker's port again. Unref
		// after registration so an idle worker cannot prevent process shutdown.
		worker.unref();
		current = slot;
		return slot;
	};

	function submit<T>(
		outputs: string[],
		member: string | undefined,
		protocol: HydraSnapshotProtocol | undefined,
		fallback: () => T,
		read: (reply: { hash?: string; proof?: Membership }) => T | undefined,
	) {
		const slot = startWorker();
		if (!slot) return fallback();
		const id = nextRequestId++;
		return new Promise<T>((resolve, reject) => {
			slot.pending.set(id, {
				fallback: () => resolve(fallback()),
				resolve: (reply) => {
					const result = read(reply);
					if (result === undefined) reject(new HydraProtocolError('Missing accumulator result'));
					else resolve(result);
				},
				reject,
			});
			if (slot.pending.size === 1) watch(slot);
			slot.worker.postMessage({ id, outputs, member, ...(protocol ? { protocol } : {}) });
		});
	}
	const compute = (outputs: string[], protocol?: HydraSnapshotProtocol) =>
		submit(
			outputs,
			undefined,
			protocol,
			() => computeHydraAccumulatorHash(outputs, protocol),
			(r) => r.hash,
		);
	const membership = (outputs: string[], member: string, protocol?: HydraSnapshotProtocol) =>
		submit(
			outputs,
			member,
			protocol,
			() => computeHydraMembershipWitness(outputs, member, protocol),
			(r) => r.proof,
		);
	return Object.assign(compute, { membership });
}
