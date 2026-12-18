import createHttpError from 'http-errors';
import { CONFIG } from '@masumi/payment-core/config';
import { X402EvmWalletType, prisma } from '@masumi/payment-core/db';
import { isUniqueConstraintError } from '@masumi/payment-core/db-retry';
import { decrypt } from '@masumi/payment-core/encryption';
import { isAllowedCaip2Network } from '@masumi/payment-core/network';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData } from 'viem/utils';
import {
	type ExchainConstitutionChoice,
	type ExchainSignableTypedData,
	type ExchainX402Config,
	type ExchainX402Fees,
	type ExchainX402Signers,
	type ExchainX402TypedData,
	type ExchainX402WalletRegistrationRequest,
	exchainX402AssetSpecSchema,
	exchainX402GovernedAssetMandateSchema,
	exchainX402SellerBindingSchema,
	exchainX402TypedDataSchema,
	exchainX402UnsignedSellersSchema,
	getExchainX402Fees,
	getExchainX402Signers,
	registerExchainX402Wallet,
	settleExchainX402Fees,
	signSafeTypedData,
} from './exchain-client';
import {
	assertHexAddress,
	assertWalletOwner,
	getEip155ChainId,
	getManagedWalletWithSecretOrThrow,
	type HexAddress,
	normalizeAddress,
	type PrivateKey,
	X402_UNRESTRICTED,
	type X402OwnerScopeInput,
} from './internal';
import { z } from '@masumi/payment-core/zod';
import { GUARDED_WALLET_OUTPUT_SELECT, type X402GuardedWalletOutput } from './wallets';

export { GUARDED_WALLET_OUTPUT_SELECT, type X402GuardedWalletOutput };

export function getExchainX402ConfigOrThrow(override?: Partial<ExchainX402Config>): ExchainX402Config {
	const baseUrl = override?.baseUrl ?? CONFIG.EXCHAIN_COSIGN_URL;
	const apiKey = override?.apiKey ?? CONFIG.EXCHAIN_NODE_TOKEN;
	const nodeId = override?.nodeId ?? CONFIG.EXCHAIN_NODE_ID;
	const orgId = override?.orgId ?? CONFIG.EXCHAIN_ORG_ID;
	if (!baseUrl || !apiKey || !nodeId || !orgId) {
		throw createHttpError(
			503,
			'Exchain co-signer is not configured (EXCHAIN_COSIGN_URL, EXCHAIN_COSIGN_API_KEY, EXCHAIN_NODE_ID, EXCHAIN_ORG_ID are required)',
		);
	}
	return {
		baseUrl,
		apiKey,
		nodeId,
		orgId,
		...(override?.fetchFn ? { fetchFn: override.fetchFn } : {}),
	};
}

export async function fetchX402ExchainSigners(
	configOverride?: Partial<ExchainX402Config>,
): Promise<ExchainX402Signers> {
	const config = getExchainX402ConfigOrThrow(configOverride);
	return getExchainX402Signers(config);
}

export async function getX402GuardedWallet(
	evmWalletId: string,
	ownerScope: X402OwnerScopeInput = X402_UNRESTRICTED,
	caip2NetworkLimit: string[] | null = null,
): Promise<X402GuardedWalletOutput | null> {
	const wallet = await prisma.x402EvmWallet.findUnique({
		where: { id: evmWalletId, deletedAt: null },
		select: {
			id: true,
			createdById: true,
			Network: { select: { caip2Id: true } },
			GuardedWallet: { select: GUARDED_WALLET_OUTPUT_SELECT },
		},
	});
	if (wallet == null) {
		throw createHttpError(404, 'Managed EVM wallet not found');
	}
	assertWalletOwner(ownerScope, wallet);
	if (!isAllowedCaip2Network(caip2NetworkLimit, wallet.Network.caip2Id)) {
		throw createHttpError(404, 'Managed EVM wallet not found');
	}
	return wallet.GuardedWallet;
}

export type RegisterX402GuardedWalletInput = {
	evmWalletId: string;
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
	configOverride?: Partial<ExchainX402Config>;
};

export type RegisterX402GuardedWalletResult =
	| { status: 'registered'; guardedWallet: X402GuardedWalletOutput }
	| { status: 'owner_signature_required'; detail: string }
	| { status: 'not_deployed'; detail: string };

function extractGovernedAssetIds(input: RegisterX402GuardedWalletInput): string[] {
	if (input.governedAssets != null && input.governedAssets.length > 0) {
		if (input.governedAsset != null || input.constitution != null) {
			throw createHttpError(400, 'Provide either governedAsset with constitution, or governedAssets, not both');
		}
		return input.governedAssets.map((item) => item.id.toLowerCase());
	}
	if (input.governedAsset != null && input.constitution != null) {
		return [input.governedAsset.id.toLowerCase()];
	}
	throw createHttpError(400, 'Provide either governedAsset with constitution, or governedAssets');
}

