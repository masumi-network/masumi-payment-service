import createHttpError from 'http-errors';
import { x402Client } from '@x402/core/client';
import { x402Facilitator } from '@x402/core/facilitator';
import type { Network } from '@x402/core/types';
import { toClientEvmSigner, toFacilitatorEvmSigner, type ClientEvmSigner } from '@x402/evm';
import { registerExactEvmScheme as registerExactEvmClientScheme } from '@x402/evm/exact/client';
import { registerExactEvmScheme as registerExactEvmFacilitatorScheme } from '@x402/evm/exact/facilitator';
import { X402EvmWalletType } from '@masumi/payment-core/db';
import { decrypt } from '@masumi/payment-core/encryption';
import { createPublicClient, createWalletClient, publicActions, type Hex } from 'viem';
import { getAddress } from 'viem/utils';
import { privateKeyToAccount } from 'viem/accounts';
import {
	cosignExchainX402Payment,
	deriveBatchIdFromTypedData,
	serializeTypedDataForExchain,
	signSafeTypedData,
	type ExchainSignableTypedData,
	type ExchainSignableValue,
	type ExchainX402Config,
	type ExchainX402Offer,
} from './exchain-client';
import { getExchainX402ConfigOrThrow } from './guarded-wallets';
import {
	assertRpcServesDeclaredChain,
	assertSafeFacilitatorUrlResolved,
	createChain,
	getEip155ChainId,
	getManagedWalletWithSecretOrThrow,
	getX402NetworkOrThrow,
	type HexAddress,
	normalizeAddress,
	safeHttpTransport,
	type PrivateKey,
	X402_UNRESTRICTED,
	type X402OwnerScopeInput,
} from './internal';
import { RemoteHTTPFacilitatorClient } from './remote-facilitator';

export type X402CosignIntentContext = {
	attemptId: string;
	apiKeyId: string;
	caip2Network: string;
	asset: string;
	amount: string;
	payTo: string;
	resourceUrl?: string;
	paymentIdentifier?: string;
	offer?: ExchainX402Offer;
};

function toSignableTypedData(input: Parameters<ClientEvmSigner['signTypedData']>[0]): ExchainSignableTypedData {
	if (input.primaryType !== 'TransferWithAuthorization' && input.primaryType !== 'PermitWitnessTransferFrom') {
		throw createHttpError(400, `Unsupported x402 typed data primaryType: ${input.primaryType}`);
	}
	const domain: ExchainSignableTypedData['domain'] = {};
	for (const [key, value] of Object.entries(input.domain)) {
		if (
			value === undefined ||
			typeof value === 'string' ||
			typeof value === 'number' ||
			typeof value === 'bigint' ||
			typeof value === 'boolean'
		) {
			domain[key] = value;
		} else {
			throw createHttpError(400, `Unsupported EIP-712 domain field type for ${key}`);
		}
	}
	const types: ExchainSignableTypedData['types'] = {};
	for (const [typeName, rawFields] of Object.entries(input.types)) {
		if (!Array.isArray(rawFields)) {
			throw createHttpError(400, `Invalid EIP-712 types definition for ${typeName}`);
		}
		types[typeName] = rawFields.map((field) => {
			if (
				typeof field !== 'object' ||
				field == null ||
				typeof (field as { name?: unknown }).name !== 'string' ||
				typeof (field as { type?: unknown }).type !== 'string'
			) {
				throw createHttpError(400, `Invalid EIP-712 field definition in ${typeName}`);
			}
			return {
				name: (field as { name: string }).name,
				type: (field as { type: string }).type,
			};
		});
	}
	return {
		domain,
		types,
		primaryType: input.primaryType,
		message: input.message as Record<string, ExchainSignableValue>,
	};
}

