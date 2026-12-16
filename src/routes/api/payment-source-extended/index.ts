import {
	getPaymentScriptV1,
	getPaymentScriptV2,
	getRegistryScriptV1,
	getRegistryScriptV2,
} from '@/utils/generator/contract-generator';
import { prisma } from '@masumi/payment-core/db';
import { encrypt } from '@/utils/security/encryption';
import {
	adminAuthenticatedEndpointFactory,
	readAuthenticatedEndpointFactory,
	AuthContext,
	checkIsAllowedNetworkOrThrowUnauthorized,
} from '@masumi/payment-core/auth';
import { resolvePaymentKeyHash } from '@meshsdk/core-cst';
import { HotWalletType, Network, PaymentSourceType } from '@/generated/prisma/client';
import createHttpError from 'http-errors';
import { z } from '@masumi/payment-core/zod';
import { generateOfflineWallet } from '@/utils/generator/wallet-generator';
import { DEFAULTS } from '@masumi/payment-core/config';
import { getBlockfrostInstance } from '@/utils/blockfrost';
import { logger } from '@masumi/payment-core/logger';
import { walletLowBalanceMonitorService } from '@/services/wallets';
import { retryOnSerializationConflict } from '@masumi/payment-core/db-retry';
import {
	prepareTargetWalletRemoval,
	retirePaymentSourceFundDistributions,
} from '@/services/wallets/fund-distribution/retirement';
import {
	paymentSourceExtendedCreateSchemaInput,
	paymentSourceExtendedCreateSchemaOutput,
	paymentSourceExtendedDeleteSchemaInput,
	paymentSourceExtendedDeleteSchemaOutput,
	paymentSourceExtendedOutputSchema,
	paymentSourceExtendedSchemaInput,
	paymentSourceExtendedSchemaOutput,
	paymentSourceExtendedUpdateSchemaInput,
	paymentSourceExtendedUpdateSchemaOutput,
} from './schemas';
import {
	getPaymentSourceExtendedForQuery,
	getWalletCountsByPaymentSource,
	paymentSourceExtendedInclude,
} from './queries';
import { serializePaymentSourceExtendedEntry, serializePaymentSourceExtendedResponse } from './serializers';

export {
	paymentSourceExtendedCreateSchemaInput,
	paymentSourceExtendedCreateSchemaOutput,
	paymentSourceExtendedDeleteSchemaInput,
	paymentSourceExtendedDeleteSchemaOutput,
	paymentSourceExtendedOutputSchema,
	paymentSourceExtendedSchemaInput,
	paymentSourceExtendedSchemaOutput,
	paymentSourceExtendedUpdateSchemaInput,
	paymentSourceExtendedUpdateSchemaOutput,
};

async function resolveLatestIdentifierCheckpoint(
	network: Network,
	rpcProviderApiKey: string,
	smartContractAddress: string,
): Promise<string | null> {
	const blockfrost = getBlockfrostInstance(network, rpcProviderApiKey);

	try {
		const transactions = await blockfrost.addressesTransactions(smartContractAddress, {
			page: 1,
			order: 'desc',
			count: 1,
		});

		if (transactions.length === 0) {
			logger.info('No existing transactions found for new payment source', {
				smartContractAddress,
			});
			return null;
		}

		const latestTxHash = transactions[0].tx_hash;
		logger.info('Setting sync checkpoint to latest transaction', {
			smartContractAddress,
			latestTxHash,
		});
		return latestTxHash;
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message.includes('404') || error.message.toLowerCase().includes('not found'))
		) {
			logger.info('Smart contract address has no transaction history yet', {
				smartContractAddress,
			});
			return null;
		}

		logger.error('Failed to fetch transaction history from the Cardano provider', {
			smartContractAddress,
			error: error instanceof Error ? error.message : String(error),
		});
		throw createHttpError(
			503,
			'Unable to verify smart contract status. Check the Cardano provider settings for this network and try again.',
		);
	}
}

