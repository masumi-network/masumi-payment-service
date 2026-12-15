import canonicalStringify from 'canonical-json';
import createHttpError from 'http-errors';
import type { Network, PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { findDefaultAsset } from '@x402/evm';
import { PricingType, Prisma, X402PaymentScheme, prisma } from '@masumi/payment-core/db';
import { POSTGRES_BIGINT_MAX } from '@masumi/payment-core/payment-source';
import { normalizeAddress } from './internal';
import { AUTHORIZATION_METHOD_EIP3009, AUTHORIZATION_METHOD_PERMIT2 } from './outbound-authorization';

export const EXACT_SCHEME = 'exact';
const DEFAULT_X402_TIMEOUT_SECONDS = 300;
// Policy ceiling for owner-issued Dynamic requirements. Without a cap a seller
// could issue a 402 whose signed authorization stays settleable indefinitely.
export const MAX_X402_TIMEOUT_SECONDS = 86400;

// The two exact/EVM transfer methods a seller accepts. x402 v2 reads an absent
// `extra.assetTransferMethod` as EIP-3009 (USDC transferWithAuthorization), the
// method standard x402 buyers sign. Permit2 covers ERC-20s without EIP-3009.
export type AssetTransferMethod = typeof AUTHORIZATION_METHOD_EIP3009 | typeof AUTHORIZATION_METHOD_PERMIT2;
// Well-known sentinel addresses some ecosystems use for the native asset;
// syntactically valid but never an ERC-20 contract.
const EVM_NATIVE_SENTINEL_ADDRESSES = new Set([
	'0x0000000000000000000000000000000000000000',
	'0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
]);

export type X402SourceRecord = NonNullable<Awaited<ReturnType<typeof getX402SupportedPaymentSourceOrThrow>>>;

type X402RequirementExtra = {
	assetTransferMethod?: unknown;
	decimals?: unknown;
	name?: unknown;
	version?: unknown;
};

function toJsonObject(value: unknown): Prisma.JsonObject {
	if (value != null && typeof value === 'object' && !Array.isArray(value)) {
		return value;
	}
	return {};
}

function toRequirementExtra(value: unknown): X402RequirementExtra {
	if (value != null && typeof value === 'object' && !Array.isArray(value)) {
		return value;
	}
	return {};
}

export function assetTransferMethodOf(requirements: Pick<PaymentRequirements, 'extra'>): AssetTransferMethod {
	const method = toRequirementExtra(requirements.extra).assetTransferMethod;
	// Absent (or null, as @x402/evm reads it) means the x402 default, EIP-3009.
	if (method == null || method === AUTHORIZATION_METHOD_EIP3009) return AUTHORIZATION_METHOD_EIP3009;
	if (method === AUTHORIZATION_METHOD_PERMIT2) return AUTHORIZATION_METHOD_PERMIT2;
	throw createHttpError(400, 'Unsupported x402 asset transfer method');
}

// The local facilitator runs the method the payload's shape names, not the declared one, and the
// x402 spec makes a Permit2 payment declare itself. So the two must agree.
export function signedAssetTransferMethodOf(paymentPayload: Pick<PaymentPayload, 'accepted' | 'payload'>) {
	const declared = assetTransferMethodOf(paymentPayload.accepted);
	const signed =
		'permit2Authorization' in paymentPayload.payload ? AUTHORIZATION_METHOD_PERMIT2 : AUTHORIZATION_METHOD_EIP3009;
	if (declared !== signed) {
		throw createHttpError(400, 'x402 payment payload does not match its declared asset transfer method');
	}
	return declared;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0;
}

// EIP-3009 signs under the token's own EIP-712 domain. Take it from the @x402/evm
// default asset table when it knows the token, else from the seller's trusted extra
// (registry or owner-issued runtime requirements). A token that table marks
// Permit2-only has no transferWithAuthorization, so EIP-3009 is refused for it.
function eip3009Domain(sellerExtra: X402RequirementExtra, asset: string, network: Network) {
	const knownAsset = findDefaultAsset(asset, network);
	if (knownAsset?.assetTransferMethod === AUTHORIZATION_METHOD_PERMIT2) {
		throw createHttpError(400, 'x402 asset does not support EIP-3009; pay with Permit2');
	}
	if (knownAsset != null) {
		return { name: knownAsset.name, version: knownAsset.version };
	}
	if (isNonEmptyString(sellerExtra.name) && isNonEmptyString(sellerExtra.version)) {
		return { name: sellerExtra.name, version: sellerExtra.version };
	}
	throw createHttpError(400, 'x402 asset has no known EIP-712 domain for EIP-3009; pay with Permit2');
}

function assertValidAsset(asset: string): void {
	if (!/^0x[a-fA-F0-9]{40}$/.test(asset) || EVM_NATIVE_SENTINEL_ADDRESSES.has(asset.toLowerCase())) {
		throw createHttpError(400, 'x402 asset must be an EVM token contract');
	}
}

function parseDecimals(value: unknown): number {
	// Strings must be plain digits: `Number('')` is 0 and `Number('0x10')` is
	// 16, both of which would silently misparse owner-supplied decimals.
	const decimals =
		typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN;
	if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
		throw createHttpError(400, 'x402 payment requirements must include valid asset decimals');
	}
	return decimals;
}

