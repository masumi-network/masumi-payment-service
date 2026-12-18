import { type Prisma, X402PaymentDirection, X402PaymentStatus, prisma } from '@masumi/payment-core/db';
import { logger } from '@masumi/payment-core/logger';
import { buildPublicClient } from './balance';
import { restoreX402ReservedCredits } from './credit-refund';
import { assertRpcServesDeclaredChain, type HexAddress } from './internal';
import {
	type FinalizedBlock,
	type OutboundAuthorization,
	type PublicClient,
	findSettlementTxHash,
	isAuthorizationUsed,
	measureSecondsPerBlock,
	parseOutboundAuthorization,
} from './outbound-authorization';

// An outbound payment hands the caller a signed authorization and stops there: the SELLER
// submits it, and nothing tells this node whether it did. Until now such an attempt stayed
// Verified for ever, and its usage-credit reservation stayed debited even when the seller never
// settled (a 5xx from the seller, a dropped request). This check closes that gap from the chain.
//
// Once the authorization's expiry has passed, its outcome is final: the contract refuses it
// afterwards. So read the used-nonce state at a FINALIZED block whose timestamp is past the
// expiry. A used nonce means the seller settled; an unused one means no money moved and never
// will, so the reservation goes back to the key.
//
// Limit: EIP-3009 cancelAuthorization also marks a nonce used. This node never cancels, so a
// used nonce is read as settled; a cancel made with the wallet key elsewhere would read the same.

// Each network is paged separately, so rows that cannot be resolved (a dead RPC, a token that
// reverts) never starve another network, and a stuck row never starves later rows on its own
// network. The page cap bounds one cycle; the rest are picked up on later cycles.
const PAGE_SIZE = 100;
const MAX_PAGES_PER_NETWORK = 10;

const EXPIRED_ERROR_REASON = 'authorization_expired_unsettled';
const EXPIRED_ERROR_MESSAGE = 'The payment authorization expired without being settled on-chain; no funds moved';

const OUTBOUND_ATTEMPT_SELECT = {
	id: true,
	createdAt: true,
	apiKeyId: true,
	asset: true,
	amount: true,
	payTo: true,
	paymentPayloadHash: true,
	authorizationMethod: true,
	authorizationNonce: true,
	authorizationValidBefore: true,
	payerAddress: true,
	supportedPaymentSourceId: true,
	registryRequestId: true,
	reservedCreditUnit: true,
	reservedCreditRowId: true,
	Network: { select: { id: true, caip2Id: true, rpcUrl: true, displayName: true } },
	EvmWallet: { select: { address: true } },
} satisfies Prisma.X402PaymentAttemptSelect;

type OutboundAttempt = Prisma.X402PaymentAttemptGetPayload<{ select: typeof OUTBOUND_ATTEMPT_SELECT }>;
type NetworkChain = { client: PublicClient; finalized: FinalizedBlock; secondsPerBlock: () => Promise<number | null> };

export type X402OutboundSettlementWebhook = {
	attemptId: string;
	direction: typeof X402PaymentDirection.OutboundPayment;
	paymentPayloadHash: string | null;
	supportedPaymentSourceId: string | null;
	registryRequestId: string | null;
	caip2Network: string;
	asset: string;
	amount: string;
	payTo: string;
	payer: string | null;
	txHash: string | null;
	success: boolean;
	errorReason: string | null;
	errorMessage: string | null;
};

function pendingWhere(now: Date) {
	return {
		direction: X402PaymentDirection.OutboundPayment,
		status: X402PaymentStatus.Verified,
		// Wall-clock prefilter only; the finalized block's timestamp is the real test below.
		authorizationValidBefore: { lt: now },
	} satisfies Prisma.X402PaymentAttemptWhereInput;
}

function buildWebhook(
	attempt: OutboundAttempt,
	payer: string,
	settled: boolean,
	txHash: string | null,
): X402OutboundSettlementWebhook | null {
	if (attempt.payTo == null) {
		logger.warn('Skipping x402 outbound settlement webhook because the attempt has no payee address', {
			attemptId: attempt.id,
		});
		return null;
	}
	return {
		attemptId: attempt.id,
		direction: X402PaymentDirection.OutboundPayment,
		paymentPayloadHash: attempt.paymentPayloadHash,
		supportedPaymentSourceId: attempt.supportedPaymentSourceId,
		registryRequestId: attempt.registryRequestId,
		caip2Network: attempt.Network.caip2Id,
		asset: attempt.asset,
		amount: attempt.amount.toString(),
		payTo: attempt.payTo,
		payer,
		txHash,
		success: settled,
		errorReason: settled ? null : EXPIRED_ERROR_REASON,
		errorMessage: settled ? null : EXPIRED_ERROR_MESSAGE,
	};
}

// Apply the chain's verdict. The Verified -> final transition is the claim: only the caller that
// moves the row refunds, so two overlapping cycles (or two node instances) cannot refund twice.
// The refund runs in the same transaction, so a failed refund leaves the row Verified for retry.
// The tx hash stays on the attempt: X402Settlement rows record this node's inbound income only.
async function applyOutcome(attempt: OutboundAttempt, settled: boolean, txHash: string | null): Promise<boolean> {
	return prisma.$transaction(async (tx) => {
		const claimed = await tx.x402PaymentAttempt.updateMany({
			where: { id: attempt.id, status: X402PaymentStatus.Verified },
			data: settled
				? { status: X402PaymentStatus.Settled, settlementTxHash: txHash }
				: { status: X402PaymentStatus.Failed, errorReason: EXPIRED_ERROR_REASON, errorMessage: EXPIRED_ERROR_MESSAGE },
		});
		if (claimed.count !== 1) return false;
		if (settled) return true;

		const refund = await restoreX402ReservedCredits(tx, {
			apiKeyId: attempt.apiKeyId,
			creditUnit: attempt.reservedCreditUnit,
			creditRowId: attempt.reservedCreditRowId,
			amount: attempt.amount,
		});
		if (refund === 'missing') {
			logger.error('x402 expired outbound payment: no credit row to refund — needs reconciliation', {
				attemptId: attempt.id,
				unit: attempt.reservedCreditUnit,
				amount: attempt.amount.toString(),
			});
		}
		return true;
	});
}