export async function registerX402GuardedWallet(
	input: RegisterX402GuardedWalletInput,
): Promise<RegisterX402GuardedWalletResult> {
	if (!input.shadow && input.ownerAddress == null) {
		throw createHttpError(400, 'ownerAddress is required unless shadow is true');
	}
	if (input.ownerAddress != null) {
		assertHexAddress(input.ownerAddress, 'ownerAddress');
	}
	if (input.walletAddress != null) {
		assertHexAddress(input.walletAddress, 'walletAddress');
	}
	if (input.treasurySafe != null) {
		assertHexAddress(input.treasurySafe, 'treasurySafe');
	}
	const normalizedOwnerAddress = input.ownerAddress != null ? normalizeAddress(input.ownerAddress) : null;

	const wallet = await prisma.x402EvmWallet.findUnique({
		where: { id: input.evmWalletId, deletedAt: null },
		select: {
			id: true,
			address: true,
			type: true,
			Network: { select: { caip2Id: true, isEnabled: true } },
			GuardedWallet: { select: { id: true } },
		},
	});
	if (wallet == null) {
		throw createHttpError(404, 'Managed EVM wallet not found');
	}
	if (wallet.type !== X402EvmWalletType.Purchasing) {
		throw createHttpError(400, 'Only Purchasing EVM wallets can be guarded by an Exchain Safe');
	}
	if (!wallet.Network.isEnabled) {
		throw createHttpError(400, 'The wallet network is not enabled');
	}
	if (wallet.GuardedWallet != null) {
		throw createHttpError(409, 'Managed EVM wallet already has a guarded Exchain Safe attached');
	}
	if (!input.shadow && normalizedOwnerAddress != null && normalizedOwnerAddress === normalizeAddress(wallet.address)) {
		throw createHttpError(400, 'ownerAddress must differ from the agent wallet address');
	}

	const governedAssetIds = extractGovernedAssetIds(input);
	const expectedPrefix = `${wallet.Network.caip2Id}/erc20:`;
	for (const assetId of governedAssetIds) {
		if (!assetId.startsWith(expectedPrefix)) {
			throw createHttpError(400, `Governed asset ${assetId} does not match wallet network ${wallet.Network.caip2Id}`);
		}
	}

	const config = getExchainX402ConfigOrThrow(input.configOverride);
	const registrationRequest: ExchainX402WalletRegistrationRequest = {
		nodeId: config.nodeId,
		orgId: config.orgId,
		agentAddress: normalizeAddress(wallet.address),
		...(normalizedOwnerAddress != null ? { ownerAddress: normalizedOwnerAddress } : {}),
		...(input.walletAddress != null ? { walletAddress: normalizeAddress(input.walletAddress) } : {}),
		...(input.shadow != null ? { shadow: input.shadow } : {}),
		...(input.permit2Cap != null ? { permit2Cap: input.permit2Cap } : {}),
		...(input.treasurySafe != null ? { treasurySafe: normalizeAddress(input.treasurySafe) } : {}),
		...(input.sellers != null ? { sellers: input.sellers } : {}),
		...(input.unsignedSellers != null ? { unsignedSellers: input.unsignedSellers } : {}),
		...(input.ownerSignature != null ? { ownerSignature: input.ownerSignature.toLowerCase() } : {}),
		...(input.saltNonce != null ? { saltNonce: input.saltNonce } : {}),
		...(input.governedAsset != null ? { governedAsset: input.governedAsset } : {}),
		...(input.constitution != null ? { constitution: input.constitution } : {}),
		...(input.governedAssets != null ? { governedAssets: input.governedAssets } : {}),
		...(input.sellerAllowList != null ? { sellerAllowList: input.sellerAllowList } : {}),
		...(input.sellerDenyList != null ? { sellerDenyList: input.sellerDenyList } : {}),
	};

	const result = await registerExchainX402Wallet(config, registrationRequest);
	if (result.status !== 'registered') {
		return result;
	}

	const expectedChainId = getEip155ChainId(wallet.Network.caip2Id);
	if (result.wallet.chainId !== expectedChainId) {
		throw createHttpError(
			502,
			`Exchain registered wallet on chain ${result.wallet.chainId} but wallet network expects ${expectedChainId}`,
		);
	}

	const persistedAssets =
		result.wallet.governedAssets != null && result.wallet.governedAssets.length > 0
			? result.wallet.governedAssets.map((item) => item.id.toLowerCase())
			: governedAssetIds;

	try {
		const created = await prisma.x402GuardedWallet.create({
			data: {
				EvmWallet: { connect: { id: wallet.id } },
				exchainWalletId: result.wallet.walletId,
				safeAddress: normalizeAddress(result.wallet.walletAddress),
				ownerAddress: normalizedOwnerAddress,
				owners: (result.wallet.owners ?? []).map((owner) => normalizeAddress(owner)),
				shadow: result.wallet.shadow ?? Boolean(input.shadow),
				governedAssets: persistedAssets,
				constitutionId: result.wallet.constitutionId,
				mandateEnglish: result.wallet.mandateEnglish,
				saltNonce: input.saltNonce ?? null,
			},
			select: GUARDED_WALLET_OUTPUT_SELECT,
		});
		return { status: 'registered', guardedWallet: created };
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			throw createHttpError(409, 'Managed EVM wallet already has a guarded Exchain Safe attached');
		}
		throw error;
	}
}

