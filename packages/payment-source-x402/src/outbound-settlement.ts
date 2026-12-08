import { type Prisma, X402PaymentDirection, X402PaymentStatus, prisma } from '@masumi/payment-core/db';
import { logger } from '@masumi/payment-core/logger';
import { parseAbiItem } from 'viem';
import { buildPublicClient } from './balance';
import { restoreX402ReservedCredits } from './credit-refund';
import { assertRpcServesDeclaredChain, type HexAddress } from './internal';

// An outbound payment hands the caller a signed EIP-3009 authorization and stops there: the
// SELLER submits it, and nothing tells this node whether it did. Until now such an attempt stayed
// Verified for ever, and its usage-credit reservation stayed debited even when the seller never
// settled (a 5xx from the seller, a dropped request). This check closes that gap from the chain.
//
// Once the authorization's validBefore has passed, its outcome is final: the token contract
// refuses it afterwards. So read USDC's authorizationState(payer, nonce) at a FINALIZED block whose
// timestamp is past validBefore. A used nonce means the seller settled; an unused one means no
// money moved and never will, so the reservation goes back to the key.

// The candidate scan is bounded per cycle; the rest are picked up on later cycles.
const OUTBOUND_SETTLEMENT_BATCH_SIZE = 100;
// The seller can only have used the authorization between the attempt's creation and its
// validBefore, so the tx-hash search covers that window (plus slack for clock skew) and no more.
// Public RPCs refuse wide eth_getLogs ranges, so it runs in small chunks with a hard cap. The hash
// is a best-effort extra: the authorizationState read is the proof, and a miss records null.
const LOG_WINDOW_SLACK_SECONDS = 60;
const LOG_CHUNK_BLOCKS = 200n;
const MAX_LOG_CHUNKS = 20;
// Blocks back from finalized used to measure the chain's average block time.
const BLOCK_TIME_SAMPLE_BLOCKS = 1_000n;

const EXPIRED_ERROR_REASON = 'authorization_expired_unsettled';
const EXPIRED_ERROR_MESSAGE = 'The payment authorization expired without being settled on-chain; no funds moved';

const AUTHORIZATION_STATE_ABI = [
	{
		type: 'function',
		name: 'authorizationState',
		stateMutability: 'view',
		inputs: [
			{ name: 'authorizer', type: 'address' },
			{ name: 'nonce', type: 'bytes32' },
		],
		outputs: [{ type: 'bool' }],
	},
] as const;
const AUTHORIZATION_USED_EVENT = parseAbiItem(
	'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
);

const OUTBOUND_ATTEMPT_SELECT = {
	id: true,
	createdAt: true,
	apiKeyId: true,
	asset: true,
	amount: true,
	payTo: true,
	paymentPayloadHash: true,
	authorizationNonce: true,
	authorizationValidBefore: true,
	supportedPaymentSourceId: true,
	registryRequestId: true,
	reservedCreditUnit: true,
	reservedCreditRowId: true,
	Network: { select: { id: true, caip2Id: true, rpcUrl: true, displayName: true } },
	EvmWallet: { select: { address: true } },
} satisfies Prisma.X402PaymentAttemptSelect;

type OutboundAttempt = Prisma.X402PaymentAttemptGetPayload<{ select: typeof OUTBOUND_ATTEMPT_SELECT }>;
type PublicClient = Awaited<ReturnType<typeof buildPublicClient>>;
type FinalizedBlock = { number: bigint; timestamp: bigint; secondsPerBlock: number | null };

