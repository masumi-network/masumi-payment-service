import { Routing } from 'express-zod-api';
import { healthEndpointGet } from '@/routes/api/health';
import { releaseStatusGet } from '@/routes/api/release-status';
import { securityStatusGet } from '@/routes/api/security-status';
import {
	queryAPIKeyEndpointGet as queryCentralizedRegistrySourceGet,
	addAPIKeyEndpointPost as addCentralizedRegistrySourceEndpointPost,
	updateAPIKeyEndpointPatch,
	deleteAPIKeyEndpointDelete,
} from './api-key';
import { createPurchaseInitPost, queryPurchaseCountGet, queryPurchaseRequestGet } from './purchases';
import { postPurchaseSpending } from './purchases/spending';
import { paymentInitPost, queryPaymentCountGet, queryPaymentEntryGet } from './payments';
import { buildX402TxPost } from './payments/x402';
import { getPaymentIncome } from './payments/income';
import { getX402AgentPaymentActivity } from './payments/x402-activity';
import { deleteAgentRegistration, queryRegistryCountGet, queryRegistryRequestGet, registerAgentPost } from './registry';
import {
	deleteInboxAgentRegistration,
	queryRegistryInboxCountGet,
	queryRegistryInboxRequestGet,
	registerInboxAgentPost,
} from './registry-inbox';
import {
	paymentSourceExtendedEndpointDelete,
	paymentSourceExtendedEndpointGet,
	paymentSourceExtendedEndpointPatch,
	paymentSourceExtendedEndpointPost,
} from './payment-source-extended';
import { queryAPIKeyStatusEndpointGet } from './api-key-status';
import {
	patchWalletEndpointPatch,
	postWalletEndpointPost,
	queryWalletEndpointGet,
	postWalletFundEndpointPost,
	getWalletFundEndpointGet,
	postWalletConsolidateEndpointPost,
	queryWalletListEndpointGet,
} from './wallet';
import {
	deleteWalletLowBalanceRuleEndpointDelete,
	getWalletLowBalanceRulesEndpointGet,
	patchWalletLowBalanceRuleEndpointPatch,
	postWalletLowBalanceRuleEndpointPost,
} from './wallet/low-balance';
import { queryRpcProviderKeysEndpointGet } from './rpc-api-keys';
import { queryUTXOEndpointGet } from './utxos';
import {
	deleteTxSyncQuarantineDelete,
	queryTxSyncQuarantineGet,
	retryTxSyncQuarantinePost,
} from './tx-sync-quarantine';
import { previewRepairRequestPost, repairRequestPost } from './request-repair';
import { queryBalanceEndpointGet } from './balance';
import { paymentSourceEndpointGet } from './payment-source';
import { submitPaymentResultEndpointPost } from './payments/submit-result';
import { authorizePaymentRefundEndpointPost } from './payments/authorize-refund';
import { requestPurchaseRefundPost } from './purchases/request-refund';
import { cancelPurchaseRefundRequestPost } from './purchases/cancel-refund-request';
import { queryAgentFromWalletGet } from './registry/wallet';
import { resolvePaymentRequestPost } from './payments/resolve-blockchain-identifier';
import { resolvePurchaseRequestPost } from './purchases/resolve-blockchain-identifier';
import { unregisterAgentPost } from './registry/deregister';
import { updateAgentPost } from './registry/update';
import { revealDataEndpointPost } from './signature/verify/reveal-data';
import { getDisputeDataEndpointPost } from './signature/get-data';
import { postDisputeInputDataEndpointPost } from './dispute-disclosure/input-data';
import { postDisputeResultDataEndpointPost } from './dispute-disclosure/result-data';
import { postMonthlySignatureEndpoint } from './signature/sign/create-invoice/monthly';
import { postVerifyAndPublishAgentSignatureEndpoint } from './signature/sign/verify-and-publish-agent';
import { getMonthlyInvoiceListEndpoint, postGenerateMonthlyInvoiceEndpoint } from './invoice/monthly';
import { postInternalGenerateMonthlyInvoiceEndpoint } from './invoice/monthly/internal';
import { getMissingInvoicePaymentsEndpoint as getMissingPaymentsEndpoint } from './invoice/monthly/missing';
import { paymentErrorStateRecoveryPost } from './payments/error-state-recovery';
import { purchaseErrorStateRecoveryPost } from './purchases/error-state-recovery';
import { paymentAcknowledgeManualActionPost, purchaseAcknowledgeManualActionPost } from './acknowledge-manual-action';
import { queryRegistryDiffGet } from './registry/diff';
import { queryAgentByIdentifierGet } from './registry/agent-identifier';
import { queryRegistryInboxDiffGet } from './registry-inbox/diff';
import { queryInboxAgentByIdentifierGet } from './registry-inbox/agent-identifier';
import { queryInboxAgentFromWalletGet } from './registry-inbox/wallet';
import { unregisterInboxAgentPost } from './registry-inbox/deregister';
import {
	registerWebhookPost,
	listWebhooksGet,
	deleteWebhookDelete,
	patchWebhookPatch,
	testWebhookPost,
} from './webhooks';
import {
	queryPaymentDiffCombinedGet,
	queryPaymentDiffNextActionGet,
	queryPaymentDiffOnChainStateOrResultGet,
} from './payments/diff';
import {
	queryPurchaseDiffCombinedGet,
	queryPurchaseDiffNextActionGet,
	queryPurchaseDiffOnChainStateOrResultGet,
} from './purchases/diff';
import { getMonitoringStatus, triggerMonitoringCycle, startMonitoring, stopMonitoring } from './monitoring';
import {
	getFundWalletEndpointGet,
	postFundWalletEndpointPost,
	patchFundWalletEndpointPatch,
	deleteFundWalletEndpointDelete,
} from './fund-wallet';
import { getFundDistributionEndpointGet, triggerFundDistributionEndpointPost } from './fund-distribution';
import { railReadinessEndpointGet } from './rail-readiness';
import { agentValidationHashPost, agentValidationProbePost, agentValidationValidatePost } from './agent-validation';
import { exchainReadTokenEndpointPost } from './exchain';
import {
	deleteGuardedWalletEndpointDelete,
	getGuardedWalletEndpointGet,
	postGuardedPolicyEndpointPost,
	postGuardedWalletEndpointPost,
} from './wallet/guarded';
import {
	getGuardedHydraEndpointGet,
	postGuardedHydraDepositEndpointPost,
	postGuardedHydraDepositSubmitEndpointPost,
	postGuardedHydraDepositRecoverEndpointPost,
	postGuardedHydraWithdrawEndpointPost,
	postGuardedHydraWithdrawSubmitEndpointPost,
} from './wallet/guarded/hydra';
import {
	swapTokensEndpointPost,
	getSwapConfirmEndpointGet,
	getSwapTransactionsEndpointGet,
	getSwapEstimateEndpointGet,
	cancelSwapEndpointPost,
	acknowledgeSwapTimeoutEndpointPost,
} from './swap';
import {
	closeHeadPost,
	commitHeadPost,
	deleteLocalParticipantDelete,
	revealParticipantKeysPost,
	fundParticipantNodePost,
	withdrawParticipantNodePost,
	participantFundingGet,
	participantFundingPatch,
	deleteRelationDelete,
	deleteRemoteParticipantDelete,
	fanoutHeadPost,
	partialFanoutHeadPost,
	fanoutRemainingGet,
	retireHeadPost,
	getLocalParticipantGet,
	getOrListHeadsGet,
	getHeadBalanceGet,
	getOrListRelationsGet,
	getRemoteParticipantGet,
	initHeadPost,
	ensureHydraWalletBasePost,
	queryInviteGet,
	createInvitePost,
	previewInvitePost,
	redeemInvitePost,
	deleteInviteDelete,
	listHydraHostsGet,
	registerHydraHostPost,
	updateHydraHostPatch,
	deleteHydraHostDelete,
	checkHydraHostPost,
	hydraHostPauseStateGet,
	pauseHydraHostPost,
	resumeHydraHostPost,
	listHydraWalletBasesGet,
	listHeadErrorsGet,
	getHeadConnectionGet,
	clearHeadErrorsDelete,
	topupHeadPost,
	listHeadTransactionsGet,
	recoverTopupPost,
	listTopupsGet,
	withdrawHeadPost,
	listWithdrawalsGet,
	consolidateHeadPost,
	getSnapshotRoundGet,
	resetSnapshotRoundPost,
	listL2ReservationsGet,
	releaseL2ReservationPost,
	stalledReleaseGet,
	reapplyL2ReservationPost,
	listHydraLowBalanceRulesGet,
	setHydraLowBalanceRulePost,
	deleteHydraLowBalanceRuleDelete,
	updateHeadPatch,
	checkHeadOnChainPost,
} from './hydra';
import {
	createX402PaymentPost,
	createX402WalletPost,
	deleteX402LowBalanceRuleDelete,
	deleteX402WalletPost,
	listAvailableX402NetworksGet,
	listX402LowBalanceRulesGet,
	listX402NetworksGet,
	getX402WalletGet,
	listX402PaymentAttemptsGet,
	listX402SettlementsGet,
	listX402WalletsGet,
	reconcileX402PaymentPost,
	setX402LowBalanceRulePost,
	settleX402Post,
	updateX402LowBalanceRulePatch,
	updateX402WalletPost,
	upsertX402NetworkPost,
	verifyX402Post,
	x402AnalyticsPost,
	x402PaymentAttemptsCountGet,
	x402SettlementsCountGet,
	x402WalletBalanceGet,
	x402WalletsCountGet,
} from './x402';
import {
	detachX402GuardedWalletDelete,
	getX402ExchainSignersGet,
	getX402GuardedWalletFeesGet,
	getX402GuardedWalletGet,
	registerX402GuardedWalletPost,
	settleX402GuardedWalletFeesPost,
} from './x402/guarded';
import {
	reportExportZipEndpointPost,
	reportFacetsEndpointGet,
	reportSummaryEndpointPost,
	reportTotalsCsvEndpointPost,
	reportTransactionsCsvEndpointPost,
	reportTransactionsEndpointPost,
	reportWalletSummaryCsvEndpointPost,
} from './reports';

