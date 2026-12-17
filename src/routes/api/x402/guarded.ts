import {
	adminAuthenticatedEndpointFactory,
	readAuthenticatedEndpointFactory,
	type AuthContext,
} from '@masumi/payment-core/auth';
import { z } from '@masumi/payment-core/zod';
import {
	detachX402GuardedWallet,
	fetchX402ExchainSigners,
	getX402GuardedWallet,
	getX402GuardedWalletFees,
	registerX402GuardedWallet,
	settleX402GuardedWalletFees,
	type ExchainX402TypedData,
} from '@masumi/payment-source-x402';
import {
	detachX402GuardedWalletInputSchema,
	detachX402GuardedWalletOutputSchema,
	getX402GuardedWalletInputSchema,
	getX402GuardedWalletOutputSchema,
	registerX402GuardedWalletInputSchema,
	registerX402GuardedWalletOutputSchema,
	settleX402GuardedFeesInputSchema,
	x402ExchainSignersOutputSchema,
	x402GuardedFeesOutputSchema,
} from './guarded-schemas';

function x402OwnerScope(ctx: AuthContext): { scope: string | null; walletScopeIds: string[] | null } {
	return ctx.canAdmin
		? { scope: null, walletScopeIds: null }
		: { scope: ctx.id, walletScopeIds: ctx.x402WalletScopeIds };
}

function x402NetworkLimit(ctx: AuthContext): string[] | null {
	return ctx.canAdmin ? null : ctx.caip2NetworkLimit;
}

export const getX402ExchainSignersGet = adminAuthenticatedEndpointFactory.build({
	method: 'get',
	input: z.object({}),
	output: x402ExchainSignersOutputSchema,
	handler: async () => fetchX402ExchainSigners(),
});

export const getX402GuardedWalletGet = readAuthenticatedEndpointFactory.build({
	method: 'get',
	input: getX402GuardedWalletInputSchema,
	output: getX402GuardedWalletOutputSchema,
	handler: async ({ input, ctx }: { input: z.infer<typeof getX402GuardedWalletInputSchema>; ctx: AuthContext }) => ({
		guardedWallet: await getX402GuardedWallet(input.evmWalletId, x402OwnerScope(ctx), x402NetworkLimit(ctx)),
	}),
});

export const registerX402GuardedWalletPost = adminAuthenticatedEndpointFactory.build({
	method: 'post',
	input: registerX402GuardedWalletInputSchema,
	output: registerX402GuardedWalletOutputSchema,
	handler: async ({ input }: { input: z.infer<typeof registerX402GuardedWalletInputSchema> }) =>
		registerX402GuardedWallet(input),
});

export const detachX402GuardedWalletDelete = adminAuthenticatedEndpointFactory.build({
	method: 'delete',
	input: detachX402GuardedWalletInputSchema,
	output: detachX402GuardedWalletOutputSchema,
	handler: async ({ input }: { input: z.infer<typeof detachX402GuardedWalletInputSchema> }) =>
		detachX402GuardedWallet(input.evmWalletId),
});

export const getX402GuardedWalletFeesGet = adminAuthenticatedEndpointFactory.build({
	method: 'get',
	input: getX402GuardedWalletInputSchema,
	output: x402GuardedFeesOutputSchema,
	handler: async ({ input }: { input: z.infer<typeof getX402GuardedWalletInputSchema> }) =>
		getX402GuardedWalletFees(input.evmWalletId),
});

export const settleX402GuardedWalletFeesPost = adminAuthenticatedEndpointFactory.build({
	method: 'post',
	input: settleX402GuardedFeesInputSchema,
	output: x402GuardedFeesOutputSchema,
	handler: async ({ input }: { input: z.infer<typeof settleX402GuardedFeesInputSchema> }) =>
		settleX402GuardedWalletFees(input.evmWalletId, input.typedData as ExchainX402TypedData),
});