export type X402OutboundSettlementWebhook = {
	attemptId: string;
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

type Authorization = { from: HexAddress; nonce: HexAddress; validBefore: bigint };

// pay.ts records the nonce and expiry in clear at signing, so no payload is decrypted here.
function readAuthorization(attempt: OutboundAttempt): Authorization | null {
	const from = attempt.EvmWallet?.address;
	const nonce = attempt.authorizationNonce;
	const validBefore = attempt.authorizationValidBefore;
	if (from == null || nonce == null || validBefore == null) return null;
	if (!/^0x[0-9a-f]{64}$/i.test(nonce) || !/^0x[0-9a-f]{40}$/i.test(from)) return null;
	return {
		from: from as HexAddress,
		nonce: nonce as HexAddress,
		validBefore: BigInt(Math.floor(validBefore.getTime() / 1000)),
	};
}

function blockAtOrNull(finalized: FinalizedBlock, unixSeconds: number): bigint | null {
	if (finalized.secondsPerBlock == null) return null;
	const back = Math.ceil((Number(finalized.timestamp) - unixSeconds) / finalized.secondsPerBlock);
	const block = finalized.number - BigInt(Math.max(back, 0));
	return block < 0n ? 0n : block;
}

async function findSettlementTxHash(
	client: PublicClient,
	asset: HexAddress,
	authorization: Authorization,
	createdAt: Date,
	finalized: FinalizedBlock,
): Promise<string | null> {
	const fromBlock = blockAtOrNull(finalized, Math.floor(createdAt.getTime() / 1000) - LOG_WINDOW_SLACK_SECONDS);
	const toBlock = blockAtOrNull(finalized, Number(authorization.validBefore) + LOG_WINDOW_SLACK_SECONDS);
	if (fromBlock == null || toBlock == null) return null;
	try {
		let chunkStart = fromBlock;
		for (let chunk = 0; chunk < MAX_LOG_CHUNKS && chunkStart <= toBlock; chunk++) {
			const chunkEnd = chunkStart + LOG_CHUNK_BLOCKS - 1n < toBlock ? chunkStart + LOG_CHUNK_BLOCKS - 1n : toBlock;
			const logs = await client.getLogs({
				address: asset,
				event: AUTHORIZATION_USED_EVENT,
				args: { authorizer: authorization.from, nonce: authorization.nonce },
				fromBlock: chunkStart,
				toBlock: chunkEnd,
			});
			if (logs[0]?.transactionHash != null) return logs[0].transactionHash;
			chunkStart = chunkEnd + 1n;
		}
	} catch (error) {
		logger.warn('x402 outbound settlement check could not find the settlement tx hash', {
			error: error instanceof Error ? error.message : 'Unknown error',
		});
	}
	return null;
}

// Average seconds per block over the last BLOCK_TIME_SAMPLE_BLOCKS. Null when it cannot be
// measured; the tx-hash lookup is then skipped, the verdict is not.
async function measureSecondsPerBlock(client: PublicClient, finalized: { number: bigint; timestamp: bigint }) {
	if (finalized.number <= BLOCK_TIME_SAMPLE_BLOCKS) return null;
	try {
		const sample = await client.getBlock({ blockNumber: finalized.number - BLOCK_TIME_SAMPLE_BLOCKS });
		const seconds = Number(finalized.timestamp - sample.timestamp) / Number(BLOCK_TIME_SAMPLE_BLOCKS);
		return seconds > 0 ? seconds : null;
	} catch {
		return null;
	}
}

function buildWebhook(
	attempt: OutboundAttempt,
	payer: string | null,
	settled: boolean,
	txHash: string | null,
): X402OutboundSettlementWebhook | null {
	if (attempt.payTo == null) return null;
	return {
		attemptId: attempt.id,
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
async function applyOutcome(attempt: OutboundAttempt, settled: boolean, txHash: string | null): Promise<boolean> {
	return prisma.$transaction(async (tx) => {
		const claimed = await tx.x402PaymentAttempt.updateMany({
			where: { id: attempt.id, status: X402PaymentStatus.Verified },
			data: settled
				? { status: X402PaymentStatus.Settled }
				: { status: X402PaymentStatus.Failed, errorReason: EXPIRED_ERROR_REASON, errorMessage: EXPIRED_ERROR_MESSAGE },
		});
		if (claimed.count !== 1) return false;

		if (!settled) {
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
		}

		// paymentPayloadHash is unique across settlements. A row for the same payload can only
		// exist if this node also settled it inbound (paying itself); keep that one.
		if (attempt.paymentPayloadHash != null) {
			const existing = await tx.x402Settlement.findUnique({
				where: { paymentPayloadHash: attempt.paymentPayloadHash },
				select: { id: true },
			});
			if (existing == null) {
				await tx.x402Settlement.create({
					data: {
						paymentAttemptId: attempt.id,
						paymentPayloadHash: attempt.paymentPayloadHash,
						success: true,
						txHash,
						amount: attempt.amount,
					},
				});
			}
		}
		return true;
	});
}

async function checkNetworkAttempts(attempts: OutboundAttempt[]): Promise<X402OutboundSettlementWebhook[]> {
	const network = attempts[0].Network;
	let client: PublicClient;
	let finalized: FinalizedBlock;
	try {
		client = await buildPublicClient(network);
		await assertRpcServesDeclaredChain(client, network.caip2Id);
		const block = await client.getBlock({ blockTag: 'finalized' });
		const secondsPerBlock = await measureSecondsPerBlock(client, block);
		finalized = { number: block.number, timestamp: block.timestamp, secondsPerBlock };
	} catch (error) {
		logger.warn('x402 outbound settlement check skipped a network: RPC unavailable', {
			caip2Network: network.caip2Id,
			error: error instanceof Error ? error.message : 'Unknown error',
		});
		return [];
	}

	const webhooks: X402OutboundSettlementWebhook[] = [];
	for (const attempt of attempts) {
		const authorization = readAuthorization(attempt);
		// Not final yet: the seller may still submit it until the finalized chain passes validBefore.
		if (authorization == null || finalized.timestamp <= authorization.validBefore) continue;
		const payer = authorization.from;
		const asset = attempt.asset as HexAddress;
		try {
			const used = await client.readContract({
				address: asset,
				abi: AUTHORIZATION_STATE_ABI,
				functionName: 'authorizationState',
				args: [authorization.from, authorization.nonce],
				blockNumber: finalized.number,
			});
			const txHash = used
				? await findSettlementTxHash(client, asset, authorization, attempt.createdAt, finalized)
				: null;
			if (!(await applyOutcome(attempt, used, txHash))) continue;
			const webhook = buildWebhook(attempt, payer, used, txHash);
			if (webhook != null) webhooks.push(webhook);
		} catch (error) {
			logger.warn('x402 outbound settlement check failed for an attempt; retrying next cycle', {
				attemptId: attempt.id,
				error: error instanceof Error ? error.message : 'Unknown error',
			});
		}
	}
	return webhooks;
}

/**
 * Resolve outbound payments whose authorization has expired: Settled when the seller used it,
 * Failed (with the key's usage credits given back) when nobody did. Returns one webhook payload
 * per resolved attempt; the app emits them.
 */
export async function resolveExpiredX402OutboundPayments(): Promise<X402OutboundSettlementWebhook[]> {
	const attempts = await prisma.x402PaymentAttempt.findMany({
		where: {
			direction: X402PaymentDirection.OutboundPayment,
			status: X402PaymentStatus.Verified,
			// Wall-clock prefilter only; the finalized block's timestamp is the real test below.
			authorizationValidBefore: { lt: new Date() },
		},
		orderBy: { authorizationValidBefore: 'asc' },
		take: OUTBOUND_SETTLEMENT_BATCH_SIZE,
		select: OUTBOUND_ATTEMPT_SELECT,
	});
	const byNetwork = new Map<string, OutboundAttempt[]>();
	for (const attempt of attempts) {
		const group = byNetwork.get(attempt.Network.id);
		if (group == null) byNetwork.set(attempt.Network.id, [attempt]);
		else group.push(attempt);
	}
	const webhooks: X402OutboundSettlementWebhook[] = [];
	for (const group of byNetwork.values()) {
		webhooks.push(...(await checkNetworkAttempts(group)));
	}
	return webhooks;
}
