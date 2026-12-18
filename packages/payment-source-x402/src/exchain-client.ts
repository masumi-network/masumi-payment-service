import createHttpError, { type HttpError } from 'http-errors';
import { z } from '@masumi/payment-core/zod';
import type { Hex } from 'viem';
import { getAddress, hashTypedData } from 'viem/utils';
import { privateKeyToAccount } from 'viem/accounts';
import { assertSafeFacilitatorUrlResolved, type HexAddress } from './internal';

export const EXCHAIN_X402_TIMEOUT_MS = 15_000;
const MAX_EXCHAIN_RESPONSE_BYTES = 128 * 1024;

export type ExchainX402Config = {
	baseUrl: string;
	apiKey: string;
	nodeId: string;
	orgId: string;
	/** Optional fetch override for tests; skips live DNS SSRF check only when provided. */
	fetchFn?: typeof fetch;
};

type JsonPrimitive = string | number | boolean | null;
export type ExchainJsonValue = JsonPrimitive | ExchainJsonObject | ExchainJsonValue[];
export type ExchainJsonObject = { [key: string]: ExchainJsonValue };

const evmAddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'EVM address');
const hex32Schema = z.string().regex(/^0x[0-9a-fA-F]{64}$/, '32-byte hex');
const amountSchema = z.string().regex(/^\d+$/, 'minor units decimal string');
const caip19Erc20Schema = z.string().regex(/^eip155:[0-9]+\/erc20:0x[0-9a-f]{40}$/, 'CAIP-19 ERC-20 asset id');
const walletIdSchema = z.string().regex(/^wal_[0-9A-HJKMNP-TV-Z]{26}$/, 'Exchain wallet id');
const decisionIdSchema = z.string().regex(/^dec_[0-9A-HJKMNP-TV-Z]{26}$/, 'Exchain decision id');

export const exchainMandateParamsSchema = z.object({
	perTxCap: amountSchema,
	daily: amountSchema,
	perSeller: amountSchema,
	perAgent: amountSchema,
	envelope: amountSchema,
	burstPerMinute: z.number().int().min(1),
});
export type ExchainMandateParams = z.infer<typeof exchainMandateParamsSchema>;

export const exchainConstitutionChoiceSchema = z.union([
	z.object({
		params: exchainMandateParamsSchema,
	}),
	z.object({
		template: z.enum(['sokosumi-coworker', 'enterprise-pilot', 'x402-micro']),
		params: exchainMandateParamsSchema,
	}),
	z.object({
		source: z.string().min(1),
	}),
]);
export type ExchainConstitutionChoice = z.infer<typeof exchainConstitutionChoiceSchema>;

export const exchainX402AssetSpecSchema = z.object({
	id: caip19Erc20Schema,
	decimals: z.literal(6),
});

export const exchainX402GovernedAssetMandateSchema = z.object({
	id: caip19Erc20Schema,
	decimals: z.literal(6),
	constitution: exchainConstitutionChoiceSchema,
});

export const exchainX402SellerBindingSchema = z.object({
	domain: z.string().regex(/^[a-z0-9.-]{1,253}$/),
	keys: z.array(z.string().min(1)).max(8).optional(),
});

export const exchainX402UnsignedSellersSchema = z.union([z.literal('refuse'), z.object({ allowUnder: amountSchema })]);

export type ExchainX402WalletRegistrationRequest = {
	nodeId: string;
	orgId: string;
	agentAddress: string;
	ownerAddress?: string;
	walletAddress?: string;
	shadow?: boolean;
	permit2Cap?: string;
	treasurySafe?: string;
	sellers?: Array<z.infer<typeof exchainX402SellerBindingSchema>>;
	unsignedSellers?: z.infer<typeof exchainX402UnsignedSellersSchema>;
	ownerSignature?: string;
	saltNonce?: string;
	governedAsset?: z.infer<typeof exchainX402AssetSpecSchema>;
	constitution?: ExchainConstitutionChoice;
	governedAssets?: Array<z.infer<typeof exchainX402GovernedAssetMandateSchema>>;
	sellerAllowList?: string[];
	sellerDenyList?: string[];
};

const ruleSchema = z.object({
	name: z.string(),
	metric: z.string(),
	window: z.number().int(),
	scope: z.string().nullable().optional(),
	bound: amountSchema,
	level: z.string().optional(),
});

const governedAssetViewSchema = z.object({
	id: z.string(),
	decimals: z.number().int(),
	symbol: z.string(),
	constitutionId: z.string(),
	mandateEnglish: z.string(),
	mandateRules: z.array(ruleSchema),
});