async function connectNetwork(network: OutboundAttempt['Network']): Promise<NetworkChain | null> {
	try {
		const client = await buildPublicClient(network);
		await assertRpcServesDeclaredChain(client, network.caip2Id);
		const block = await client.getBlock({ blockTag: 'finalized' });
		const finalized = { number: block.number, timestamp: block.timestamp };
		// Measured once per network per cycle, and only when a used nonce needs its tx hash.
		let secondsPerBlock: Promise<number | null> | undefined;
		return {
			client,
			finalized,
			secondsPerBlock: () => (secondsPerBlock ??= measureSecondsPerBlock(client, finalized)),
		};
	} catch (error) {
		logger.warn('x402 outbound settlement check skipped a network: RPC unavailable or not the declared chain', {
			caip2Network: network.caip2Id,
			error: error instanceof Error ? error.message : 'Unknown error',
		});
		return null;
	}
}

async function resolveAttempt(
	chain: NetworkChain,
	attempt: OutboundAttempt,
	authorization: OutboundAuthorization,
): Promise<X402OutboundSettlementWebhook | null> {
	const asset = attempt.asset as HexAddress;
	try {
		const used = await isAuthorizationUsed(chain.client, asset, authorization, chain.finalized.number);
		const txHash = used
			? await findSettlementTxHash(
					chain.client,
					{ asset, payTo: attempt.payTo, amount: attempt.amount, createdAt: attempt.createdAt },
					authorization,
					chain.finalized,
					await chain.secondsPerBlock(),
				)
			: null;
		if (!(await applyOutcome(attempt, used, txHash))) return null;
		return buildWebhook(attempt, authorization.from, used, txHash);
	} catch (error) {
		logger.warn('x402 outbound settlement check failed for an attempt; retrying next cycle', {
			attemptId: attempt.id,
			error: error instanceof Error ? error.message : 'Unknown error',
		});
		return null;
	}
}

async function resolveNetwork(networkId: string, now: Date): Promise<X402OutboundSettlementWebhook[]> {
	const webhooks: X402OutboundSettlementWebhook[] = [];
	let chain: NetworkChain | null = null;
	let after: { validBefore: Date; id: string } | null = null;
	for (let page = 0; page < MAX_PAGES_PER_NETWORK; page++) {
		const attempts: OutboundAttempt[] = await prisma.x402PaymentAttempt.findMany({
			where: {
				...pendingWhere(now),
				networkId,
				...(after == null
					? {}
					: {
							OR: [
								{ authorizationValidBefore: { gt: after.validBefore } },
								{ authorizationValidBefore: after.validBefore, id: { gt: after.id } },
							],
						}),
			},
			orderBy: [{ authorizationValidBefore: 'asc' }, { id: 'asc' }],
			take: PAGE_SIZE,
			select: OUTBOUND_ATTEMPT_SELECT,
		});
		if (attempts.length === 0) break;
		chain ??= await connectNetwork(attempts[0].Network);
		if (chain == null) break;

		for (const attempt of attempts) {
			// Every new attempt records immutable payerAddress at signing time (Safe or EOA).
			// Legacy rows without payerAddress predated guarded Safes, so they fall back to the EOA only.
			const authorization = parseOutboundAuthorization({
				...attempt,
				payerAddress: attempt.payerAddress ?? attempt.EvmWallet?.address ?? null,
			});
			if (authorization == null) {
				logger.warn('x402 outbound settlement check cannot read an attempt authorization; needs reconciliation', {
					attemptId: attempt.id,
				});
				continue;
			}
			// Not final yet: the seller may still submit it until the finalized chain passes the
			// expiry. Rows are sorted by expiry, so no later row on this network is final either.
			if (chain.finalized.timestamp <= authorization.validBefore) return webhooks;
			const webhook = await resolveAttempt(chain, attempt, authorization);
			if (webhook != null) webhooks.push(webhook);
		}
		if (attempts.length < PAGE_SIZE) break;
		const last = attempts[attempts.length - 1];
		after = { validBefore: last.authorizationValidBefore as Date, id: last.id };
	}
	return webhooks;
}

/**
 * Resolve outbound payments whose authorization has expired: Settled when the seller used it,
 * Failed (with the key's usage credits given back) when nobody did. Returns one webhook payload
 * per resolved attempt; the app emits them.
 */
export async function resolveExpiredX402OutboundPayments(): Promise<X402OutboundSettlementWebhook[]> {
	const now = new Date();
	const networks = await prisma.x402PaymentAttempt.groupBy({ by: ['networkId'], where: pendingWhere(now) });
	const webhooks: X402OutboundSettlementWebhook[] = [];
	for (const { networkId } of networks) {
		webhooks.push(...(await resolveNetwork(networkId, now)));
	}
	return webhooks;
}
