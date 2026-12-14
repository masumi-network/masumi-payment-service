import { describe, expect, it } from '@jest/globals';

const { assertPayloadRequirementsMatchRegisteredSource, signedAssetTransferMethodOf, sourceToRequirements } =
	await import('./requirements');

const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
// Hemi USDC.e (eip155:743111): the @x402/evm default asset table marks it Permit2-only (no EIP-3009).
const HEMI_USDC_E = '0xD47971C7F5B1067d25cd45d30b2c9eb60de96443';
const UNKNOWN_TOKEN = '0x2222222222222222222222222222222222222222';

function fixedSource(network: string, asset: string, extra: Record<string, string> | null = null) {
	return {
		network,
		scheme: 'Exact',
		payTo: '0x1111111111111111111111111111111111111111',
		fixedDecimals: 6,
		dynamicAsset: null,
		dynamicDecimals: null,
		extra,
		Pricing: { pricingType: 'Fixed', FixedPricing: { Amounts: [{ unit: asset, amount: 10_000n }] } },
	} as never;
}

describe('sourceToRequirements transfer methods', () => {
	it('takes the EIP-3009 domain of a known USDC from the default asset table', () => {
		const requirements = sourceToRequirements(fixedSource('eip155:84532', BASE_SEPOLIA_USDC), undefined, 'eip3009');

		expect(requirements.extra).toEqual({ name: 'USDC', version: '2', decimals: 6 });
	});

	it('prefers the table domain over a wrong seller domain for a known asset', () => {
		const requirements = sourceToRequirements(
			fixedSource('eip155:84532', BASE_SEPOLIA_USDC, { name: 'USD Coin', version: '2' }),
			undefined,
			'eip3009',
		);

		expect(requirements.extra).toEqual({ name: 'USDC', version: '2', decimals: 6 });
	});

	it('takes the seller domain for an asset the table does not know', () => {
		const requirements = sourceToRequirements(
			fixedSource('eip155:84532', UNKNOWN_TOKEN, { name: 'Token', version: '1' }),
			undefined,
			'eip3009',
		);

		expect(requirements.extra).toEqual({ name: 'Token', version: '1', decimals: 6 });
	});

	it('keeps Permit2 pinned when the buyer signed Permit2', () => {
		const requirements = sourceToRequirements(
			fixedSource('eip155:84532', BASE_SEPOLIA_USDC, { name: 'USDC', version: '2' }),
			undefined,
			'permit2',
		);

		expect(requirements.extra).toEqual({ name: 'USDC', version: '2', assetTransferMethod: 'permit2', decimals: 6 });
	});

	it('refuses EIP-3009 for an asset without transferWithAuthorization, even with a seller domain', () => {
		expect(() =>
			sourceToRequirements(
				fixedSource('eip155:743111', HEMI_USDC_E, { name: 'USDC.e', version: '1' }),
				undefined,
				'eip3009',
			),
		).toThrow('x402 asset does not support EIP-3009; pay with Permit2');
	});

	it('refuses EIP-3009 for an unknown asset without a seller domain', () => {
		expect(() => sourceToRequirements(fixedSource('eip155:84532', UNKNOWN_TOKEN), undefined, 'eip3009')).toThrow(
			'x402 asset has no known EIP-712 domain for EIP-3009; pay with Permit2',
		);
	});
});

describe('assertPayloadRequirementsMatchRegisteredSource transfer methods', () => {
	const expected = sourceToRequirements(fixedSource('eip155:84532', BASE_SEPOLIA_USDC), undefined, 'eip3009');

	it('accepts an EIP-3009 payload that omits the transfer method', () => {
		expect(() =>
			assertPayloadRequirementsMatchRegisteredSource({ ...expected, extra: { decimals: 6 } }, expected),
		).not.toThrow();
	});

	it('accepts requirements without decimals, as the @x402/evm server issues them', () => {
		expect(() =>
			assertPayloadRequirementsMatchRegisteredSource({ ...expected, extra: { name: 'USDC', version: '2' } }, expected),
		).not.toThrow();
	});

	it('rejects requirements whose decimals conflict with the registered ones', () => {
		expect(() =>
			assertPayloadRequirementsMatchRegisteredSource({ ...expected, extra: { decimals: 18 } }, expected),
		).toThrow('x402 payment requirements do not match the registered resource');
	});
});

describe('signedAssetTransferMethodOf', () => {
	const eip3009Signed = { signature: '0xabc', authorization: { nonce: '0x01' } };
	const permit2Signed = { signature: '0xabc', permit2Authorization: { nonce: '1' } };
	const accepted = (extra: Record<string, unknown>) => ({ extra }) as never;

	it('takes EIP-3009 when the method is omitted and the payload is an EIP-3009 authorization', () => {
		expect(signedAssetTransferMethodOf({ accepted: accepted({}), payload: eip3009Signed })).toBe('eip3009');
	});

	it('takes Permit2 when declared and signed as Permit2', () => {
		expect(
			signedAssetTransferMethodOf({ accepted: accepted({ assetTransferMethod: 'permit2' }), payload: permit2Signed }),
		).toBe('permit2');
	});

	it('refuses a Permit2 authorization that does not declare Permit2', () => {
		expect(() => signedAssetTransferMethodOf({ accepted: accepted({}), payload: permit2Signed })).toThrow(
			'x402 payment payload does not match its declared asset transfer method',
		);
	});

	it('refuses an EIP-3009 authorization declared as Permit2', () => {
		expect(() =>
			signedAssetTransferMethodOf({ accepted: accepted({ assetTransferMethod: 'permit2' }), payload: eip3009Signed }),
		).toThrow('x402 payment payload does not match its declared asset transfer method');
	});
});
