import { type AuthContext, checkIsAllowedNetworkOrThrowUnauthorized } from '@masumi/payment-core/auth';
import { prisma } from '@masumi/payment-core/db';
import { type z } from '@masumi/payment-core/zod';
import { getPaymentScriptFromPaymentSourceV2 } from '@masumi/payment-source-v2';
import createHttpError from 'http-errors';
import { type decisionInput, pendingSchema } from '@/routes/api/dispute-disclosure/schemas';
import { disputeMessageHash } from './signing';
import { buildDisputeProof } from './hydra-proof';
import { generateOfflineWallet } from '@/utils/generator/wallet-generator';
import { decrypt } from '@/utils/security/encryption';
import { buildWalletScopeFilter } from '@/utils/shared/wallet-scope';
import { type Decision, verifyDecision } from './decision';
import { disputeHeaders, evidenceTargets } from './destination';
import { confirmedDispute } from './observation';

type PartyInput = z.infer<typeof decisionInput>;
type Command = { action: 'request' | 'query' } | { action: 'relay'; decision: Decision };

const include = {
	CurrentTransaction: { include: { HydraHead: true } },
	PaymentSource: { include: { AdminWallets: true } },
	TransactionHistory: {
		where: { layer: 'L2', status: 'Confirmed', newOnChainState: 'DisputedWithdrawn', txHash: { not: null } },
		select: { txHash: true },
		take: 2,
	},
	WithdrawnForBuyer: true,
	WithdrawnForSeller: true,
} as const;

async function partyRequest(ctx: AuthContext, input: PartyInput) {
	await checkIsAllowedNetworkOrThrowUnauthorized(ctx.networkLimit, input.network);
	const where = {
		blockchainIdentifier: input.blockchainIdentifier,
		PaymentSource: { network: input.network, paymentSourceType: 'Web3CardanoV2' as const, deletedAt: null },
		...buildWalletScopeFilter(ctx.walletScopeIds),
		...(!ctx.canAdmin ? { requestedById: ctx.id } : {}),
	};
	const row =
		input.party === 'buyer'
			? await prisma.purchaseRequest.findUnique({ where, include })
			: await prisma.paymentRequest.findUnique({ where, include });
	if (!row) throw createHttpError(404, 'Party request not found');
	if (row.unresolvedHydraTerminalTxHash) throw createHttpError(409, 'Waiting for a confirmed dispute or settlement');
	return row;
}

export async function partyDecision(ctx: AuthContext, input: PartyInput, command: Command) {
	const row = await partyRequest(ctx, input);
	const current = row.CurrentTransaction;
	if (row.onChainState === 'DisputedWithdrawn') {
		// Final handoff disconnects the terminal CurrentTransaction and retains
		// the confirmed transition in history.
		const resolvedTxHash =
			current?.status === 'Confirmed'
				? current.txHash
				: !current && row.TransactionHistory.length === 1
					? row.TransactionHistory[0].txHash
					: null;
		if (!resolvedTxHash) throw createHttpError(409, 'Waiting for a confirmed settlement');
		const amounts = (values: typeof row.WithdrawnForBuyer) =>
			values.map((v) => ({ unit: v.unit, amount: v.amount.toString() }));
		return {
			status: 'settled' as const,
			resolvedTxHash,
			buyerValue: amounts(row.WithdrawnForBuyer),
			sellerValue: amounts(row.WithdrawnForSeller),
		};
	}
	if (!current?.txHash || current.status !== 'Confirmed') throw createHttpError(409, 'Waiting for a confirmed dispute');
	const disputeTxHash = current.txHash;
	if (row.onChainState !== 'Disputed' || !row.resultHash || !row.smartContractWalletId)
		throw createHttpError(409, 'Confirmed disputed payment required');
	const source = row.PaymentSource;
	const { script, smartContractAddress } = await getPaymentScriptFromPaymentSourceV2(source);
	if (smartContractAddress !== source.smartContractAddress) throw createHttpError(409, 'Admin configuration mismatch');
	const observed = current.layer === 'L2' ? await confirmedDispute(row) : null;
	if (!observed && row.currentHydraUtxoTxHash) throw createHttpError(409, 'Ambiguous dispute layer');
	const local = await prisma.hotWallet.findUnique({
		where: { id: row.smartContractWalletId, deletedAt: null, paymentSourceId: source.id },
		include: { Secret: true },
	});
	if (!local) throw createHttpError(409, 'Party wallet unavailable');
	const { network, blockchainIdentifier } = input;
	const wallet = generateOfflineWallet(network, decrypt(local.Secret.encryptedMnemonic).split(' '));
	const walletAddress = local.walletAddress;
	if (
		(await wallet.getUnusedAddresses())[0] !== walletAddress ||
		(observed &&
			walletAddress !== (input.party === 'buyer' ? observed.decoded.buyerAddress : observed.decoded.sellerAddress))
	)
		throw createHttpError(409, 'Party wallet mismatch');

	function validate(decision: Decision) {
		if (
			decision.ownRef.txHash !== disputeTxHash ||
			(observed && decision.ownRef.outputIndex !== observed.utxo.outputIndex) ||
			decision.pinnedResultHash !== row.resultHash ||
			!verifyDecision(decision, source)
		)
			throw createHttpError(409, 'Decision does not authorize this dispute');
	}
	if (command.action === 'relay') {
		if (!observed) throw createHttpError(409, 'A live Hydra dispute is required');
		validate(command.decision);
		const { relayDecision } = await import('./relay');
		const txHash = await relayDecision({
			network,
			wallet,
			walletAddress,
			script,
			observed,
			decision: command.decision,
		});
		return { txHash };
	}
	const target = evidenceTargets().find(
		(t) => t.network === network && t.smartContractAddress === smartContractAddress,
	);
	if (!target) throw createHttpError(409, 'No dashboard configured for this contract');
	const { action } = command;
	const headIdentifier = observed?.headIdentifier ?? current.HydraHead?.headIdentifier ?? undefined;
	const disputeOutputIndex = observed?.utxo.outputIndex;
	const hydraProof = observed ? await buildDisputeProof(network, observed) : undefined;
	const validUntil = Date.now() + 120000;
	const hash = disputeMessageHash({
		action,
		network,
		smartContractAddress,
		blockchainIdentifier,
		disputeTxHash,
		headIdentifier,
		disputeOutputIndex,
		validUntil,
		hydraProof,
	});
	const proof = await wallet.signData(hash, walletAddress);
	const response = await fetch(target.origin + '/api/v1/disputed-payment/decision', {
		method: 'POST',
		redirect: 'error',
		signal: AbortSignal.timeout(20000),
		headers: disputeHeaders(target),
		body: JSON.stringify({
			network,
			smartContractAddress,
			blockchainIdentifier,
			disputeTxHash,
			headIdentifier,
			disputeOutputIndex,
			action,
			validUntil,
			walletAddress,
			proof,
			hydraProof,
		}),
	});
	if (response.status !== 200) {
		await response.body?.cancel();
		throw createHttpError(response.status === 409 ? 409 : 502, 'Dashboard has not confirmed the dispute');
	}
	const result = pendingSchema.safeParse(await response.json());
	if (!result.success) throw createHttpError(502, 'Invalid dashboard decision');
	if (result.data.decision) validate(result.data.decision);
	return { status: 'disputed' as const, ...result.data };
}