function assertPositiveAmount(amount: string): void {
	if (!/^\d+$/.test(amount)) {
		throw createHttpError(400, 'x402 payment amount must be a positive unsigned integer');
	}
	const parsedAmount = BigInt(amount);
	if (parsedAmount <= 0n || parsedAmount > POSTGRES_BIGINT_MAX) {
		throw createHttpError(
			400,
			`x402 payment amount must be between 1 and ${POSTGRES_BIGINT_MAX.toString()} atomic units`,
		);
	}
}

export function sourceToRequirements(
	source: X402SourceRecord,
	trustedRuntimeRequirements?: PaymentRequirements,
	transferMethod: AssetTransferMethod = AUTHORIZATION_METHOD_PERMIT2,
): PaymentRequirements {
	if (source.scheme !== X402PaymentScheme.Exact) {
		throw createHttpError(400, 'Only x402 exact payment sources are supported');
	}
	if (source.payTo == null || source.Pricing == null) {
		throw createHttpError(400, 'x402 supported payment source is incomplete');
	}
	const pricingType = source.Pricing.pricingType;

	if (pricingType === PricingType.Free) {
		throw createHttpError(400, 'Free x402 sources do not require payment verification or settlement');
	}

	let asset: string;
	let amount: string;
	let decimals: number;
	let maxTimeoutSeconds = DEFAULT_X402_TIMEOUT_SECONDS;
	let runtimeExtra: Prisma.JsonObject = {};

	if (pricingType === PricingType.Fixed) {
		const [fixedPrice] = source.Pricing.FixedPricing?.Amounts ?? [];
		if (source.Pricing.FixedPricing?.Amounts.length !== 1 || fixedPrice == null || source.fixedDecimals == null) {
			throw createHttpError(400, 'Fixed x402 supported payment source is incomplete');
		}
		asset = fixedPrice.unit;
		amount = fixedPrice.amount.toString();
		decimals = source.fixedDecimals;
	} else if (pricingType === PricingType.Dynamic) {
		if (trustedRuntimeRequirements == null) {
			throw createHttpError(400, 'Dynamic x402 sources require trusted runtime payment requirements');
		}
		if (
			trustedRuntimeRequirements.scheme !== EXACT_SCHEME ||
			trustedRuntimeRequirements.network !== source.network ||
			normalizeAddress(trustedRuntimeRequirements.payTo) !== normalizeAddress(source.payTo)
		) {
			throw createHttpError(400, 'Runtime x402 payment requirements do not match the registered source');
		}
		asset = trustedRuntimeRequirements.asset;
		amount = trustedRuntimeRequirements.amount;
		decimals = source.dynamicDecimals ?? parseDecimals(toRequirementExtra(trustedRuntimeRequirements.extra).decimals);
		maxTimeoutSeconds = trustedRuntimeRequirements.maxTimeoutSeconds;
		if (
			!Number.isInteger(maxTimeoutSeconds) ||
			maxTimeoutSeconds <= 0 ||
			maxTimeoutSeconds > MAX_X402_TIMEOUT_SECONDS
		) {
			throw createHttpError(
				400,
				`x402 payment requirements must include a positive timeout of at most ${MAX_X402_TIMEOUT_SECONDS} seconds`,
			);
		}
		runtimeExtra = toJsonObject(trustedRuntimeRequirements.extra);
		if (source.dynamicAsset != null && normalizeAddress(source.dynamicAsset) !== normalizeAddress(asset)) {
			throw createHttpError(400, 'x402 payment asset is not accepted by this registered resource');
		}
	} else {
		throw createHttpError(400, 'Unsupported x402 pricing type');
	}

	assertValidAsset(asset);
	assertPositiveAmount(amount);

	// Runtime extra (owner-issued, only present for Dynamic) wins over the
	// persisted registry extra: dynamic sellers may vary EIP-712 domain
	// details per 402 and the buyer signed the runtime values. For EIP-3009 the
	// default asset table still wins for tokens it knows (see eip3009Domain).
	// The transfer method comes from the buyer's signed payload, never from the
	// extra; decimals stay pinned by this service regardless of input.
	const { assetTransferMethod: _sellerTransferMethod, ...sellerExtra } = {
		...toJsonObject(source.extra),
		...runtimeExtra,
	};

	return {
		scheme: EXACT_SCHEME,
		network: source.network as Network,
		asset,
		amount,
		payTo: source.payTo,
		maxTimeoutSeconds,
		extra:
			transferMethod === AUTHORIZATION_METHOD_PERMIT2
				? { ...sellerExtra, assetTransferMethod: AUTHORIZATION_METHOD_PERMIT2, decimals }
				: { ...sellerExtra, ...eip3009Domain(sellerExtra, asset, source.network as Network), decimals },
	};
}

