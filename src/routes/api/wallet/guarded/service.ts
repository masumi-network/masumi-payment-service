import createHttpError from 'http-errors';
import { HotWalletType, PaymentSourceType, Prisma } from '@/generated/prisma/client';
import type { AuthContext } from '@masumi/payment-core/auth';
import { CONFIG } from '@masumi/payment-core/config';
import { prisma } from '@masumi/payment-core/db';
import { retryOnSerializationConflict } from '@masumi/payment-core/db-retry';
import { logger } from '@masumi/payment-core/logger';
import { z } from '@masumi/payment-core/zod';
import { governableAssetIds, governedLimitOf } from '@masumi/payment-source-v2/smart-wallet/governed-asset';
import {
	ExchainRegistrationError,
	inspectGuardedWallet,
	registerGuardedWalletWithExchain,
	type GuardedWalletParams,
	type GuardedWalletState,
} from '@masumi/payment-source-v2/smart-wallet/guarded-wallet';
import { convertNetwork } from '@/utils/converter/network-convert';
import {
	deriveHydraVerificationKeyCborHex,
	generateHydraSigningKeyEnvelope,
	hydraVerificationKeyRawHex,
} from '@/lib/hydra/hydra/keys';
import { decrypt, encrypt } from '@/utils/security/encryption';
import { buildHotWalletScopeFilter } from '@/utils/shared/wallet-scope';
import { assetsView } from './assets-view';
import type { getGuardedWalletSchemaOutput, postGuardedWalletSchemaInput } from './schemas';

type AttachInput = z.infer<typeof postGuardedWalletSchemaInput>;
type Scope = Pick<AuthContext, 'networkLimit' | 'walletScopeIds'>;

/** The hot wallet a guarded wallet may attach to: a live Purchasing wallet on a V2 source this key can see. */
export async function loadPurchasingHotWallet(hotWalletId: string, scope: Scope) {
	const hotWallet = await prisma.hotWallet.findFirst({
		where: {
			id: hotWalletId,
			deletedAt: null,
			PaymentSource: { network: { in: scope.networkLimit }, deletedAt: null },
			...buildHotWalletScopeFilter(scope.walletScopeIds),
		},
		include: { PaymentSource: { include: { PaymentSourceConfig: true } }, GuardedWallet: true },
	});
	if (hotWallet == null) throw createHttpError(404, 'Hot wallet not found');
	return hotWallet;
}

const ATTACH_TX_TIMEOUT_MS = 10_000;

export function hotWalletBusyError() {
	return createHttpError(409, 'The hot wallet is busy with a transaction; retry once it is unlocked');
}

function describeChainError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Public view of a GuardedWallet row. Always strips the encrypted Hydra signing key. */
export function toPublicGuardedWalletRecord<
	T extends { hydraSigningKeyEncrypted?: string | null; hydraPartyVkey?: string | null },
>(record: T): Omit<T, 'hydraSigningKeyEncrypted'> & { hydraPartyVkey: string | null } {
	const { hydraSigningKeyEncrypted: _secret, ...publicFields } = record;
	return { ...publicFields, hydraPartyVkey: record.hydraPartyVkey ?? null };
}

