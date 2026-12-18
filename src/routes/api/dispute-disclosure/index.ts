import {
	type AuthContext,
	checkIsAllowedNetworkOrThrowUnauthorized,
	payAuthenticatedEndpointFactory,
	readAuthenticatedEndpointFactory,
} from '@masumi/payment-core/auth';
import { prisma } from '@masumi/payment-core/db';
import { type z } from '@masumi/payment-core/zod';
import createHttpError from 'http-errors';
import { partyDecision } from '@/services/dispute-disclosure/party';
import { confirmedDispute } from '@/services/dispute-disclosure/observation';
import { buildWalletScopeFilter } from '@/utils/shared/wallet-scope';
import { postSellerDisclosure } from './seller';
import { postDisputeInputDataEndpointPost } from './input-data';
import { postDisputeResultDataEndpointPost } from './result-data';
import {
	decisionInput,
	decisionOutput,
	observationInput,
	observationOutput,
	relayInput,
	relayOutput,
	requestInput,
} from './schemas';

type Args<T extends z.ZodTypeAny> = { input: z.infer<T>; ctx: AuthContext };

const request = payAuthenticatedEndpointFactory.build({
	method: 'post',
	input: requestInput,
	output: decisionOutput,
	handler: async ({ input, ctx }: Args<typeof requestInput>) =>
		decisionOutput.parse(await partyDecision(ctx, { ...input, party: 'buyer' }, { action: 'request' })),
});
const decision = payAuthenticatedEndpointFactory.build({
	method: 'post',
	input: decisionInput,
	output: decisionOutput,
	handler: async ({ input, ctx }: Args<typeof decisionInput>) =>
		decisionOutput.parse(await partyDecision(ctx, input, { action: 'query' })),
});
const relay = payAuthenticatedEndpointFactory.build({
	method: 'post',
	input: relayInput,
	output: relayOutput,
	handler: async ({ input, ctx }: Args<typeof relayInput>) => {
		const result = await partyDecision(ctx, input, { action: 'relay', decision: input.decision });
		if (!result.txHash) throw createHttpError(409, 'Dispute already settled');
		return { txHash: result.txHash };
	},
});
const observation = readAuthenticatedEndpointFactory.build({
	method: 'post',
	input: observationInput,
	output: observationOutput,
	handler: async ({ input, ctx }: Args<typeof observationInput>) => {
		await checkIsAllowedNetworkOrThrowUnauthorized(ctx.networkLimit, input.network);
		const where = {
			...buildWalletScopeFilter(ctx.walletScopeIds),
			blockchainIdentifier: input.blockchainIdentifier,
			PaymentSource: {
				network: input.network,
				smartContractAddress: input.smartContractAddress,
				paymentSourceType: 'Web3CardanoV2' as const,
				deletedAt: null,
			},
			unresolvedHydraTerminalTxHash: null,
			OR: [
				{ CurrentTransaction: { status: 'Confirmed' as const, HydraHead: { headIdentifier: input.headIdentifier } } },
				{
					currentTransactionId: null,
					onChainState: 'DisputedWithdrawn' as const,
					TransactionHistory: {
						some: {
							HydraHead: { headIdentifier: input.headIdentifier },
							status: 'Confirmed' as const,
							layer: 'L2' as const,
							newOnChainState: 'DisputedWithdrawn' as const,
						},
					},
				},
			],
		};
		const include = {
			CurrentTransaction: { include: { HydraHead: true } },
			PaymentSource: true,
			TransactionHistory: {
				where: {
					HydraHead: { headIdentifier: input.headIdentifier },
					layer: 'L2',
					status: 'Confirmed',
					newOnChainState: 'DisputedWithdrawn',
				},
				select: { txHash: true },
				take: 2,
			},
		} as const;
		const row =
			(await prisma.purchaseRequest.findUnique({ where, include })) ??
			(await prisma.paymentRequest.findUnique({ where, include }));
		if (!row) throw createHttpError(404, 'No confirmed head dispute');
		if (row.onChainState === 'DisputedWithdrawn') {
			const resolvedTxHash =
				row.CurrentTransaction?.txHash ??
				(row.TransactionHistory.length === 1 ? row.TransactionHistory[0].txHash : null);
			if (resolvedTxHash) return { resolvedTxHash };
		}
		if (row.onChainState !== 'Disputed') throw createHttpError(409, 'Output is not disputed');
		if (
			row.layer === 'L1' &&
			row.CurrentTransaction?.layer === 'L1' &&
			row.CurrentTransaction.txHash &&
			row.resultHash
		) {
			// Only final-handoff links a confirmed L1 fanout step to this head.
			// The dashboard independently resolves its exact unspent output.
			return { fanoutTxHash: row.CurrentTransaction.txHash, inputHash: row.inputHash, resultHash: row.resultHash };
		}
		return (await confirmedDispute(row)).utxo;
	},
});
export const disclosureRoutes = {
	seller: { post: postSellerDisclosure },
	'input-data': { post: postDisputeInputDataEndpointPost },
	'result-data': { post: postDisputeResultDataEndpointPost },
	request: { post: request },
	decision: { post: decision },
	relay: { post: relay },
	observation: { post: observation },
};
