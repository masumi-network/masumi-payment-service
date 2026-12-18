import {
	payAuthenticatedEndpointFactory,
	checkIsAllowedNetworkOrThrowUnauthorized,
	type AuthContext,
} from '@masumi/payment-core/auth';
import { Network, OnChainState, prisma } from '@masumi/payment-core/db';
import { z } from '@masumi/payment-core/zod';
import createHttpError from 'http-errors';
import { assertWalletInScope } from '@/utils/shared/wallet-scope';
import { prepareSellerEvidence, sellerEvidenceSchema } from '@/services/dispute-disclosure/seller-evidence';

export const sellerDisclosureInput = z.object({
	network: z.nativeEnum(Network),
	blockchainIdentifier: z.string().min(1).max(8000),
	disputeEvidence: sellerEvidenceSchema,
});
export const sellerDisclosureOutput = z.object({ stored: z.literal(true) });

export const postSellerDisclosure = payAuthenticatedEndpointFactory.build({
	method: 'post',
	input: sellerDisclosureInput,
	output: sellerDisclosureOutput,
	handler: async ({ input, ctx }: { input: z.infer<typeof sellerDisclosureInput>; ctx: AuthContext }) => {
		await checkIsAllowedNetworkOrThrowUnauthorized(ctx.networkLimit, input.network);
		const payment = await prisma.paymentRequest.findUnique({
			where: {
				blockchainIdentifier: input.blockchainIdentifier,
				PaymentSource: { network: input.network, deletedAt: null },
				SmartContractWallet: { deletedAt: null },
				onChainState: { in: [OnChainState.ResultSubmitted, OnChainState.Disputed] },
			},
			include: { PaymentSource: true },
		});
		if (!payment?.resultHash) throw createHttpError(404, 'Seller payment with submitted result not found');
		assertWalletInScope(ctx.walletScopeIds, payment.smartContractWalletId);
		if (!ctx.canAdmin && payment.requestedById !== ctx.id)
			throw createHttpError(403, 'Only the seller or an admin can supply evidence');
		const data = prepareSellerEvidence(payment, payment.resultHash, input.disputeEvidence);
		await prisma.sellerDisputeEvidence.upsert({
			where: { paymentRequestId_resultHash: { paymentRequestId: payment.id, resultHash: data.resultHash } },
			create: { paymentRequestId: payment.id, ...data },
			update: { encryptedData: data.encryptedData, nextAttemptAt: new Date(), attempts: 0 },
		});
		return { stored: true as const };
	},
});
