import { prisma } from '@masumi/payment-core/db';
import {
	HydraHeadStatus,
	OnChainState,
	PaymentAction,
	PaymentSourceType,
	PurchasingAction,
	TransactionLayer,
	TransactionStatus,
} from '@/generated/prisma/client';
import { getHydraConnectionManager } from '@/services/hydra-connection-manager/hydra-connection-manager.service';
import { requestedHydraTokensAreBacked } from '@/services/hydra-connection-manager/hydra-datum-guards';
import { convertNetwork } from '@/utils/converter/network-convert';
import { RepairValidationError, type RepairTargetKind } from './index';
import { verifyHydraRepairLineage } from './hydra-lineage';

const TERMINAL_ON_CHAIN_STATES = new Set<OnChainState>([
	OnChainState.Withdrawn,
	OnChainState.RefundWithdrawn,
	OnChainState.DisputedWithdrawn,
]);

const ALLOWED_PURCHASE_REPAIR_ACTIONS = new Set<PurchasingAction>([
	PurchasingAction.WaitingForManualAction,
	PurchasingAction.WaitingForExternalAction,
	PurchasingAction.FundsLockingRequested,
	PurchasingAction.SetRefundRequestedRequested,
	PurchasingAction.UnSetRefundRequestedRequested,
	PurchasingAction.WithdrawRefundRequested,
	PurchasingAction.AuthorizeWithdrawalRequested,
]);

const ALLOWED_PAYMENT_REPAIR_ACTIONS = new Set<PaymentAction>([
	PaymentAction.WaitingForManualAction,
	PaymentAction.WaitingForExternalAction,
	PaymentAction.SubmitResultRequested,
	PaymentAction.WithdrawRequested,
	PaymentAction.AuthorizeRefundRequested,
]);

export function isTerminalOnChainState(state: OnChainState | null): boolean {
	return state != null && TERMINAL_ON_CHAIN_STATES.has(state);
}

export function isAllowedHydraRepairAction(kind: RepairTargetKind, action: string | null | undefined): boolean {
	if (!action) return false;
	return kind === 'purchase'
		? ALLOWED_PURCHASE_REPAIR_ACTIONS.has(action as PurchasingAction)
		: ALLOWED_PAYMENT_REPAIR_ACTIONS.has(action as PaymentAction);
}

export function resolveHydraRepairHeadId(
	request: {
		CurrentTransaction: {
			layer: TransactionLayer;
			status: TransactionStatus;
			hydraHeadId: string | null;
		} | null;
		TransactionHistory?: Array<{ hydraHeadId: string | null }>;
	},
	fail: (message: string) => never,
): string {
	const current = request.CurrentTransaction;
	if (current != null) {
		if (current.layer !== TransactionLayer.L2) {
			return fail('Hydra repair requires an L2 current transaction');
		}
		if (current.status === TransactionStatus.Pending) {
			return fail('Hydra repair cannot run while an L2 transaction is still pending');
		}
		if (!current.hydraHeadId) {
			return fail('Hydra repair requires an L2 head reference');
		}
		return current.hydraHeadId;
	}
	const historyHeadIds = Array.from(
		new Set(
			(request.TransactionHistory ?? []).map((entry) => entry.hydraHeadId).filter((id): id is string => id != null),
		),
	);
	if (historyHeadIds.length === 0) {
		return fail('Hydra repair requires an L2 head reference');
	}
	if (historyHeadIds.length > 1) {
		return fail('Hydra repair head reference is ambiguous');
	}
	return historyHeadIds[0];
}

const include = {
	CurrentTransaction: true,
	NextAction: { select: { requestedAction: true } },
	TransactionHistory: {
		where: { layer: TransactionLayer.L2, hydraHeadId: { not: null } },
		orderBy: [{ createdAt: 'desc' as const }, { id: 'asc' as const }],
		select: { hydraHeadId: true },
	},
	PaymentSource: true,
	SmartContractWallet: true,
};

/**
 * Verify a live unspent Hydra L2 escrow output (initial lock or continuation)
 * against verified confirmed CBOR history. Never constructs or submits a tx.
 */