// Read access: the admin UI (and scoped non-admin keys) need the source list to
// bootstrap network selection. Mutations below stay admin-only, and the
// rpcProviderApiKey secret is stripped for non-admin keys (see serializer).
export const paymentSourceExtendedEndpointGet = readAuthenticatedEndpointFactory.build({
	method: 'get',
	input: paymentSourceExtendedSchemaInput,
	output: paymentSourceExtendedSchemaOutput,
	handler: async ({ input, ctx }: { input: z.infer<typeof paymentSourceExtendedSchemaInput>; ctx: AuthContext }) => {
		const paymentSources = await getPaymentSourceExtendedForQuery(input, ctx.networkLimit);
		const walletCounts = await getWalletCountsByPaymentSource(
			paymentSources.map((source) => source.id),
			ctx.walletScopeIds,
		);
		return serializePaymentSourceExtendedResponse(paymentSources, walletCounts, ctx.canAdmin);
	},
});

export const paymentSourceExtendedEndpointPost = adminAuthenticatedEndpointFactory.build({
	method: 'post',
	input: paymentSourceExtendedCreateSchemaInput,
	output: paymentSourceExtendedCreateSchemaOutput,
	handler: async ({
		input,
		ctx,
	}: {
		input: z.infer<typeof paymentSourceExtendedCreateSchemaInput>;
		ctx: AuthContext;
	}) => {
		await checkIsAllowedNetworkOrThrowUnauthorized(ctx.networkLimit, input.network);
		const sellingWalletsMesh = input.SellingWallets.map((sellingWallet) => {
			return {
				wallet: generateOfflineWallet(input.network, sellingWallet.walletMnemonic.split(' ')),
				note: sellingWallet.note,
				mnemonicEncrypted: encrypt(sellingWallet.walletMnemonic),
				collectionAddress: sellingWallet.collectionAddress,
			};
		});
		const purchasingWalletsMesh = input.PurchasingWallets.map((purchasingWallet) => {
			return {
				wallet: generateOfflineWallet(input.network, purchasingWallet.walletMnemonic.split(' ')),
				note: purchasingWallet.note,
				mnemonicEncrypted: encrypt(purchasingWallet.walletMnemonic),
				collectionAddress: purchasingWallet.collectionAddress,
			};
		});

		const createdPaymentSource = await prisma.$transaction(
			async (prisma) => {
				const cooldownTime =
					input.cooldownTime ??
					(input.network == Network.Preprod ? DEFAULTS.COOLDOWN_TIME_PREPROD : DEFAULTS.COOLDOWN_TIME_MAINNET);
				const { smartContractAddress } =
					input.paymentSourceType === PaymentSourceType.Web3CardanoV1
						? await getPaymentScriptV1(
								input.AdminWallets[0].walletAddress,
								input.AdminWallets[1].walletAddress,
								input.AdminWallets[2].walletAddress,
								input.FeeReceiverNetworkWallet!.walletAddress,
								input.feeRatePermille!,
								cooldownTime,
								input.network,
							)
						: await getPaymentScriptV2(
								input.AdminWallets.map((wallet) => wallet.walletAddress),
								input.requiredAdminSignatures!,
								cooldownTime,
								input.network,
							);

				const { policyId } =
					input.paymentSourceType === PaymentSourceType.Web3CardanoV1
						? await getRegistryScriptV1(smartContractAddress, input.network)
						: await getRegistryScriptV2(input.network);
				const latestIdentifierChecked = await resolveLatestIdentifierCheckpoint(
					input.network,
					input.PaymentSourceConfig.rpcProviderApiKey,
					smartContractAddress,
				);

				const sellingWallets = await Promise.all(
					sellingWalletsMesh.map(async (sw) => {
						const unusedAddresses = await sw.wallet.getUnusedAddresses();
						const walletAddress = unusedAddresses[0];
						return {
							walletAddress,
							walletVkey: resolvePaymentKeyHash(walletAddress),
							secretId: (
								await prisma.walletSecret.create({
									data: { encryptedMnemonic: sw.mnemonicEncrypted },
								})
							).id,
							note: sw.note,
							type: HotWalletType.Selling,
							collectionAddress: sw.collectionAddress,
						};
					}),
				);

				const purchasingWallets = await Promise.all(
					purchasingWalletsMesh.map(async (pw) => {
						const unusedAddresses = await pw.wallet.getUnusedAddresses();
						const walletAddress = unusedAddresses[0];
						return {
							walletVkey: resolvePaymentKeyHash(walletAddress),
							walletAddress,
							secretId: (
								await prisma.walletSecret.create({
									data: { encryptedMnemonic: pw.mnemonicEncrypted },
								})
							).id,
							note: pw.note,
							type: HotWalletType.Purchasing,
							collectionAddress: pw.collectionAddress,
						};
					}),
				);

				const paymentSource = await prisma.paymentSource.create({
					data: {
						network: input.network,
						paymentSourceType: input.paymentSourceType,
						requiredAdminSignatures:
							input.paymentSourceType === PaymentSourceType.Web3CardanoV2 ? input.requiredAdminSignatures! : null,
						smartContractAddress: smartContractAddress,
						policyId: policyId,
						lastIdentifierChecked: latestIdentifierChecked,
						PaymentSourceConfig: {
							create: {
								rpcProviderApiKey: input.PaymentSourceConfig.rpcProviderApiKey,
								rpcProvider: input.PaymentSourceConfig.rpcProvider,
							},
						},
						cooldownTime,
						AdminWallets: {
							createMany: {
								data: input.AdminWallets.map((aw, index) => ({
									walletAddress: aw.walletAddress,
									order: index,
								})),
							},
						},
						feeRatePermille: input.paymentSourceType === PaymentSourceType.Web3CardanoV2 ? 0 : input.feeRatePermille!,
						FeeReceiverNetworkWallet:
							input.paymentSourceType === PaymentSourceType.Web3CardanoV1
								? {
										create: {
											walletAddress: input.FeeReceiverNetworkWallet!.walletAddress,
											order: 0,
										},
									}
								: undefined,
						HotWallets: {
							createMany: {
								data: [...purchasingWallets, ...sellingWallets],
							},
						},
					},
					include: {
						HotWallets: {
							where: { deletedAt: null },
							select: {
								id: true,
							},
						},
					},
				});

				return paymentSource;
			},
			{ isolationLevel: 'Serializable', timeout: 30_000, maxWait: 30_000 },
		);

		await walletLowBalanceMonitorService.seedDefaultRulesForWallets(
			createdPaymentSource.HotWallets.map((wallet) => wallet.id),
		);

		const paymentSource = await prisma.paymentSource.findUniqueOrThrow({
			where: {
				id: createdPaymentSource.id,
			},
			include: paymentSourceExtendedInclude,
		});

		const walletCounts = await getWalletCountsByPaymentSource([paymentSource.id], ctx.walletScopeIds);
		return serializePaymentSourceExtendedEntry(paymentSource, walletCounts.get(paymentSource.id));
	},
});

