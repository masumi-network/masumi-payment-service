import { z } from '@masumi/payment-core/zod';

const evmAddressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/, 'Expected an EVM address');
const hex32Schema = z.string().regex(/^0x[a-fA-F0-9]{64}$/, 'Expected a 0x-prefixed 32-byte hex string');
const uintStringSchema = z.string().regex(/^\d+$/, 'Expected an unsigned integer string');
const caip19Erc20Schema = z
	.string()
	.regex(/^eip155:[0-9]+\/erc20:0x[0-9a-f]{40}$/, 'Expected CAIP-19 ERC-20 asset id (eip155:<chainId>/erc20:0x...)');
const exchainWalletIdSchema = z
	.string()
	.regex(/^wal_[0-9A-HJKMNP-TV-Z]{26}$/, 'Expected an Exchain wallet id (wal_...)');
const ownerSignatureSchema = z.string().regex(/^0x[0-9a-fA-F]{130}$/, 'Expected a 65-byte hex EIP-191 signature');

export const x402GuardedWalletSchema = z
	.object({
		id: z.string(),
		createdAt: z.date(),
		updatedAt: z.date(),
		evmWalletId: z.string(),
		exchainWalletId: exchainWalletIdSchema,
		safeAddress: evmAddressSchema,
		ownerAddress: evmAddressSchema.nullable(),
		owners: z.array(evmAddressSchema),
		shadow: z.boolean(),
		governedAssets: z.array(caip19Erc20Schema),
		constitutionId: z.string(),
		mandateEnglish: z.string(),
		saltNonce: hex32Schema.nullable(),
	})
	.openapi('X402GuardedWallet');

export const x402ExchainMandateParamsSchema = z.object({
	perTxCap: uintStringSchema.describe('Maximum single payment amount in minor units'),
	daily: uintStringSchema.describe('Rolling 24h outflow limit in minor units'),
	perSeller: uintStringSchema.describe('Rolling 24h per-counterparty limit in minor units'),
	perAgent: uintStringSchema.describe('Rolling 24h per-agent limit in minor units'),
	envelope: uintStringSchema.describe('Lifetime outflow limit in minor units'),
	burstPerMinute: z.number().int().min(1).describe('Maximum payments per 60 seconds'),
});

export const x402ExchainConstitutionChoiceSchema = z.union([
	z.object({
		params: x402ExchainMandateParamsSchema,
	}),
	z.object({
		template: z.enum(['sokosumi-coworker', 'enterprise-pilot', 'x402-micro']),
		params: x402ExchainMandateParamsSchema,
	}),
	z.object({
		source: z.string().min(1),
	}),
]);

export const x402ExchainAssetSpecSchema = z.object({
	id: caip19Erc20Schema,
	decimals: z.literal(6),
});

export const x402ExchainGovernedAssetMandateSchema = z.object({
	id: caip19Erc20Schema,
	decimals: z.literal(6),
	constitution: x402ExchainConstitutionChoiceSchema,
});

export const x402ExchainSignersOutputSchema = z
	.object({
		network: z.enum(['preprod', 'mainnet']),
		chainId: z.number().int().positive(),
		chainIds: z.array(z.number().int().positive()).optional(),
		signers: z.array(
			z.object({
				address: evmAddressSchema,
				member: z.string().optional(),
				pcr0: z.string().optional(),
			}),
		),
		safe: z.object({
			version: z.string(),
			singleton: evmAddressSchema,
			proxyFactory: evmAddressSchema,
			fallbackHandler: evmAddressSchema,
			multiSendCallOnly: evmAddressSchema,
			permit2: evmAddressSchema,
		}),
	})
	.openapi('X402ExchainSigners');

export const getX402GuardedWalletInputSchema = z.object({
	evmWalletId: z.string().min(1).describe('Managed EVM Purchasing wallet id'),
});

export const getX402GuardedWalletOutputSchema = z.object({
	guardedWallet: x402GuardedWalletSchema.nullable(),
});

