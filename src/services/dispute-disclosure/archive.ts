import { prisma, type Network, type Prisma } from '@masumi/payment-core/db';
import { decrypt, encrypt } from '@/utils/security/encryption';

type Scope = { network: Network; smartContractAddress: string };

async function configured(scope: Scope) {
	if (!process.env.DISPUTE_EVIDENCE_TARGETS) return false;
	try {
		const { evidenceTargets } = await import('./destination');
		return evidenceTargets().some(
			(target) => target.network === scope.network && target.smartContractAddress === scope.smartContractAddress,
		);
	} catch {
		// A configuration error cannot block ledger reconciliation. The delivery job reports it.
		return false;
	}
}

// Store only accepted local escrow producers, never unrelated transactions from
// the unsigned confirmed list. The bounded replay ledger can evict a prior lock.
export async function retainEscrowTransaction(
	tx: Prisma.TransactionClient,
	hydraHeadId: string,
	txHash: string,
	cborHex: string | undefined,
	network: Network,
	smartContractAddress: string,
) {
	if (!cborHex || !(await configured({ network, smartContractAddress }))) return;
	await tx.hydraEscrowTransaction.createMany({
		data: [{ hydraHeadId, txHash, encryptedCbor: encrypt(cborHex) }],
		skipDuplicates: true,
	});
}

export async function archivedEscrowTransaction(hydraHeadId: string, txHash: string) {
	const archived = await prisma.hydraEscrowTransaction.findUnique({
		where: { hydraHeadId_txHash: { hydraHeadId, txHash } },
		select: { encryptedCbor: true },
	});
	return archived ? decrypt(archived.encryptedCbor) : undefined;
}

export async function queueSettlementReceipt(
	tx: Prisma.TransactionClient,
	hydraHeadId: string,
	blockchainIdentifier: string,
	resolvedTxHash: string,
	source: Scope,
) {
	if (!(await configured(source))) return;
	await tx.hydraDisputeReceipt.createMany({
		data: [{ hydraHeadId, blockchainIdentifier, resolvedTxHash }],
		skipDuplicates: true,
	});
}
