import { Network, PurchasingAction, Prisma, TransactionStatus, OnChainState } from '@/generated/prisma/client';
import { prisma } from '@masumi/payment-core/db';
import createHttpError from 'http-errors';
import { payAuthenticatedEndpointFactory } from '@masumi/payment-core/auth';
import { AuthContext, checkIsAllowedNetworkOrThrowUnauthorized } from '@masumi/payment-core/auth';
import { logger } from '@masumi/payment-core/logger';
import { ez } from 'express-zod-api';
import { transformPurchaseGetAmounts, transformPurchaseGetTimestamps } from '@/utils/shared/transformers';
import { decodeBlockchainIdentifier } from '@masumi/payment-core/blockchain-identifier';
import { lovelaceToAdaNumberSafe } from '@/utils/lovelace';
import { assertWalletInScope } from '@/utils/shared/wallet-scope';
import { retryOnSerializationConflict } from '@masumi/payment-core/db-retry';
import { purchaseResponseSchema } from '..';
import { z } from '@masumi/payment-core/zod';
import { getPurchaseRetryAction } from '@/utils/shared/error-recovery';
import { selectRecoveryTransaction } from '@/routes/api/shared/recovery-transaction';
import { assertFundsLockingRetryAllowed } from './retry-guard';

export const purchaseErrorStateRecoverySchemaInput = z.object({
	blockchainIdentifier: z.string().min(1).max(8000).describe('The blockchain identifier of the purchase request'),
	network: z.nativeEnum(Network).describe('The network the transaction was made on'),
	updatedAt: ez.dateIn().describe('The time of the last update, to ensure you clear the correct error state'),
	retryPreviousAction: z
		.boolean()
		.optional()
		.describe('When true, retry the failed action. When false or omitted, only clear the error state.'),
});

export const purchaseErrorStateRecoverySchemaOutput = purchaseResponseSchema.omit({
	TransactionHistory: true,
	ActionHistory: true,
});