export const exchainX402WalletRegisteredSchema = z.object({
	walletId: walletIdSchema,
	walletAddress: evmAddressSchema,
	chainId: z.number().int().positive(),
	owners: z.array(evmAddressSchema).optional(),
	shadow: z.boolean().optional(),
	constitutionId: z.string().min(1),
	mandateEnglish: z.string(),
	mandateRules: z.array(ruleSchema),
	governedAssets: z.array(governedAssetViewSchema).optional(),
});
export type ExchainX402WalletRegistered = z.infer<typeof exchainX402WalletRegisteredSchema>;

export const exchainX402SignersSchema = z.object({
	network: z.enum(['preprod', 'mainnet']),
	chainId: z.number().int().positive(),
	chainIds: z.array(z.number().int().positive()).optional(),
	signers: z
		.array(
			z.object({
				address: evmAddressSchema,
				member: z.string().optional(),
				pcr0: z.string().optional(),
			}),
		)
		.min(1),
	safe: z.object({
		version: z.string(),
		singleton: evmAddressSchema,
		proxyFactory: evmAddressSchema,
		fallbackHandler: evmAddressSchema,
		multiSendCallOnly: evmAddressSchema,
		permit2: evmAddressSchema,
	}),
});
export type ExchainX402Signers = z.infer<typeof exchainX402SignersSchema>;

const typedDataFieldSchema = z.object({
	name: z.string().min(1),
	type: z.string().min(1),
});

const exchainJsonValueSchema: z.ZodType<ExchainJsonValue> = z.lazy(() =>
	z.union([
		z.string(),
		z.number(),
		z.boolean(),
		z.null(),
		z.array(exchainJsonValueSchema),
		z.record(z.string(), exchainJsonValueSchema),
	]),
);

export const exchainX402TypedDataSchema = z.object({
	domain: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
	types: z.record(z.string(), z.array(typedDataFieldSchema)).optional(),
	primaryType: z.enum(['TransferWithAuthorization', 'PermitWitnessTransferFrom', 'SafeTx']),
	message: z.record(z.string(), exchainJsonValueSchema),
});
export type ExchainX402TypedData = z.infer<typeof exchainX402TypedDataSchema>;

const memberVerdictSchema = z.object({
	purchaseId: z.string(),
	outputIndex: z.number().int().optional(),
	verdict: z.string(),
	denied: z.string().optional(),
	reasonEnglish: z.string().optional(),
	bound: z.string().optional(),
	used: z.string().optional(),
	attempted: z.string().optional(),
});

export const exchainX402AllowSchema = z.object({
	decisionId: decisionIdSchema,
	safeMessageHash: hex32Schema,
	walletAddress: evmAddressSchema,
	digest: hex32Schema,
	nonce: hex32Schema,
	quorumMembers: z.array(z.string()).optional(),
	signature: z
		.string()
		.regex(/^0x([0-9a-f]{130})+$/, 'combined Safe owner signatures')
		.optional(),
	receipt: z.string().min(1).optional(),
	shadow: z.boolean().optional(),
	members: z.array(memberVerdictSchema).min(1),
	journalRef: z.string().min(1),
});
export type ExchainX402Allow = z.infer<typeof exchainX402AllowSchema>;

export const exchainX402DenySchema = z.object({
	decisionId: decisionIdSchema,
	safeMessageHash: hex32Schema,
	walletAddress: evmAddressSchema,
	digest: hex32Schema.optional(),
	nonce: hex32Schema.optional(),
	denied: z.string().min(1),
	reasonEnglish: z.string().optional(),
	detail: z.string().optional(),
	shadow: z.boolean().optional(),
	members: z.array(memberVerdictSchema).min(1),
	alarm: z.boolean(),
	journalRef: z.string().min(1),
});
export type ExchainX402Deny = z.infer<typeof exchainX402DenySchema>;

export const exchainX402FeeDueSchema = z.object({
	error: z.literal('fee_due'),
	detail: z.string(),
	fee: z.object({
		amount: amountSchema,
		payTo: evmAddressSchema,
		typedData: exchainX402TypedDataSchema,
	}),
});
export type ExchainX402FeeDue = z.infer<typeof exchainX402FeeDueSchema>;

