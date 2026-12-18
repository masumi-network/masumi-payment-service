import { CONFIG, CONSTANTS } from '@masumi/payment-core/config';
import { web3CardanoV1, web3CardanoV2 } from '@/services/payment-source-types';
import { cleanupRowsPastRetention, DATA_RETENTION_CLEANUP_INTERVAL_MS } from '@/services/data-retention';
import {
	checkLatestTransactions,
	cleanupOrphanActionData,
	reconcileAmbiguousFundingV2,
	reconcileQuarantinedTransactions,
	unlockStaleOrphanWalletLocks,
	updateWalletTransactionHash,
} from '@/services/transactions';
import {
	walletLowBalanceMonitorService,
	fundDistributionService,
	processFundTransfers,
	checkFundTransferConfirmations,
} from '@/services/wallets';
import { webhookQueueService } from '@/services/webhooks';
import { runX402LowBalanceMonitoringCycle } from '@/services/x402/low-balance-monitor';
import { publishDisputeNotifications } from '@/services/dispute-disclosure/head-notifications';
import { deliverDisputeEvidence } from '@/services/dispute-disclosure/delivery';
import { pruneExpiredRevealSignatureUsage } from '@/utils/signature/reveal-data-replay-cache';
import { runX402OutboundSettlementCycle } from '@/services/x402/outbound-settlement-monitor';
import type { JobDefinition } from '@/services/shared';
import { checkHydraTransactions } from '@/services/hydra-tx-handler';
import { reconcilePendingHydraCommits } from '@/services/hydra-commit-reconciliation';
import { pollHydraRedemptions, reapExpiredInvites } from '@/services/hydra-invite/adoption';
import { resumeHydraRedemptions } from '@/services/hydra-invite/resume-redemptions';
import { releaseAbandonedReservations } from '@/services/hydra-invite/release-reservation';
import { runHydraNodeFundingCycle } from '@/services/hydra-node-funding/service';
import { backfillHydraInitTxHashes } from '@/services/hydra-init-backfill';
import { runHydraSnapshotRoundWatch } from '@/services/hydra-snapshot-round/watch';
import { runHydraContestWatch } from '@/services/hydra-contest-watch/watch';
import { reconcilePendingHydraTopups } from '@/services/hydra-topup-reconciliation';
import { reconcileRecoveredHydraTopups } from '@/services/hydra-topup-reconciliation/recovered';
import {
	PAYOUT_LOOKUP_INTERVAL_MS,
	reconcileUnidentifiedDecommitPayouts,
} from '@/services/hydra-decommit/payout-lookup';
import { runHydraLowBalanceMonitoringCycle } from '@/services/hydra-low-balance/monitor';
import { runHydraAutoTopupCycle } from '@/services/hydra-low-balance/auto-topup';
import { getHydraConnectionManager } from '@/services/hydra-connection-manager/hydra-connection-manager.service';
import { releaseStalledCloseAdmissions } from '@/services/hydra-close-admission';
import { isHydraInUse } from '@/services/hydra-usage';
import { isPaymentSourceV1InUse, isPaymentSourceV2InUse } from '@/services/payment-source-usage';
import { runHydraHostPauseCycle } from '@/services/hydra-host/pause';
import { logger } from '@masumi/payment-core/logger';

const X402_OUTBOUND_SETTLEMENT_INTERVAL_MS = 60_000;

/** A stuck round alerts after ten minutes, so once a minute is plenty. */
const HYDRA_SNAPSHOT_ROUND_WATCH_INTERVAL_MS = 60_000;
/** A missing contest alerts after two minutes, so a check once a minute keeps the alert prompt. */
const HYDRA_CONTEST_WATCH_INTERVAL_MS = 60_000;
/**
 * A paused Host's nodes stop once its in-flight work is done. While the pause
 * waits, no new work starts on it, so checking twice a minute keeps the wait
 * short without adding load.
 */
