import { prisma } from '@masumi/payment-core/db';
import { logger } from '@masumi/payment-core/logger';
import { z } from '@masumi/payment-core/zod';
import { getPaymentScriptFromPaymentSourceV2 } from '@masumi/payment-source-v2';
import { deriveHydraVerificationKeyCborHex, hydraVerificationKeyRawHex } from '@/lib/hydra/hydra/keys';
import { getHydraConnectionManager } from '@/services/hydra-connection-manager/hydra-connection-manager.service';
import { decrypt } from '@/utils/security/encryption';
import { generateHash } from '@/utils/crypto';
import { disputeHeaders, evidenceTargets, type EvidenceTarget } from './destination';
import { signWithLocalWallet } from './signing';

function scopedHead({ network, smartContractAddress }: EvidenceTarget) {
	return {
		initTxHash: { not: null },
		headIdentifier: { not: null },
		HydraRelation: {
			network,
			LocalHotWallet: {
				deletedAt: null,
				PaymentSource: {
					network,
					smartContractAddress,
					paymentSourceType: 'Web3CardanoV2' as const,
					deletedAt: null,
					disableSyncAt: null,
				},
			},
		},
	};
}

async function notify(target: EvidenceTarget, body: object, expected: 'bound' | 'recorded') {
	const response = await fetch(target.origin + '/api/v1/disputed-payment/decision', {
		method: 'POST',
		redirect: 'error',
		headers: disputeHeaders(target),
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(20_000),
	});
	if (response.status !== 200) {
		await response.body?.cancel();
		return false;
	}
	return z.object({ [expected]: z.literal(true) }).safeParse(await response.json()).success;
}

async function bind(target: EvidenceTarget, id: string) {
	const head = await prisma.hydraHead.findFirst({
		where: { id, ...scopedHead(target), status: 'Open', isEnabled: true, isClosing: false },
		select: {
			headIdentifier: true,
			initTxHash: true,
			LocalParticipant: {
				select: { walletId: true, cardanoVkey: true, HydraSecretKey: { select: { hydraSK: true } } },
			},
			HydraRelation: {
				select: {
					LocalHotWallet: { include: { Secret: true, PaymentSource: { include: { AdminWallets: true } } } },
				},
			},
		},
	});
	const node = getHydraConnectionManager().getNode(id);
	if (
		!head?.headIdentifier ||
		!head.LocalParticipant ||
		!node?.hasVerifiedPinnedSessions ||
		node.expectedHeadId !== head.headIdentifier
	)
		return false;
	const local = head.HydraRelation.LocalHotWallet;
	if (local.id !== head.LocalParticipant.walletId || local.type === 'Funding') return false;
	const { verifyPersistedHydraHeadOnChain } = await import('@/routes/api/hydra/head');
	const verified = await verifyPersistedHydraHeadOnChain(id, { persist: false });
	if (verified.headIdentifier !== head.headIdentifier || verified.initTxHash !== head.initTxHash) return false;
	const { smartContractAddress } = await getPaymentScriptFromPaymentSourceV2(local.PaymentSource);
	if (smartContractAddress !== target.smartContractAddress) return false;
	const { network } = target;
	const { walletAddress } = local;
	const { headIdentifier } = head;
	const role = local.type === 'Purchasing' ? 'buyer' : 'seller';
	const hydraKey = hydraVerificationKeyRawHex(
		deriveHydraVerificationKeyCborHex(decrypt(head.LocalParticipant.HydraSecretKey.hydraSK)),
	);
	const cardanoKeyHash = head.LocalParticipant.cardanoVkey;
	const validUntil = Date.now() + 120000;
	const hash = generateHash(
		JSON.stringify([
			'masumi-head-binding-v1',
			network,
			smartContractAddress,
			headIdentifier,
			walletAddress,
			role,
			hydraKey,
			cardanoKeyHash,
			validUntil,
		]),
	);
	const proof = await signWithLocalWallet(network, walletAddress, local.Secret.encryptedMnemonic, hash);
	return await notify(
		target,
		{
			action: 'bind',
			network,
			smartContractAddress,
			headIdentifier,
			walletAddress,
			role,
			hydraKey,
			cardanoKeyHash,
			validUntil,
			proof,
		},
		'bound',
	);
}