export const exchainX402FeesSchema = z.object({
	walletId: walletIdSchema,
	charged: z.boolean(),
	bps: z.number().int(),
	settleAt: amountSchema,
	payTo: evmAddressSchema.optional(),
	accrued: amountSchema,
	pending: amountSchema,
	paid: amountSchema,
	due: amountSchema,
	settlements: z.array(
		z.object({
			nonce: hex32Schema,
			amount: amountSchema,
			validBefore: z.number().int().optional(),
			safeTxHash: hex32Schema.optional(),
			status: z.enum(['pending', 'paid', 'void']),
		}),
	),
	assets: z
		.array(
			z.object({
				asset: z.string(),
				symbol: z.string(),
				decimals: z.number().int(),
				accrued: amountSchema,
				pending: amountSchema,
				paid: amountSchema,
				due: amountSchema,
			}),
		)
		.optional(),
});
export type ExchainX402Fees = z.infer<typeof exchainX402FeesSchema>;

const exchainErrorDetailSchema = z.object({
	error: z.string().min(1),
	detail: z.string().optional(),
});

export type ExchainX402Offer = {
	format: 'eip712' | 'jws';
	acceptIndex?: number;
	payload?: ExchainJsonObject;
	signature: string;
};

export type ExchainX402CosignRequest = {
	batchId: string;
	walletId: string;
	typedData: ExchainX402TypedData;
	agentSignature?: string;
	intent: {
		purchaseId: string;
		counterparty: string;
		amount: string;
		asset: string;
		agentIdentifier: string;
		resource?: string;
		paymentIdentifier?: string;
		offer?: ExchainX402Offer;
	};
	context?: ExchainJsonObject;
};

export type ExchainX402RegistrationChallenge = {
	kind: 'owner_signature_required' | 'not_deployed';
	detail: string;
};

export type ExchainX402RegistrationResult =
	| { status: 'registered'; wallet: ExchainX402WalletRegistered }
	| { status: 'owner_signature_required'; detail: string }
	| { status: 'not_deployed'; detail: string };

export type ExchainX402DeniedHttpError = HttpError & {
	exchainCode: string;
	exchainDeny: ExchainX402Deny;
};

export type ExchainX402FeeDueHttpError = HttpError & {
	exchainCode: 'fee_due';
	exchainFeeDue: ExchainX402FeeDue;
};

export type ExchainSignableValue =
	| string
	| number
	| bigint
	| boolean
	| null
	| undefined
	| { [key: string]: ExchainSignableValue }
	| readonly ExchainSignableValue[];

export type ExchainSignableTypedData = {
	domain: Record<string, string | number | bigint | boolean | undefined>;
	types: Record<string, ReadonlyArray<{ readonly name: string; readonly type: string }>>;
	primaryType: 'TransferWithAuthorization' | 'PermitWitnessTransferFrom' | 'SafeTx';
	message: Record<string, ExchainSignableValue>;
};

const SAFE_MESSAGE_TYPES = {
	SafeMessage: [{ name: 'message', type: 'bytes' }],
} as const;

const UINT256_MAX = (1n << 256n) - 1n;

function toExchainJsonValue(value: unknown): ExchainJsonValue {
	if (typeof value === 'bigint') {
		return value.toString(10);
	}
	if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => toExchainJsonValue(item));
	}
	if (typeof value === 'object') {
		const result: ExchainJsonObject = {};
		for (const [key, entry] of Object.entries(value)) {
			if (entry !== undefined) {
				result[key] = toExchainJsonValue(entry);
			}
		}
		return result;
	}
	throw createHttpError(400, 'Unsupported value in EIP-712 typed data');
}

export function serializeTypedDataForExchain(typedData: ExchainSignableTypedData): ExchainX402TypedData {
	const domain: Record<string, string | number | boolean> = {};
	for (const [key, value] of Object.entries(typedData.domain)) {
		if (value === undefined) continue;
		if (typeof value === 'bigint') {
			domain[key] = key === 'chainId' && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString(10);
		} else {
			domain[key] = value;
		}
	}
	const types: Record<string, Array<{ name: string; type: string }>> = {};
	for (const [typeName, fields] of Object.entries(typedData.types)) {
		types[typeName] = fields.map((field) => ({ name: field.name, type: field.type }));
	}
	const message: Record<string, ExchainJsonValue> = {};
	for (const [key, value] of Object.entries(typedData.message)) {
		if (value !== undefined) {
			message[key] = toExchainJsonValue(value);
		}
	}
	return {
		domain,
		types,
		primaryType: typedData.primaryType,
		message,
	};
}