export async function attachGuardedWallet(input: AttachInput, scope: Scope) {
	const hotWallet = await loadPurchasingHotWallet(input.hotWalletId, scope);
	if (hotWallet.type !== HotWalletType.Purchasing) {
		throw createHttpError(400, 'Only a Purchasing hot wallet can be guarded');
	}
	if (hotWallet.PaymentSource.paymentSourceType !== PaymentSourceType.Web3CardanoV2) {
		throw createHttpError(400, 'Guarded wallets need a V2 payment source');
	}
	if (hotWallet.GuardedWallet != null) throw createHttpError(409, 'This hot wallet is already guarded');
	// A batch in flight was packed as unguarded; attaching now would not stop it locking from the hot wallet key.
	if (hotWallet.lockedAt != null || hotWallet.pendingTransactionId != null) throw hotWalletBusyError();

	const params: GuardedWalletParams = {
		ownerAddress: input.ownerAddress,
		quorumVkhs: input.quorumVkhs,
		threshold: input.threshold,
		stateTokenName: input.stateTokenName,
		network: convertNetwork(hotWallet.PaymentSource.network),
	};
	let state: GuardedWalletState;
	try {
		state = await inspectGuardedWallet(params, hotWallet.PaymentSource.PaymentSourceConfig.rpcProviderApiKey);
	} catch (error) {
		throw createHttpError(409, `The smart wallet could not be verified on chain: ${describeChainError(error)}`);
	}
	if (state.agentVkh !== hotWallet.walletVkey) {
		throw createHttpError(409, "The smart wallet's agent key is not this hot wallet's key");
	}
	if (!governableAssetIds(params.network).includes(input.governedAsset)) {
		throw createHttpError(400, `Agents cannot pay in ${input.governedAsset} on ${params.network}`);
	}
	const governedLimit = governedLimitOf(state.assets, input.governedAsset);
	if (governedLimit == null) {
		throw createHttpError(
			409,
			`The smart wallet's on-chain limit does not list ${input.governedAsset}, so it could never pay in it`,
		);
	}

	// Reuse the hot wallet's newest Hydra participant signing key if it already has one,
	// or generate one stable Hydra Ed25519 key pair now. Reusing this key on every future
	// head keeps the wallet's registered Exchain `hydraParties` valid across heads.
	const localParticipants = await prisma.hydraLocalParticipant.findMany({
		where: { walletId: hotWallet.id },
		select: { HydraSecretKey: { select: { hydraSK: true } } },
		orderBy: { createdAt: 'desc' },
		take: 16,
	});
	const participantPartyKeys: string[] = [];
	let stableHydraSigningKeyEnvelope: string | null = null;
	let stableHydraPartyVkey: string | null = null;
	for (const participant of localParticipants) {
		const encryptedSk = participant.HydraSecretKey?.hydraSK;
		if (typeof encryptedSk !== 'string' || encryptedSk.length === 0) continue;
		try {
			const decryptedSk = decrypt(encryptedSk);
			const rawVkey = hydraVerificationKeyRawHex(deriveHydraVerificationKeyCborHex(decryptedSk));
			participantPartyKeys.push(rawVkey);
			if (stableHydraSigningKeyEnvelope === null) {
				stableHydraSigningKeyEnvelope = decryptedSk;
				stableHydraPartyVkey = rawVkey;
			}
		} catch (error) {
			logger.warn('Could not derive Hydra party verification key from local participant key', {
				hotWalletId: hotWallet.id,
				error,
			});
		}
	}
	if (stableHydraSigningKeyEnvelope === null || stableHydraPartyVkey === null) {
		const generated = generateHydraSigningKeyEnvelope();
		stableHydraSigningKeyEnvelope = generated.signingKeyEnvelope;
		stableHydraPartyVkey = generated.verificationKeyRawHex;
	}
	const hydraSigningKeyEncrypted = encrypt(stableHydraSigningKeyEnvelope);

	let exchainWalletId = input.exchainWalletId ?? null;
	let mandateEnglish: string | null = null;
	if (input.register != null) {
		const { EXCHAIN_COSIGN_URL, EXCHAIN_NODE_TOKEN, EXCHAIN_NODE_ID, EXCHAIN_ORG_ID } = CONFIG;
		if (EXCHAIN_COSIGN_URL == null || EXCHAIN_NODE_TOKEN == null || EXCHAIN_NODE_ID == null || EXCHAIN_ORG_ID == null) {
			throw createHttpError(503, 'Exchain co-signing is not configured on this node');
		}
		if (BigInt(input.register.mandate.daily) !== governedLimit) {
			throw createHttpError(
				400,
				`The mandate's daily limit must equal the wallet's on-chain period limit for ${input.governedAsset} (${governedLimit})`,
			);
		}
		const hydraParties = [
			...new Set([stableHydraPartyVkey, ...(input.register.hydraParties ?? []), ...participantPartyKeys]),
		].slice(0, 16);
		try {
			const registered = await registerGuardedWalletWithExchain({
				baseUrl: EXCHAIN_COSIGN_URL,
				token: EXCHAIN_NODE_TOKEN,
				nodeId: EXCHAIN_NODE_ID,
				orgId: EXCHAIN_ORG_ID,
				wallet: { ...params, scriptAddress: state.scriptAddress, policyId: state.policyId },
				agentVkhs: [state.agentVkh],
				escrowAddresses: [hotWallet.PaymentSource.smartContractAddress],
				mandate: input.register.mandate,
				governedAsset: input.governedAsset,
				// Real purchases name registered agents, so Exchain may check them against the registry.
				registryGate: true,
				hydraParties: hydraParties.length > 0 ? hydraParties : undefined,
			});
			exchainWalletId = registered.walletId;
			mandateEnglish = registered.mandateEnglish;
		} catch (error) {
			if (!(error instanceof ExchainRegistrationError)) throw error;
			logger.warn('Exchain refused a guarded wallet registration', { hotWalletId: hotWallet.id, status: error.status });
			throw createHttpError(502, error.message);
		}
	}

	try {
		const record = await retryOnSerializationConflict(
			() =>
				prisma.$transaction(
					async (tx) => {
						// The batch tick reads GuardedWallet and locks the hot wallet in one Serializable
						// transaction. Writing the same row here makes one of the two abort, so a tick can
						// never lock the wallet as unguarded after this attach commits.
						const fenced = await tx.hotWallet.updateMany({
							where: { id: hotWallet.id, deletedAt: null, lockedAt: null, pendingTransactionId: null },
							data: { updatedAt: new Date() },
						});
						if (fenced.count === 0) throw hotWalletBusyError();
						return tx.guardedWallet.create({
							data: {
								hotWalletId: hotWallet.id,
								ownerAddress: input.ownerAddress,
								quorumVkhs: input.quorumVkhs,
								threshold: input.threshold,
								stateTokenName: input.stateTokenName,
								scriptAddress: state.scriptAddress,
								policyId: state.policyId,
								exchainWalletId,
								governedAsset: input.governedAsset,
								hydraPartyVkey: stableHydraPartyVkey,
								hydraSigningKeyEncrypted,
							},
						});
					},
					{ isolationLevel: 'Serializable', maxWait: ATTACH_TX_TIMEOUT_MS, timeout: ATTACH_TX_TIMEOUT_MS },
				),
			{ label: 'guarded-wallet-attach' },
		);
		return { ...toPublicGuardedWalletRecord(record), mandateEnglish };
	} catch (error) {
		if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
			throw createHttpError(409, 'This hot wallet is already guarded');
		}
		throw error;
	}
}

