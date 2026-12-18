import dotenv from 'dotenv';
import {
	getOwnEntries,
	getOwnString,
	getOwnValue,
	isPlainObject,
	type RuntimePropertyValue,
} from './object-properties';

dotenv.config();
if (process.env.DATABASE_URL == null) throw new Error('Undefined DATABASE_URL ENV variable');
if (!process.env.ENCRYPTION_KEY || process.env.ENCRYPTION_KEY.length < 20)
	throw new Error('Undefined or unsecure ENCRYPTION_KEY ENV variable. Require min 20 char');

// Parse a numeric env var and reject non-finite values (NaN/Infinity) as well
// as out-of-range values. A bare `Number('20s')` yields NaN, and `NaN < min`
// is always false, so a plain `< min` guard silently lets typo'd config boot
// and then feeds NaN into `setTimeout`/threshold math (delay coerces to 0 ->
// cron hot-loop; `confirmations >= NaN` never true). `Number.isFinite` closes
// that hole.
function parseNumberEnv(name: string, rawValue: string | undefined, fallback: string, minValue: number): number {
	const parsed = Number(rawValue ?? fallback);
	if (!Number.isFinite(parsed)) {
		throw new Error(`${name} must be a valid number`);
	}
	if (parsed < minValue) {
		throw new Error(`${name} must be at least ${minValue}`);
	}
	return parsed;
}

const DEFAULT_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 36_500;

// Whole days a cleanup job keeps finished rows before it deletes them. 0 keeps
// all history. An empty value counts as unset. Digits only, so exponents and
// long decimals cannot round to 0 or 1 inside Number().
export function parseRetentionDaysEnv(name: string, rawValue: string | undefined): number | null {
	const value = rawValue?.trim() || String(DEFAULT_RETENTION_DAYS);
	if (!/^\d+$/.test(value)) {
		throw new Error(`${name} must be a whole number of days (0 keeps all history)`);
	}
	const days = Number(value);
	if (days === 0) return null;
	// A fixed cap keeps every cutoff a valid Postgres timestamp, whatever the clock does.
	if (days > MAX_RETENTION_DAYS) {
		throw new Error(`${name} must be at most ${MAX_RETENTION_DAYS}; use 0 to keep all history`);
	}
	return days;
}

const batchPaymentInterval = parseNumberEnv('BATCH_PAYMENT_INTERVAL', process.env.BATCH_PAYMENT_INTERVAL, '30', 5);
const checkTxInterval = parseNumberEnv('CHECK_TX_INTERVAL', process.env.CHECK_TX_INTERVAL, '20', 15);
const checkCollectionInterval = parseNumberEnv(
	'CHECK_COLLECTION_INTERVAL',
	process.env.CHECK_COLLECTION_INTERVAL,
	'15',
	5,
);
const checkCollectRefundInterval = parseNumberEnv(
	'CHECK_COLLECT_REFUND_INTERVAL',
	process.env.CHECK_COLLECT_REFUND_INTERVAL,
	'15',
	5,
);
const checkSetRefundInterval = parseNumberEnv(
	'CHECK_SET_REFUND_INTERVAL',
	process.env.CHECK_SET_REFUND_INTERVAL,
	'15',
	5,
);
const checkUnsetRefundInterval = parseNumberEnv(
	'CHECK_UNSET_REFUND_INTERVAL',
	process.env.CHECK_UNSET_REFUND_INTERVAL,
	'15',
	5,
);
const checkWalletTransactionHashInterval = parseNumberEnv(
	'CHECK_WALLET_TRANSACTION_HASH_INTERVAL',
	process.env.CHECK_WALLET_TRANSACTION_HASH_INTERVAL,
	'20',
	5,
);
const checkAuthorizeRefundInterval = parseNumberEnv(
	'CHECK_AUTHORIZE_REFUND_INTERVAL',
	process.env.CHECK_AUTHORIZE_REFUND_INTERVAL,
	'15',
	5,
);
const checkAuthorizeWithdrawalInterval = parseNumberEnv(
	'CHECK_AUTHORIZE_WITHDRAWAL_INTERVAL',
	process.env.CHECK_AUTHORIZE_WITHDRAWAL_INTERVAL,
	'15',
	5,
);
const checkSubmitResultInterval = parseNumberEnv(
	'CHECK_SUBMIT_RESULT_INTERVAL',
	process.env.CHECK_SUBMIT_RESULT_INTERVAL,
	'15',
	5,
);
const registerAgentInterval = parseNumberEnv('REGISTER_AGENT_INTERVAL', process.env.REGISTER_AGENT_INTERVAL, '15', 5);
const deregisterAgentInterval = parseNumberEnv(
	'DEREGISTER_AGENT_INTERVAL',
	process.env.DEREGISTER_AGENT_INTERVAL,
	'15',
	5,
);

