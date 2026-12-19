import {
	HydraHeadStatus,
	OnChainState,
	PaymentAction,
	PurchasingAction,
	TransactionLayer,
	TransactionStatus,
	WalletType,
} from '@/generated/prisma/client';
import { prisma } from '@masumi/payment-core/db';
import { retryOnSerializationConflict } from '@masumi/payment-core/db-retry';
import { logger } from '@masumi/payment-core/logger';
import {
	lockHydraMutationAdmission,
	persistedHydraValue,
} from '@/services/hydra-connection-manager/hydra-datum-guards';
import { ensureObservedTransaction } from '@/services/hydra-connection-manager/hydra-datum-observation';
import { RepairConflictError, type RepairExpectedVersion, type RepairResult, type RepairTargetKind } from './index';
import {
	isAllowedHydraRepairAction,
	isTerminalOnChainState,
	resolveHydraRepairHeadId,
	validateHydraRepair,
} from './hydra-validation';

function resolveRepairedPurchaseAction(currentAction: PurchasingAction, derivedState: OnChainState): PurchasingAction {
	switch (currentAction) {
		case PurchasingAction.SetRefundRequestedRequested:
			return derivedState === OnChainState.FundsLocked || derivedState === OnChainState.ResultSubmitted
				? PurchasingAction.SetRefundRequestedRequested
				: PurchasingAction.WaitingForExternalAction;
		case PurchasingAction.WithdrawRefundRequested:
			return derivedState === OnChainState.FundsLocked ||
				derivedState === OnChainState.RefundRequested ||
				derivedState === OnChainState.RefundAuthorized
				? PurchasingAction.WithdrawRefundRequested
				: PurchasingAction.WaitingForExternalAction;
		case PurchasingAction.AuthorizeWithdrawalRequested:
			return derivedState === OnChainState.Disputed
				? PurchasingAction.AuthorizeWithdrawalRequested
				: PurchasingAction.WaitingForExternalAction;
		default:
			// WaitingForManualAction, WaitingForExternalAction, FundsLockingRequested
			// (funds are already locked in the verified head output), and V1-only
			// UnSetRefundRequestedRequested all settle into WaitingForExternalAction.
			return PurchasingAction.WaitingForExternalAction;
	}
}

function resolveRepairedPaymentAction(
	currentAction: PaymentAction,
	requestedResultHash: string | null,
	derivedState: OnChainState,
	onChainResultHash: string | null,
): { requestedAction: PaymentAction; resultHash?: string | null } {
	switch (currentAction) {
		case PaymentAction.SubmitResultRequested: {
			const isRequestedResultAlreadyOnChain =
				(derivedState === OnChainState.ResultSubmitted || derivedState === OnChainState.Disputed) &&
				requestedResultHash != null &&
				onChainResultHash != null &&
				onChainResultHash.toLowerCase() === requestedResultHash.toLowerCase();
			if (isRequestedResultAlreadyOnChain) {
				return { requestedAction: PaymentAction.WaitingForExternalAction };
			}
			if (
				derivedState === OnChainState.FundsLocked ||
				derivedState === OnChainState.ResultSubmitted ||
				derivedState === OnChainState.RefundRequested ||
				derivedState === OnChainState.Disputed
			) {
				return { requestedAction: PaymentAction.SubmitResultRequested, resultHash: requestedResultHash };
			}
			return { requestedAction: PaymentAction.WaitingForExternalAction };
		}
		case PaymentAction.WithdrawRequested:
			return derivedState === OnChainState.ResultSubmitted || derivedState === OnChainState.WithdrawAuthorized
				? { requestedAction: PaymentAction.WithdrawRequested }
				: { requestedAction: PaymentAction.WaitingForExternalAction };
		case PaymentAction.AuthorizeRefundRequested:
			return derivedState === OnChainState.Disputed || derivedState === OnChainState.RefundRequested
				? { requestedAction: PaymentAction.AuthorizeRefundRequested }
				: { requestedAction: PaymentAction.WaitingForExternalAction };
		default:
			return { requestedAction: PaymentAction.WaitingForExternalAction };
	}
}

/**
 * Sync a live Hydra L2 escrow request (initial lock or continuation) to its
 * verified current unspent in-head output. Never constructs or submits a tx.
 */
