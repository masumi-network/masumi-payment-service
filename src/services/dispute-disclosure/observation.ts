import { archivedEscrowTransaction } from './archive';
import { FixedTransaction } from '@emurgo/cardano-serialization-lib-nodejs';
import { deserializeDatum } from '@meshsdk/core';
import { type Network, type Transaction, type HydraHead, prisma } from '@masumi/payment-core/db';
import { SmartContractState } from '@masumi/payment-core/smart-contract-state';
import createHttpError from 'http-errors';
import { serializeCardanoTransactionOutput } from '@/lib/hydra/hydra/snapshot-verification';
import { getHydraConnectionManager } from '@/services/hydra-connection-manager/hydra-connection-manager.service';
import { parseHydraTransactionEvidence } from '@/services/hydra-connection-manager/hydra-transaction-evidence';
import { decodeV2ContractDatum } from '@/utils/converter/string-datum-convert';
import { convertNetwork } from '@/utils/converter/network-convert';

type Current = Transaction & { HydraHead: HydraHead | null };
type Escrow = {
	CurrentTransaction: Current | null;
	PaymentSource: { network: Network; smartContractAddress: string };
	blockchainIdentifier: string;
	inputHash: string;
	resultHash: string | null;
	currentHydraUtxoTxHash: string | null;
	currentHydraUtxoOutputIndex: number | null;
	unresolvedHydraTerminalTxHash: string | null;
	externalDisputeUnlockTime: bigint;
};

// Never use a caller's UTxO or an unverified provider response as proof of a dispute.
export async function confirmedDispute(request: Escrow) {
	const current = request.CurrentTransaction;
	const head = current?.HydraHead;
	const txHash = request.currentHydraUtxoTxHash;
	const outputIndex = request.currentHydraUtxoOutputIndex;
	if (
		!head?.headIdentifier ||
		!txHash ||
		outputIndex == null ||
		current?.status !== 'Confirmed' ||
		current.layer !== 'L2' ||
		current.txHash !== txHash ||
		request.unresolvedHydraTerminalTxHash
	)
		throw createHttpError(409, 'Missing confirmed Hydra dispute reference');
	const manager = getHydraConnectionManager();
	await manager.flushHeadStatus(head.id);
	const open = await prisma.hydraHead.findUnique({
		where: {
			id: head.id,
			headIdentifier: head.headIdentifier,
			status: 'Open',
			isEnabled: true,
			isClosing: false,
			initTxHash: { not: null },
			reconciliationCompletedAt: null,
		},
		select: { id: true },
	});
	const node = manager.getNode(head.id);
	if (
		!open ||
		!node?.hasVerifiedPinnedSessions ||
		!node.confirmedTransactionHistoryReady ||
		node.verifiedSnapshotNumber == null
	)
		throw createHttpError(409, 'Verified open head required');
	const snapshot = node.getVerifiedCurrentOutput(txHash + '#' + outputIndex, node.verifiedSnapshotNumber);
	const cborHex = node.getConfirmedTransaction(txHash)?.cborHex ?? (await archivedEscrowTransaction(head.id, txHash));
	if (!snapshot || !cborHex) throw createHttpError(409, 'Disputed output is no longer available');
	const evidence = parseHydraTransactionEvidence(cborHex);
	const output = evidence?.outputs.find((o) => o.outputIndex === outputIndex);
	const body = FixedTransaction.from_hex(cborHex);
	if (
		!body.is_valid() ||
		evidence?.txHash !== txHash ||
		!output?.plutusData ||
		output.address !== request.PaymentSource.smartContractAddress ||
		serializeCardanoTransactionOutput(body.body().outputs().get(outputIndex)) !== snapshot
	)
		throw createHttpError(409, 'Dispute does not match the confirmed snapshot');
	const decoded = decodeV2ContractDatum(
		deserializeDatum(output.plutusData),
		convertNetwork(request.PaymentSource.network),
		output.address,
	);
	if (
		!decoded ||
		decoded.state !== SmartContractState.Disputed ||
		decoded.blockchainIdentifier !== request.blockchainIdentifier ||
		decoded.inputHash !== request.inputHash ||
		!decoded.resultHash ||
		decoded.resultHash !== request.resultHash ||
		decoded.externalDisputeUnlockTime !== request.externalDisputeUnlockTime
	)
		throw createHttpError(409, 'Dispute datum mismatch');
	return {
		headId: head.id,
		headIdentifier: head.headIdentifier,
		decoded,
		utxo: { txHash, outputIndex, address: output.address, inlineDatum: output.plutusData, amount: output.amount },
	};
}