export async function getGuardedWallet(
	hotWalletId: string,
	scope: Scope,
): Promise<z.infer<typeof getGuardedWalletSchemaOutput>> {
	const hotWallet = await loadPurchasingHotWallet(hotWalletId, scope);
	const guarded = hotWallet.GuardedWallet;
	if (guarded == null) return { guardedWallet: null, chain: null, chainError: null };
	try {
		const state = await inspectGuardedWallet(
			{
				ownerAddress: guarded.ownerAddress,
				quorumVkhs: guarded.quorumVkhs,
				threshold: guarded.threshold,
				stateTokenName: guarded.stateTokenName,
				network: convertNetwork(hotWallet.PaymentSource.network),
			},
			hotWallet.PaymentSource.PaymentSourceConfig.rpcProviderApiKey,
		);
		return {
			guardedWallet: toPublicGuardedWalletRecord(guarded),
			chain: {
				lovelace: state.lovelace.toString(),
				periodLimitLovelace: state.periodLimitLovelace.toString(),
				spentInPeriodLovelace: state.spentInPeriodLovelace.toString(),
				periodStart: new Date(Number(state.periodStartMs)),
				periodLengthMs: state.periodLengthMs.toString(),
				minBalanceLovelace: state.minBalanceLovelace.toString(),
				assets: assetsView(state),
			},
			chainError: null,
		};
	} catch (error) {
		return { guardedWallet: toPublicGuardedWalletRecord(guarded), chain: null, chainError: describeChainError(error) };
	}
}

/** The Exchain wallet id registered for a guarded hot wallet, or null. */
export async function exchainWalletIdFor(hotWalletId: string, scope: Scope): Promise<string | null> {
	const hotWallet = await loadPurchasingHotWallet(hotWalletId, scope);
	return hotWallet.GuardedWallet?.exchainWalletId ?? null;
}