export const paymentSourceExtendedEndpointPatch = adminAuthenticatedEndpointFactory.build({
	method: 'patch',
	input: paymentSourceExtendedUpdateSchemaInput,
	output: paymentSourceExtendedUpdateSchemaOutput,
	handler: async ({
		input,
		ctx,
	}: {
		input: z.infer<typeof paymentSourceExtendedUpdateSchemaInput>;
		ctx: AuthContext;
	}) => {
		const paymentSource = await prisma.paymentSource.findUnique({
			where: {
				id: input.id,
				deletedAt: null,
			},
			select: {
				id: true,
				network: true,
				HotWallets: {
					where: {
						deletedAt: null,
					},
					select: {
						id: true,
					},
				},
			},
		});
		if (paymentSource == null) {
			throw createHttpError(404, 'Payment source not found');
		}
		// Explicit 403 when the admin's networkLimit does not cover this
		// source's network. Previously the network filter was inlined in the
		// where-clause, masking authorization failures as 404s.
		await checkIsAllowedNetworkOrThrowUnauthorized(ctx.networkLimit, paymentSource.network);
		const sellingWalletsMesh = input.AddSellingWallets?.map((sellingWallet) => {
			return {
				wallet: generateOfflineWallet(paymentSource.network, sellingWallet.walletMnemonic.split(' ')),
				note: sellingWallet.note,
				mnemonicEncrypted: encrypt(sellingWallet.walletMnemonic),
				collectionAddress: sellingWallet.collectionAddress,
			};
		});
		const purchasingWalletsMesh = input.AddPurchasingWallets?.map((purchasingWallet) => {
			return {
				wallet: generateOfflineWallet(paymentSource.network, purchasingWallet.walletMnemonic.split(' ')),
				note: purchasingWallet.note,
				mnemonicEncrypted: encrypt(purchasingWallet.walletMnemonic),
				collectionAddress: purchasingWallet.collectionAddress,
			};
		});
		const result = await retryOnSerializationConflict(
			() =>
				prisma.$transaction(
					async (prisma) => {
						const sellingWallets =
							sellingWalletsMesh != null
								? await Promise.all(
										sellingWalletsMesh.map(async (sw) => {
											return {
												walletAddress: (await sw.wallet.getUnusedAddresses())[0],
												walletVkey: resolvePaymentKeyHash((await sw.wallet.getUnusedAddresses())[0]),
												secretId: (
													await prisma.walletSecret.create({
														data: { encryptedMnemonic: sw.mnemonicEncrypted },
													})
												).id,
												note: sw.note,
												type: HotWalletType.Selling,
												collectionAddress: sw.collectionAddress,
											};
										}),
									)
								: [];

						const purchasingWallets =
							purchasingWalletsMesh != null
								? await Promise.all(
										purchasingWalletsMesh.map(async (pw) => {
											return {
												walletAddress: (await pw.wallet.getUnusedAddresses())[0],
												walletVkey: resolvePaymentKeyHash((await pw.wallet.getUnusedAddresses())[0]),
												secretId: (
													await prisma.walletSecret.create({
														data: { encryptedMnemonic: pw.mnemonicEncrypted },
													})
												).id,
												note: pw.note,
												type: HotWalletType.Purchasing,
												collectionAddress: pw.collectionAddress,
											};
										}),
									)
								: [];

						const walletIdsToRemove = [
							...(input.RemoveSellingWallets ?? []),
							...(input.RemovePurchasingWallets ?? []),
						].map((rw) => rw.id);

						if (walletIdsToRemove.length > 0) {
							// The in-flight check and the soft-delete MUST commit together, at
							// Serializable — `prepareTargetWalletRemoval` is written on that
							// promise ("the caller soft-deletes the wallets in this same
							// Serializable transaction, so a batch claim either wins first and
							// blocks removal, or sees inactive targets"). This outer transaction
							// IS that Serializable transaction. Nesting another $transaction here
							// would delegate to the base client and commit the removal on its
							// own, independent of the rest of the PATCH. Mirrors the DELETE path.
							const removalWallets = await prisma.hotWallet.findMany({
								where: { id: { in: walletIdsToRemove }, paymentSourceId: input.id, deletedAt: null },
								select: { id: true, type: true },
							});
							if (removalWallets.some((wallet) => wallet.type === HotWalletType.Funding)) {
								// Fund wallets carry treasury funds and distribution state; the
								// dedicated DELETE endpoint checks the balance, in-flight batches,
								// and retires their distribution config. This path checks none of
								// that, so it must not be a side door.
								throw createHttpError(
									400,
									'Fund wallets cannot be removed via the payment source. Use the fund wallet DELETE endpoint.',
								);
							}

							await prepareTargetWalletRemoval(prisma, {
								paymentSourceId: input.id,
								walletIds: walletIdsToRemove,
							});

							await prisma.paymentSource.update({
								where: { id: input.id },
								data: {
									HotWallets: {
										updateMany: {
											where: {
												id: { in: walletIdsToRemove },
												type: { in: [HotWalletType.Selling, HotWalletType.Purchasing] },
											},
											data: { deletedAt: new Date() },
										},
									},
								},
							});
						}

						const updatedPaymentSource = await prisma.paymentSource.update({
							where: { id: input.id },
							data: {
								lastIdentifierChecked: input.lastIdentifierChecked,
								PaymentSourceConfig:
									input.PaymentSourceConfig != null
										? {
												update: {
													rpcProviderApiKey: input.PaymentSourceConfig.rpcProviderApiKey,
												},
											}
										: undefined,
								HotWallets: {
									createMany: {
										data: [...purchasingWallets, ...sellingWallets],
									},
								},
							},
							include: {
								HotWallets: {
									where: { deletedAt: null },
									select: {
										id: true,
									},
								},
							},
						});

						return updatedPaymentSource;
					},
					{ isolationLevel: 'Serializable', timeout: 30_000, maxWait: 30_000 },
				),
			{ label: 'payment-source-update' },
		);

		const existingWalletIds = new Set(paymentSource.HotWallets.map((wallet) => wallet.id));
		const createdWalletIds = result.HotWallets.map((wallet) => wallet.id).filter(
			(walletId) => !existingWalletIds.has(walletId),
		);
		await walletLowBalanceMonitorService.seedDefaultRulesForWallets(createdWalletIds);

		const paymentSourceWithRelations = await prisma.paymentSource.findUniqueOrThrow({
			where: {
				id: result.id,
			},
			include: paymentSourceExtendedInclude,
		});

		const walletCounts = await getWalletCountsByPaymentSource([paymentSourceWithRelations.id], ctx.walletScopeIds);
		return serializePaymentSourceExtendedEntry(
			paymentSourceWithRelations,
			walletCounts.get(paymentSourceWithRelations.id),
		);
	},
});