const HYDRA_HOST_PAUSE_CYCLE_INTERVAL_MS = 30_000;

export const scheduledJobs: JobDefinition[] = [
	{
		initialDelayMs: 10000,
		intervalMs: 60_000,
		startMessage: 'Publishing Hydra dispute wallet bindings and settlement receipts',
		run: publishDisputeNotifications,
	},
	{
		initialDelayMs: 30000,
		intervalMs: 60_000,
		startMessage: 'Checking for seller dispute evidence',
		run: deliverDisputeEvidence,
	},
	{
		initialDelayMs: 750,
		intervalMs: CONFIG.BATCH_PAYMENT_INTERVAL * 1000,
		startMessage: 'Starting to check for batched payments',
		finishMessage: 'Finished to check for batched payments',
		// Not gated: a purchase must be batched with at least 57 s left before
		// payByTime, so a cached "not in use" answer could cost it its last tick.
		run: web3CardanoV1.batchLatestPaymentEntries,
	},
	{
		initialDelayMs: 1000,
		intervalMs: CONFIG.CHECK_REGISTRY_TRANSACTIONS_INTERVAL * 1000,
		startMessage: 'Starting to check for registry transactions',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.checkRegistryTransactions,
	},
	{
		initialDelayMs: 1500,
		intervalMs: CONFIG.CHECK_REGISTRY_TRANSACTIONS_INTERVAL * 1000,
		startMessage: 'Starting to check for inbox registry transactions',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.checkInboxAgentRegistrationTransactions,
	},
	{
		initialDelayMs: 5000,
		intervalMs: CONFIG.CHECK_COLLECTION_INTERVAL * 1000,
		startMessage: 'Starting to check for outstanding payments',
		finishMessage: 'Finished to check for outstanding payments',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.collectOutstandingPayments,
	},
	{
		initialDelayMs: 10000,
		intervalMs: CONFIG.CHECK_COLLECT_REFUND_INTERVAL * 1000,
		startMessage: 'Starting to check for refunds',
		finishMessage: 'Finished to check for refunds',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.collectRefund,
	},
	{
		initialDelayMs: 12000,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting pending Hydra L1 commit reconciliation',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished pending Hydra L1 commit reconciliation',
		run: reconcilePendingHydraCommits,
	},
	{
		initialDelayMs: 13000,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting pending Hydra L1 top-up reconciliation',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished pending Hydra L1 top-up reconciliation',
		run: reconcilePendingHydraTopups,
	},
	{
		initialDelayMs: 14000,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting recovered Hydra deposit reconciliation',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished recovered Hydra deposit reconciliation',
		run: reconcileRecoveredHydraTopups,
	},
	{
		initialDelayMs: 15200,
		// Its own interval, not the shared Hydra one: each row can cost a walk of
		// address history plus an independent confirmation-depth check.
		intervalMs: PAYOUT_LOOKUP_INTERVAL_MS,
		startMessage: 'Starting Hydra withdrawal L1 finality reconciliation',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra withdrawal L1 finality reconciliation',
		// The head does not name the L1 payout. A failed observer read keeps the
		// withdrawal Approved; this pass retries until L1 depth is proved.
		run: reconcileUnidentifiedDecommitPayouts,
	},
	{
		initialDelayMs: 16000,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting Hydra invite reaping',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra invite reaping',
		// An unredeemed invite holds a provisioned node and a peer port, and
		// because --peer is startup configuration neither can be reused for a
		// different counterparty. Sweeping is the only way they come back.
		run: async () => {
			await reapExpiredInvites();
			// Reaping a node sweeps its fuel back first, and a sweep can fail on a
			// chain query — in which case the reservation is kept, because its key
			// is the only way to move the ADA the funding cycle already sent it.
			// This is what retries those.
			await releaseAbandonedReservations();
		},
	},
	{
		initialDelayMs: 17000,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting Hydra init-tx backfill',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra init-tx backfill',
		// Only the side that ran Init recorded the opening transaction, so the
		// acceptor's head kept a null hash — which also left its L2 routing
		// quarantined. The on-chain check is symmetric; it was just never called
		// from that side.
		run: async () => {
			await backfillHydraInitTxHashes();
		},
	},
	{
		initialDelayMs: 11000,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting Hydra node funding',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra node funding',
		// A node's Cardano key is generated empty, and Init consumes a seed UTxO
		// at that address — so without this every first head fails with
		// NoSeedInput. The same key later pays for Close and Fanout, so it has to
		// stay funded rather than merely be funded once.
		run: async () => {
			await runHydraNodeFundingCycle();
		},
	},
	{
		initialDelayMs: 12500,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting Hydra session reconciliation',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra session reconciliation',
		// Heads are created while the service runs — every invite makes one — and
		// the connection manager only connected what existed at boot. Without
		// this the issuing side never observes its own head being opened.
		run: async () => {
			const reconnected = await getHydraConnectionManager().reconcileMissingSessions();
			if (reconnected > 0) {
				logger.info(`[HydraScheduler] Connected ${reconnected} Hydra head(s) that had no session`);
			}
			// The close admission latch is set before the command goes out and
			// cleared only by a status frame that moves the head on. A Close that
			// fails on chain therefore leaves a healthy head refusing every escrow
			// operation and every retry of the close itself, with no way back but a
			// manual UPDATE. This is the way back.
			await releaseStalledCloseAdmissions();
		},
	},
	{
		initialDelayMs: 9000,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting Hydra redemption poll',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra redemption poll',
		// The issuing side never hears from its counterparty: the redemption
		// lands on its Host, which cannot reach back into a payment service that
		// may not be reachable at all. So the service asks.
		run: async () => {
			await pollHydraRedemptions();
		},
	},
	{
		initialDelayMs: 11000,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting Hydra redemption resume',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra redemption resume',
		// The redeeming side's mirror of the poll above. Redeeming an invite spends
		// its nonce on the issuer's Host before our node is configured, so a crash
		// or a Host outage in between leaves a redemption the issuer is waiting on.
		// A job of its own, so a redeemer Host that is down cannot delay adoption.
		run: async () => {
			await resumeHydraRedemptions();
		},
	},
	{
		initialDelayMs: 18000,
		intervalMs: CONFIG.LOW_BALANCE_CHECK_INTERVAL * 1000,
		startMessage: 'Starting Hydra in-head low-balance monitoring',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra in-head low-balance monitoring',
		run: runHydraLowBalanceMonitoringCycle,
	},
	{
		initialDelayMs: 21000,
		intervalMs: HYDRA_SNAPSHOT_ROUND_WATCH_INTERVAL_MS,
		startMessage: 'Starting Hydra snapshot round watch',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra snapshot round watch',
		run: runHydraSnapshotRoundWatch,
	},
	{
		initialDelayMs: 21500,
		intervalMs: HYDRA_CONTEST_WATCH_INTERVAL_MS,
		startMessage: 'Starting Hydra contest watch',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra contest watch',
		run: runHydraContestWatch,
	},
	{
		initialDelayMs: 22000,
		intervalMs: HYDRA_HOST_PAUSE_CYCLE_INTERVAL_MS,
		startMessage: 'Starting Hydra Host pause cycle',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra Host pause cycle',
		run: runHydraHostPauseCycle,
	},
	{
		initialDelayMs: 16500,
		intervalMs: CONSTANTS.FUND_DISTRIBUTION_CHECK_INTERVAL_S * 1000,
		startMessage: 'Starting Hydra automatic low-balance top-up',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished Hydra automatic low-balance top-up',
		run: runHydraAutoTopupCycle,
	},
	{
		initialDelayMs: 15000,
		intervalMs: CONFIG.CHECK_SET_REFUND_INTERVAL * 1000,
		startMessage: 'Starting to check for timed out refunds',
		finishMessage: 'Finished to check for timed out refunds',
		// Not gated: deadline-bound (a cutoff before submitResultTime or unlockTime), so a
		// cached "not in use" answer could cost a request its last tick. The lock helper's
		// existence check already keeps an idle tick to one query.
		run: web3CardanoV1.requestRefunds,
	},
	{
		initialDelayMs: 20000,
		intervalMs: CONFIG.CHECK_UNSET_REFUND_INTERVAL * 1000,
		startMessage: 'Starting to check for timed out refunds',
		finishMessage: 'Finished to check for timed out refunds',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.cancelRefunds,
	},
	{
		initialDelayMs: 21000,
		intervalMs: CONFIG.CHECK_AUTHORIZE_WITHDRAWAL_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 withdrawal authorizations',
		finishMessage: 'Finished to check for V2 withdrawal authorizations',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.authorizeWithdrawals,
	},
	{
		initialDelayMs: 23000,
		intervalMs: CONFIG.CHECK_AUTHORIZE_REFUND_INTERVAL * 1000,
		startMessage: 'Starting to check to authorize refunds',
		finishMessage: 'Finished to check to authorize refunds',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.authorizeRefund,
	},
	{
		initialDelayMs: 25000,
		intervalMs: CONFIG.REGISTER_AGENT_INTERVAL * 1000,
		startMessage: 'Starting to check for agent registration',
		finishMessage: 'Finished to check for agent registration',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.registerAgent,
	},
	{
		initialDelayMs: 26000,
		intervalMs: CONFIG.REGISTER_AGENT_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 agent registration',
		finishMessage: 'Finished to check for V2 agent registration',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.registerAgent,
	},
	{
		initialDelayMs: 27500,
		intervalMs: CONFIG.REGISTER_AGENT_INTERVAL * 1000,
		startMessage: 'Starting to check for inbox agent registration',
		finishMessage: 'Finished to check for inbox agent registration',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.registerInboxAgent,
	},
	{
		initialDelayMs: 30000,
		intervalMs: CONFIG.DEREGISTER_AGENT_INTERVAL * 1000,
		startMessage: 'Starting to check for agent deregistration',
		finishMessage: 'Finished to check for agent deregistration',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.deRegisterAgent,
	},
	{
		initialDelayMs: 31000,
		intervalMs: CONFIG.DEREGISTER_AGENT_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 agent deregistration',
		finishMessage: 'Finished to check for V2 agent deregistration',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.deRegisterAgent,
	},
	{
		initialDelayMs: 32500,
		intervalMs: CONFIG.DEREGISTER_AGENT_INTERVAL * 1000,
		startMessage: 'Starting to check for inbox agent deregistration',
		finishMessage: 'Finished to check for inbox agent deregistration',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.deRegisterInboxAgent,
	},
	{
		initialDelayMs: 35000,
		intervalMs: CONFIG.CHECK_WALLET_TRANSACTION_HASH_INTERVAL * 1000,
		startMessage: 'Starting to check for wallet transactions and wallets to unlock',
		finishMessage: 'Finished to check for wallet transactions and wallets to unlock',
		run: updateWalletTransactionHash,
	},
	{
		// Standalone safety net: frees wallets left locked with no pending tx
		// (a lockAndQueryX caller that threw before attaching a transaction).
		// Independent job so it can't be starved by updateWalletTransactionHash,
		// which carries an equivalent inline branch as defense-in-depth.
		initialDelayMs: 42000,
		intervalMs: CONFIG.CHECK_WALLET_TRANSACTION_HASH_INTERVAL * 1000,
		startMessage: 'Starting stale orphan wallet-lock reaper',
		finishMessage: 'Finished stale orphan wallet-lock reaper',
		run: unlockStaleOrphanWalletLocks,
	},
	{
		// V2 funding-tx reconciliation: resolves Pending shared Transactions
		// whose submit outcome was ambiguous (network/transport throw, late
		// gateway response). Promotes intendedTxHash → txHash on chain hit
		// OR reverts batched PurchaseRequests + frees the wallet after the
		// invalidHereafterSlot TTL has provably elapsed. Closes the funding
		// double-lock window — see docs/adr (TBD) and the design in
		// `src/services/transactions/funding-reconciliation/index.ts`.
		// Same cadence as wallet-timeouts so an ambiguous row gets at most
		// ~CHECK_WALLET_TRANSACTION_HASH_INTERVAL of stuck time.
		initialDelayMs: 37500,
		intervalMs: CONFIG.CHECK_WALLET_TRANSACTION_HASH_INTERVAL * 1000,
		startMessage: 'Starting V2 funding-tx reconciliation',
		finishMessage: 'Finished V2 funding-tx reconciliation',
		run: reconcileAmbiguousFundingV2,
	},
	{
		initialDelayMs: 40000,
		intervalMs: CONFIG.CHECK_TX_INTERVAL * 1000,
		startMessage: 'Starting to sync cardano payment entries',
		finishMessage: 'Finished to sync cardano payment entries',
		run: checkLatestTransactions,
	},
	{
		// Offset from the scanner so the two are not contending for provider
		// quota in the same instant — the quarantine exists largely because of
		// rate-limited lookups, and having the drain compete with the scanner
		// would be self-defeating.
		initialDelayMs: 55000,
		intervalMs: CONFIG.CHECK_TX_INTERVAL * 1000,
		startMessage: 'Starting tx-sync quarantine reconciliation',
		finishMessage: 'Finished tx-sync quarantine reconciliation',
		run: reconcileQuarantinedTransactions,
	},
	{
		initialDelayMs: 45000,
		intervalMs: CONFIG.CHECK_SUBMIT_RESULT_INTERVAL * 1000,
		startMessage: 'Starting to check for submit result',
		finishMessage: 'Finished to check for submit result',
		// Not gated: deadline-bound (a cutoff before submitResultTime or unlockTime), so a
		// cached "not in use" answer could cost a request its last tick. The lock helper's
		// existence check already keeps an idle tick to one query.
		run: web3CardanoV1.submitResult,
	},
	{
		initialDelayMs: 7500,
		intervalMs: CONFIG.AUTO_DECISION_INTERVAL * 1000,
		startMessage: 'Starting automatic decision handler',
		finishMessage: 'Finished automatic decision handler',
		shouldRun: isPaymentSourceV1InUse,
		run: web3CardanoV1.handleAutomaticDecisions,
	},
	{
		initialDelayMs: 8500,
		intervalMs: CONFIG.AUTO_DECISION_INTERVAL * 1000,
		startMessage: 'Starting V2 automatic decision handler',
		finishMessage: 'Finished V2 automatic decision handler',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.handleAutomaticDecisions,
	},
	{
		initialDelayMs: 1100,
		intervalMs: CONFIG.BATCH_PAYMENT_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 batched payments',
		finishMessage: 'Finished to check for V2 batched payments',
		// Not gated: a purchase must be batched with at least 57 s left before
		// payByTime, so a cached "not in use" answer could cost it its last tick.
		run: web3CardanoV2.batchLatestPaymentEntries,
	},
	{
		initialDelayMs: 1300,
		intervalMs: CONFIG.CHECK_REGISTRY_TRANSACTIONS_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 registry transactions',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.checkRegistryTransactions,
	},
	{
		initialDelayMs: 1800,
		intervalMs: CONFIG.CHECK_REGISTRY_TRANSACTIONS_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 inbox registry transactions',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.checkInboxAgentRegistrationTransactions,
	},
	{
		initialDelayMs: 5500,
		intervalMs: CONFIG.CHECK_COLLECTION_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 outstanding payments',
		finishMessage: 'Finished to check for V2 outstanding payments',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.collectOutstandingPayments,
	},
	{
		initialDelayMs: 10500,
		intervalMs: CONFIG.CHECK_COLLECT_REFUND_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 refunds',
		finishMessage: 'Finished to check for V2 refunds',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.collectRefund,
	},
	{
		initialDelayMs: 15500,
		intervalMs: CONFIG.CHECK_SET_REFUND_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 timed out refunds',
		finishMessage: 'Finished to check for V2 timed out refunds',
		// Not gated: deadline-bound (a cutoff before submitResultTime or unlockTime), so a
		// cached "not in use" answer could cost a request its last tick. The lock helper's
		// existence check already keeps an idle tick to one query.
		run: web3CardanoV2.requestRefunds,
	},
	{
		initialDelayMs: 23500,
		intervalMs: CONFIG.CHECK_AUTHORIZE_REFUND_INTERVAL * 1000,
		startMessage: 'Starting to check to authorize V2 refunds',
		finishMessage: 'Finished to check to authorize V2 refunds',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.authorizeRefund,
	},
	{
		initialDelayMs: 27800,
		intervalMs: CONFIG.REGISTER_AGENT_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 inbox agent registration',
		finishMessage: 'Finished to check for V2 inbox agent registration',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.registerInboxAgent,
	},
	{
		initialDelayMs: 32800,
		intervalMs: CONFIG.DEREGISTER_AGENT_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 inbox agent deregistration',
		finishMessage: 'Finished to check for V2 inbox agent deregistration',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.deRegisterInboxAgent,
	},
	{
		// V2 registry UpdateAction tick. Updates re-use the
		// REGISTER_AGENT_INTERVAL cadence — they are register-like in
		// flow (burn + mint in one tx) and frequency on a given wallet
		// is bounded by chain confirmation time anyway. Offset by
		// 33500ms so the staggered startup keeps each tick on its own
		// scheduler slot.
		initialDelayMs: 33500,
		intervalMs: CONFIG.REGISTER_AGENT_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 agent update',
		finishMessage: 'Finished to check for V2 agent update',
		shouldRun: isPaymentSourceV2InUse,
		run: web3CardanoV2.updateAgent,
	},
	{
		initialDelayMs: 45500,
		intervalMs: CONFIG.CHECK_SUBMIT_RESULT_INTERVAL * 1000,
		startMessage: 'Starting to check for V2 submit result',
		finishMessage: 'Finished to check for V2 submit result',
		// Not gated: deadline-bound (a cutoff before submitResultTime or unlockTime), so a
		// cached "not in use" answer could cost a request its last tick. The lock helper's
		// existence check already keeps an idle tick to one query.
		run: web3CardanoV2.submitResult,
	},
	{
		initialDelayMs: 2000,
		intervalMs: CONFIG.WEBHOOK_DELIVERY_INTERVAL * 1000,
		startMessage: 'Starting webhook delivery processor',
		finishMessage: 'Finished webhook delivery processor',
		run: () => webhookQueueService.processPendingDeliveries(),
	},
	{
		initialDelayMs: 2500,
		intervalMs: CONFIG.LOW_BALANCE_CHECK_INTERVAL * 1000,
		startMessage: 'Starting low balance monitoring',
		finishMessage: 'Finished low balance monitoring',
		run: () => walletLowBalanceMonitorService.runScheduledMonitoringCycle(),
	},
	{
		// 57500 keeps the staggered startup on its own scheduler slot — 55000
		// and 60000 are taken by the fund-transfer processor and confirmation
		// checker, which also lock hot wallets and call the provider at startup.
		initialDelayMs: 57500,
		intervalMs: CONSTANTS.FUND_DISTRIBUTION_CHECK_INTERVAL_S * 1000,
		startMessage: 'Starting fund distribution processing',
		finishMessage: 'Finished fund distribution processing',
		run: () => fundDistributionService.processDistributionCycle(),
	},
	{
		initialDelayMs: 2750,
		intervalMs: CONFIG.LOW_BALANCE_CHECK_INTERVAL * 1000,
		startMessage: 'Starting x402 low balance monitoring',
		finishMessage: 'Finished x402 low balance monitoring',
		run: () => runX402LowBalanceMonitoringCycle(),
	},
	{
		// Resolves outbound x402 payments once their authorization expires (Settled or Failed
		// from the chain). A minute keeps credit refunds prompt without loading the RPC.
		initialDelayMs: 3250,
		intervalMs: X402_OUTBOUND_SETTLEMENT_INTERVAL_MS,
		startMessage: 'Starting x402 outbound settlement check',
		finishMessage: 'Finished x402 outbound settlement check',
		run: () => runX402OutboundSettlementCycle(),
	},
	{
		initialDelayMs: 50000,
		intervalMs: CONFIG.WEBHOOK_CLEANUP_INTERVAL * 1000,
		startMessage: 'Starting webhook cleanup',
		finishMessage: 'Finished webhook cleanup',
		run: () => webhookQueueService.cleanupOldDeliveries(),
	},
	{
		initialDelayMs: 125000,
		intervalMs: 24 * 60 * 60 * 1000,
		startMessage: 'Starting reveal signature usage cleanup',
		finishMessage: 'Finished reveal signature usage cleanup',
		run: async () => {
			await pruneExpiredRevealSignatureUsage();
		},
	},
	{
		initialDelayMs: 52000,
		intervalMs: DATA_RETENTION_CLEANUP_INTERVAL_MS,
		startMessage: 'Starting data retention cleanup',
		finishMessage: 'Finished data retention cleanup',
		run: cleanupRowsPastRetention,
	},
	{
		// Daily-ish prune of PaymentActionData / PurchaseActionData rows
		// that were orphaned by the V2 rollback drift-check's "leak the
		// row, do not corrupt history" rule. Long initial delay so
		// startup-burst load is not impacted; recurrence governed by
		// ORPHAN_ACTION_CLEANUP_INTERVAL_SECONDS env (default 24h).
		initialDelayMs: 60000,
		intervalMs: CONFIG.ORPHAN_ACTION_CLEANUP_INTERVAL_SECONDS * 1000,
		startMessage: 'Starting orphan action-data cleanup',
		finishMessage: 'Finished orphan action-data cleanup',
		run: cleanupOrphanActionData,
	},
	{
		initialDelayMs: 55000,
		intervalMs: CONFIG.CHECK_FUND_TRANSFER_INTERVAL * 1000,
		startMessage: 'Starting fund transfer processor',
		finishMessage: 'Finished fund transfer processor',
		run: processFundTransfers,
	},
	{
		initialDelayMs: 60000,
		intervalMs: CONFIG.CHECK_FUND_TRANSFER_CONFIRMATION_INTERVAL * 1000,
		startMessage: 'Starting fund transfer confirmation checker',
		finishMessage: 'Finished fund transfer confirmation checker',
		run: checkFundTransferConfirmations,
	},
	{
		initialDelayMs: 19000,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting L2 hydra transaction polling',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished L2 hydra transaction polling',
		run: checkHydraTransactions,
	},
	{
		// L2 mirror of L1 tx-sync: reads each enabled head's in-head escrow UTxOs and
		// advances this node's own payment/purchase rows to the observed state, so a
		// counterparty-driven in-head transition is not missed (payment/purchase
		// onChainState divergence). Idempotent; runs on the hydra cadence because it
		// is the only drain of the ordered replay queue. The live-snapshot part is
		// throttled per head by HYDRA_ESCROW_RECONCILE_INTERVAL.
		initialDelayMs: 20500,
		intervalMs: CONFIG.CHECK_HYDRA_TX_INTERVAL * 1000,
		startMessage: 'Starting L2 hydra escrow-state reconcile',
		shouldRun: isHydraInUse,
		finishMessage: 'Finished L2 hydra escrow-state reconcile',
		run: web3CardanoV2.reconcileHydraHeadEscrowStates,
	},
];