// Build a signing client for an outbound payment. The wallet is bound to exactly one payment
// source, so we refuse to sign on any chain other than the one it was provisioned for — this
// is the constraint that replaces the previous "any Purchasing wallet, any chain" free-for-all.
// ownerScope enforces tenant isolation: a scoped (non-admin) caller may only sign with a wallet
// it created. The built publicClient is returned so callers can reuse it (e.g. an on-chain
// balance pre-check) without re-running the chain-id assertion.
export async function getClientForWallet(
	walletId: string,
	caip2Network: string,
	ownerScope: X402OwnerScopeInput = X402_UNRESTRICTED,
	exchainConfigOverride?: Partial<ExchainX402Config>,
) {
	const [wallet, network] = await Promise.all([
		getManagedWalletWithSecretOrThrow(walletId, X402EvmWalletType.Purchasing, ownerScope),
		getX402NetworkOrThrow(caip2Network),
	]);
	if (wallet.networkId !== network.id) {
		throw createHttpError(400, 'Managed wallet is not bound to the requested x402 network');
	}
	const privateKey = decrypt(wallet.Secret.encryptedPrivateKey) as PrivateKey;
	const account = privateKeyToAccount(privateKey);
	const chain = createChain(network.caip2Id, network.rpcUrl, network.displayName);
	const publicClient = createPublicClient({ chain, transport: await safeHttpTransport(network.rpcUrl) });
	await assertRpcServesDeclaredChain(publicClient, network.caip2Id);
	const chainId = getEip155ChainId(network.caip2Id);

	const guarded = wallet.GuardedWallet ?? null;
	let cosignContext: X402CosignIntentContext | null = null;
	let capturedReceipt: string | null = null;
	const payer: HexAddress = guarded != null && !guarded.shadow ? getAddress(guarded.safeAddress) : account.address;

	let signer: ClientEvmSigner;
	if (guarded != null) {
		// Fail closed: guarded wallets MUST always obtain an Exchain co-sign decision and never
		// fall back to unguarded EOA signing on any refusal, fee-due, config or transport error.
		const guardedSigner: Omit<ClientEvmSigner, 'readContract'> = {
			address: payer,
			signTypedData: async (typedDataInput) => {
				if (cosignContext == null) {
					throw createHttpError(500, 'Guarded x402 signing context was not initialized');
				}
				const exchainConfig = getExchainX402ConfigOrThrow(exchainConfigOverride);
				const signable = toSignableTypedData(typedDataInput);
				const batchId = deriveBatchIdFromTypedData(signable);
				const serializedTypedData = serializeTypedDataForExchain(signable);
				const intent = {
					purchaseId: cosignContext.attemptId,
					counterparty: `${cosignContext.caip2Network}:${normalizeAddress(cosignContext.payTo)}`,
					amount: cosignContext.amount,
					asset: `${cosignContext.caip2Network}/erc20:${normalizeAddress(cosignContext.asset)}`,
					agentIdentifier: cosignContext.apiKeyId,
					...(cosignContext.resourceUrl != null ? { resource: cosignContext.resourceUrl } : {}),
					...(cosignContext.paymentIdentifier != null ? { paymentIdentifier: cosignContext.paymentIdentifier } : {}),
					...(cosignContext.offer != null ? { offer: cosignContext.offer } : {}),
				};

				if (guarded.shadow) {
					const allow = await cosignExchainX402Payment(
						exchainConfig,
						{
							batchId,
							walletId: guarded.exchainWalletId,
							typedData: serializedTypedData,
							intent,
						},
						{
							walletAddress: payer,
							shadow: true,
						},
					);
					capturedReceipt = allow.receipt ?? null;
					return account.signTypedData({
						domain: signable.domain,
						types: signable.types,
						primaryType: signable.primaryType,
						message: signable.message,
					});
				}

				const { hash: safeMessageHash, signature: agentSignature } = await signSafeTypedData(
					account,
					chainId,
					payer,
					signable,
				);
				const allow = await cosignExchainX402Payment(
					exchainConfig,
					{
						batchId,
						walletId: guarded.exchainWalletId,
						typedData: serializedTypedData,
						agentSignature,
						intent,
					},
					{
						walletAddress: payer,
						safeMessageHash,
						shadow: false,
					},
				);
				capturedReceipt = allow.receipt ?? null;
				if (allow.signature == null) {
					throw createHttpError(502, 'Exchain co-sign response omitted Safe signature');
				}
				return allow.signature as Hex;
			},
		};
		signer = toClientEvmSigner(guardedSigner, publicClient);
	} else {
		signer = toClientEvmSigner(account, publicClient);
	}

	const client = new x402Client();

	registerExactEvmClientScheme(client, {
		signer,
		networks: [network.caip2Id as Network],
		schemeOptions: {
			[chainId]: { rpcUrl: network.rpcUrl },
		},
	});

	return {
		client,
		network,
		wallet,
		payer,
		publicClient,
		setCosignContext: (ctx: X402CosignIntentContext) => {
			cosignContext = ctx;
		},
		getCapturedReceipt: () => capturedReceipt,
	};
}