const autoWithdrawPayments =
	process.env.AUTO_WITHDRAW_PAYMENTS?.toLowerCase() === 'true' ||
	process.env.AUTO_WITHDRAW_PAYMENTS === '' ||
	process.env.AUTO_WITHDRAW_PAYMENTS == undefined;
const autoWithdrawRefunds =
	process.env.AUTO_WITHDRAW_REFUNDS?.toLowerCase() === 'true' ||
	process.env.AUTO_WITHDRAW_REFUNDS === '' ||
	process.env.AUTO_WITHDRAW_REFUNDS == undefined;

const checkRegistryTransactionsInterval = parseNumberEnv(
	'CHECK_REGISTRY_TRANSACTIONS_INTERVAL',
	process.env.CHECK_REGISTRY_TRANSACTIONS_INTERVAL,
	'15',
	5,
);

const autoDecisionInterval = parseNumberEnv('AUTO_DECISION_INTERVAL', process.env.AUTO_DECISION_INTERVAL, '30', 5);

const webhookDeliveryInterval = parseNumberEnv(
	'WEBHOOK_DELIVERY_INTERVAL',
	process.env.WEBHOOK_DELIVERY_INTERVAL,
	'10',
	5,
);

const webhookCleanupInterval = parseNumberEnv(
	'WEBHOOK_CLEANUP_INTERVAL',
	process.env.WEBHOOK_CLEANUP_INTERVAL,
	String(24 * 60 * 60),
	5,
);

const blockConfirmationsThreshold = parseNumberEnv(
	'BLOCK_CONFIRMATIONS_THRESHOLD',
	process.env.BLOCK_CONFIRMATIONS_THRESHOLD,
	'1',
	0,
);

const syncLockTimeoutInterval = parseNumberEnv(
	'SYNC_LOCK_TIMEOUT_INTERVAL',
	process.env.SYNC_LOCK_TIMEOUT_INTERVAL,
	'300',
	5,
);

const walletLockTimeoutInterval = parseNumberEnv(
	'WALLET_LOCK_TIMEOUT_INTERVAL',
	process.env.WALLET_LOCK_TIMEOUT_INTERVAL,
	'300',
	5,
);

const checkHydraTxInterval = parseNumberEnv('CHECK_HYDRA_TX_INTERVAL', process.env.CHECK_HYDRA_TX_INTERVAL, '10', 5);

// Minimum seconds between live-snapshot passes of the L2 escrow-state reconcile
// per head. That pass is a safety net behind the live TxConfirmed handler; the
// ordered replay drain in the same job still runs every CHECK_HYDRA_TX_INTERVAL.
const hydraEscrowReconcileInterval = parseNumberEnv(
	'HYDRA_ESCROW_RECONCILE_INTERVAL',
	process.env.HYDRA_ESCROW_RECONCILE_INTERVAL,
	'60',
	5,
);

export type LowBalanceDefaultRule = {
	assetUnit: string;
	thresholdAmount: string;
};

type LowBalanceRuleCandidate = {
	assetUnit: string;
	thresholdAmount: RuntimePropertyValue;
};

function normalizeThresholdAmount(value: RuntimePropertyValue, path: string): string {
	const thresholdString =
		typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' ? String(value).trim() : '';
	if (!/^\d+$/.test(thresholdString)) {
		throw new Error(`${path}.thresholdAmount must be a non-negative integer string`);
	}

	return thresholdString;
}

function parseLowBalanceRuleCandidate(candidate: LowBalanceRuleCandidate, path: string): LowBalanceDefaultRule {
	if (candidate.assetUnit.trim() === '') {
		throw new Error(`${path}.assetUnit must be a non-empty string`);
	}

	return {
		assetUnit: candidate.assetUnit,
		thresholdAmount: normalizeThresholdAmount(candidate.thresholdAmount, path),
	};
}