function resourceMatchesRegisteredResource(registeredResource: string, candidate: string): boolean {
	return candidate === registeredResource;
}

export function assertPaymentPayloadMatchesRegisteredResource(
	source: X402SourceRecord,
	paymentPayload: PaymentPayload,
) {
	if (source.resource == null) return;
	const payloadResourceUrl = paymentPayload.resource?.url;
	if (payloadResourceUrl == null) {
		throw createHttpError(400, 'x402 payment payload resource is required for this registered resource');
	}
	if (!resourceMatchesRegisteredResource(source.resource, payloadResourceUrl)) {
		throw createHttpError(400, 'x402 payment payload resource does not match the registered resource');
	}
}

export async function getX402SupportedPaymentSourceOrThrow(supportedPaymentSourceId: string) {
	const source = await prisma.supportedPaymentSource.findUnique({
		where: { id: supportedPaymentSourceId },
		include: {
			Pricing: {
				include: {
					FixedPricing: {
						include: { Amounts: true },
					},
				},
			},
			RegistryRequest: {
				select: {
					id: true,
					apiBaseUrl: true,
					agentIdentifier: true,
					requestedById: true,
				},
			},
		},
	});
	if (source == null || source.chain !== 'EVM') {
		throw createHttpError(404, 'x402 supported payment source not found');
	}
	return source;
}

export function requirementsMatch(a: PaymentRequirements, b: PaymentRequirements): boolean {
	// Match on every economically- and authorization-relevant field, including
	// maxTimeoutSeconds and the full `extra` (transfer method / EIP-712 domain), so
	// the signing policy pins to the exact selected variant and the SDK cannot sign a
	// different accepts[] entry that happens to share the core economics.
	return (
		a.scheme === b.scheme &&
		a.network === b.network &&
		normalizeAddress(a.asset) === normalizeAddress(b.asset) &&
		a.amount === b.amount &&
		normalizeAddress(a.payTo) === normalizeAddress(b.payTo) &&
		a.maxTimeoutSeconds === b.maxTimeoutSeconds &&
		canonicalStringify(a.extra ?? {}) === canonicalStringify(b.extra ?? {})
	);
}

function assertRequirementsMatchRegisteredSource(requirements: PaymentRequirements, expected: PaymentRequirements) {
	const requirementsExtra = toRequirementExtra(requirements.extra);
	const expectedExtra = toRequirementExtra(expected.extra);
	// Deliberately NOT requirementsMatch(): that canonical-stringify-compares the
	// full `extra`, which hard-fails sellers whose 402 carries extra keys this
	// service does not persist (EIP-712 domain fields) or serializes decimals as
	// a string. Compare only the economically- and authorization-relevant fields.
	if (
		requirements.scheme !== EXACT_SCHEME ||
		requirements.network !== expected.network ||
		normalizeAddress(requirements.asset) !== normalizeAddress(expected.asset) ||
		requirements.amount !== expected.amount ||
		normalizeAddress(requirements.payTo) !== normalizeAddress(expected.payTo) ||
		// Pin maxTimeoutSeconds too, mirroring requirementsMatch, so the signing window
		// cannot drift from the registered policy.
		requirements.maxTimeoutSeconds !== expected.maxTimeoutSeconds ||
		// decimals arrives untyped from the wire (may be number or string); compare
		// by canonical string form so 6 and "6" are treated as equal. Standard x402
		// sellers send no decimals (amount is already atomic), so absent is accepted.
		String(requirementsExtra.decimals ?? expectedExtra.decimals) !== String(expectedExtra.decimals)
	) {
		throw createHttpError(400, 'Remote x402 payment requirements do not match the registered resource');
	}
}

export function assertPayloadRequirementsMatchRegisteredSource(
	requirements: PaymentRequirements,
	expected: PaymentRequirements,
) {
	try {
		assertRequirementsMatchRegisteredSource(requirements, expected);
	} catch {
		throw createHttpError(400, 'x402 payment requirements do not match the registered resource');
	}
}
