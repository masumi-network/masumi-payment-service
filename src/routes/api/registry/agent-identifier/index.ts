import { readAuthenticatedEndpointFactory } from '@masumi/payment-core/auth';
import { z } from '@masumi/payment-core/zod';
import { Network, PricingType } from '@/generated/prisma/client';
import { prisma } from '@masumi/payment-core/db';
import createHttpError from 'http-errors';
import { AuthContext, checkIsAllowedNetworkOrThrowUnauthorized } from '@masumi/payment-core/auth';
import { logger } from '@masumi/payment-core/logger';
import { extractPolicyId, extractAssetName } from '@/utils/converter/agent-identifier';
import { validateHexString } from '@/utils/validator/hex';
import { getBlockfrostInstance } from '@/utils/blockfrost';
import {
	isRegistryMetadataAllowedForPaymentSource,
	mapParsedRegistryMetadataToApi,
	metadataSchema,
	resolveAgentPricingFromMetadata,
} from '@/routes/api/registry/metadata-schema';
import { describeMetadataIssues } from '@/routes/api/registry/metadata-issues';
import { buildManagedHolderWalletScopeFilter } from '@/utils/shared/wallet-scope';
import { supportedPaymentSourcesSchema } from '@/types/payment-source';
import { verificationsSchema } from '@/types/verification';
import { createAuthenticatedRateLimitMiddleware } from '@/utils/middleware/rate-limit';

export const queryAgentByIdentifierSchemaInput = z.object({
	agentIdentifier: z.string().min(57).max(250).describe('Full agent identifier (policy ID + asset name in hex)'),
	network: z.nativeEnum(Network).describe('The Cardano network (Preprod or Mainnet)'),
});

const agentMetadataObjectSchema = z.object({
	name: z.string().max(250).describe('Name of the agent'),
	description: z.string().max(250).nullable().optional().describe('Description of the agent. Null if not provided'),
	apiBaseUrl: z
		.string()
		.max(250)
		.describe('Primary interaction URL: MIP api base, x402 manifest URL, or OpenAPI spec URL'),
	type: z.enum(['Standard', 'OpenApi', 'X402', 'A2A']).optional().describe('Registry entry type when encoded on-chain'),
	openApiSpecUrl: z.string().max(250).optional().describe('OpenAPI spec URL for OpenApi registry entries'),
	x402ResourcesUrl: z.string().max(250).optional().describe('x402 manifest URL for X402 registry entries'),
	a2aAgentCardUrl: z.string().max(250).optional().describe('Agent Card URL for A2A registry entries'),
	a2aProtocolVersions: z.array(z.string()).optional().describe('Declared A2A protocol versions'),
	ExampleOutputs: z
		.array(
			z.object({
				name: z.string().max(60).describe('Name of the example output'),
				mimeType: z.string().max(60).describe('MIME type of the example output (e.g., image/png, text/plain)'),
				url: z.string().max(250).describe('URL to the example output'),
			}),
		)
		.max(25)
		.describe('List of example outputs from the agent'),
	Tags: z.array(z.string().max(250)).describe('List of tags categorizing the agent'),
	Capability: z
		.object({
			name: z.string().max(250).nullable().optional().describe('Name of the AI model/capability. Null if not provided'),
			version: z
				.string()
				.max(250)
				.nullable()
				.optional()
				.describe('Version of the AI model/capability. Null if not provided'),
		})
		.nullable()
		.optional()
		.describe('Information about the AI model and version used by the agent. Null if not provided'),
	Author: z
		.object({
			name: z.string().max(250).describe('Name of the agent author'),
			contactEmail: z
				.string()
				.max(250)
				.nullable()
				.optional()
				.describe('Contact email of the author. Null if not provided'),
			contactOther: z
				.string()
				.max(250)
				.nullable()
				.optional()
				.describe('Other contact information for the author. Null if not provided'),
			organization: z
				.string()
				.max(250)
				.nullable()
				.optional()
				.describe('Organization of the author. Null if not provided'),
		})
		.describe('Author information for the agent'),
	Legal: z
		.object({
			privacyPolicy: z
				.string()
				.max(250)
				.nullable()
				.optional()
				.describe('URL to the privacy policy. Null if not provided'),
			terms: z.string().max(250).nullable().optional().describe('URL to the terms of service. Null if not provided'),
			other: z.string().max(250).nullable().optional().describe('Other legal information. Null if not provided'),
		})
		.nullable()
		.optional()
		.describe('Legal information about the agent. Null if not provided'),
	AgentPricing: z
		.object({
			pricingType: z.enum([PricingType.Fixed]).describe('Pricing type for the agent (Fixed)'),
			Pricing: z
				.array(
					z.object({
						amount: z
							.string()
							.describe(
								'The quantity of the asset. Make sure to convert it from the underlying smallest unit (in case of decimals, multiply it by the decimal factor e.g. for 1 ADA = 1000000 lovelace)',
							),
						unit: z
							.string()
							.max(250)
							.describe(
								'Asset policy id + asset name concatenated. Uses an empty string for ADA/lovelace e.g (1000000 lovelace = 1 ADA)',
							),
					}),
				)
				.min(1)
				.describe('List of assets and amounts for fixed pricing'),
		})
		.or(
			z.object({
				pricingType: z.enum([PricingType.Free]).describe('Pricing type for the agent (Free)'),
			}),
		)
		.or(
			z.object({
				pricingType: z
					.enum([PricingType.Dynamic])
					.describe('Pricing type for the agent (Dynamic). Amounts are provided per payment/purchase request'),
			}),
		)
		.nullable()
		.describe('V1 legacy pricing. Null for V2 metadata, which prices each source independently.'),
	image: z.string().max(250).describe('URL to the agent image/logo'),
	metadataVersion: z.coerce.number().int().min(1).max(2).describe('Version of the metadata schema'),
	supportedPaymentSources: supportedPaymentSourcesSchema
		.nullable()
		.describe('Payment sources advertised by this registry entry. Null for legacy metadata.'),
	verifications: verificationsSchema
		.nullable()
		.describe('KERI/Veridian verification claims advertised by this registry entry. Null when none.'),
});