export async function repairHydraRequest(params: {
	kind: RepairTargetKind;
	requestId: string;
	txHash: string;
	expectedVersion: RepairExpectedVersion;
}): Promise<RepairResult> {
	const result = await retryOnSerializationConflict(async () => {
		const evidence = await validateHydraRepair(params);
		if (evidence.requestUpdatedAt.getTime() !== params.expectedVersion.updatedAt.getTime()) {
			throw new RepairConflictError(params.requestId);
		}
		return prisma.$transaction(
			async (tx) => {
				if (!(await lockHydraMutationAdmission(tx, evidence.headId))) throw new RepairConflictError(params.requestId);
				const head = await tx.hydraHead.findUnique({
					where: { id: evidence.headId },
					select: { ownerEpoch: true, status: true, isClosing: true },
				});
				if (head?.ownerEpoch !== evidence.ownerEpoch || head.status !== HydraHeadStatus.Open || head.isClosing) {
					throw new RepairConflictError(params.requestId);
				}
				const commonSelect = {
					paymentSourceId: true,
					id: true,
					updatedAt: true,
					nextActionId: true,
					onChainState: true,
					resultHash: true,
					layer: true,
					currentTransactionId: true,
					currentHydraUtxoTxHash: true,
					currentHydraUtxoOutputIndex: true,
					unresolvedHydraTerminalTxHash: true,
					hydraFanoutHandoffHeadId: true,
					CurrentTransaction: { select: { txHash: true, layer: true, hydraHeadId: true, status: true } },
					TransactionHistory: {
						where: { layer: TransactionLayer.L2, hydraHeadId: { not: null } },
						orderBy: [{ createdAt: 'desc' as const }, { id: 'asc' as const }],
						select: { hydraHeadId: true },
					},
				};
				const request =
					params.kind === 'purchase'
						? await tx.purchaseRequest.findUnique({
								where: { id: params.requestId },
								select: { ...commonSelect, NextAction: { select: { requestedAction: true } } },
							})
						: await tx.paymentRequest.findUnique({
								where: { id: params.requestId },
								select: { ...commonSelect, NextAction: { select: { requestedAction: true, resultHash: true } } },
							});
				const expected = params.expectedVersion;
				if (
					!request ||
					request.updatedAt.getTime() !== expected.updatedAt.getTime() ||
					request.currentTransactionId !== expected.currentTransactionId ||
					request.onChainState !== expected.onChainState ||
					request.resultHash !== expected.resultHash ||
					isTerminalOnChainState(request.onChainState) ||
					request.layer !== TransactionLayer.L2 ||
					request.currentTransactionId !== evidence.currentTransactionId ||
					request.currentHydraUtxoTxHash !== evidence.previousHydraUtxoRef.txHash ||
					request.currentHydraUtxoOutputIndex !== evidence.previousHydraUtxoRef.outputIndex ||
					request.unresolvedHydraTerminalTxHash != null ||
					request.hydraFanoutHandoffHeadId != null
				) {
					throw new RepairConflictError(params.requestId);
				}
				if (request.CurrentTransaction != null) {
					if (
						request.CurrentTransaction.layer !== TransactionLayer.L2 ||
						request.CurrentTransaction.hydraHeadId !== evidence.headId ||
						request.CurrentTransaction.status === TransactionStatus.Pending
					) {
						throw new RepairConflictError(params.requestId);
					}
				} else {
					const resolvedHeadId = resolveHydraRepairHeadId(request, () => {
						throw new RepairConflictError(params.requestId);
					});
					if (resolvedHeadId !== evidence.headId) {
						throw new RepairConflictError(params.requestId);
					}
				}
				if (!isAllowedHydraRepairAction(params.kind, request.NextAction.requestedAction)) {
					throw new RepairConflictError(params.requestId);
				}
				// assertFresh is the snapshot compare-and-set: it rejects if the node's verified snapshot moved.
				evidence.assertFresh();
				const transactionId = await ensureObservedTransaction(tx, {
					hydraHeadId: evidence.headId,
					txId: evidence.txHash,
					currentTransaction: null,
					previousState: request.onChainState,
					newState: evidence.derivedOnChainState,
				});
				const historyIds = Array.from(
					new Set([...(request.currentTransactionId != null ? [request.currentTransactionId] : []), transactionId]),
				);
				const data = {
					onChainState: evidence.derivedOnChainState,
					resultHash: evidence.resultHash,
					buyerCoolDownTime: evidence.buyerCooldownTime,
					sellerCoolDownTime: evidence.sellerCooldownTime,
					currentHydraUtxoTxHash: evidence.txHash,
					currentHydraUtxoOutputIndex: evidence.outputIndex,
					currentHydraUtxoValue: persistedHydraValue(evidence.outputAmounts),
					ActionHistory: { connect: { id: request.nextActionId } },
					TransactionHistory: { connect: historyIds.map((id) => ({ id })) },
					CurrentTransaction: { connect: { id: transactionId } },
				};
				const where = { id: request.id, updatedAt: request.updatedAt, nextActionId: request.nextActionId };
				if (params.kind === 'purchase') {
					const nextPurchaseAction = resolveRepairedPurchaseAction(
						request.NextAction.requestedAction as PurchasingAction,
						evidence.derivedOnChainState,
					);
					await tx.purchaseRequest.update({
						where,
						data: { ...data, NextAction: { create: { requestedAction: nextPurchaseAction } } },
					});
				} else {
					const requestedResultHash = 'resultHash' in request.NextAction ? request.NextAction.resultHash : null;
					const nextPaymentAction = resolveRepairedPaymentAction(
						request.NextAction.requestedAction as PaymentAction,
						requestedResultHash,
						evidence.derivedOnChainState,
						evidence.resultHash,
					);
					await tx.paymentRequest.update({
						where,
						data: {
							...data,
							NextAction: { create: nextPaymentAction },
							BuyerWallet: {
								connectOrCreate: {
									where: {
										paymentSourceId_walletVkey_walletAddress_type: {
											paymentSourceId: request.paymentSourceId,
											...evidence.buyerWallet,
											type: WalletType.Buyer,
										},
									},
									create: {
										...evidence.buyerWallet,
										type: WalletType.Buyer,
										PaymentSource: { connect: { id: request.paymentSourceId } },
									},
								},
							},
						},
					});
				}
				// Keep the previous transaction row intact so shared batch members are unaffected.
				evidence.assertFresh();
				return {
					requestId: request.id,
					txHash: evidence.txHash,
					transactionId,
					previousOnChainState: request.onChainState,
					newOnChainState: evidence.derivedOnChainState,
					forced: false,
				};
			},
			{ isolationLevel: 'Serializable' },
		);
	});
	logger.warn('Hydra request repaired against verified escrow lineage', { kind: params.kind, ...result });
	return result;
}
