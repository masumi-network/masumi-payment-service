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
} from '@/routes/api/x402/guarded-schemas';
import { successResponse, type SwaggerRegistrarContext } from '@/utils/generator/swagger-generator/shared';

const signersExample = {
	network: 'preprod',
	chainId: 84532,
	chainIds: [84532, 11155111],
	signers: [{ address: '0x2059324c090f6903a3dea3d7076549929c09a536', member: 'software' }],
	safe: {
		version: '1.4.1',
		singleton: '0x29fcb43b46531bca003ddc8fcb67ffe91900c762',
		proxyFactory: '0x4e1dcf7ad4e460cfd30791ccc4f9c8a4f820ec67',
		fallbackHandler: '0xfd0732dc9e303f09fcef3a7388ad10a83459ec99',
		multiSendCallOnly: '0xa83c336b20401af773b6219ba5027174338d1836',
		permit2: '0x000000000022d473030f116ddee9f6b43ac78ba3',
	},
};

const guardedWalletExample = {
	id: 'cmguarded0000000000000001',
	createdAt: '2026-12-16T18:00:00.000Z',
	updatedAt: '2026-12-16T18:00:00.000Z',
	evmWalletId: 'cmwallet00000000000000001',
	exchainWalletId: 'wal_01M53M3ZNQQ4DDNPE4262QAZ28',
	safeAddress: '0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe',
	ownerAddress: '0x3333333333333333333333333333333333333333',
	owners: ['0x4a62316623ad457f02cdc5d997ded67a383ec569', '0x2059324c090f6903a3dea3d7076549929c09a536'],
	shadow: false,
	governedAssets: ['eip155:84532/erc20:0x036cbd53842c5426634e7929541ec2318f3dcf7e'],
	constitutionId: '477f981f3a1edbdc1fa7cbc46f78feea3fed2c693b116fb4dc6b0acf5794f541',
	mandateEnglish: 'No single payment above 1 USDC.',
	saltNonce: null,
};

const feesExample = {
	walletId: 'wal_01M53M3ZNQQ4DDNPE4262QAZ28',
	charged: true,
	bps: 50,
	settleAt: '1000000',
	payTo: '0xfee0000000000000000000000000000000000fee',
	accrued: '1000005',
	pending: '0',
	paid: '0',
	due: '1000005',
	settlements: [],
};

export function registerX402GuardedPaths({ registry, apiKeyAuth }: SwaggerRegistrarContext) {
	const secured = [{ [apiKeyAuth.name]: [] }];

	registry.registerPath({
		method: 'get',
		path: '/x402/exchain/signers',
		description: 'Reads Exchain enclave signer addresses, supported EVM chain ids, and Safe v1.4.1 contract addresses.',
		summary: 'Get Exchain x402 signers and Safe contracts. (admin access required)',
		tags: ['x402'],
		security: secured,
		responses: {
			200: successResponse(
				'Exchain x402 signers and Safe configuration',
				x402ExchainSignersOutputSchema,
				signersExample,
			),
		},
	});

	registry.registerPath({
		method: 'get',
		path: '/x402/wallets/guarded',
		description: 'Reads the Exchain guarded Safe v1.4.1 configuration attached to a managed EVM Purchasing wallet.',
		summary: 'Get guarded Exchain Safe for an x402 wallet. (read access required; owner and network scoped)',
		tags: ['x402'],
		security: secured,
		request: { query: getX402GuardedWalletInputSchema },
		responses: {
			200: successResponse('Guarded x402 wallet configuration', getX402GuardedWalletOutputSchema, {
				guardedWallet: guardedWalletExample,
			}),
		},
	});

	registry.registerPath({
		method: 'post',
		path: '/x402/wallets/guarded',
		description:
			'Registers a managed EVM Purchasing wallet with Exchain as a guarded Safe v1.4.1 wallet. Returns owner_signature_required with the consent message if ownerSignature was omitted, not_deployed with deployment calldata if Exchain cannot deploy the Safe, or registered once persisted.',
		summary: 'Register an x402 wallet with an Exchain guarded Safe. (admin access required)',
		tags: ['x402'],
		security: secured,
		request: {
			body: {
				description: 'Exchain x402 Safe registration parameters',
				content: { 'application/json': { schema: registerX402GuardedWalletInputSchema } },
			},
		},
		responses: {
			200: successResponse('Guarded Safe registration result or challenge', registerX402GuardedWalletOutputSchema, {
				status: 'registered',
				guardedWallet: guardedWalletExample,
			}),
		},
	});

	registry.registerPath({
		method: 'delete',
		path: '/x402/wallets/guarded',
		description: 'Detaches the local guarded Exchain Safe binding from a managed EVM wallet.',
		summary: 'Detach guarded Exchain Safe from an x402 wallet. (admin access required)',
		tags: ['x402'],
		security: secured,
		request: {
			body: {
				description: 'Wallet id to detach',
				content: { 'application/json': { schema: detachX402GuardedWalletInputSchema } },
			},
		},
		responses: {
			200: successResponse('Guarded Safe detached', detachX402GuardedWalletOutputSchema, {
				evmWalletId: 'cmwallet00000000000000001',
			}),
		},
	});

	registry.registerPath({
		method: 'get',
		path: '/x402/wallets/guarded/fees',
		description: 'Reads accrued, pending, paid, and due Exchain co-signing fees for a guarded x402 wallet.',
		summary: 'Get Exchain fees for a guarded x402 wallet. (admin access required)',
		tags: ['x402'],
		security: secured,
		request: { query: getX402GuardedWalletInputSchema },
		responses: {
			200: successResponse('Guarded x402 wallet fee status', x402GuardedFeesOutputSchema, feesExample),
		},
	});

	registry.registerPath({
		method: 'post',
		path: '/x402/wallets/guarded/fees',
		description:
			'Signs a fee settlement authorization (returned by Exchain 402 fee_due) with the managed agent EOA and submits it to Exchain /v1/x402/fees.',
		summary: 'Settle due Exchain fees for a guarded x402 wallet. (admin access required)',
		tags: ['x402'],
		security: secured,
		request: {
			body: {
				description: 'Fee settlement typedData returned by Exchain 402 fee_due',
				content: { 'application/json': { schema: settleX402GuardedFeesInputSchema } },
			},
		},
		responses: {
			200: successResponse('Updated Exchain fee status', x402GuardedFeesOutputSchema, feesExample),
		},
	});
}