export async function validateHydraRepair(params: { kind: RepairTargetKind; requestId: string; txHash: string }) {
	const targetTxHash = params.txHash.trim().toLowerCase();
	const request =
		params.kind === 'purchase'
			? await prisma.purchaseRequest.findUnique({
					where: { id: params.requestId },
					include: { ...include, PaidFunds: true, SellerWallet: true },
				})
			: await prisma.paymentRequest.findUnique({
					where: { id: params.requestId },
					include: { ...include, RequestedFunds: true, BuyerWallet: true },
				});
	const fail = (message: string): never => {
		throw new RepairValidationError(message);
	};
	if (!request) return fail('Hydra repair request was not found');
	if (
		request.layer !== TransactionLayer.L2 ||
		request.PaymentSource.paymentSourceType !== PaymentSourceType.Web3CardanoV2
	) {
		return fail('Hydra repair requires a V2 L2 request');
	}
	if (isTerminalOnChainState(request.onChainState)) {
		return fail('Hydra repair cannot modify a request in a terminal on-chain state');
	}
	if (request.unresolvedHydraTerminalTxHash != null || request.hydraFanoutHandoffHeadId != null) {
		return fail('Hydra repair cannot override a fanout handoff or unresolved terminal spend');
	}
	if (!isAllowedHydraRepairAction(params.kind, request.NextAction?.requestedAction)) {
		return fail('Hydra repair cannot run while an L2 action is in flight or finalized');
	}
	const headId = resolveHydraRepairHeadId(request, fail);
	const manager = getHydraConnectionManager();
	await manager.flushHeadStatus(headId);
	const head = await prisma.hydraHead.findUnique({
		where: { id: headId },
		include: { HydraRelation: { include: { LocalHotWallet: true, RemoteWallet: true } } },
	});
	if (
		!head ||
		!head.isEnabled ||
		head.isClosing ||
		!head.initTxHash ||
		!head.headIdentifier ||
		head.reconciliationCompletedAt != null ||
		head.status !== HydraHeadStatus.Open
	) {
		return fail('Hydra head is not open for verified repair');
	}
	const node = manager.getNode(headId);
	if (!node || !node.hasVerifiedPinnedSessions || !node.confirmedTransactionHistoryReady) {
		return fail('Verified Hydra history is unavailable');
	}
	// Snapshot confirmations never advance `HydraHead.latestSnapshotNumber`, so pin the node's verified snapshot.
	const snapshotNumber = node.verifiedSnapshotNumber;
	if (snapshotNumber == null) {
		return fail('Current unspent Hydra output or its confirmed transaction evidence is unavailable');
	}
	const amounts = 'PaidFunds' in request ? request.PaidFunds : request.RequestedFunds;
	if (!requestedHydraTokensAreBacked(amounts, node.l2MintCheck)) {
		return fail('Hydra repair cannot accept unbacked or unverified L2-minted tokens');
	}
	const buyerWallet = 'BuyerWallet' in request ? request.BuyerWallet : request.SmartContractWallet;
	const sellerWallet = 'SellerWallet' in request ? request.SellerWallet : request.SmartContractWallet;
	const network = convertNetwork(request.PaymentSource.network);
	const verified = verifyHydraRepairLineage({
		kind: params.kind,
		targetTxHash,
		snapshotNumber,
		network,
		smartContractAddress: request.PaymentSource.smartContractAddress,
		paymentSourceId: request.paymentSourceId,
		cooldownTimeMs: request.PaymentSource.cooldownTime,
		head,
		request: {
			blockchainIdentifier: request.blockchainIdentifier,
			inputHash: request.inputHash,
			payByTime: request.payByTime,
			submitResultTime: request.submitResultTime,
			unlockTime: request.unlockTime,
			externalDisputeUnlockTime: request.externalDisputeUnlockTime,
			collateralReturnLovelace: request.collateralReturnLovelace,
			buyerReturnAddress: request.buyerReturnAddress,
			sellerReturnAddress: request.sellerReturnAddress,
			currentHydraUtxoTxHash: request.currentHydraUtxoTxHash,
			currentHydraUtxoOutputIndex: request.currentHydraUtxoOutputIndex,
			buyerWallet,
			sellerWallet,
			amounts,
		},
		getConfirmedTransaction: (txHash) => node.getConfirmedTransaction(txHash),
		getVerifiedCurrentOutput: (reference, expectedSnapshot) =>
			node.getVerifiedCurrentOutput(reference, expectedSnapshot),
	});

	const assertFresh = () => {
		if (
			manager.getNode(headId) !== node ||
			!node.hasVerifiedPinnedSessions ||
			!node.confirmedTransactionHistoryReady ||
			node.verifiedSnapshotNumber !== snapshotNumber ||
			node.getVerifiedCurrentOutput(verified.reference, snapshotNumber) !== verified.currentOutput ||
			!requestedHydraTokensAreBacked(amounts, node.l2MintCheck)
		) {
			fail('Hydra repair evidence changed; preview again');
		}
	};
	assertFresh();

	const normalizedResultHash =
		verified.target.decoded.resultHash == null || verified.target.decoded.resultHash.length === 0
			? null
			: verified.target.decoded.resultHash;

	return {
		txHash: targetTxHash,
		outputIndex: verified.target.outputIndex,
		derivedOnChainState: verified.target.derivedOnChainState,
		resultHash: normalizedResultHash,
		buyerCooldownTime: verified.target.decoded.buyerCooldownTime,
		sellerCooldownTime: verified.target.decoded.sellerCooldownTime,
		headId,
		previousHydraUtxoRef: {
			txHash: request.currentHydraUtxoTxHash,
			outputIndex: request.currentHydraUtxoOutputIndex,
		},
		currentHydraUtxoRef: { txHash: targetTxHash, outputIndex: verified.target.outputIndex },
		currentTransactionId: request.CurrentTransaction?.id ?? null,
		requestUpdatedAt: request.updatedAt,
		ownerEpoch: head.ownerEpoch,
		outputAmounts: verified.target.canonicalAmounts,
		buyerWallet: {
			walletVkey: verified.target.decoded.buyerVkey,
			walletAddress: verified.target.decoded.buyerAddress,
		},
		assertFresh,
	};
}