// The dashboard persists each binding. Refresh after restart or every six
// hours, and rotate failed heads behind the ones that have never been tried.
const nextBinding = new Map<string, number>();
async function publishBindings(target: EvidenceTarget) {
	const heads = await prisma.hydraHead.findMany({
		where: { ...scopedHead(target), status: 'Open', isEnabled: true, isClosing: false },
		select: { id: true },
	});
	const key = (id: string) => target.origin + '|' + target.network + '|' + target.smartContractAddress + '|' + id;
	const due = (head: { id: string }) => nextBinding.get(key(head.id)) ?? 0;
	for (const { id } of heads
		.filter((head) => due(head) <= Date.now())
		.sort((a, b) => due(a) - due(b))
		.slice(0, 10)) {
		let sent = false;
		try {
			sent = await bind(target, id);
		} catch {
			logger.warn('Could not bind Hydra dispute wallet, will retry', { hydraHeadId: id });
		}
		nextBinding.set(key(id), Date.now() + (sent ? 21600000 : 30000));
	}
}

async function publishReceipts(target: EvidenceTarget) {
	const due = await prisma.hydraDisputeReceipt.findMany({
		where: { deliveredAt: null, nextAttemptAt: { lte: new Date() }, HydraHead: scopedHead(target) },
		include: {
			HydraHead: {
				select: {
					headIdentifier: true,
					HydraRelation: {
						select: {
							LocalHotWallet: { include: { Secret: true, PaymentSource: { include: { AdminWallets: true } } } },
						},
					},
				},
			},
		},
		orderBy: { nextAttemptAt: 'asc' },
		take: 10,
	});
	for (const { hydraHeadId, blockchainIdentifier, resolvedTxHash, HydraHead: head, nextAttemptAt } of due) {
		const { headIdentifier } = head;
		if (!headIdentifier) continue;
		const key = { hydraHeadId, blockchainIdentifier, resolvedTxHash, deliveredAt: null };
		const retry = new Date(Date.now() + 120000);
		const claim = await prisma.hydraDisputeReceipt.updateMany({
			where: { ...key, nextAttemptAt },
			data: { nextAttemptAt: retry },
		});
		if (!claim.count) continue;
		try {
			const local = head.HydraRelation.LocalHotWallet;
			const { smartContractAddress } = await getPaymentScriptFromPaymentSourceV2(local.PaymentSource);
			if (smartContractAddress !== target.smartContractAddress || local.type === 'Funding') continue;
			const { walletAddress } = local;
			const { network } = target;
			const validUntil = Date.now() + 120000;
			const hash = generateHash(
				JSON.stringify([
					'masumi-settled-v1',
					network,
					smartContractAddress,
					headIdentifier,
					blockchainIdentifier,
					resolvedTxHash,
					walletAddress,
					validUntil,
				]),
			);
			const proof = await signWithLocalWallet(network, walletAddress, local.Secret.encryptedMnemonic, hash);
			if (
				await notify(
					target,
					{
						action: 'settled',
						network,
						smartContractAddress,
						headIdentifier,
						blockchainIdentifier,
						resolvedTxHash,
						walletAddress,
						validUntil,
						proof,
					},
					'recorded',
				)
			) {
				await prisma.hydraDisputeReceipt.updateMany({
					where: { ...key, nextAttemptAt: retry },
					data: { deliveredAt: new Date() },
				});
			}
		} catch {
			logger.warn('Could not deliver Hydra settlement receipt, will retry', { hydraHeadId });
		}
	}
}

export async function publishDisputeNotifications() {
	for (const [key, due] of nextBinding) if (due < Date.now() - 86400000) nextBinding.delete(key);
	for (const target of evidenceTargets()) {
		await publishBindings(target);
		await publishReceipts(target);
	}
}
