import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { PaymentRequired } from '@x402/core/types';
import * as actualViem from 'viem';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const { getAddress, recoverAddress } = actualViem;

type AsyncMock = (...args: unknown[]) => Promise<unknown>;

const AGENT_PK = `0x${'22'.repeat(32)}` as Hex;
const AGENT_ACCOUNT = privateKeyToAccount(AGENT_PK);
const SAFE_ADDRESS = getAddress('0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe');
const OWNER_ADDRESS = getAddress('0x3333333333333333333333333333333333333333');
const USDC_ADDRESS = getAddress('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
const PAYEE_ADDRESS = getAddress('0x2222222222222222222222222222222222222222');
const WALLET_ID = 'wal_01M53M3ZNQQ4DDNPE4262QAZ28';
const DECISION_ID = 'dec_01M53M3ZR1088SNXVGAJ9SFR2V';
const COMBINED_SAFE_SIG = `0x${'aa'.repeat(64)}1b${'bb'.repeat(64)}1c` as Hex;

const mockWalletFindUnique = jest.fn<AsyncMock>();
const mockNetworkFindUnique = jest.fn<AsyncMock>();
const mockGuardedFindUnique = jest.fn<AsyncMock>();
const mockGuardedCreate = jest.fn<AsyncMock>();
const mockGuardedDelete = jest.fn<AsyncMock>();
const mockAttemptCreate = jest.fn<AsyncMock>();
const mockAttemptUpdate = jest.fn<AsyncMock>();
const mockAttemptUpdateMany = jest.fn<AsyncMock>();
const mockCounterpartyUpsert = jest.fn<AsyncMock>();
const mockUnitValueFindMany = jest.fn<AsyncMock>();
const mockUnitValueUpdateMany = jest.fn<AsyncMock>();
const mockTransaction = jest.fn<AsyncMock>();
const mockGetChainId = jest.fn<() => Promise<number>>();
const mockReadContract = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.unstable_mockModule('@masumi/payment-core/config', () => ({
	CONFIG: {
		EXCHAIN_COSIGN_URL: 'https://cosign.exchain.network',
		EXCHAIN_NODE_TOKEN: 'exchain-test-token',
		EXCHAIN_NODE_ID: 'node-test',
		EXCHAIN_ORG_ID: 'org-test',
	},
}));

jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	PricingType: { Fixed: 'Fixed', Free: 'Free', Dynamic: 'Dynamic' },
	Prisma: { PrismaClientKnownRequestError: class extends Error {} },
	X402CounterpartyRole: { Payee: 'Payee', Payer: 'Payer' },
	X402EvmWalletType: { Purchasing: 'Purchasing', Selling: 'Selling' },
	X402PaymentDirection: { OutboundPayment: 'OutboundPayment', InboundSettle: 'InboundSettle' },
	X402PaymentScheme: { Exact: 'Exact' },
	X402PaymentStatus: { PaymentRequired: 'PaymentRequired', Verified: 'Verified', Failed: 'Failed', Settled: 'Settled' },
	prisma: {
		x402EvmWallet: { findUnique: mockWalletFindUnique },
		x402Network: { findUnique: mockNetworkFindUnique },
		x402GuardedWallet: {
			findUnique: mockGuardedFindUnique,
			create: mockGuardedCreate,
			delete: mockGuardedDelete,
		},
		x402PaymentAttempt: {
			create: mockAttemptCreate,
			update: mockAttemptUpdate,
			updateMany: mockAttemptUpdateMany,
		},
		x402CounterpartyWallet: { upsert: mockCounterpartyUpsert },
		unitValue: {
			findMany: mockUnitValueFindMany,
			updateMany: mockUnitValueUpdateMany,
		},
		$transaction: mockTransaction,
	},
}));

jest.unstable_mockModule('@masumi/payment-core/encryption', () => ({
	encrypt: jest.fn((value: string) => `enc:${value}`),
	decrypt: jest.fn((value: string) => value.replace(/^enc:/, '')),
}));