export const registerX402GuardedWalletInputSchema = z
	.object({
		evmWalletId: z.string().min(1).describe('Managed EVM Purchasing wallet id to guard'),
		ownerAddress: evmAddressSchema
			.optional()
			.describe('Owner module address (required unless shadow is true; never a Safe owner; can exit without Exchain)'),
		walletAddress: evmAddressSchema.optional().describe('Expected Safe v1.4.1 CREATE2 address'),
		shadow: z.boolean().optional().describe('Journal decisions on the agent EOA without Safe co-signing'),
		permit2Cap: uintStringSchema.optional().describe('Permit2 approval cap for each governed asset'),
		treasurySafe: evmAddressSchema.optional(),
		sellers: z
			.array(
				z.object({
					domain: z.string().regex(/^[a-z0-9.-]{1,253}$/),
					keys: z.array(z.string().min(1)).max(8).optional(),
				}),
			)
			.max(64)
			.optional(),
		unsignedSellers: z.union([z.literal('refuse'), z.object({ allowUnder: uintStringSchema })]).optional(),
		ownerSignature: ownerSignatureSchema
			.optional()
			.describe('EIP-191 signature by ownerAddress over the consent message returned by owner_signature_required'),
		saltNonce: hex32Schema.optional().describe('Optional 32-byte CREATE2 salt nonce'),
		governedAsset: x402ExchainAssetSpecSchema.optional(),
		constitution: x402ExchainConstitutionChoiceSchema.optional(),
		governedAssets: z.array(x402ExchainGovernedAssetMandateSchema).min(1).max(16).optional(),
		sellerAllowList: z.array(z.string().min(1)).optional(),
		sellerDenyList: z.array(z.string().min(1)).optional(),
	})
	.refine((input) => input.shadow === true || input.ownerAddress != null, {
		message: 'ownerAddress is required unless shadow is true',
		path: ['ownerAddress'],
	})
	.refine(
		(input) =>
			(input.governedAssets != null && input.governedAsset == null && input.constitution == null) ||
			(input.governedAssets == null && input.governedAsset != null && input.constitution != null),
		{
			message: 'Provide either governedAsset with constitution, or governedAssets, not both',
			path: ['governedAsset'],
		},
	);

export const registerX402GuardedWalletOutputSchema = z.union([
	z.object({
		status: z.literal('registered'),
		guardedWallet: x402GuardedWalletSchema,
	}),
	z.object({
		status: z.literal('owner_signature_required'),
		detail: z.string().describe('Consent message for ownerAddress to sign with EIP-191'),
	}),
	z.object({
		status: z.literal('not_deployed'),
		detail: z.string().describe('Safe address and deployment calldata to broadcast on-chain'),
	}),
]);

export const detachX402GuardedWalletInputSchema = z.object({
	evmWalletId: z.string().min(1).describe('Managed EVM Purchasing wallet id'),
});

export const detachX402GuardedWalletOutputSchema = z.object({
	evmWalletId: z.string(),
});

export const x402GuardedFeesOutputSchema = z
	.object({
		walletId: exchainWalletIdSchema,
		charged: z.boolean(),
		bps: z.number().int(),
		settleAt: uintStringSchema,
		payTo: evmAddressSchema.optional(),
		accrued: uintStringSchema,
		pending: uintStringSchema,
		paid: uintStringSchema,
		due: uintStringSchema,
		settlements: z.array(
			z.object({
				nonce: hex32Schema,
				amount: uintStringSchema,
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
					accrued: uintStringSchema,
					pending: uintStringSchema,
					paid: uintStringSchema,
					due: uintStringSchema,
				}),
			)
			.optional(),
	})
	.openapi('X402GuardedFees');

export const settleX402GuardedFeesInputSchema = z.object({
	evmWalletId: z.string().min(1).describe('Managed EVM Purchasing wallet id'),
	typedData: z
		.object({
			domain: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
			types: z.record(z.string(), z.array(z.object({ name: z.string().min(1), type: z.string().min(1) }))),
			primaryType: z.enum(['TransferWithAuthorization', 'SafeTx']),
			message: z.record(z.string(), z.unknown()),
		})
		.describe('The fee.typedData object returned by Exchain on a 402 fee_due response'),
});