export function deriveBatchIdFromTypedData(typedData: ExchainSignableTypedData): `0x${string}` {
	const rawNonce = typedData.message.nonce;
	if (typedData.primaryType === 'TransferWithAuthorization') {
		if (typeof rawNonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(rawNonce)) {
			throw createHttpError(400, 'EIP-3009 authorization nonce must be a 32-byte hex string');
		}
		return rawNonce.toLowerCase() as `0x${string}`;
	}
	if (typedData.primaryType === 'PermitWitnessTransferFrom') {
		let parsed: bigint;
		try {
			if (typeof rawNonce === 'bigint') {
				parsed = rawNonce;
			} else if (typeof rawNonce === 'string' && rawNonce.trim() !== '') {
				parsed = BigInt(rawNonce);
			} else if (typeof rawNonce === 'number' && Number.isSafeInteger(rawNonce)) {
				parsed = BigInt(rawNonce);
			} else {
				throw new Error('invalid');
			}
		} catch {
			throw createHttpError(400, 'Permit2 authorization nonce must be a uint256');
		}
		if (parsed < 0n || parsed > UINT256_MAX) {
			throw createHttpError(400, 'Permit2 authorization nonce is out of uint256 range');
		}
		return `0x${parsed.toString(16).padStart(64, '0')}`;
	}
	throw createHttpError(400, `Unsupported x402 typed data primaryType: ${typedData.primaryType}`);
}

/**
 * Compute the Safe v1.4.1 `CompatibilityFallbackHandler.getMessageHashForSafe` digest for an
 * EIP-712 authorization (ERC-1271 `isValidSignature(innerDigest, signature)`).
 */
export function computeSafeMessageHash(
	chainId: number,
	safeAddress: HexAddress,
	typedData: ExchainSignableTypedData,
): Hex {
	const innerDigest = hashTypedData({
		domain: typedData.domain,
		types: typedData.types,
		primaryType: typedData.primaryType,
		message: typedData.message,
	});
	return hashTypedData({
		domain: {
			chainId,
			verifyingContract: getAddress(safeAddress),
		},
		types: SAFE_MESSAGE_TYPES,
		primaryType: 'SafeMessage',
		message: {
			message: innerDigest,
		},
	});
}

/**
 * Sign an EIP-712 authorization or SafeTx for Exchain using raw ECDSA (`v = 27/28`), matching
 * Safe v1.4.1 `checkNSignatures` (`ecrecover`) and Exchain OpenAPI `agentSignature`.
 */
export async function signSafeTypedData(
	account: ReturnType<typeof privateKeyToAccount>,
	chainId: number,
	safeAddress: HexAddress,
	typedData: ExchainSignableTypedData,
): Promise<{ hash: Hex; signature: Hex }> {
	const hash =
		typedData.primaryType === 'SafeTx'
			? hashTypedData({
					domain: typedData.domain,
					types: typedData.types,
					primaryType: typedData.primaryType,
					message: typedData.message,
				})
			: computeSafeMessageHash(chainId, safeAddress, typedData);
	const rawSignature = await account.sign({ hash });
	const normalized = rawSignature.toLowerCase();
	if (!/^0x[0-9a-f]{130}$/.test(normalized)) {
		throw createHttpError(500, 'Agent EOA produced an unexpected ECDSA signature format');
	}
	return { hash, signature: normalized as Hex };
}

function buildDeniedError(deny: ExchainX402Deny): ExchainX402DeniedHttpError {
	const firstMember = deny.members[0];
	const code = deny.denied === 'member_denied' && firstMember?.denied ? firstMember.denied : deny.denied;
	const detail = firstMember?.reasonEnglish ?? deny.reasonEnglish ?? deny.detail ?? `Denied by Exchain (${code})`;
	const err = createHttpError(409, `Exchain denied payment (${code}): ${detail}`) as ExchainX402DeniedHttpError;
	err.exchainCode = code;
	err.exchainDeny = deny;
	return err;
}

function buildFeeDueError(feeDue: ExchainX402FeeDue): ExchainX402FeeDueHttpError {
	const err = createHttpError(402, `Exchain fees are due: ${feeDue.detail}`) as ExchainX402FeeDueHttpError;
	err.exchainCode = 'fee_due';
	err.exchainFeeDue = feeDue;
	return err;
}