type ResolvedNetwork = Awaited<ReturnType<typeof getX402NetworkOrThrow>>;

// Both the local x402Facilitator and the remote HTTPFacilitatorClient expose the verify/settle
// surface the settle/verify flows use; this union is the common shape returned by the resolver.
export type X402SettlingFacilitator = x402Facilitator | RemoteHTTPFacilitatorClient;

// Resolve a facilitator for a network in one of two modes, returning it alongside the resolved
// network (its id pins the attempt's rail):
//   - remote (facilitatorUrl): verify/settle are delegated over HTTP; the node owns no key.
//   - self-hosted (facilitatorWalletId): an owned Selling wallet signs settlements locally.
export async function getFacilitatorForNetwork(
	caip2Network: string,
): Promise<{ facilitator: X402SettlingFacilitator; network: ResolvedNetwork }> {
	const network = await getX402NetworkOrThrow(caip2Network);
	if (network.facilitatorUrl != null && network.facilitatorWalletId != null) {
		throw createHttpError(500, 'x402 network has conflicting facilitator configuration');
	}

	// Remote facilitator mode owns no wallet. The conflicting-mode guard above prevents a
	// corrupted legacy row from silently choosing one credential over the other.
	if (network.facilitatorUrl != null) {
		// Persistence validation protects new writes; this use-time check also rejects unsafe
		// legacy rows before decrypting or sending their stored Authorization header.
		await assertSafeFacilitatorUrlResolved(network.facilitatorUrl);
		const authEnc = network.facilitatorAuthEnc;
		const facilitator = new RemoteHTTPFacilitatorClient({
			url: network.facilitatorUrl,
			// The stored value is the full Authorization header value, encrypted at rest.
			...(authEnc != null ? { getAuthorizationHeader: () => decrypt(authEnc) } : {}),
		});
		return { facilitator, network };
	}

	if (network.FacilitatorWallet == null) {
		throw createHttpError(400, 'x402 network has no facilitator configured');
	}
	// A retired (soft-deleted) facilitator key must never sign settlements, even if it is
	// still attached to the network (e.g. re-assigned after deletion).
	if (network.FacilitatorWallet.deletedAt != null) {
		throw createHttpError(400, 'x402 network facilitator wallet has been retired');
	}
	// Defense-in-depth: a facilitator settles inbound payments, so it must be a Selling
	// wallet. Assignment is already gated in upsertX402Network, but enforce at use too in
	// case a wallet's role changed after it was wired up.
	if (network.FacilitatorWallet.type !== X402EvmWalletType.Selling) {
		throw createHttpError(400, 'x402 network facilitator wallet is not a Selling wallet');
	}

	const privateKey = decrypt(network.FacilitatorWallet.Secret.encryptedPrivateKey) as PrivateKey;
	const account = privateKeyToAccount(privateKey);
	const chain = createChain(network.caip2Id, network.rpcUrl, network.displayName);
	const walletClient = createWalletClient({
		account,
		chain,
		transport: await safeHttpTransport(network.rpcUrl),
	}).extend(publicActions);
	await assertRpcServesDeclaredChain(walletClient, network.caip2Id);
	const facilitatorSigner = toFacilitatorEvmSigner(
		Object.assign(walletClient, {
			address: account.address,
		}) as Parameters<typeof toFacilitatorEvmSigner>[0],
	);
	const facilitator = new x402Facilitator();

	registerExactEvmFacilitatorScheme(facilitator, {
		signer: facilitatorSigner,
		networks: network.caip2Id as Network,
	});

	return { facilitator, network };
}
