import { z } from '@masumi/payment-core/zod';
import {
	postWalletSchemaInput,
	postWalletSchemaOutput,
	getWalletSchemaInput,
	getWalletSchemaOutput,
	getWalletListSchemaInput,
	getWalletListSchemaOutput,
	patchWalletSchemaInput,
	patchWalletSchemaOutput,
} from '@/routes/api/wallet/schemas';
import {
	deleteWalletLowBalanceRuleSchemaInput,
	deleteWalletLowBalanceRuleSchemaOutput,
	getWalletLowBalanceRulesSchemaInput,
	getWalletLowBalanceRulesSchemaOutput,
	patchWalletLowBalanceRuleSchemaInput,
	patchWalletLowBalanceRuleSchemaOutput,
	postWalletLowBalanceRuleSchemaInput,
	postWalletLowBalanceRuleSchemaOutput,
} from '@/routes/api/wallet/low-balance';
import {
	createWalletBodyExample,
	createWalletLowBalanceRuleBodyExample,
	createWalletResponseExample,
	deleteWalletLowBalanceRuleBodyExample,
	getWalletQueryExample,
	listWalletsQueryExample,
	listWalletsResponseExample,
	getWalletLowBalanceRulesQueryExample,
	updateWalletLowBalanceRuleBodyExample,
	updateWalletBodyExample,
	walletExample,
	walletLowBalanceRuleExample,
} from '@/routes/api/wallet/examples';
import { successResponse, type SwaggerRegistrarContext } from '../shared';
export function registerWalletPaths({ registry, apiKeyAuth }: SwaggerRegistrarContext) {
	registry.registerPath({
		method: 'get',
		path: '/wallet',
		description: 'Gets wallet status',
		summary: 'Get information about a wallet. (admin access required)',
		tags: ['wallet'],
		security: [{ [apiKeyAuth.name]: [] }],
		request: {
			query: getWalletSchemaInput.openapi({ example: getWalletQueryExample }),
		},
		responses: {
			200: {
				description: 'Wallet status',
				content: {
					'application/json': {
						schema: z.object({ status: z.string(), data: getWalletSchemaOutput }).openapi({
							example: {
								status: 'Success',
								data: walletExample,
							},
						}),
					},
				},
			},
		},
	});

	registry.registerPath({
		method: 'get',
		path: '/wallet/list',
		description:
			'Lists hot wallets across payment sources with cursor-based pagination. searchQuery applies before pagination, so a wallet beyond the first page is still found.',
		summary:
			'List hot wallets, optionally filtered or searched by payment source, type and free text. (read access required)',
		tags: ['wallet'],
		security: [{ [apiKeyAuth.name]: [] }],
		request: {
			query: getWalletListSchemaInput.openapi({ example: listWalletsQueryExample }),
		},
		responses: {
			200: successResponse('Paginated list of hot wallets', getWalletListSchemaOutput, listWalletsResponseExample),
		},
	});

	registry.registerPath({
		method: 'post',
		path: '/wallet',
		description: 'Creates a wallet, it will not be saved in the database, please ensure to remember the mnemonic',
		summary: 'Create a new wallet. (admin access required)',
		tags: ['wallet'],
		security: [{ [apiKeyAuth.name]: [] }],
		request: {
			body: {
				description: '',
				content: {
					'application/json': {
						schema: postWalletSchemaInput.openapi({ example: createWalletBodyExample }),
					},
				},
			},
		},
		responses: { 200: successResponse('Wallet created', postWalletSchemaOutput, createWalletResponseExample) },
	});

	registry.registerPath({
		method: 'patch',
		path: '/wallet',
		description: 'Updates a wallet',
		summary: 'Update a wallet. (admin access required)',
		tags: ['wallet'],
		security: [{ [apiKeyAuth.name]: [] }],
		request: {
			body: {
				description: '',
				content: {
					'application/json': {
						schema: patchWalletSchemaInput.openapi({ example: updateWalletBodyExample }),
					},
				},
			},
		},
		responses: {
			200: successResponse('Wallet updated', patchWalletSchemaOutput, walletExample),
			404: {
				description: 'Wallet not found',
			},
		},
	});

	registry.registerPath({
		method: 'get',
		path: '/wallet/low-balance',
		description: 'Lists low-balance monitoring rules for wallets',
		summary: 'List wallet low-balance rules. (admin access required)',
		tags: ['wallet'],
		security: [{ [apiKeyAuth.name]: [] }],
		request: {
			query: getWalletLowBalanceRulesSchemaInput.openapi({ example: getWalletLowBalanceRulesQueryExample }),
		},
		responses: {
			200: successResponse('Wallet low-balance rules', getWalletLowBalanceRulesSchemaOutput, {
				Rules: [walletLowBalanceRuleExample],
			}),
		},
	});

	registry.registerPath({
		method: 'post',
		path: '/wallet/low-balance',
		description: 'Creates a wallet low-balance monitoring rule',
		summary: 'Create a wallet low-balance rule. (admin access required)',
		tags: ['wallet'],
		security: [{ [apiKeyAuth.name]: [] }],
		request: {
			body: {
				description: 'Low-balance rule to create',
				content: {
					'application/json': {
						schema: postWalletLowBalanceRuleSchemaInput.openapi({
							example: createWalletLowBalanceRuleBodyExample,
						}),
					},
				},
			},
		},
		responses: {
			200: successResponse(
				'Wallet low-balance rule created',
				postWalletLowBalanceRuleSchemaOutput,
				walletLowBalanceRuleExample,
			),
			400: {
				description: 'Invalid asset unit or auto top-up configuration',
			},
			404: {
				description: 'Wallet not found',
			},
			409: {
				description: 'Low-balance rule already exists for this wallet and asset',
			},
		},
	});

	registry.registerPath({
		method: 'patch',
		path: '/wallet/low-balance',
		description: 'Updates a wallet low-balance monitoring rule',
		summary: 'Update a wallet low-balance rule. (admin access required)',
		tags: ['wallet'],
		security: [{ [apiKeyAuth.name]: [] }],
		request: {
			body: {
				description: 'Low-balance rule update',
				content: {
					'application/json': {
						schema: patchWalletLowBalanceRuleSchemaInput.openapi({
							example: updateWalletLowBalanceRuleBodyExample,
						}),
					},
				},
			},
		},
		responses: {
			200: successResponse('Wallet low-balance rule updated', patchWalletLowBalanceRuleSchemaOutput, {
				...walletLowBalanceRuleExample,
				thresholdAmount: '7000000',
			}),
			400: {
				description: 'No changes were requested, or the auto top-up configuration is invalid',
			},
			404: {
				description: 'Low-balance rule not found',
			},
		},
	});

	registry.registerPath({
		method: 'delete',
		path: '/wallet/low-balance',
		description: 'Deletes a wallet low-balance monitoring rule',
		summary: 'Delete a wallet low-balance rule. (admin access required)',
		tags: ['wallet'],
		security: [{ [apiKeyAuth.name]: [] }],
		request: {
			body: {
				description: 'Low-balance rule to delete',
				content: {
					'application/json': {
						schema: deleteWalletLowBalanceRuleSchemaInput.openapi({
							example: deleteWalletLowBalanceRuleBodyExample,
						}),
					},
				},
			},
		},
		responses: {
			200: successResponse('Wallet low-balance rule deleted', deleteWalletLowBalanceRuleSchemaOutput, {
				ruleId: 'low_balance_rule_id',
				deletedAt: new Date(1713636260),
			}),
			404: {
				description: 'Low-balance rule not found',
			},
		},
	});
}
