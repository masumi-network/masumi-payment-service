import { TransactionStatus } from '@/generated/prisma/client';

type RecoveryTransactionCandidate = {
	id: string;
	txHash: string | null;
	status: TransactionStatus;
	createdAt?: Date | string;
};

export interface SelectRecoveryTransactionOptions<T extends RecoveryTransactionCandidate> {
	/**
	 * The request's current pointer. Must be considered alongside TransactionHistory
	 * because Confirmed current transactions are not yet copied into TransactionHistory;
	 * omitting it rewinds CurrentTransaction backwards to an already-spent escrow tx.
	 */
	currentTransaction?: T | null;
	/** Tracked live Hydra UTxO hash, if any; preferred when a Confirmed candidate matches it. */
	preferredTxHash?: string | null;
	/** Optional recovered confirmed rows (e.g. previously detached Hydra tx). */
	extraCandidates?: T[];
}

/**
 * Picks the transaction that `error-state-recovery` should re-pin as the
 * request's CurrentTransaction.
 *
 * A row without a txHash is never a valid target. The retried action reads
 * `CurrentTransaction.txHash` to locate its escrow UTxO, so re-pinning a
 * hash-less row fails immediately with 'Transaction hash not found' — and
 * because the selected row is excluded from `transactionsToFail`, it is never
 * cleared either, so every subsequent retry reproduces the same error. That
 * loop is exactly what wedged refund collection.
 *
 * `transactionHistory` arrives ordered newest-first.
 */
export function selectRecoveryTransaction<T extends RecoveryTransactionCandidate>(
	transactionHistory: T[],
	options?: SelectRecoveryTransactionOptions<T>,
): T | undefined {
	const hasUsableHash = (tx: T) => tx.txHash != null;
	const seenIds = new Set<string>();
	const candidates: T[] = [];
	const pushUnique = (tx: T | null | undefined) => {
		if (!tx || seenIds.has(tx.id)) return;
		seenIds.add(tx.id);
		candidates.push(tx);
	};
	pushUnique(options?.currentTransaction);
	for (const tx of options?.extraCandidates ?? []) pushUnique(tx);
	for (const tx of transactionHistory) pushUnique(tx);

	const sortNewestFirst = (list: T[]) =>
		[...list].sort((a, b) => {
			if (a.createdAt != null && b.createdAt != null) {
				const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
				if (diff !== 0) return diff;
			}
			return 0;
		});

	const preferredHash = options?.preferredTxHash?.trim().toLowerCase() || null;

	// Priority 1: most recent Confirmed transaction (preferring the tracked live Hydra UTxO hash).
	const confirmed = sortNewestFirst(
		candidates.filter((tx) => tx.status === TransactionStatus.Confirmed && hasUsableHash(tx)),
	);
	if (preferredHash) {
		const exactConfirmed = confirmed.find((tx) => tx.txHash?.toLowerCase() === preferredHash);
		if (exactConfirmed) return exactConfirmed;
	}
	if (confirmed.length > 0) return confirmed[0];

	// Priority 2: most recent Pending transaction (preferring the tracked live Hydra UTxO hash).
	const pending = sortNewestFirst(
		candidates.filter((tx) => tx.status === TransactionStatus.Pending && hasUsableHash(tx)),
	);
	if (preferredHash) {
		const exactPending = pending.find((tx) => tx.txHash?.toLowerCase() === preferredHash);
		if (exactPending) return exactPending;
	}
	return pending[0];
}