export const purchaseErrorStateRecoveryPost = payAuthenticatedEndpointFactory.build({
	method: 'post',
	input: purchaseErrorStateRecoverySchemaInput,
	output: purchaseErrorStateRecoverySchemaOutput,
	handler: async ({
		input,
		ctx,
	}: {
		input: z.infer<typeof purchaseErrorStateRecoverySchemaInput>;
		ctx: AuthContext;
	}) => {
		// Check network permission
		await checkIsAllowedNetworkOrThrowUnauthorized(ctx.networkLimit, input.network);

		// Find purchase request
		const purchaseRequest = await prisma.purchaseRequest.findFirst({
			where: {
				blockchainIdentifier: input.blockchainIdentifier,
				updatedAt: input.updatedAt,
				PaymentSource: {
					network: input.network,
					deletedAt: null,
				},
			},
			include: {
				NextAction: true,
				CurrentTransaction: true,
				ActionHistory: {
					orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
					take: 1,
					select: {
						requestedAction: true,
					},
				},
				TransactionHistory: {
					orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
				},
			},
		});

		if (!purchaseRequest) {
			throw createHttpError(
				404,
				'Purchase request not found with the provided blockchain identifier or it was changed',
			);
		}
		assertWalletInScope(ctx.walletScopeIds, purchaseRequest.smartContractWalletId);
		if (purchaseRequest.requestedById !== ctx.id && !ctx.canAdmin) {
			throw createHttpError(403, 'You are not authorized to recover this purchase request');
		}
		// Validate that the request is in WaitingForManualAction with error
		if (purchaseRequest.NextAction.requestedAction !== PurchasingAction.WaitingForManualAction) {
			throw createHttpError(
				400,
				`Purchase request is not in WaitingForManualAction state. Current state: ${purchaseRequest.NextAction.requestedAction}`,
			);
		}

		if (!purchaseRequest.NextAction.errorType) {
			throw createHttpError(400, 'Purchase request is not in an error state. No error to clear.');
		}

		const previousAction = purchaseRequest.ActionHistory[0];
		const retryAction = previousAction ? getPurchaseRetryAction(previousAction.requestedAction) : null;
		if (input.retryPreviousAction && retryAction == null) {
			throw createHttpError(400, 'The immediately preceding purchase action is not retryable.');
		}
		if (input.retryPreviousAction) {
			assertFundsLockingRetryAllowed(retryAction, purchaseRequest.onChainState, [
				...purchaseRequest.TransactionHistory,
				...(purchaseRequest.CurrentTransaction ? [purchaseRequest.CurrentTransaction] : []),
			]);
		}

		if (
			!purchaseRequest.onChainState &&
			(!input.retryPreviousAction || retryAction !== PurchasingAction.FundsLockingRequested)
		) {
			throw createHttpError(
				400,
				'Purchase request is in its initial on-chain state. Only a failed funds-locking action can be retried.',
			);
		}

		const isCompletedState =
			purchaseRequest.onChainState != null &&
			(
				[OnChainState.Withdrawn, OnChainState.RefundWithdrawn, OnChainState.DisputedWithdrawn] as OnChainState[]
			).includes(purchaseRequest.onChainState);
		if (input.retryPreviousAction && isCompletedState) {
			throw createHttpError(400, 'The purchase is already completed and its previous action cannot be retried.');
		}

		let detachedHydraTransaction: typeof purchaseRequest.CurrentTransaction = null;
		if (
			purchaseRequest.currentHydraUtxoTxHash != null &&
			purchaseRequest.CurrentTransaction?.txHash !== purchaseRequest.currentHydraUtxoTxHash &&
			!purchaseRequest.TransactionHistory.some(
				(tx) => tx.status === TransactionStatus.Confirmed && tx.txHash === purchaseRequest.currentHydraUtxoTxHash,
			)
		) {
			const hydraHeadId =
				purchaseRequest.CurrentTransaction?.hydraHeadId ??
				purchaseRequest.TransactionHistory.find((tx) => tx.hydraHeadId != null)?.hydraHeadId ??
				null;
			if (hydraHeadId != null && prisma.transaction?.findFirst != null) {
				detachedHydraTransaction = await prisma.transaction.findFirst({
					where: {
						txHash: purchaseRequest.currentHydraUtxoTxHash,
						hydraHeadId,
						status: TransactionStatus.Confirmed,
					},
					orderBy: { createdAt: 'desc' },
				});
			}
		}

		// Selection lives in selectRecoveryTransaction so the hash-less-row and
		// CurrentTransaction preservation rules are unit-tested; see
		// src/routes/api/shared/recovery-transaction.spec.ts
		const lastSuccessfulTransaction = selectRecoveryTransaction(purchaseRequest.TransactionHistory, {
			currentTransaction: purchaseRequest.CurrentTransaction,
			preferredTxHash: purchaseRequest.currentHydraUtxoTxHash,
			extraCandidates: detachedHydraTransaction ? [detachedHydraTransaction] : [],
		});

		// When no candidate qualifies AND an escrow exists, the pointer stays
		// where it is (see below). In that case the row it points at must NOT be
		// failed here, or the request ends up pointing at a row this same
		// transaction marked FailedViaManualReset — reporting success while
		// leaving the retry to throw 'Transaction hash not found'.
		const willKeepCurrentPointer = lastSuccessfulTransaction == null && purchaseRequest.onChainState != null;

		const seenTxIds = new Set<string>();
		const allKnownTransactions = [
			...(purchaseRequest.CurrentTransaction ? [purchaseRequest.CurrentTransaction] : []),
			...purchaseRequest.TransactionHistory,
		].filter((tx) => {
			if (seenTxIds.has(tx.id)) return false;
			seenTxIds.add(tx.id);
			return true;
		});

		const transactionsToFail = allKnownTransactions.filter((tx) => {
			if (willKeepCurrentPointer && tx.id === purchaseRequest.currentTransactionId) return false;
			if (tx.status !== TransactionStatus.Pending) return false;

			if (lastSuccessfulTransaction && tx.id === lastSuccessfulTransaction.id) {
				return false;
			}

			if (!lastSuccessfulTransaction) return true;

			return new Date(tx.createdAt).getTime() >= new Date(lastSuccessfulTransaction.createdAt).getTime();
		});

		logger.info('Error state recovery initiated', {
			purchaseRequestId: purchaseRequest.id,
			blockchainIdentifier: input.blockchainIdentifier,
			lastSuccessfulTransactionId: lastSuccessfulTransaction?.id || null,
			lastSuccessfulTransactionStatus: lastSuccessfulTransaction?.status || null,
			transactionsToFailCount: transactionsToFail.length,
			transactionsToFailIds: transactionsToFail.map((tx) => tx.id),
			retryPreviousAction: input.retryPreviousAction === true,
			retryAction,
		});

		// Serializable + retry: this handler races concurrent tx-sync handlers
		// that may advance the same PurchaseRequest. Without Serializable
		// isolation, a concurrent state-machine update can win between this
		// route's pre-read and the in-transaction updates here.
		let newPurchase;
		try {
			newPurchase = await retryOnSerializationConflict(
				() =>
					prisma.$transaction(
						async (tx) => {
							const isFundsLockingRetry =
								input.retryPreviousAction && retryAction === PurchasingAction.FundsLockingRequested;
							if (isFundsLockingRetry) {
								const current = await tx.purchaseRequest.findFirst({
									where: {
										id: purchaseRequest.id,
										updatedAt: purchaseRequest.updatedAt,
										nextActionId: purchaseRequest.nextActionId,
									},
									select: {
										onChainState: true,
										CurrentTransaction: { select: { status: true, txHash: true } },
										TransactionHistory: { select: { status: true, txHash: true } },
									},
								});
								if (current == null) {
									throw createHttpError(409, 'Purchase state changed concurrently; retry against the new state');
								}
								assertFundsLockingRetryAllowed(retryAction, current.onChainState, [
									...current.TransactionHistory,
									...(current.CurrentTransaction ? [current.CurrentTransaction] : []),
								]);
							}
							for (const transaction of transactionsToFail) {
								await tx.transaction.update({
									where: { id: transaction.id },
									data: { status: TransactionStatus.FailedViaManualReset },
								});
							}

							// Repoint when we have a candidate. When we do NOT, the right
							// move depends on whether an escrow exists on chain yet:
							//
							//   onChainState != null — the pointer is the request's only link
							//     to its escrow transaction. Clearing it strands the request:
							//     the row stays Confirmed with its hash but nothing references
							//     it, and every later retry fails with 'Transaction hash not
							//     found' until someone re-links it by hand. Leave it alone.
							//
							//   onChainState == null — pre-escrow (a funds-locking retry).
							//     batch-payments re-selects candidates with
							//     `CurrentTransaction: { is: null }`, so a row that keeps its
							//     rolled-back tx would never re-batch — the endpoint would
							//     return 200 and the request would stall forever. Clear it.
							return await tx.purchaseRequest.update({
								where: {
									id: purchaseRequest.id,
									nextActionId: purchaseRequest.nextActionId,
									...(isFundsLockingRetry ? { updatedAt: purchaseRequest.updatedAt } : {}),
								},
								data: {
									...(lastSuccessfulTransaction != null &&
									lastSuccessfulTransaction.id !== purchaseRequest.currentTransactionId
										? {
												CurrentTransaction: { connect: { id: lastSuccessfulTransaction.id } },
												...(purchaseRequest.currentTransactionId != null
													? { TransactionHistory: { connect: { id: purchaseRequest.currentTransactionId } } }
													: {}),
											}
										: lastSuccessfulTransaction == null && purchaseRequest.onChainState == null
											? { CurrentTransaction: { disconnect: true } }
											: {}),
									ActionHistory: {
										connect: {
											id: purchaseRequest.nextActionId,
										},
									},
									NextAction: {
										create: {
											submittedTxHash: null,
											requestedAction: input.retryPreviousAction
												? retryAction!
												: isCompletedState
													? PurchasingAction.None
													: PurchasingAction.WaitingForExternalAction,
										},
									},
								},
								include: {
									NextAction: {
										select: {
											id: true,
											requestedAction: true,
											errorType: true,
											errorNote: true,
										},
									},
									CurrentTransaction: {
										select: {
											id: true,
											createdAt: true,
											updatedAt: true,
											txHash: true,
											status: true,
											fees: true,
											blockHeight: true,
											blockTime: true,
											previousOnChainState: true,
											newOnChainState: true,
											confirmations: true,
										},
									},
									PaidFunds: { select: { id: true, amount: true, unit: true } },
									PaymentSource: {
										select: {
											id: true,
											network: true,
											paymentSourceType: true,
											policyId: true,
											smartContractAddress: true,
										},
									},
									SellerWallet: { select: { id: true, walletVkey: true } },
									SmartContractWallet: {
										where: { deletedAt: null },
										select: { id: true, walletVkey: true, walletAddress: true },
									},
									WithdrawnForSeller: {
										select: { id: true, amount: true, unit: true },
									},
									WithdrawnForBuyer: {
										select: { id: true, amount: true, unit: true },
									},
								},
							});
						},
						{ isolationLevel: 'Serializable', timeout: 30_000, maxWait: 30_000 },
					),
				{ label: 'purchases-error-state-recovery' },
			);
		} catch (error) {
			if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
				throw createHttpError(409, 'Purchase state changed concurrently; retry against the new state');
			}
			throw error;
		}

		logger.info('Error state recovery completed successfully', {
			purchaseRequestId: purchaseRequest.id,
			failedTransactionsCount: transactionsToFail.length,
			retryPreviousAction: input.retryPreviousAction === true,
			retryAction,
		});

		const decoded = decodeBlockchainIdentifier(newPurchase.blockchainIdentifier);

		return {
			...newPurchase,
			...transformPurchaseGetTimestamps(newPurchase),
			...transformPurchaseGetAmounts(newPurchase),
			// safe: response schema is z.number() (ADA). lovelaceToAdaNumberSafe
			// throws if the lovelace value exceeds Number.MAX_SAFE_INTEGER.
			totalBuyerCardanoFees: lovelaceToAdaNumberSafe(newPurchase.totalBuyerCardanoFees),
			totalSellerCardanoFees: lovelaceToAdaNumberSafe(newPurchase.totalSellerCardanoFees),
			agentIdentifier: decoded?.agentIdentifier ?? null,
			CurrentTransaction: newPurchase.CurrentTransaction
				? {
						...newPurchase.CurrentTransaction,
						fees: newPurchase.CurrentTransaction.fees?.toString() ?? null,
					}
				: null,
		};
	},
});
