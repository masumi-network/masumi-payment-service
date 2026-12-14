import { describe, expect, it } from '@jest/globals';

const { assertPayloadRequirementsMatchRegisteredSource, sourceToRequirements } = await import('./requirements');

const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
// Hemi testnet USDC.e: the @x402/evm default asset table marks it Permit2-only (no EIP-3009).
const HEMI_TESTNET_USDC_E = '0xD47971C7F5B1067d25cd45d30b2c9eb60de96443';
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
				fixedSource('eip155:743111', HEMI_TESTNET_USDC_E, { name: 'USDC.e', version: '1' }),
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

	it('rejects a Permit2 payload checked against EIP-3009 requirements', () => {
		expect(() =>
			assertPayloadRequirementsMatchRegisteredSource(
				{ ...expected, extra: { assetTransferMethod: 'permit2', decimals: 6 } },
				expected,
			),
		).toThrow('x402 payment requirements do not match the registered resource');
	});
});
