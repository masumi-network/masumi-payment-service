import { Network } from '@masumi/payment-core/db';
import { z } from '@masumi/payment-core/zod';
import { decisionSchema } from '@/services/dispute-disclosure/decision';

export const requestInput = z.object({
	network: z.nativeEnum(Network),
	blockchainIdentifier: z.string().min(1).max(8000),
});
export const decisionInput = requestInput.extend({ party: z.enum(['buyer', 'seller']) });
export const relayInput = decisionInput.extend({ decision: decisionSchema });
export const observationInput = requestInput.extend({
	smartContractAddress: z.string().min(1).max(250),
	headIdentifier: z.string().min(1).max(256),
});
export const observationOutput = z.union([
	z.object({
		txHash: z.string(),
		outputIndex: z.number().int(),
		address: z.string(),
		inlineDatum: z.string(),
		amount: z.array(z.object({ unit: z.string(), quantity: z.string() })),
	}),
	z.object({ resolvedTxHash: z.string() }),
	z.object({ fanoutTxHash: z.string(), inputHash: z.string(), resultHash: z.string() }),
]);
export const pendingSchema = z.object({
	evidenceDueAt: z.string().nullable(),
	evidenceReceivedAt: z.string().nullable(),
	decision: decisionSchema.nullable(),
});
const amounts = z.array(z.object({ unit: z.string(), amount: z.string() }));
export const decisionOutput = z.union([
	pendingSchema.extend({ status: z.literal('disputed') }),
	z.object({ status: z.literal('settled'), resolvedTxHash: z.string(), buyerValue: amounts, sellerValue: amounts }),
]);
export const relayOutput = z.object({ txHash: z.string() });