async function readBoundedText(response: Response): Promise<string> {
	const contentLength = response.headers.get('content-length');
	if (contentLength != null) {
		const parsed = Number(contentLength);
		if (Number.isFinite(parsed) && parsed > MAX_EXCHAIN_RESPONSE_BYTES) {
			throw createHttpError(502, 'Exchain response exceeded maximum size');
		}
	}
	const reader = response.body?.getReader();
	if (!reader) {
		const text = await response.text();
		if (Buffer.byteLength(text, 'utf8') > MAX_EXCHAIN_RESPONSE_BYTES) {
			throw createHttpError(502, 'Exchain response exceeded maximum size');
		}
		return text;
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_EXCHAIN_RESPONSE_BYTES) {
			await reader.cancel();
			throw createHttpError(502, 'Exchain response exceeded maximum size');
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString('utf8');
}

function parseJsonSafe(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

async function exchainRequest(
	config: ExchainX402Config,
	method: 'GET' | 'POST',
	path: string,
	options?: {
		body?: unknown;
		idempotencyKey?: string;
	},
): Promise<{ status: number; json: unknown; text: string }> {
	const base = config.baseUrl.replace(/\/+$/, '');
	const url = `${base}${path}`;
	if (config.fetchFn == null) {
		await assertSafeFacilitatorUrlResolved(url);
	}
	const fetchImpl = config.fetchFn ?? fetch;
	const headers: Record<string, string> = {
		Accept: 'application/json',
		Authorization: `Bearer ${config.apiKey}`,
	};
	if (options?.body !== undefined) {
		headers['Content-Type'] = 'application/json';
	}
	if (options?.idempotencyKey) {
		headers['Idempotency-Key'] = options.idempotencyKey;
	}
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), EXCHAIN_X402_TIMEOUT_MS);
	try {
		const response = await fetchImpl(url, {
			method,
			headers,
			body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
			redirect: 'error',
			signal: controller.signal,
		});
		const text = await readBoundedText(response);
		return {
			status: response.status,
			json: parseJsonSafe(text),
			text,
		};
	} catch (error) {
		if (createHttpError.isHttpError(error)) throw error;
		throw createHttpError(502, 'Exchain co-signer request failed');
	} finally {
		clearTimeout(timeout);
	}
}

export async function getExchainX402Signers(config: ExchainX402Config): Promise<ExchainX402Signers> {
	const { status, json } = await exchainRequest(config, 'GET', '/v1/x402/signers');
	if (status !== 200) {
		const parsedErr = exchainErrorDetailSchema.safeParse(json);
		const reason = parsedErr.success ? (parsedErr.data.detail ?? parsedErr.data.error) : `HTTP ${status}`;
		throw createHttpError(status === 401 ? 502 : 502, `Exchain signers lookup failed: ${reason}`);
	}
	const parsed = exchainX402SignersSchema.safeParse(json);
	if (!parsed.success) {
		throw createHttpError(502, 'Exchain signers response had an invalid shape');
	}
	return parsed.data;
}

export async function registerExchainX402Wallet(
	config: ExchainX402Config,
	request: ExchainX402WalletRegistrationRequest,
): Promise<ExchainX402RegistrationResult> {
	const { status, json } = await exchainRequest(config, 'POST', '/v1/x402/wallets', { body: request });
	if (status === 200 || status === 201) {
		const parsed = exchainX402WalletRegisteredSchema.safeParse(json);
		if (!parsed.success) {
			throw createHttpError(502, 'Exchain wallet registration response had an invalid shape');
		}
		return { status: 'registered', wallet: parsed.data };
	}
	const parsedErr = exchainErrorDetailSchema.safeParse(json);
	if (status === 400 && parsedErr.success) {
		if (parsedErr.data.error === 'owner_signature_required' && parsedErr.data.detail) {
			return { status: 'owner_signature_required', detail: parsedErr.data.detail };
		}
		if (parsedErr.data.error === 'not_deployed' && parsedErr.data.detail) {
			return { status: 'not_deployed', detail: parsedErr.data.detail };
		}
		throw createHttpError(
			400,
			`Exchain rejected wallet registration (${parsedErr.data.error}): ${parsedErr.data.detail ?? parsedErr.data.error}`,
		);
	}
	if (status === 403) {
		const code = parsedErr.success ? parsedErr.data.error : 'forbidden';
		const detail = parsedErr.success ? (parsedErr.data.detail ?? parsedErr.data.error) : 'forbidden';
		throw createHttpError(403, `Exchain rejected wallet registration (${code}): ${detail}`);
	}
	if (status === 409) {
		const detail = parsedErr.success ? (parsedErr.data.detail ?? parsedErr.data.error) : 'conflict';
		throw createHttpError(409, `Exchain wallet registration conflict: ${detail}`);
	}
	const detail = parsedErr.success ? (parsedErr.data.detail ?? parsedErr.data.error) : `HTTP ${status}`;
	throw createHttpError(502, `Exchain wallet registration failed: ${detail}`);
}

