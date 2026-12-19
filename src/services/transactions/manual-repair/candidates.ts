import { deserializeDatum } from '@meshsdk/core';
import { prisma } from '@masumi/payment-core/db';
import { logger } from '@masumi/payment-core/logger';
import { smartContractStateToOnChainState } from '@/utils/logic/l2-datum-validation';
import {
	Network,
	OnChainState,
	PaymentSourceType,
	TransactionLayer,
	TransactionStatus,
} from '@/generated/prisma/client';
import { getHydraConnectionManager } from '@/services/hydra-connection-manager/hydra-connection-manager.service';
import { convertNetwork } from '@/utils/converter/network-convert';
import { decodeV2ContractDatum } from '@/utils/converter/string-datum-convert';
import type { RepairTargetKind } from './index';

const TX_HASH_HEX = /^[0-9a-f]{64}$/i;

export type RepairCandidateSource = 'HydraSnapshot' | 'TrackedHydraUtxo' | 'CurrentTransaction' | 'TransactionHistory';

export interface RepairCandidate {
	txHash: string;
	source: RepairCandidateSource;
	label: string;
	onChainState: OnChainState | null;
	outputIndex: number | null;
	recommended: boolean;
}

const candidateRequestSelect = {
	id: true,
	layer: true,
	blockchainIdentifier: true,
	onChainState: true,
	currentHydraUtxoTxHash: true,
	currentHydraUtxoOutputIndex: true,
	CurrentTransaction: {
		select: { txHash: true, status: true, layer: true, hydraHeadId: true, createdAt: true },
	},
	TransactionHistory: {
		orderBy: [{ createdAt: 'desc' as const }, { id: 'asc' as const }],
		take: 15,
		select: { txHash: true, status: true, layer: true, hydraHeadId: true, createdAt: true },
	},
	PaymentSource: {
		select: { network: true, paymentSourceType: true, smartContractAddress: true },
	},
};

function normalizeHash(value: string | null | undefined): string | null {
	const trimmed = value?.trim().toLowerCase();
	return trimmed && TX_HASH_HEX.test(trimmed) ? trimmed : null;
}

function historyLabel(status: TransactionStatus): string {
	switch (status) {
		case TransactionStatus.Confirmed:
			return 'Confirmed history';
		case TransactionStatus.Pending:
			return 'Pending history';
		default:
			return 'Transaction history';
	}
}

/**
 * Discover candidate transaction hashes for Repair Request without mutating state.
 * Checks the live Hydra snapshot (when open/connected), the tracked Hydra UTxO
 * reference, CurrentTransaction, and recent TransactionHistory.
 */
export async function findRepairCandidates(params: {
	kind: RepairTargetKind;
	network: Network;
	blockchainIdentifier: string;
}): Promise<RepairCandidate[] | null> {
	const where = {
		blockchainIdentifier: params.blockchainIdentifier,
		PaymentSource: { network: params.network, deletedAt: null },
	};
	const request =
		params.kind === 'purchase'
			? await prisma.purchaseRequest.findFirst({ where, select: candidateRequestSelect })
			: await prisma.paymentRequest.findFirst({ where, select: candidateRequestSelect });
	if (!request) return null;

	const candidates: RepairCandidate[] = [];
	const seenHashes = new Set<string>();
	const pushCandidate = (candidate: Omit<RepairCandidate, 'recommended'> & { recommended?: boolean }) => {
		const normalized = normalizeHash(candidate.txHash);
		if (!normalized || seenHashes.has(normalized)) return;
		seenHashes.add(normalized);
		const alreadyRecommended = candidates.some((entry) => entry.recommended);
		candidates.push({
			...candidate,
			txHash: normalized,
			recommended: Boolean(candidate.recommended && !alreadyRecommended),
		});
	};

	const isHydra = request.layer === TransactionLayer.L2 || request.CurrentTransaction?.layer === TransactionLayer.L2;
	const hydraHeadId =
		request.CurrentTransaction?.hydraHeadId ??
		request.TransactionHistory.find((entry) => entry.hydraHeadId != null)?.hydraHeadId ??
		null;

	if (isHydra && hydraHeadId && request.PaymentSource.paymentSourceType === PaymentSourceType.Web3CardanoV2) {
		const provider = getHydraConnectionManager().getProvider(hydraHeadId);
		if (provider) {
			try {
				const utxos = await provider.fetchAddressUTxOs(request.PaymentSource.smartContractAddress);
				const cardanoNetwork = convertNetwork(request.PaymentSource.network);
				for (const utxo of utxos) {
					if (!utxo.output.plutusData) continue;
					try {
						const decoded = decodeV2ContractDatum(
							deserializeDatum(utxo.output.plutusData),
							cardanoNetwork,
							request.PaymentSource.smartContractAddress,
						);
						if (decoded?.blockchainIdentifier !== request.blockchainIdentifier) continue;
						pushCandidate({
							txHash: utxo.input.txHash,
							source: 'HydraSnapshot',
							label: 'Live Hydra snapshot',
							onChainState: smartContractStateToOnChainState(decoded.state) ?? null,
							outputIndex: utxo.input.outputIndex,
							recommended: true,
						});
					} catch {
						continue;
					}
				}
			} catch (error) {
				logger.warn('[ManualRepair] Failed to scan live Hydra snapshot for repair candidates', {
					hydraHeadId,
					requestId: request.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	if (request.currentHydraUtxoTxHash) {
		pushCandidate({
			txHash: request.currentHydraUtxoTxHash,
			source: 'TrackedHydraUtxo',
			label: 'Tracked Hydra UTxO',
			onChainState: request.onChainState,
			outputIndex: request.currentHydraUtxoOutputIndex,
			recommended: true,
		});
	}

	if (request.CurrentTransaction?.txHash) {
		pushCandidate({
			txHash: request.CurrentTransaction.txHash,
			source: 'CurrentTransaction',
			label: 'Current transaction',
			onChainState: request.onChainState,
			outputIndex: null,
			recommended: request.CurrentTransaction.status === TransactionStatus.Confirmed,
		});
	}

	const prioritizedHistory = [
		...request.TransactionHistory.filter((entry) => entry.status === TransactionStatus.Confirmed),
		...request.TransactionHistory.filter((entry) => entry.status === TransactionStatus.Pending),
		...request.TransactionHistory.filter(
			(entry) => entry.status !== TransactionStatus.Confirmed && entry.status !== TransactionStatus.Pending,
		),
	];
	for (const entry of prioritizedHistory) {
		if (!entry.txHash) continue;
		pushCandidate({
			txHash: entry.txHash,
			source: 'TransactionHistory',
			label: historyLabel(entry.status),
			onChainState: null,
			outputIndex: null,
			recommended: entry.status === TransactionStatus.Confirmed,
		});
	}

	if (candidates.length > 0 && !candidates.some((entry) => entry.recommended)) {
		candidates[0] = { ...candidates[0], recommended: true };
	}

	return candidates;
}