export const apiRouter: Routing = {
	v1: {
		health: healthEndpointGet,
		'release-status': releaseStatusGet,
		'security-status': securityStatusGet,
		purchase: {
			get: queryPurchaseRequestGet,
			post: createPurchaseInitPost,
			diff: {
				get: queryPurchaseDiffCombinedGet,
				'next-action': {
					get: queryPurchaseDiffNextActionGet,
				},
				'onchain-state-or-result': {
					get: queryPurchaseDiffOnChainStateOrResultGet,
				},
			},
			'request-refund': {
				post: requestPurchaseRefundPost,
			},
			'cancel-refund-request': {
				post: cancelPurchaseRefundRequestPost,
			},
			'resolve-blockchain-identifier': {
				post: resolvePurchaseRequestPost,
			},
			'error-state-recovery': {
				post: purchaseErrorStateRecoveryPost,
			},
			'acknowledge-manual-action': {
				post: purchaseAcknowledgeManualActionPost,
			},
			spending: {
				post: postPurchaseSpending,
			},
			count: {
				get: queryPurchaseCountGet,
			},
		},
		payment: {
			get: queryPaymentEntryGet,
			post: paymentInitPost,
			x402: {
				post: buildX402TxPost,
			},
			diff: {
				get: queryPaymentDiffCombinedGet,
				'next-action': {
					get: queryPaymentDiffNextActionGet,
				},
				'onchain-state-or-result': {
					get: queryPaymentDiffOnChainStateOrResultGet,
				},
			},
			'authorize-refund': {
				post: authorizePaymentRefundEndpointPost,
			},
			'submit-result': {
				post: submitPaymentResultEndpointPost,
			},
			'resolve-blockchain-identifier': {
				post: resolvePaymentRequestPost,
			},
			'error-state-recovery': {
				post: paymentErrorStateRecoveryPost,
			},
			'acknowledge-manual-action': {
				post: paymentAcknowledgeManualActionPost,
			},
			income: {
				post: getPaymentIncome,
			},
			'x402-activity': {
				post: getX402AgentPaymentActivity,
			},
			count: {
				get: queryPaymentCountGet,
			},
		},
		registry: {
			get: queryRegistryRequestGet,
			post: registerAgentPost,
			delete: deleteAgentRegistration,
			diff: {
				get: queryRegistryDiffGet,
			},
			wallet: {
				get: queryAgentFromWalletGet,
			},
			deregister: {
				post: unregisterAgentPost,
			},
			update: {
				post: updateAgentPost,
			},
			'agent-identifier': {
				get: queryAgentByIdentifierGet,
			},
			count: {
				get: queryRegistryCountGet,
			},
		},
		'inbox-agents': {
			get: queryRegistryInboxRequestGet,
			post: registerInboxAgentPost,
			delete: deleteInboxAgentRegistration,
			diff: {
				get: queryRegistryInboxDiffGet,
			},
			wallet: {
				get: queryInboxAgentFromWalletGet,
			},
			deregister: {
				post: unregisterInboxAgentPost,
			},
			'agent-identifier': {
				get: queryInboxAgentByIdentifierGet,
			},
			count: {
				get: queryRegistryInboxCountGet,
			},
		},
		'registry-inbox': {
			get: queryRegistryInboxRequestGet,
			post: registerInboxAgentPost,
			delete: deleteInboxAgentRegistration,
			diff: {
				get: queryRegistryInboxDiffGet,
			},
			wallet: {
				get: queryInboxAgentFromWalletGet,
			},
			deregister: {
				post: unregisterInboxAgentPost,
			},
			'agent-identifier': {
				get: queryInboxAgentByIdentifierGet,
			},
			count: {
				get: queryRegistryInboxCountGet,
			},
		},
		'api-key-status': {
			get: queryAPIKeyStatusEndpointGet,
		},
		'api-key': {
			get: queryCentralizedRegistrySourceGet,
			post: addCentralizedRegistrySourceEndpointPost,
			patch: updateAPIKeyEndpointPatch,
			delete: deleteAPIKeyEndpointDelete,
		},
		wallet: {
			get: queryWalletEndpointGet,
			post: postWalletEndpointPost,
			patch: patchWalletEndpointPatch,
			list: {
				get: queryWalletListEndpointGet,
			},
			'low-balance': {
				get: getWalletLowBalanceRulesEndpointGet,
				post: postWalletLowBalanceRuleEndpointPost,
				patch: patchWalletLowBalanceRuleEndpointPatch,
				delete: deleteWalletLowBalanceRuleEndpointDelete,
			},
			'transfer-funds': {
				get: getWalletFundEndpointGet,
				post: postWalletFundEndpointPost,
			},
			// A transfer back to itself that merges the wallet's UTxOs.
			consolidate: { post: postWalletConsolidateEndpointPost },
			guarded: {
				get: getGuardedWalletEndpointGet,
				post: postGuardedWalletEndpointPost,
				delete: deleteGuardedWalletEndpointDelete,
				policy: { post: postGuardedPolicyEndpointPost },
				hydra: {
					get: getGuardedHydraEndpointGet,
					deposit: {
						post: postGuardedHydraDepositEndpointPost,
						submit: { post: postGuardedHydraDepositSubmitEndpointPost },
						recover: { post: postGuardedHydraDepositRecoverEndpointPost },
					},
					withdraw: {
						post: postGuardedHydraWithdrawEndpointPost,
						submit: { post: postGuardedHydraWithdrawSubmitEndpointPost },
					},
				},
			},
		},
		'payment-source-extended': {
			get: paymentSourceExtendedEndpointGet,
			post: paymentSourceExtendedEndpointPost,
			patch: paymentSourceExtendedEndpointPatch,
			delete: paymentSourceExtendedEndpointDelete,
		},
		'rpc-api-keys': {
			get: queryRpcProviderKeysEndpointGet,
		},
		utxos: {
			get: queryUTXOEndpointGet,
		},
		'tx-sync-quarantine': {
			get: queryTxSyncQuarantineGet,
			delete: deleteTxSyncQuarantineDelete,
			retry: {
				post: retryTxSyncQuarantinePost,
			},
		},
		'request-repair': {
			post: repairRequestPost,
			preview: {
				post: previewRepairRequestPost,
			},
		},
		balance: {
			get: queryBalanceEndpointGet,
		},
		'payment-source': {
			get: paymentSourceEndpointGet,
		},
		x402: {
			verify: {
				post: verifyX402Post,
			},
			settle: {
				post: settleX402Post,
			},
			pay: {
				post: createX402PaymentPost,
			},
			wallets: {
				get: listX402WalletsGet,
				post: createX402WalletPost,
				detail: {
					get: getX402WalletGet,
				},
				update: {
					post: updateX402WalletPost,
				},
				balance: {
					get: x402WalletBalanceGet,
				},
				count: {
					get: x402WalletsCountGet,
				},
				delete: {
					post: deleteX402WalletPost,
				},
				guarded: {
					get: getX402GuardedWalletGet,
					post: registerX402GuardedWalletPost,
					delete: detachX402GuardedWalletDelete,
					fees: {
						get: getX402GuardedWalletFeesGet,
						post: settleX402GuardedWalletFeesPost,
					},
				},
			},
			exchain: {
				signers: {
					get: getX402ExchainSignersGet,
				},
			},
			networks: {
				get: listX402NetworksGet,
				post: upsertX402NetworkPost,
				available: {
					get: listAvailableX402NetworksGet,
				},
			},
			'low-balance': {
				get: listX402LowBalanceRulesGet,
				post: setX402LowBalanceRulePost,
				patch: updateX402LowBalanceRulePatch,
				delete: deleteX402LowBalanceRuleDelete,
			},
			payments: {
				get: listX402PaymentAttemptsGet,
				count: {
					get: x402PaymentAttemptsCountGet,
				},
				reconcile: {
					post: reconcileX402PaymentPost,
				},
			},
			settlements: {
				get: listX402SettlementsGet,
				count: {
					get: x402SettlementsCountGet,
				},
			},
			analytics: {
				post: x402AnalyticsPost,
			},
		},
		swap: {
			post: swapTokensEndpointPost,
			confirm: getSwapConfirmEndpointGet,
			cancel: {
				post: cancelSwapEndpointPost,
			},
			'acknowledge-timeout': {
				post: acknowledgeSwapTimeoutEndpointPost,
			},
			transactions: {
				get: getSwapTransactionsEndpointGet,
			},
			estimate: getSwapEstimateEndpointGet,
		},
		invoice: {
			monthly: {
				get: getMonthlyInvoiceListEndpoint,
				post: postGenerateMonthlyInvoiceEndpoint,
				internal: {
					post: postInternalGenerateMonthlyInvoiceEndpoint,
				},
				missing: {
					get: getMissingPaymentsEndpoint,
				},
			},
		},
		signature: {
			verify: {
				'reveal-data': {
					post: revealDataEndpointPost,
				},
			},
			'get-data': {
				post: getDisputeDataEndpointPost,
			},
			sign: {
				'create-invoice': {
					monthly: {
						post: postMonthlySignatureEndpoint,
					},
				},
				verifyAndPublishAgent: {
					post: postVerifyAndPublishAgentSignatureEndpoint,
				},
			},
		},
		'dispute-disclosure': {
			'input-data': {
				post: postDisputeInputDataEndpointPost,
			},
			'result-data': {
				post: postDisputeResultDataEndpointPost,
			},
		},
		webhooks: {
			get: listWebhooksGet,
			post: registerWebhookPost,
			patch: patchWebhookPatch,
			delete: deleteWebhookDelete,
			test: {
				post: testWebhookPost,
			},
		},
		monitoring: {
			get: getMonitoringStatus,
			'trigger-cycle': {
				post: triggerMonitoringCycle,
			},
			start: {
				post: startMonitoring,
			},
			stop: {
				post: stopMonitoring,
			},
		},
		'fund-wallet': {
			get: getFundWalletEndpointGet,
			post: postFundWalletEndpointPost,
			patch: patchFundWalletEndpointPatch,
			delete: deleteFundWalletEndpointDelete,
		},
		'fund-distribution': {
			get: getFundDistributionEndpointGet,
			trigger: {
				post: triggerFundDistributionEndpointPost,
			},
		},
		hydra: {
			invite: {
				get: queryInviteGet,
				post: createInvitePost,
				delete: deleteInviteDelete,
				preview: { post: previewInvitePost },
				redeem: { post: redeemInvitePost },
			},
			host: {
				get: listHydraHostsGet,
				post: registerHydraHostPost,
				patch: updateHydraHostPatch,
				delete: deleteHydraHostDelete,
				check: { post: checkHydraHostPost },
				pause: { get: hydraHostPauseStateGet, post: pauseHydraHostPost },
				resume: { post: resumeHydraHostPost },
			},
			'wallet-base': {
				get: listHydraWalletBasesGet,
				post: ensureHydraWalletBasePost,
			},
			relation: {
				get: getOrListRelationsGet,
				delete: deleteRelationDelete,
			},
			head: {
				get: getOrListHeadsGet,
				patch: updateHeadPatch,
				init: { post: initHeadPost },
				commit: { post: commitHeadPost },
				topup: {
					post: topupHeadPost,
					get: listTopupsGet,
					// A deposit the head never absorbed does not return on its own.
					recover: { post: recoverTopupPost },
				},
				// The other direction: funds leaving an open head, without closing it.
				withdraw: {
					post: withdrawHeadPost,
					get: listWithdrawalsGet,
				},
				// Merges the wallet's in-head UTxOs; nothing leaves the head.
				consolidate: { post: consolidateHeadPost },
				// A snapshot round that stopped moving, and the admin's reset of it.
				'snapshot-round': {
					get: getSnapshotRoundGet,
					reset: { post: resetSnapshotRoundPost },
				},
				// Expired L2 reservations no proof can release, and the admin's release.
				'l2-reservations': {
					get: listL2ReservationsGet,
					release: { post: releaseL2ReservationPost },
					// A released body that confirmed anyway, and the admin's re-apply of it.
					'stalled-release': { get: stalledReleaseGet },
					reapply: { post: reapplyL2ReservationPost },
				},
				close: { post: closeHeadPost },
				fanout: { post: fanoutHeadPost },
				// What is left to fan out, and fanning out part of it.
				'partial-fanout': { get: fanoutRemainingGet, post: partialFanoutHeadPost },
				retire: { post: retireHeadPost },
				// Read-only: the head's state on L1, from an independent observer.
				'chain-check': { post: checkHeadOnChainPost },
				balance: { get: getHeadBalanceGet },
				errors: { get: listHeadErrorsGet, delete: clearHeadErrorsDelete },
				// What the head has done, in order — the three lifecycle hashes on the
				// head record leave out everything between them.
				transactions: { get: listHeadTransactionsGet },
				connection: { get: getHeadConnectionGet },
			},
			// Read and delete only: participants are created by redeeming an invite.
			participant: {
				local: {
					get: getLocalParticipantGet,
					delete: deleteLocalParticipantDelete,
					// One-time backup of the node's signing keys; seals after first use.
					keys: { post: revealParticipantKeysPost },
					// Fund the node's own Cardano key, without which Init cannot post.
					fund: { post: fundParticipantNodePost, get: participantFundingGet, patch: participantFundingPatch },
					// Return what the node did not spend, once its head is final.
					withdraw: { post: withdrawParticipantNodePost },
				},
				remote: {
					get: getRemoteParticipantGet,
					delete: deleteRemoteParticipantDelete,
				},
			},
			'low-balance': {
				get: listHydraLowBalanceRulesGet,
				post: setHydraLowBalanceRulePost,
				delete: deleteHydraLowBalanceRuleDelete,
			},
		},
		'rail-readiness': {
			get: railReadinessEndpointGet,
		},
		'agent-validation': {
			probe: {
				post: agentValidationProbePost,
			},
			validate: {
				post: agentValidationValidatePost,
			},
			hash: {
				post: agentValidationHashPost,
			},
		},
		exchain: {
			'read-token': {
				post: exchainReadTokenEndpointPost,
			},
		},
		reports: {
			facets: {
				get: reportFacetsEndpointGet,
			},
			transactions: {
				post: reportTransactionsEndpointPost,
			},
			summary: {
				post: reportSummaryEndpointPost,
			},
			'transactions.csv': {
				post: reportTransactionsCsvEndpointPost,
			},
			'wallet-summary.csv': {
				post: reportWalletSummaryCsvEndpointPost,
			},
			'totals.csv': {
				post: reportTotalsCsvEndpointPost,
			},
			'export.zip': {
				post: reportExportZipEndpointPost,
			},
		},
	},
};