function parseLowBalanceRuleObject(value: unknown, path: string): LowBalanceDefaultRule {
	if (!isPlainObject(value)) {
		throw new Error(`${path} must be an object`);
	}

	const assetUnit = getOwnString(value, 'assetUnit');
	if (assetUnit == null) {
		throw new Error(`${path}.assetUnit must be a non-empty string`);
	}

	return parseLowBalanceRuleCandidate(
		{
			assetUnit,
			thresholdAmount: getOwnValue(value, 'thresholdAmount'),
		},
		path,
	);
}

function parseLowBalanceDefaultRules(
	envVarName: 'LOW_BALANCE_DEFAULT_RULES_MAINNET' | 'LOW_BALANCE_DEFAULT_RULES_PREPROD',
): LowBalanceDefaultRule[] {
	const rawValue = process.env[envVarName];
	if (rawValue == null || rawValue.trim() === '') {
		return [];
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawValue);
	} catch (error) {
		throw new Error(`${envVarName} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}

	if (Array.isArray(parsed)) {
		return parsed.map((rule, index) => parseLowBalanceRuleObject(rule, `${envVarName}[${index}]`));
	}

	if (!isPlainObject(parsed)) {
		throw new Error(`${envVarName} must be a JSON object map or array of rules`);
	}

	return getOwnEntries(parsed).map(([assetUnit, thresholdAmount], index) =>
		parseLowBalanceRuleCandidate(
			{
				assetUnit,
				thresholdAmount,
			},
			`${envVarName}[${index}]`,
		),
	);
}

const lowBalanceCheckInterval = parseNumberEnv(
	'LOW_BALANCE_CHECK_INTERVAL',
	process.env.LOW_BALANCE_CHECK_INTERVAL,
	'60',
	5,
);

const checkFundTransferInterval = Number(process.env.CHECK_FUND_TRANSFER_INTERVAL ?? '15');
if (checkFundTransferInterval < 5) throw new Error('CHECK_FUND_TRANSFER_INTERVAL must be at least 5 seconds');

const checkFundTransferConfirmationInterval = Number(process.env.CHECK_FUND_TRANSFER_CONFIRMATION_INTERVAL ?? '20');
if (checkFundTransferConfirmationInterval < 5)
	throw new Error('CHECK_FUND_TRANSFER_CONFIRMATION_INTERVAL must be at least 5 seconds');

const lowBalanceDefaultRulesMainnet = parseLowBalanceDefaultRules('LOW_BALANCE_DEFAULT_RULES_MAINNET');
const lowBalanceDefaultRulesPreprod = parseLowBalanceDefaultRules('LOW_BALANCE_DEFAULT_RULES_PREPROD');

/**
 * Origin of the partner-hosted co-sign dashboard the admin UI embeds on its
 * demo page (MAS-596). Read from the same variable the frontend build inlines,
 * so the iframe src and the CSP frame-src always name the same host. Unset
 * means no third-party frame is allowed.
 */
function parseExchainDashboardOrigin(name: string, rawValue: string | undefined): string | null {
	const value = rawValue?.trim();
	if (!value) return null;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`${name} must be an absolute URL`);
	}
	const isLoopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
		throw new Error(`${name} must use https; plain http is accepted only for localhost`);
	}
	if (url.username || url.password) {
		throw new Error(`${name} must not contain credentials`);
	}
	return url.origin;
}

const exchainDashboardOrigin = parseExchainDashboardOrigin(
	'NEXT_PUBLIC_EXCHAIN_DASHBOARD_URL',
	process.env.NEXT_PUBLIC_EXCHAIN_DASHBOARD_URL,
);

/**
 * The guarded wallet the demo page embeds, as Exchain registered it (MAS-596).
 * Checked here so a typo fails at startup instead of as a 404 from Exchain.
 */
function parseExchainWalletId(rawValue: string | undefined): string | null {
	const value = rawValue?.trim();
	if (!value) return null;
	if (!/^wal_[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) {
		throw new Error('EXCHAIN_WALLET_ID must be an Exchain wallet id (wal_ followed by 26 ULID characters)');
	}
	return value;
}
export const CONFIG = {
	PORT: process.env.PORT ?? '3001',
	DATABASE_URL: process.env.DATABASE_URL,
	SYNC_LOCK_TIMEOUT_INTERVAL: syncLockTimeoutInterval * 1000,
	WALLET_LOCK_TIMEOUT_INTERVAL: walletLockTimeoutInterval * 1000,
	LOW_BALANCE_CHECK_INTERVAL: lowBalanceCheckInterval,
	BATCH_PAYMENT_INTERVAL: batchPaymentInterval,
	BLOCK_CONFIRMATIONS_THRESHOLD: blockConfirmationsThreshold,
	CHECK_TX_INTERVAL: checkTxInterval,
	CHECK_COLLECTION_INTERVAL: checkCollectionInterval,
	CHECK_COLLECT_REFUND_INTERVAL: checkCollectRefundInterval,
	CHECK_SET_REFUND_INTERVAL: checkSetRefundInterval,
	CHECK_UNSET_REFUND_INTERVAL: checkUnsetRefundInterval,
	CHECK_WALLET_TRANSACTION_HASH_INTERVAL: checkWalletTransactionHashInterval,
	CHECK_AUTHORIZE_REFUND_INTERVAL: checkAuthorizeRefundInterval,
	CHECK_AUTHORIZE_WITHDRAWAL_INTERVAL: checkAuthorizeWithdrawalInterval,
	CHECK_SUBMIT_RESULT_INTERVAL: checkSubmitResultInterval,
	REGISTER_AGENT_INTERVAL: registerAgentInterval,
	DEREGISTER_AGENT_INTERVAL: deregisterAgentInterval,
	CHECK_REGISTRY_TRANSACTIONS_INTERVAL: checkRegistryTransactionsInterval,
	ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
	AUTO_WITHDRAW_PAYMENTS: autoWithdrawPayments,
	AUTO_WITHDRAW_REFUNDS: autoWithdrawRefunds,
	AUTO_DECISION_INTERVAL: autoDecisionInterval,
	WEBHOOK_DELIVERY_INTERVAL: webhookDeliveryInterval,
	CHECK_HYDRA_TX_INTERVAL: checkHydraTxInterval,
	HYDRA_ESCROW_RECONCILE_INTERVAL: hydraEscrowReconcileInterval,
	WEBHOOK_CLEANUP_INTERVAL: webhookCleanupInterval,
	// OpenTelemetry configuration
	OTEL_SERVICE_NAME: process.env.OTEL_SERVICE_NAME ?? 'masumi-payment-service',
	OTEL_SERVICE_VERSION: process.env.OTEL_SERVICE_VERSION ?? '0.1.0',
	OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
	OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
	OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
	OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
	SIGNOZ_INGESTION_KEY: process.env.SIGNOZ_INGESTION_KEY,
	COINGECKO_API_KEY: process.env.COINGECKO_API_KEY,
	IS_COINGECKO_DEMO: process.env.IS_COINGECKO_DEMO?.toLowerCase() === 'true',
	LOW_BALANCE_DEFAULT_RULES_MAINNET: lowBalanceDefaultRulesMainnet,
	LOW_BALANCE_DEFAULT_RULES_PREPROD: lowBalanceDefaultRulesPreprod,
	CHECK_FUND_TRANSFER_INTERVAL: checkFundTransferInterval,
	CHECK_FUND_TRANSFER_CONFIRMATION_INTERVAL: checkFundTransferConfirmationInterval,
	EXCHAIN_DASHBOARD_ORIGIN: exchainDashboardOrigin,
	// Node-scoped bearer token for Exchain's API. Backend only: it must never reach a browser.
	EXCHAIN_NODE_TOKEN: process.env.EXCHAIN_COSIGN_API_KEY?.trim() || null,
	EXCHAIN_WALLET_ID: parseExchainWalletId(process.env.EXCHAIN_WALLET_ID),
	// Co-sign service for guarded wallets (Cardano L1/Hydra and EVM x402).
	EXCHAIN_COSIGN_URL: parseExchainDashboardOrigin('EXCHAIN_COSIGN_URL', process.env.EXCHAIN_COSIGN_URL),
	EXCHAIN_NODE_ID: process.env.EXCHAIN_NODE_ID?.trim() || null,
	EXCHAIN_ORG_ID: process.env.EXCHAIN_ORG_ID?.trim() || null,
	// Prisma span filtering: only export outlier (slow) queries and cap volume
	OTEL_PRISMA_OUTLIER_THRESHOLD_MS: parseNumberEnv(
		'OTEL_PRISMA_OUTLIER_THRESHOLD_MS',
		process.env.OTEL_PRISMA_OUTLIER_THRESHOLD_MS,
		'100',
		0,
	),
	OTEL_PRISMA_MAX_SPANS_PER_MINUTE: parseNumberEnv(
		'OTEL_PRISMA_MAX_SPANS_PER_MINUTE',
		process.env.OTEL_PRISMA_MAX_SPANS_PER_MINUTE,
		'60',
		0,
	),
	// Orphan-action cleanup cron. Periodically prunes PaymentActionData /
	// PurchaseActionData rows that were created by a batch service's
	// pre-submit then orphaned by a rollback drift-check that refused to
	// delete them (per the "leak the row, do not corrupt history" safety
	// rule in the rollback paths). Daily by default; minimum-age guard
	// keeps in-flight requests from being clobbered.
	ORPHAN_ACTION_CLEANUP_INTERVAL_SECONDS: Math.max(
		3600,
		parseNumberEnv(
			'ORPHAN_ACTION_CLEANUP_INTERVAL_SECONDS',
			process.env.ORPHAN_ACTION_CLEANUP_INTERVAL_SECONDS,
			String(24 * 3600),
			0,
		),
	),
	ORPHAN_ACTION_CLEANUP_MIN_AGE_HOURS: Math.max(
		1,
		parseNumberEnv('ORPHAN_ACTION_CLEANUP_MIN_AGE_HOURS', process.env.ORPHAN_ACTION_CLEANUP_MIN_AGE_HOURS, '72', 0),
	),
	ORPHAN_ACTION_CLEANUP_BATCH_SIZE: Math.max(
		10,
		parseNumberEnv('ORPHAN_ACTION_CLEANUP_BATCH_SIZE', process.env.ORPHAN_ACTION_CLEANUP_BATCH_SIZE, '500', 0),
	),
	// Retention in days for rows that only grow. null keeps all history.
	WEBHOOK_DELIVERY_RETENTION_DAYS: parseRetentionDaysEnv(
		'WEBHOOK_DELIVERY_RETENTION_DAYS',
		process.env.WEBHOOK_DELIVERY_RETENTION_DAYS,
	),
	SELLER_EVIDENCE_RETENTION_DAYS: parseRetentionDaysEnv(
		'SELLER_EVIDENCE_RETENTION_DAYS',
		process.env.SELLER_EVIDENCE_RETENTION_DAYS,
	),
	TX_SYNC_QUARANTINE_RETENTION_DAYS: parseRetentionDaysEnv(
		'TX_SYNC_QUARANTINE_RETENTION_DAYS',
		process.env.TX_SYNC_QUARANTINE_RETENTION_DAYS,
	),
};

export const CONSTANTS = {
	REVEAL_DATA_VALIDITY_TIME: 1000 * 60 * 60 * 2,
	DEFAULT_MAX_PARALLEL_TRANSACTIONS_EXTENDED_LOOKUP: 50,
	MUTEX_TIMEOUT_MINUTES: 3,
	MIN_COLLATERAL_LOVELACE: 1435230n,
	MIN_TX_FEE_BUFFER_LOVELACE: 2000000n,
	FUND_DISTRIBUTION_TX_CONFIRMATION_TIMEOUT_MS: 30 * 60 * 1000, // 30 minutes
	FUND_DISTRIBUTION_DEFAULT_BATCH_WINDOW_MS: 5 * 60 * 1000, // 5 minutes
	FUND_DISTRIBUTION_CHECK_INTERVAL_S: 30, // seconds between distribution cycles
	// Keep one transaction comfortably below Cardano's max transaction size.
	// Requests beyond this cap remain Pending and are picked up by a later batch.
	FUND_DISTRIBUTION_MAX_OUTPUTS_PER_TX: 100,
	// Grace before a submitted distribution is even checked for confirmation.
	// The provider has not indexed a tx submitted in the current cycle, and a
	// not-found there would otherwise look like a failure.
	FUND_DISTRIBUTION_CONFIRMATION_DELAY_MS: 5 * 60 * 1000, // 5 minutes
	// Upper bound for the configurable batch window. Also keeps the value
	// inside Postgres' Int (i32) range — an unbounded input overflowed the
	// column and surfaced as a 500.
	FUND_DISTRIBUTION_MAX_BATCH_WINDOW_MS: 24 * 60 * 60 * 1000, // 24 hours
	// After a distribution attempt fails pre-broadcast, wait this long before
	// re-creating a request for the same target. Retrying is correct (the
	// wallets are still low), but without a cooldown a persistent failure
	// (invalid provider settings, malformed address) re-fired FUND_DISTRIBUTION_FAILED
	// every 30s cycle.
	FUND_DISTRIBUTION_FAILURE_RETRY_COOLDOWN_MS: 5 * 60 * 1000, // 5 minutes
	// Minimum gap between "fund wallet itself is underfunded" alerts. The
	// distribution cycle runs every 30s and pending requests stay Pending while
	// the treasury is empty, so without a cooldown the alert fired per cycle.
	FUND_DISTRIBUTION_UNDERFUNDED_ALERT_COOLDOWN_MS: 15 * 60 * 1000, // 15 minutes
	// Floor for a single lovelace topup. Each distribution is one tx output, so
	// anything below Cardano's min-UTxO can never build. Set at the collateral
	// amount (5 ADA) rather than the bare ~1 ADA minimum: a topup smaller than
	// that is not a useful top-up for a wallet that needs to pay fees and
	// collateral.
	MIN_TOPUP_LOVELACE: 5_000_000n,
	// Operational floor for a native-token distribution output. The executor
	// also calculates the exact ledger min-UTxO from the serialized output and
	// current coinsPerUtxoSize; the larger value wins. Keeping a 2 ADA floor
	// gives the receiving hot wallet enough ADA to spend a small token UTxO.
	FUND_DISTRIBUTION_TOKEN_OUTPUT_LOVELACE: 2_000_000n,
	MAX_DEFAULT_SMART_CONTRACT_HISTORY_LEVELS: 10,

	FALLBACK_COINS_PER_UTXO_SIZE: 4310,
	// Current Cardano fallback for the maximum serialized Value size. Fund
	// distribution loads the live protocol value and uses this only when the
	// provider is unavailable or returns an invalid parameter.
	FALLBACK_MAX_VALUE_SIZE: 5000,

	RESULT_HASH_SIZE_BYTES: 65,
	TRANSACTION_TIMEOUTS: {
		SERIALIZABLE: 15000,
	},
	TRANSACTION_WAIT: {
		SERIALIZABLE: 15000,
	},
	RETRY_CONFIG: {
		MAX_RETRIES: 5,
		BACKOFF_MULTIPLIER: 2,
		INITIAL_DELAY_MS: 500,
		MAX_DELAY_MS: 15000,
	},
} as const;

export const SERVICE_CONSTANTS = {
	// Unified retry configuration for all services
	RETRY: {
		maxRetries: 5,
		backoffMultiplier: 5,
		initialDelayMs: 500,
		maxDelayMs: 7500,
	},

	// Common transaction settings
	TRANSACTION: {
		timeBufferMs: 300000, // ±5 minutes buffer for all transactions
		blockTimeBufferMs: 60000, // 1 minute block time buffer
		validitySlotBuffer: 30,
		resultTimeSlotBuffer: 18,
	},

	// Smart contract constants
	SMART_CONTRACT: {
		collateralAmount: '5000000', // 5 ADA collateral
		mintQuantity: '1',
		defaultExUnits: { mem: 7000000, steps: 3000000000 },
	},

	// Metadata labels
	METADATA: {
		nftLabel: 721, // Standard NFT metadata
		masumiLabel: 674, // Masumi-specific metadata
	},

	// Cardano native token identifier
	CARDANO: {
		NATIVE_TOKEN: 'lovelace', // ADA's smallest unit identifier
	},
} as const;

export const DEFAULTS = {
	// Public on purpose. Intended: see docs/security.md, Accepted Risks #4.
	DEFAULT_ADMIN_KEY: 'DefaultUnsecureAdminKey',
	// Published in .env.example. Allowed for one-off setups, but warned about.
	EXAMPLE_ADMIN_KEY: 'abcdef_this_should_be_very_secure',
	EXAMPLE_ENCRYPTION_KEY: '12345678901234567890123456789012',
	TX_TIMEOUT_INTERVAL: 1000 * 60 * 7, // 7 minutes in seconds
	DEFAULT_METADATA_VERSION: 1,
	DEFAULT_REGISTRY_METADATA_VERSION: 2,
	DEFAULT_ADMIN_SIGNATURES_V2: 2,
	DEFAULT_IMAGE: 'ipfs://QmXXW7tmBgpQpXoJMAMEXXFe9dyQcrLFKGuzxnHDnbKC7f',

	ADMIN_WALLET1_PREPROD:
		'addr_test1qr7pdg0u7vy6a5p7cx9my9m0t63f4n48pwmez30t4laguawge7xugp6m5qgr6nnp6wazurtagjva8l9fc3a5a4scx0rq2ymhl3',
	ADMIN_WALLET2_PREPROD:
		'addr_test1qplhs9snd92fmr3tzw87uujvn7nqd4ss0fn8yz7mf3y2mf3a3806uqngr7hvksqvtkmetcjcluu6xeguagwyaxevdhmsuycl5a',
	ADMIN_WALLET3_PREPROD:
		'addr_test1qzy7a702snswullyjg06j04jsulldc6yw0m4r4w49jm44f30pgqg0ez34lrdj7dy7ndp2lgv8e35e6jzazun8gekdlsq99mm6w',
	FEE_WALLET_PREPROD:
		'addr_test1qqfuahzn3rpnlah2ctcdjxdfl4230ygdar00qxc32guetexyg7nun6hggw9g2gpnayzf22sksr0aqdgkdcvqpc2stwtqt4u496',
	FEE_PERMILLE_PREPROD: 50, //equals simulated 5% fee for the network

	COOLDOWN_TIME_PREPROD: 1000 * 60 * 7,

	ADMIN_WALLET1_MAINNET:
		'addr1q87pdg0u7vy6a5p7cx9my9m0t63f4n48pwmez30t4laguawge7xugp6m5qgr6nnp6wazurtagjva8l9fc3a5a4scx0rqfjxhnw',
	ADMIN_WALLET2_MAINNET:
		'addr1q9lhs9snd92fmr3tzw87uujvn7nqd4ss0fn8yz7mf3y2mf3a3806uqngr7hvksqvtkmetcjcluu6xeguagwyaxevdhmslj9lcz',
	ADMIN_WALLET3_MAINNET:
		'addr1qxy7a702snswullyjg06j04jsulldc6yw0m4r4w49jm44f30pgqg0ez34lrdj7dy7ndp2lgv8e35e6jzazun8gekdlsqxnxmk3',
	FEE_WALLET_MAINNET:
		'addr1qyfuahzn3rpnlah2ctcdjxdfl4230ygdar00qxc32guetexyg7nun6hggw9g2gpnayzf22sksr0aqdgkdcvqpc2stwtqgrp4f9',
	FEE_PERMILLE_MAINNET: 50, //equals 5% fee for the network

	PAYMENT_SMART_CONTRACT_ADDRESS_PREPROD:
		process.env.PAYMENT_SMART_CONTRACT_ADDRESS_PREPROD ??
		'addr_test1wz7j4kmg2cs7yf92uat3ed4a3u97kr7axxr4avaz0lhwdsqukgwfm',
	REGISTRY_POLICY_ID_PREPROD:
		process.env.REGISTRY_POLICY_ID_PREPROD ?? '7e8bdaf2b2b919a3a4b94002cafb50086c0c845fe535d07a77ab7f77',
	PAYMENT_SMART_CONTRACT_ADDRESS_MAINNET: 'addr1wx7j4kmg2cs7yf92uat3ed4a3u97kr7axxr4avaz0lhwdsq87ujx7',
	REGISTRY_POLICY_ID_MAINNET: 'ad6424e3ce9e47bbd8364984bd731b41de591f1d11f6d7d43d0da9b9',
	// Web3CardanoV2 defaults (Aiken v1.1.23 + CIP-30 admin signatures with
	// raw + CIP-8 hashed payload modes). Derived from ADMIN_WALLET{1,2,3}_*,
	// DEFAULT_ADMIN_SIGNATURES_V2, COOLDOWN_TIME_*.
	// See docs/migrations/v2-contract-cip30-upgrade.md when these change.
	PAYMENT_SMART_CONTRACT_ADDRESS_V2_PREPROD: 'addr_test1wzs4e6wc95hkwezlccjw9mdvq0r0rsgx6zk34avptga3ftgn37w4g',
	REGISTRY_POLICY_ID_V2_PREPROD: '67ab0c92c4ac1610895a1c965ee50aba41a8f1513b15240723b3bd0b',
	PAYMENT_SMART_CONTRACT_ADDRESS_V2_MAINNET: 'addr1wxs4e6wc95hkwezlccjw9mdvq0r0rsgx6zk34avptga3ftgge2j6d',
	REGISTRY_POLICY_ID_V2_MAINNET: '67ab0c92c4ac1610895a1c965ee50aba41a8f1513b15240723b3bd0b',
	COOLDOWN_TIME_MAINNET: 1000 * 60 * 7,
};