jest.unstable_mockModule('@masumi/payment-core/logger', () => ({
	logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.unstable_mockModule('@masumi/payment-core/ssrf-guard', () => ({
	isPrivateIpLiteral: jest.fn(() => false),
	isPrivateOrUnresolvableHostname: jest.fn(async () => false),
}));

jest.unstable_mockModule('viem', () => ({
	...actualViem,
	createPublicClient: jest.fn(() => ({
		getChainId: mockGetChainId,
		readContract: mockReadContract,
		getBalance: jest.fn(async () => 0n),
	})),
}));

const { createX402Payment } = await import('./pay');
const { computeSafeMessageHash } = await import('./exchain-client');
const { registerX402GuardedWallet, settleX402GuardedWalletFees } = await import('./guarded-wallets');

function makeJsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

function makePaymentRequired(assetTransferMethod?: 'eip3009' | 'permit2'): PaymentRequired {
	return {
		x402Version: 2,
		resource: {
			url: 'https://seller.example/v1/report',
			description: 'Report endpoint',
			mimeType: 'application/json',
		},
		accepts: [
			{
				scheme: 'exact',
				network: 'eip155:84532',
				asset: USDC_ADDRESS,
				amount: '500000',
				payTo: PAYEE_ADDRESS,
				maxTimeoutSeconds: 300,
				extra: {
					name: 'USDC',
					version: '2',
					...(assetTransferMethod ? { assetTransferMethod } : {}),
				},
			},
		],
		extensions: {
			'offer-receipt': {
				info: {
					offers: [
						{
							format: 'jws',
							acceptIndex: 0,
							signature: 'offer.jws.token',
						},
					],
				},
			},
		},
	};
}

describe('guarded x402 Safe co-signing payments', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockGetChainId.mockResolvedValue(84532);
		mockReadContract.mockResolvedValue(10_000_000n);
		mockNetworkFindUnique.mockResolvedValue({
			id: 'net-1',
			caip2Id: 'eip155:84532',
			rpcUrl: 'https://sepolia.base.org',
			displayName: 'Base Sepolia',
			isEnabled: true,
		});
		mockWalletFindUnique.mockResolvedValue({
			id: 'wallet-1',
			networkId: 'net-1',
			address: AGENT_ACCOUNT.address,
			type: 'Purchasing',
			createdById: 'api-key-1',
			deletedAt: null,
			Secret: { encryptedPrivateKey: `enc:${AGENT_PK}` },
			Network: {
				id: 'net-1',
				caip2Id: 'eip155:84532',
				rpcUrl: 'https://sepolia.base.org',
				displayName: 'Base Sepolia',
				isEnabled: true,
			},
			GuardedWallet: {
				id: 'gw-1',
				evmWalletId: 'wallet-1',
				exchainWalletId: WALLET_ID,
				safeAddress: SAFE_ADDRESS.toLowerCase(),
				ownerAddress: OWNER_ADDRESS.toLowerCase(),
				owners: [AGENT_ACCOUNT.address.toLowerCase(), '0x2059324c090f6903a3dea3d7076549929c09a536'],
				shadow: false,
				governedAssets: [`eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`],
				constitutionId: '477f981f3a1edbdc1fa7cbc46f78feea3fed2c693b116fb4dc6b0acf5794f541',
				mandateEnglish: 'No single payment above 1 USDC.',
				saltNonce: null,
			},
		});
		mockUnitValueFindMany.mockResolvedValue([{ id: 'credit-row-1', amount: 1_000_000n }]);
		mockUnitValueUpdateMany.mockResolvedValue({ count: 1 });
		mockCounterpartyUpsert.mockResolvedValue({ id: 'cp-1' });
		mockAttemptCreate.mockResolvedValue({ id: 'att-1' });
		mockAttemptUpdate.mockResolvedValue({ id: 'att-1' });
		mockAttemptUpdateMany.mockResolvedValue({ count: 1 });
		mockTransaction.mockImplementation(async (callback: unknown) => {
			if (typeof callback === 'function') {
				return callback({
					$executeRaw: jest.fn(async () => 1),
					unitValue: { findMany: mockUnitValueFindMany, updateMany: mockUnitValueUpdateMany },
					x402CounterpartyWallet: {
						upsert: mockCounterpartyUpsert,
						findUniqueOrThrow: jest.fn(async () => ({ id: 'cp-1' })),
					},
					x402PaymentAttempt: {
						create: mockAttemptCreate,
						update: mockAttemptUpdate,
						updateMany: mockAttemptUpdateMany,
					},
				});
			}
			return callback;
		});
	});

	it('co-signs EIP-3009 payment via Exchain Safe, verifies agentSignature, attaches receipt, and persists Safe payerAddress', async () => {
		let capturedRequestBody: Record<string, unknown> | null = null;
		let capturedIdempotencyKey: string | null = null;
		const fetchMock = jest.fn<typeof fetch>().mockImplementation(async (_url, init) => {
			capturedIdempotencyKey = (init?.headers as Record<string, string>)['Idempotency-Key'];
			capturedRequestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			const td = capturedRequestBody.typedData as {
				domain: Record<string, string | number | boolean>;
				types: Record<string, Array<{ name: string; type: string }>>;
				primaryType: 'TransferWithAuthorization';
				message: Record<string, string>;
			};
			const safeMessageHash = computeSafeMessageHash(84532, SAFE_ADDRESS, td);
			const recovered = await recoverAddress({
				hash: safeMessageHash,
				signature: capturedRequestBody.agentSignature as Hex,
			});
			expect(recovered.toLowerCase()).toBe(AGENT_ACCOUNT.address.toLowerCase());
			return makeJsonResponse(200, {
				decisionId: DECISION_ID,
				safeMessageHash,
				walletAddress: SAFE_ADDRESS.toLowerCase(),
				digest: `0x${'33'.repeat(32)}`,
				nonce: td.message.nonce,
				signature: COMBINED_SAFE_SIG,
				receipt: 'eyJhbGciOiJFZERTQSJ9.eyJ2IjoxfQ.sig',
				members: [{ purchaseId: 'att-1', outputIndex: 0, verdict: 'allowed' }],
				journalRef: `https://cosign.exchain.network/v1/decisions/${DECISION_ID}`,
			});
		});

		const result = await createX402Payment({
			apiKeyId: 'api-key-1',
			caip2NetworkLimit: null,
			evmWalletId: 'wallet-1',
			paymentRequired: makePaymentRequired('eip3009'),
			usageLimited: true,
			exchainConfigOverride: { fetchFn: fetchMock },
		});

		expect(result.payer).toBe(SAFE_ADDRESS);
		// Balance pre-check inspected the Safe address, not the agent EOA
		expect(mockReadContract).toHaveBeenCalledWith(
			expect.objectContaining({
				functionName: 'balanceOf',
				args: [SAFE_ADDRESS],
			}),
		);
		expect(capturedIdempotencyKey).toMatch(/^0x[0-9a-f]{64}$/);
		expect(capturedRequestBody).not.toBeNull();
		const reqBody = capturedRequestBody as unknown as {
			batchId: string;
			intent: { offer?: { signature: string } };
		};
		expect(reqBody.batchId).toBe(capturedIdempotencyKey);
		expect(reqBody.intent.offer?.signature).toBe('offer.jws.token');
		expect((result.paymentPayload.payload as { signature: string }).signature).toBe(COMBINED_SAFE_SIG);
		expect(result.paymentPayload.extensions?.['exchain-guard']).toEqual({
			receipt: 'eyJhbGciOiJFZERTQSJ9.eyJ2IjoxfQ.sig',
		});
		expect(mockAttemptUpdate).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					payerAddress: SAFE_ADDRESS.toLowerCase(),
				}),
			}),
		);
	});

	it('co-signs Permit2 payment with big-endian uint256 batchId', async () => {
		let capturedBatchId: string | null = null;
		const fetchMock = jest.fn<typeof fetch>().mockImplementation(async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as {
				batchId: string;
				typedData: {
					domain: Record<string, string | number | boolean>;
					types: Record<string, Array<{ name: string; type: string }>>;
					primaryType: 'PermitWitnessTransferFrom';
					message: Record<string, unknown>;
				};
			};
			capturedBatchId = body.batchId;
			const safeMessageHash = computeSafeMessageHash(84532, SAFE_ADDRESS, body.typedData as never);
			return makeJsonResponse(200, {
				decisionId: DECISION_ID,
				safeMessageHash,
				walletAddress: SAFE_ADDRESS.toLowerCase(),
				digest: `0x${'44'.repeat(32)}`,
				nonce: body.batchId,
				signature: COMBINED_SAFE_SIG,
				members: [{ purchaseId: 'att-1', outputIndex: 0, verdict: 'allowed' }],
				journalRef: `https://cosign.exchain.network/v1/decisions/${DECISION_ID}`,
			});
		});

		const result = await createX402Payment({
			apiKeyId: 'api-key-1',
			caip2NetworkLimit: null,
			evmWalletId: 'wallet-1',
			paymentRequired: makePaymentRequired('permit2'),
			usageLimited: false,
			exchainConfigOverride: { fetchFn: fetchMock },
		});

		expect(capturedBatchId).toMatch(/^0x[0-9a-f]{64}$/);
		expect((result.paymentPayload.payload as { signature: string }).signature).toBe(COMBINED_SAFE_SIG);
	});

	it('fails closed on Exchain 409 denial, refunds reserved usage credits, and never signs as EOA', async () => {
		const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(409, {
				decisionId: DECISION_ID,
				safeMessageHash: `0x${'55'.repeat(32)}`,
				walletAddress: SAFE_ADDRESS.toLowerCase(),
				denied: 'member_denied',
				members: [
					{
						purchaseId: 'att-1',
						verdict: 'denied',
						denied: 'per_tx_cap',
						reasonEnglish: 'Exceeds per-payment cap.',
					},
				],
				alarm: false,
				journalRef: `https://cosign.exchain.network/v1/decisions/${DECISION_ID}`,
			}),
		);

		await expect(
			createX402Payment({
				apiKeyId: 'api-key-1',
				caip2NetworkLimit: null,
				evmWalletId: 'wallet-1',
				paymentRequired: makePaymentRequired('eip3009'),
				usageLimited: true,
				exchainConfigOverride: { fetchFn: fetchMock },
			}),
		).rejects.toMatchObject({ status: 409, exchainCode: 'per_tx_cap' });

		// Verified write never happened
		expect(mockAttemptUpdate).not.toHaveBeenCalled();
		// Failed transition + credit refund executed
		expect(mockAttemptUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: 'att-1', status: 'PaymentRequired' },
				data: expect.objectContaining({ status: 'Failed' }),
			}),
		);
		expect(mockUnitValueUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: 'credit-row-1' },
				data: { amount: { increment: 500_000n } },
			}),
		);
	});

	it('fails closed on Exchain 402 fee_due and refunds reserved usage credits', async () => {
		const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(402, {
				error: 'fee_due',
				detail: 'Fees due',
				fee: {
					amount: '1000000',
					payTo: '0xfee0000000000000000000000000000000000fee',
					typedData: {
						domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_ADDRESS },
						primaryType: 'TransferWithAuthorization',
						message: { from: SAFE_ADDRESS },
					},
				},
			}),
		);

		await expect(
			createX402Payment({
				apiKeyId: 'api-key-1',
				caip2NetworkLimit: null,
				evmWalletId: 'wallet-1',
				paymentRequired: makePaymentRequired('eip3009'),
				usageLimited: true,
				exchainConfigOverride: { fetchFn: fetchMock },
			}),
		).rejects.toMatchObject({ status: 402, exchainCode: 'fee_due' });

		expect(mockAttemptUpdate).not.toHaveBeenCalled();
		expect(mockUnitValueUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: 'credit-row-1' },
				data: { amount: { increment: 500_000n } },
			}),
		);
	});
});

