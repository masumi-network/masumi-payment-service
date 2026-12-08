import type { Prisma } from '@masumi/payment-core/db';

export type X402CreditReservation = {
	apiKeyId: string;
	creditUnit: string | null;
	creditRowId: string | null;
	amount: bigint;
};

export type X402CreditRefundResult = 'none' | 'pinned' | 'fallback' | 'missing';

/**
 * Put a usage-credit reservation back on the key's ledger. Shared by the signing-failure
 * path in pay.ts and the outbound settlement check, so both give credits back the same way.
 *
 * 'none' means nothing was debited (an unlimited key, or a legacy row with no record).
 *
 * Pinned to the row the reservation actually debited. Matching on (apiKeyId, unit) instead
 * would credit whichever row holds that unit now, so an admin credit reset between debit and
 * refund would inflate the replacement balance by an amount that was never spent from it.
 *
 * Throws on a database error: the caller decides whether that rolls back its transaction or
 * is only logged.
 */
export async function restoreX402ReservedCredits(
	client: Pick<Prisma.TransactionClient, 'unitValue'>,
	reservation: X402CreditReservation,
): Promise<X402CreditRefundResult> {
	if (reservation.creditUnit == null) return 'none';
	if (reservation.creditRowId != null) {
		const result = await client.unitValue.updateMany({
			where: { id: reservation.creditRowId },
			data: { amount: { increment: reservation.amount } },
		});
		if (result.count === 1) return 'pinned';
	}
	// The pinned row is gone. Credit the key's current row for the same unit instead of
	// dropping the refund: the debit really did reduce this key's balance for this unit, so
	// the amount is owed to it wherever that balance now lives (a Cardano purchase
	// consolidating duplicates, or an admin rewriting the unit, can retire the id). Scoped to
	// (apiKeyId, unit) so it can never credit another key or another asset.
	//
	// Resolved to ONE row id first. Incrementing on (apiKeyId, unit) directly would credit
	// EVERY row for that unit, and the ledger permits duplicates (which is why the reservation
	// consolidates them), so a two-row unit would be refunded twice, silently widening the
	// only spend cap this key has.
	const replacement = await client.unitValue.findFirst({
		where: { apiKeyId: reservation.apiKeyId, unit: reservation.creditUnit },
		orderBy: { id: 'asc' },
		select: { id: true },
	});
	if (replacement == null) return 'missing';
	const fallback = await client.unitValue.updateMany({
		where: { id: replacement.id },
		data: { amount: { increment: reservation.amount } },
	});
	return fallback.count === 1 ? 'fallback' : 'missing';
}