export async function detachX402GuardedWallet(evmWalletId: string): Promise<{ evmWalletId: string }> {
	const existing = await prisma.x402GuardedWallet.findUnique({
		where: { evmWalletId },
		select: { id: true },
	});
	if (existing == null) {
		throw createHttpError(404, 'Managed EVM wallet does not have a guarded Exchain Safe attached');
	}
	await prisma.x402GuardedWallet.delete({ where: { id: existing.id } });
	return { evmWalletId };
}

export async function getX402GuardedWalletFees(
	evmWalletId: string,
	configOverride?: Partial<ExchainX402Config>,
): Promise<ExchainX402Fees> {
	const guarded = await prisma.x402GuardedWallet.findUnique({
		where: { evmWalletId },
		select: { exchainWalletId: true, EvmWallet: { select: { deletedAt: true } } },
	});
	if (guarded == null || guarded.EvmWallet.deletedAt != null) {
		throw createHttpError(404, 'Guarded x402 wallet not found');
	}
	const config = getExchainX402ConfigOrThrow(configOverride);
	return getExchainX402Fees(config, guarded.exchainWalletId);
}

export async function settleX402GuardedWalletFees(
	evmWalletId: string,
	typedDataInput: ExchainX402TypedData,
	configOverride?: Partial<ExchainX402Config>,
): Promise<ExchainX402Fees> {
	const parsedTypedData = exchainX402TypedDataSchema.safeParse(typedDataInput);
	if (!parsedTypedData.success) {
		throw createHttpError(400, 'Invalid fee settlement typedData');
	}
	const typedData = parsedTypedData.data;
	if (typedData.primaryType !== 'TransferWithAuthorization' && typedData.primaryType !== 'SafeTx') {
		throw createHttpError(400, 'Fee settlement typedData must be TransferWithAuthorization or SafeTx');
	}
	if (typedData.types == null) {
		throw createHttpError(400, 'Fee settlement typedData must include EIP-712 types');
	}

	const wallet = await getManagedWalletWithSecretOrThrow(evmWalletId, X402EvmWalletType.Purchasing, X402_UNRESTRICTED);
	const guarded = await prisma.x402GuardedWallet.findUnique({
		where: { evmWalletId: wallet.id },
		select: { exchainWalletId: true, safeAddress: true, shadow: true, governedAssets: true },
	});
	if (guarded == null) {
		throw createHttpError(404, 'Guarded x402 wallet not found');
	}
	if (guarded.shadow) {
		throw createHttpError(400, 'Shadow x402 wallets do not accrue Exchain Safe fees');
	}

	const chainId = getEip155ChainId(wallet.Network.caip2Id);
	const domainChainId = typedData.domain.chainId;
	if (domainChainId != null && Number(domainChainId) !== chainId) {
		throw createHttpError(400, `Fee typedData chainId ${String(domainChainId)} does not match wallet chain ${chainId}`);
	}

	// Verify fee settlement parameters against Exchain's live fee state before signing with the
	// agent EOA so the endpoint cannot be misused to sign arbitrary Safe transfers.
	const config = getExchainX402ConfigOrThrow(configOverride);
	const fees = await getExchainX402Fees(config, guarded.exchainWalletId);
	if (fees.payTo == null) {
		throw createHttpError(400, 'Exchain reported no fee recipient address for this wallet');
	}
	const expectedPayTo = normalizeAddress(fees.payTo);
	const governedTokenAddresses = new Set(
		guarded.governedAssets
			.filter((id) => id.toLowerCase().startsWith(`${wallet.Network.caip2Id}/erc20:`))
			.map((id) => id.slice(`${wallet.Network.caip2Id}/erc20:`.length).toLowerCase()),
	);
	const expectedDueForToken = (tokenAddress: string): bigint => {
		const caip19 = `${wallet.Network.caip2Id}/erc20:${tokenAddress.toLowerCase()}`;
		const assetRow = fees.assets?.find((item) => item.asset.toLowerCase() === caip19);
		const dueStr = assetRow?.due ?? fees.due;
		return BigInt(dueStr);
	};

	if (typedData.primaryType === 'TransferWithAuthorization') {
		const fromField = typedData.message.from;
		const toField = typedData.message.to;
		const valueField = typedData.message.value;
		const tokenContract = typedData.domain.verifyingContract;
		if (typeof fromField !== 'string' || normalizeAddress(fromField) !== normalizeAddress(guarded.safeAddress)) {
			throw createHttpError(400, 'Fee authorization from address must match the guarded Safe address');
		}
		if (typeof tokenContract !== 'string' || !governedTokenAddresses.has(normalizeAddress(tokenContract))) {
			throw createHttpError(400, 'Fee authorization token contract is not a governed asset of this wallet');
		}
		if (typeof toField !== 'string' || normalizeAddress(toField) !== expectedPayTo) {
			throw createHttpError(400, 'Fee authorization recipient does not match Exchain fee payTo');
		}
		if (typeof valueField !== 'string' || !/^\d+$/.test(valueField)) {
			throw createHttpError(400, 'Fee authorization value must be a decimal integer string');
		}
		const expectedDue = expectedDueForToken(tokenContract);
		if (expectedDue <= 0n || BigInt(valueField) !== expectedDue) {
			throw createHttpError(400, 'Fee authorization amount does not match Exchain fees due');
		}
	} else {
		const verifyingContract = typedData.domain.verifyingContract;
		if (
			typeof verifyingContract !== 'string' ||
			normalizeAddress(verifyingContract) !== normalizeAddress(guarded.safeAddress)
		) {
			throw createHttpError(400, 'SafeTx verifyingContract must match the guarded Safe address');
		}
		const tokenTarget = typedData.message.to;
		if (typeof tokenTarget !== 'string' || !governedTokenAddresses.has(normalizeAddress(tokenTarget))) {
			throw createHttpError(400, 'SafeTx target must be a governed ERC-20 token of this wallet');
		}
		const zeroAddress = '0x0000000000000000000000000000000000000000';
		const isZeroField = (val: unknown) => val === 0 || val === '0';
		const gasToken = typedData.message.gasToken;
		const refundReceiver = typedData.message.refundReceiver;
		if (
			!isZeroField(typedData.message.value) ||
			!isZeroField(typedData.message.operation) ||
			!isZeroField(typedData.message.safeTxGas) ||
			!isZeroField(typedData.message.baseGas) ||
			!isZeroField(typedData.message.gasPrice) ||
			typeof gasToken !== 'string' ||
			normalizeAddress(gasToken) !== zeroAddress ||
			typeof refundReceiver !== 'string' ||
			normalizeAddress(refundReceiver) !== zeroAddress
		) {
			throw createHttpError(400, 'SafeTx fee settlement must be a zero-value CALL with no gas refund');
		}
		const expectedDue = expectedDueForToken(tokenTarget);
		if (expectedDue <= 0n) {
			throw createHttpError(400, 'No Exchain fees are currently due for this token');
		}
		const expectedCalldata = encodeFunctionData({
			abi: [
				{
					type: 'function',
					name: 'transfer',
					stateMutability: 'nonpayable',
					inputs: [
						{ name: 'to', type: 'address' },
						{ name: 'value', type: 'uint256' },
					],
					outputs: [{ type: 'bool' }],
				},
			] as const,
			functionName: 'transfer',
			args: [fees.payTo as HexAddress, expectedDue],
		});
		if (
			typeof typedData.message.data !== 'string' ||
			typedData.message.data.toLowerCase() !== expectedCalldata.toLowerCase()
		) {
			throw createHttpError(400, 'SafeTx calldata must be ERC-20 transfer(payTo, due)');
		}
	}

	const privateKey = decrypt(wallet.Secret.encryptedPrivateKey) as PrivateKey;
	const account = privateKeyToAccount(privateKey);
	const signable: ExchainSignableTypedData = {
		domain: typedData.domain,
		types: typedData.types,
		primaryType: typedData.primaryType,
		message: typedData.message,
	};
	const { signature } = await signSafeTypedData(account, chainId, guarded.safeAddress as HexAddress, signable);
	return settleExchainX402Fees(config, {
		walletId: guarded.exchainWalletId,
		typedData,
		agentSignature: signature,
	});
}