export const paymentSourceExtendedEndpointDelete = adminAuthenticatedEndpointFactory.build({
	method: 'delete',
	input: paymentSourceExtendedDeleteSchemaInput,
	output: paymentSourceExtendedDeleteSchemaOutput,
	handler: async ({
		input,
		ctx,
	}: {
		input: z.infer<typeof paymentSourceExtendedDeleteSchemaInput>;
		ctx: AuthContext;
	}) => {
		// Look up first so a cross-network attempt returns 403 (via the
		// network check below) and a missing row returns 404. The previous
		// inlined where-clause filter conflated both into a Prisma P2025
		// thrown as an opaque 500.
		const existing = await prisma.paymentSource.findUnique({
			where: { id: input.id, deletedAt: null },
			select: { id: true, network: true },
		});
		if (existing == null) {
			throw createHttpError(404, 'Payment source not found');
		}
		await checkIsAllowedNetworkOrThrowUnauthorized(ctx.networkLimit, existing.network);
		let paymentSource;
		try {
			paymentSource = await retryOnSerializationConflict(
				() =>
					prisma.$transaction(
						async (tx) => {
							await retirePaymentSourceFundDistributions(tx, existing.id);

							return tx.paymentSource.update({
								where: { id: existing.id, deletedAt: null },
								data: { deletedAt: new Date() },
								include: paymentSourceExtendedInclude,
							});
						},
						{ isolationLevel: 'Serializable' },
					),
				{ label: 'payment-source-delete' },
			);
		} catch (error) {
			// A concurrent delete can remove the row between the pre-check above
			// and this update; the guarded update then throws P2025, which is a
			// missing row, not a server fault. Structural check, matching the
			// registry delete path.
			if ((error as { code?: string }).code === 'P2025') {
				throw createHttpError(404, 'Payment source not found');
			}
			throw error;
		}
		const walletCounts = await getWalletCountsByPaymentSource([paymentSource.id], ctx.walletScopeIds);
		return serializePaymentSourceExtendedEntry(paymentSource, walletCounts.get(paymentSource.id));
	},
});