export async function cosignExchainX402Payment(
	config: ExchainX402Config,
	request: ExchainX402CosignRequest,
	expected: {
		walletAddress: HexAddress;
		safeMessageHash?: Hex;
		shadow: boolean;
	},
): Promise<ExchainX402Allow> {
	const { status, json } = await exchainRequest(config, 'POST', '/v1/x402/cosign', {
		body: request,
		idempotencyKey: request.batchId,
	});
	if (status === 200) {
		const parsed = exchainX402AllowSchema.safeParse(json);
		if (!parsed.success) {
			throw createHttpError(502, 'Exchain co-sign allow response had an invalid shape');
		}
		const allow = parsed.data;
		if (allow.walletAddress.toLowerCase() !== expected.walletAddress.toLowerCase()) {
			throw createHttpError(502, 'Exchain co-sign response walletAddress did not match the guarded wallet');
		}
		if (!expected.shadow) {
			if (
				expected.safeMessageHash != null &&
				allow.safeMessageHash.toLowerCase() !== expected.safeMessageHash.toLowerCase()
			) {
				throw createHttpError(502, 'Exchain co-sign response safeMessageHash did not match the signed authorization');
			}
			if (allow.signature == null) {
				throw createHttpError(502, 'Exchain co-sign response omitted Safe signature for a non-shadow wallet');
			}
		}
		return allow;
	}
	if (status === 409) {
		const parsedDeny = exchainX402DenySchema.safeParse(json);
		if (parsedDeny.success) {
			throw buildDeniedError(parsedDeny.data);
		}
		const parsedErr = exchainErrorDetailSchema.safeParse(json);
		throw createHttpError(
			409,
			`Exchain denied payment: ${parsedErr.success ? (parsedErr.data.detail ?? parsedErr.data.error) : 'conflict'}`,
		);
	}
	if (status === 402) {
		const parsedFee = exchainX402FeeDueSchema.safeParse(json);
		if (parsedFee.success) {
			throw buildFeeDueError(parsedFee.data);
		}
		throw createHttpError(402, 'Exchain fees are due before another payment can be co-signed');
	}
	const parsedErr = exchainErrorDetailSchema.safeParse(json);
	const detail = parsedErr.success ? (parsedErr.data.detail ?? parsedErr.data.error) : `HTTP ${status}`;
	throw createHttpError(status === 400 || status === 404 ? 502 : 502, `Exchain co-sign failed: ${detail}`);
}

export async function getExchainX402Fees(config: ExchainX402Config, walletId: string): Promise<ExchainX402Fees> {
	const { status, json } = await exchainRequest(config, 'GET', `/v1/x402/wallets/${encodeURIComponent(walletId)}/fees`);
	if (status !== 200) {
		const parsedErr = exchainErrorDetailSchema.safeParse(json);
		const detail = parsedErr.success ? (parsedErr.data.detail ?? parsedErr.data.error) : `HTTP ${status}`;
		throw createHttpError(status === 404 ? 404 : 502, `Exchain fee lookup failed: ${detail}`);
	}
	const parsed = exchainX402FeesSchema.safeParse(json);
	if (!parsed.success) {
		throw createHttpError(502, 'Exchain fees response had an invalid shape');
	}
	return parsed.data;
}

export async function settleExchainX402Fees(
	config: ExchainX402Config,
	request: {
		walletId: string;
		typedData: ExchainX402TypedData;
		agentSignature: Hex;
	},
): Promise<ExchainX402Fees> {
	const { status, json } = await exchainRequest(config, 'POST', '/v1/x402/fees', { body: request });
	if (status !== 200) {
		const parsedErr = exchainErrorDetailSchema.safeParse(json);
		const detail = parsedErr.success ? (parsedErr.data.detail ?? parsedErr.data.error) : `HTTP ${status}`;
		throw createHttpError(
			status === 400 || status === 404 || status === 409 ? status : 502,
			`Exchain fee settlement failed: ${detail}`,
		);
	}
	const parsed = exchainX402FeesSchema.safeParse(json);
	if (!parsed.success) {
		throw createHttpError(502, 'Exchain fee settlement response had an invalid shape');
	}
	return parsed.data;
}
