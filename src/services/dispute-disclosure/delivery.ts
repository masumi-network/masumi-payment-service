import { buildDisputeProof } from './hydra-proof';
import { signWithLocalWallet, disputeMessageHash } from './signing';
import { confirmedDispute } from './observation';
import { OnChainState, PaymentSourceType, TransactionLayer, TransactionStatus, prisma } from '@masumi/payment-core/db';
import { logger } from '@masumi/payment-core/logger';
import { getPaymentScriptFromPaymentSourceV2 } from '@masumi/payment-source-v2';
import { decrypt } from '@/utils/security/encryption';
import { generateHash } from '@/utils/crypto';
import { evidenceTargets, sendEvidence, type EvidenceTarget } from './destination';
import { sellerEvidenceSchema } from './seller-evidence';

type Candidate = {
	paymentRequestId: string;
	resultHash: string;
	attempts: number;
	disputeTxHash: string;
};

async function deliver(target: EvidenceTarget, candidate: Candidate) {
	const { paymentRequestId, resultHash, attempts, disputeTxHash } = candidate;
	const key = { paymentRequestId, resultHash };
	// Claim before decryption. A crash or a lost receipt releases the claim automatically.
	const nextAttemptAt = new Date(Date.now() + 60_000 * 2 ** Math.min(attempts, 5));
	const claim = await prisma.sellerDisputeEvidence.updateMany({
		where: { ...key, attempts, nextAttemptAt: { lte: new Date() } },
		data: { attempts: { increment: 1 }, nextAttemptAt },
	});
	if (!claim.count) return;
	const row = await prisma.sellerDisputeEvidence.findUnique({
		where: { paymentRequestId_resultHash: key },
		include: { PaymentRequest: { include: { PaymentSource: { include: { AdminWallets: true } } } } },
	});
	if (!row) return;
	const payment = row.PaymentRequest;
	const source = payment.PaymentSource;
	const script = await getPaymentScriptFromPaymentSourceV2(source);
	if (script.smartContractAddress !== target.smartContractAddress) throw new Error('Admin configuration mismatch');
	const evidence = sellerEvidenceSchema.parse(JSON.parse(decrypt(row.encryptedData)));
	if (
		generateHash(evidence.inputData) !== payment.inputHash.toLowerCase() ||
		generateHash(evidence.resultData) !== resultHash
	)
		throw new Error('Evidence hash mismatch');

	// The seller can replace a result while disputed. Recheck the exact transaction
	// and commitments after decryption, immediately before sending.
	const current = await prisma.paymentRequest.findUnique({
		where: {
			id: paymentRequestId,
			blockchainIdentifier: payment.blockchainIdentifier,
			inputHash: payment.inputHash,
			resultHash: { equals: resultHash, mode: 'insensitive' },
			unresolvedHydraTerminalTxHash: null,
			OR: [
				{ currentHydraUtxoTxHash: null, CurrentTransaction: { layer: TransactionLayer.L1 } },
				{
					layer: TransactionLayer.L2,
					currentHydraUtxoTxHash: disputeTxHash,
					currentHydraUtxoOutputIndex: { not: null },
					CurrentTransaction: { layer: TransactionLayer.L2 },
				},
			],
			onChainState: OnChainState.Disputed,
			CurrentTransaction: { status: TransactionStatus.Confirmed, txHash: disputeTxHash },
			PaymentSource: {
				id: source.id,
				network: target.network,
				paymentSourceType: PaymentSourceType.Web3CardanoV2,
				smartContractAddress: target.smartContractAddress,
				deletedAt: null,
			},
		},
		include: { CurrentTransaction: { include: { HydraHead: true } }, PaymentSource: true },
	});
	if (!current) return;
	const observed = current.CurrentTransaction?.layer === 'L2' ? await confirmedDispute(current) : null;
	const payload = {
		blockchainIdentifier: current.blockchainIdentifier,
		disputeTxHash,
		headIdentifier: observed?.headIdentifier ?? current.CurrentTransaction?.HydraHead?.headIdentifier ?? undefined,
		disputeOutputIndex: observed?.utxo.outputIndex,
		...evidence,
	};
	const sign = async () => {
		if (!current.smartContractWalletId) throw new Error('No seller wallet');
		const local = await prisma.hotWallet.findUnique({
			where: { id: current.smartContractWalletId, paymentSourceId: source.id, type: 'Selling', deletedAt: null },
			select: { walletAddress: true, Secret: { select: { encryptedMnemonic: true } } },
		});
		if (!local || (observed && local.walletAddress !== observed.decoded.sellerAddress))
			throw new Error('Seller wallet mismatch');
		const hydraProof = observed ? await buildDisputeProof(target.network, observed) : undefined;
		const validUntil = Date.now() + 120000;
		const hash = disputeMessageHash({
			action: 'evidence',
			network: target.network,
			smartContractAddress: target.smartContractAddress,
			...payload,
			validUntil,
			hydraProof,
		});
		const proof = await signWithLocalWallet(target.network, local.walletAddress, local.Secret.encryptedMnemonic, hash);
		return { proof, validUntil, walletAddress: local.walletAddress, hydraProof };
	};
	const signed = target.token && !payload.headIdentifier ? {} : await sign();
	if (!(await sendEvidence(target, { ...payload, ...signed }))) throw new Error('Missing receipt');
	await prisma.sellerDisputeEvidence.updateMany({
		where: { ...key, nextAttemptAt },
		data: { deliveredTxHash: disputeTxHash, attempts: 0, nextAttemptAt: new Date() },
	});
}

export async function deliverDisputeEvidence() {
	for (const target of evidenceTargets()) {
		// Compare columns across relations before LIMIT, so obsolete results and
		// acknowledged disputes cannot starve the next eligible payment.
		const candidates = await prisma.$queryRaw<Candidate[]>`
			SELECT e."paymentRequestId", e."resultHash", e.attempts, t."txHash" AS "disputeTxHash"
			FROM "SellerDisputeEvidence" e
			JOIN "PaymentRequest" p ON p.id = e."paymentRequestId"
			JOIN "PaymentSource" s ON s.id = p."paymentSourceId"
			JOIN "Transaction" t ON t.id = p."currentTransactionId"
			WHERE s.network = ${target.network}::"Network" AND s."smartContractAddress" = ${target.smartContractAddress}
			  AND s."paymentSourceType" = 'Web3CardanoV2' AND s."deletedAt" IS NULL
			  AND p."onChainState" = 'Disputed' AND p."unresolvedHydraTerminalTxHash" IS NULL
			  AND ((t.layer = 'L1' AND p."currentHydraUtxoTxHash" IS NULL)
			     OR (p.layer = 'L2' AND t.layer = 'L2' AND p."currentHydraUtxoTxHash" = t."txHash"
			        AND p."currentHydraUtxoOutputIndex" IS NOT NULL AND t."hydraHeadId" IS NOT NULL))
			  AND t.status = 'Confirmed' AND t."txHash" IS NOT NULL
			  AND e."resultHash" = lower(p."resultHash") AND e."deliveredTxHash" IS DISTINCT FROM t."txHash"
			  AND e."nextAttemptAt" <= CURRENT_TIMESTAMP
			ORDER BY e."nextAttemptAt", e."paymentRequestId" LIMIT 10`;
		for (const candidate of candidates) {
			try {
				await deliver(target, candidate);
			} catch {
				// Neither exception messages nor remote responses are safe to log.
				logger.warn('Dispute evidence delivery failed, will retry', {
					paymentRequestId: candidate.paymentRequestId,
					attempt: candidate.attempts + 1,
				});
			}
		}
	}
}