export const queryAgentByIdentifierSchemaOutput = z
	.object({
		policyId: z.string().describe('Policy ID of the agent registry NFT'),
		assetName: z.string().describe('Asset name of the agent registry NFT'),
		agentIdentifier: z.string().describe('Full agent identifier (policy ID + asset name)'),
		Metadata: agentMetadataObjectSchema.describe('On-chain metadata for the agent'),
	})
	.openapi('AgentIdentifierMetadata');

const agentIdentifierEndpointFactory = readAuthenticatedEndpointFactory.addMiddleware(
	createAuthenticatedRateLimitMiddleware({
		maxRequests: 60,
		windowMs: 60_000,
	}),
);

export const queryAgentByIdentifierGet = agentIdentifierEndpointFactory.build({
	method: 'get',
	input: queryAgentByIdentifierSchemaInput,
	output: queryAgentByIdentifierSchemaOutput,
	handler: async ({ input, ctx }: { input: z.infer<typeof queryAgentByIdentifierSchemaInput>; ctx: AuthContext }) => {
		// Step 1: Network authorization check
		await checkIsAllowedNetworkOrThrowUnauthorized(ctx.networkLimit, input.network);

		// Step 2: Validate hex format BEFORE extracting policyId
		if (validateHexString(input.agentIdentifier) == false) {
			throw createHttpError(400, 'Agent identifier is not a valid hex string');
		}

		// Step 3: Extract policyId (min length already validated by Zod schema)
		const policyId = extractPolicyId(input.agentIdentifier);

		// Step 4: Find PaymentSource by policyId + network
		const paymentSource = await prisma.paymentSource.findFirst({
			where: {
				network: input.network,
				policyId: policyId,
				deletedAt: null,
			},
			include: {
				PaymentSourceConfig: { select: { rpcProviderApiKey: true } },
			},
		});
		if (paymentSource == null) {
			throw createHttpError(404, 'Network and policyId combination not supported');
		}

		if (ctx.walletScopeIds !== null) {
			const ownedRegistryRequest = await prisma.registryRequest.findFirst({
				where: {
					agentIdentifier: input.agentIdentifier,
					PaymentSource: {
						network: input.network,
						deletedAt: null,
					},
					SmartContractWallet: {
						deletedAt: null,
					},
					...buildManagedHolderWalletScopeFilter(ctx.walletScopeIds),
				},
				select: {
					id: true,
				},
			});

			if (ownedRegistryRequest == null) {
				throw createHttpError(404, 'Agent not found');
			}
		}

		// Step 5: Get the network’s chain client
		const blockfrost = getBlockfrostInstance(input.network, paymentSource.PaymentSourceConfig.rpcProviderApiKey);

		// Step 6: Query asset metadata from blockchain with try-catch
		let assetInfo;
		try {
			assetInfo = await blockfrost.assetsById(input.agentIdentifier);
		} catch (error) {
			// Prefer the structured status_code field that @blockfrost/blockfrost-js
			// attaches to its error objects; fall back to the string-shape
			// checks for SDK versions / error paths that don't surface it.
			// The OR combination keeps existing detections working even if
			// the structured field is missing on a given error shape.
			const structuredStatus =
				typeof error === 'object' && error != null && 'status_code' in error
					? (error as { status_code?: unknown }).status_code
					: undefined;
			const messageHints =
				error instanceof Error &&
				(error.message.includes('404') ||
					error.message.toLocaleLowerCase().includes('not found') ||
					error.message.toLocaleLowerCase().includes('not been found'));
			if (structuredStatus === 404 || messageHints) {
				throw createHttpError(404, 'Agent identifier not found');
			}
			// Log the actual error for debugging before throwing generic 500
			logger.error('Error fetching asset metadata from blockchain', {
				error: error instanceof Error ? error.message : String(error),
				agentIdentifier: input.agentIdentifier,
				network: input.network,
			});
			throw createHttpError(500, 'Error fetching asset metadata from blockchain');
		}

		// Step 7: Check metadata exists
		if (!assetInfo || !assetInfo.onchain_metadata) {
			throw createHttpError(404, 'Agent registry metadata not found');
		}

		// Step 8: Parse and validate metadata structure
		const parsedMetadata = metadataSchema.safeParse(assetInfo.onchain_metadata);
		if (!parsedMetadata.success) {
			logger.error('Error parsing agent metadata', {
				error: parsedMetadata.error,
				agentIdentifier: input.agentIdentifier,
			});
			// The metadata is public on-chain data, so naming the offending fields leaks nothing and tells the
			// registrant what to fix.
			throw createHttpError(
				422,
				`Agent metadata is invalid or malformed: ${describeMetadataIssues(parsedMetadata.error.issues)}`,
			);
		}

		if (!isRegistryMetadataAllowedForPaymentSource(parsedMetadata.data, paymentSource.paymentSourceType)) {
			throw createHttpError(422, 'Agent metadata is invalid or malformed');
		}

		const resolvedAgentPricing = resolveAgentPricingFromMetadata(parsedMetadata.data);
		if (parsedMetadata.data.metadata_version === 1 && resolvedAgentPricing == null) {
			throw createHttpError(422, 'Agent metadata does not advertise any pricing');
		}

		const metadataApi = mapParsedRegistryMetadataToApi(parsedMetadata.data, {
			filterPaymentSourcesForNetwork: input.network,
		});
		if (metadataApi == null) {
			throw createHttpError(422, 'Agent metadata is invalid or malformed');
		}

		// Step 9: Transform and return
		return {
			policyId: policyId,
			assetName: extractAssetName(input.agentIdentifier),
			agentIdentifier: input.agentIdentifier,
			Metadata: metadataApi,
		};
	},
});