describe('registerX402GuardedWallet and settleX402GuardedWalletFees', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('returns owner_signature_required without creating a DB record', async () => {
		mockWalletFindUnique.mockResolvedValue({
			id: 'wallet-1',
			address: AGENT_ACCOUNT.address,
			type: 'Purchasing',
			Network: { caip2Id: 'eip155:84532', isEnabled: true },
			GuardedWallet: null,
		});
		const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(400, {
				error: 'owner_signature_required',
				detail: 'Sign this consent message for Safe 0x5afe...',
			}),
		);

		const res = await registerX402GuardedWallet({
			evmWalletId: 'wallet-1',
			ownerAddress: OWNER_ADDRESS,
			governedAsset: { id: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`, decimals: 6 },
			constitution: {
				params: {
					perTxCap: '1000000',
					daily: '50000000',
					perSeller: '10000000',
					perAgent: '25000000',
					envelope: '100000000',
					burstPerMinute: 10,
				},
			},
			configOverride: { fetchFn: fetchMock },
		});

		expect(res).toEqual({
			status: 'owner_signature_required',
			detail: 'Sign this consent message for Safe 0x5afe...',
		});
		expect(mockGuardedCreate).not.toHaveBeenCalled();
	});

	it('rejects registration when ownerAddress equals agentAddress or asset chain mismatches', async () => {
		mockWalletFindUnique.mockResolvedValue({
			id: 'wallet-1',
			address: AGENT_ACCOUNT.address,
			type: 'Purchasing',
			Network: { caip2Id: 'eip155:84532', isEnabled: true },
			GuardedWallet: null,
		});

		await expect(
			registerX402GuardedWallet({
				evmWalletId: 'wallet-1',
				ownerAddress: AGENT_ACCOUNT.address,
				governedAsset: { id: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`, decimals: 6 },
				constitution: { source: 'mandate' },
			}),
		).rejects.toMatchObject({ status: 400 });

		await expect(
			registerX402GuardedWallet({
				evmWalletId: 'wallet-1',
				ownerAddress: OWNER_ADDRESS,
				governedAsset: { id: `eip155:1/erc20:${USDC_ADDRESS.toLowerCase()}`, decimals: 6 },
				constitution: { source: 'mandate' },
			}),
		).rejects.toMatchObject({ status: 400 });

		await expect(
			registerX402GuardedWallet({
				evmWalletId: 'wallet-1',
				governedAsset: { id: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`, decimals: 6 },
				constitution: { source: 'mandate' },
			}),
		).rejects.toMatchObject({ status: 400 });
	});

	it('allows shadow registration without ownerAddress and omits it from the Exchain payload', async () => {
		mockWalletFindUnique.mockResolvedValue({
			id: 'wallet-1',
			address: AGENT_ACCOUNT.address,
			type: 'Purchasing',
			Network: { caip2Id: 'eip155:84532', isEnabled: true },
			GuardedWallet: null,
		});
		const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(201, {
				walletId: WALLET_ID,
				walletAddress: AGENT_ACCOUNT.address.toLowerCase(),
				chainId: 84532,
				shadow: true,
				constitutionId: 'const-1',
				mandateEnglish: 'No single payment above 1 USDC.',
				mandateRules: [],
			}),
		);
		mockGuardedCreate.mockResolvedValue({
			id: 'gw-shadow-1',
			createdAt: new Date('2026-12-17T12:00:00Z'),
			updatedAt: new Date('2026-12-17T12:00:00Z'),
			evmWalletId: 'wallet-1',
			exchainWalletId: WALLET_ID,
			safeAddress: AGENT_ACCOUNT.address.toLowerCase(),
			ownerAddress: null,
			owners: [],
			shadow: true,
			governedAssets: [`eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`],
			constitutionId: 'const-1',
			mandateEnglish: 'No single payment above 1 USDC.',
			saltNonce: null,
		});

		const res = await registerX402GuardedWallet({
			evmWalletId: 'wallet-1',
			shadow: true,
			governedAsset: { id: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`, decimals: 6 },
			constitution: { source: 'mandate' },
			configOverride: { fetchFn: fetchMock },
		});

		expect(res.status).toBe('registered');
		const [, init] = fetchMock.mock.calls[0];
		const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
		expect(sentBody).not.toHaveProperty('ownerAddress');
		expect(sentBody.shadow).toBe(true);
		expect(mockGuardedCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					ownerAddress: null,
					shadow: true,
				}),
			}),
		);
	});

	it('validates fee settlement typedData against live Exchain fees before signing with the agent EOA', async () => {
		mockWalletFindUnique.mockResolvedValue({
			id: 'wallet-1',
			networkId: 'net-1',
			address: AGENT_ACCOUNT.address,
			type: 'Purchasing',
			createdById: 'api-key-1',
			deletedAt: null,
			Secret: { encryptedPrivateKey: `enc:${AGENT_PK}` },
			Network: {
				id: 'net-1',
				caip2Id: 'eip155:84532',
				rpcUrl: 'https://sepolia.base.org',
				displayName: 'Base Sepolia',
			},
		});
		mockGuardedFindUnique.mockResolvedValue({
			exchainWalletId: WALLET_ID,
			safeAddress: SAFE_ADDRESS.toLowerCase(),
			shadow: false,
			governedAssets: [`eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`],
		});

		const feeTypedData = {
			domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_ADDRESS },
			types: {
				TransferWithAuthorization: [
					{ name: 'from', type: 'address' },
					{ name: 'to', type: 'address' },
					{ name: 'value', type: 'uint256' },
					{ name: 'validAfter', type: 'uint256' },
					{ name: 'validBefore', type: 'uint256' },
					{ name: 'nonce', type: 'bytes32' },
				],
			},
			primaryType: 'TransferWithAuthorization' as const,
			message: {
				from: SAFE_ADDRESS,
				to: '0xfee0000000000000000000000000000000000fee',
				value: '1000005',
				validAfter: '0',
				validBefore: '1792199269',
				nonce: `0x${'8c'.repeat(32)}`,
			},
		};

		const fetchMock = jest.fn<typeof fetch>().mockImplementation(async (_url, init) => {
			if (init?.method === 'GET') {
				return makeJsonResponse(200, {
					walletId: WALLET_ID,
					charged: true,
					bps: 50,
					settleAt: '1000000',
					payTo: '0xfee0000000000000000000000000000000000fee',
					accrued: '1000005',
					pending: '0',
					paid: '0',
					due: '1000005',
					settlements: [],
				});
			}
			return makeJsonResponse(200, {
				walletId: WALLET_ID,
				charged: true,
				bps: 50,
				settleAt: '1000000',
				payTo: '0xfee0000000000000000000000000000000000fee',
				accrued: '1000005',
				pending: '1000005',
				paid: '0',
				due: '0',
				settlements: [],
			});
		});

		const res = await settleX402GuardedWalletFees('wallet-1', feeTypedData, { fetchFn: fetchMock });
		expect(res.pending).toBe('1000005');

		// Rejects mismatched Safe from address
		await expect(
			settleX402GuardedWalletFees(
				'wallet-1',
				{ ...feeTypedData, message: { ...feeTypedData.message, from: OWNER_ADDRESS } },
				{ fetchFn: fetchMock },
			),
		).rejects.toMatchObject({ status: 400 });

		// Rejects arbitrary recipient not matching Exchain fee payTo
		await expect(
			settleX402GuardedWalletFees(
				'wallet-1',
				{ ...feeTypedData, message: { ...feeTypedData.message, to: PAYEE_ADDRESS } },
				{ fetchFn: fetchMock },
			),
		).rejects.toMatchObject({ status: 400 });

		// Rejects inflated amount not matching Exchain fees due
		await expect(
			settleX402GuardedWalletFees(
				'wallet-1',
				{ ...feeTypedData, message: { ...feeTypedData.message, value: '999999999' } },
				{ fetchFn: fetchMock },
			),
		).rejects.toMatchObject({ status: 400 });
	});
});
