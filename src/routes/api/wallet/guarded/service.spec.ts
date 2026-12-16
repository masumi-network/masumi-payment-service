import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { HotWalletType, Network, PaymentSourceType } from '@/generated/prisma/client';

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
const mockFindFirst = jest.fn<AsyncFn>();
const mockFindParticipants = jest.fn<AsyncFn>();
const mockCreate = jest.fn<(args: { data: Record<string, unknown> }) => Promise<unknown>>();
const mockUpdateMany = jest.fn<(args: unknown) => Promise<{ count: number }>>();
const mockInspect = jest.fn<(params: unknown, rpcApiKey: string) => Promise<unknown>>();
const mockRegister = jest.fn<(args: Record<string, unknown>) => Promise<unknown>>();
const config = {
	EXCHAIN_COSIGN_URL: 'https://cosign.example' as string | null,
	EXCHAIN_NODE_TOKEN: 'token' as string | null,
	EXCHAIN_NODE_ID: 'node',
	EXCHAIN_ORG_ID: 'org',
};

jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	prisma: {
		hotWallet: { findFirst: mockFindFirst },
		hydraLocalParticipant: { findMany: mockFindParticipants },
		guardedWallet: { create: mockCreate },
		$transaction: (run: (tx: unknown) => Promise<unknown>) =>
			run({ hotWallet: { updateMany: mockUpdateMany }, guardedWallet: { create: mockCreate } }),
	},
}));
jest.unstable_mockModule('@masumi/payment-core/db-retry', () => ({
	retryOnSerializationConflict: (run: () => Promise<unknown>) => run(),
}));
jest.unstable_mockModule('@masumi/payment-core/config', () => ({ CONFIG: config }));
jest.unstable_mockModule('@masumi/payment-core/logger', () => ({
	logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('@/utils/security/encryption', () => ({
	decrypt: (value: string) => value.replace(/^enc:/, ''),
	encrypt: (value: string) => `enc:${value}`,
}));
jest.unstable_mockModule('@/lib/hydra/hydra/keys', () => ({
	deriveHydraVerificationKeyCborHex: (sk: string) => `5820${sk}`,
	generateHydraSigningKeyEnvelope: () => ({
		signingKeyEnvelope: '99'.repeat(32),
		verificationKeyRawHex: '99'.repeat(32),
	}),
	hydraVerificationKeyRawHex: (vk: string) => (vk.startsWith('5820') ? vk.slice(4) : vk),
}));
jest.unstable_mockModule('@masumi/payment-source-v2/smart-wallet/guarded-wallet', () => ({
	ExchainRegistrationError: class extends Error {},
	inspectGuardedWallet: mockInspect,
	registerGuardedWalletWithExchain: mockRegister,
}));

const { attachGuardedWallet } = await import('./service');

const AGENT = 'a'.repeat(56);
const scope = { networkLimit: [Network.Preprod], walletScopeIds: null };
const input = {
	hotWalletId: 'hw-1',
	ownerAddress: 'addr_test1owner',
	quorumVkhs: ['1'.repeat(56), '2'.repeat(56)],
	threshold: 2,
	stateTokenName: 'b'.repeat(64),
	governedAsset: 'lovelace',
};
const TUSDM_UNIT = '16a55b2a349361ff88c03788f93e1e966e5d689605d044fef722ddde0014df10745553444d';
const TUSDM_ID = '16a55b2a349361ff88c03788f93e1e966e5d689605d044fef722ddde.0014df10745553444d';
const mandate = {
	perTxCap: '50000000',
	daily: '1000000000',
	perSeller: '200000000',
	perAgent: '500000000',
	envelope: '50000000000',
	burstPerMinute: 10,
};

function hotWallet(overrides: Record<string, unknown> = {}) {
	return {
		id: 'hw-1',
		type: HotWalletType.Purchasing,
		walletVkey: AGENT,
		lockedAt: null,
		pendingTransactionId: null,
		GuardedWallet: null,
		PaymentSource: {
			network: Network.Preprod,
			paymentSourceType: PaymentSourceType.Web3CardanoV2,
			smartContractAddress: 'addr_test1escrow',
			PaymentSourceConfig: { rpcProviderApiKey: 'preprodKey' },
		},
		...overrides,
	};
}

beforeEach(() => {
	jest.clearAllMocks();
	mockFindFirst.mockResolvedValue(hotWallet());
	mockFindParticipants.mockResolvedValue([]);
	mockInspect.mockResolvedValue({
		scriptAddress: 'addr_test1script',
		policyId: 'c'.repeat(56),
		agentVkh: AGENT,
		periodLimitLovelace: 1_000_000_000n,
		assets: [
			{ unit: 'lovelace', quantity: 75_000_000n, limit: 1_000_000_000n, spentInPeriod: 0n },
			{ unit: TUSDM_UNIT, quantity: 0n, limit: 100_000_000n, spentInPeriod: 0n },
		],
	});
	mockUpdateMany.mockResolvedValue({ count: 1 });
	mockCreate.mockImplementation(({ data }) => Promise.resolve({ id: 'gw-1', ...data }));
	mockRegister.mockResolvedValue({ walletId: 'wal_01M3P5ZM0EP8R4NCQWS7TBWZFZ', mandateEnglish: 'up to 50 ADA' });
});

describe('attachGuardedWallet', () => {
	it('stores the script it verified on chain', async () => {
		const record = await attachGuardedWallet(input, scope);
		expect(mockInspect).toHaveBeenCalledWith(expect.objectContaining({ network: 'preprod' }), 'preprodKey');
		expect(record).toEqual(
			expect.objectContaining({ scriptAddress: 'addr_test1script', policyId: 'c'.repeat(56), mandateEnglish: null }),
		);
	});

	it.each([
		['a Selling wallet', { type: HotWalletType.Selling }, 400],
		[
			'a V1 source',
			{
				PaymentSource: {
					...hotWallet().PaymentSource,
					paymentSourceType: PaymentSourceType.Web3CardanoV1,
				},
			},
			400,
		],
		['an already guarded wallet', { GuardedWallet: { id: 'gw-0' } }, 409],
	])('refuses %s', async (_label, overrides, status) => {
		mockFindFirst.mockResolvedValue(hotWallet(overrides));
		await expect(attachGuardedWallet(input, scope)).rejects.toMatchObject({ status });
		expect(mockCreate).not.toHaveBeenCalled();
	});

	it('refuses while a batch packed as unguarded holds the hot wallet', async () => {
		mockFindFirst.mockResolvedValue(hotWallet({ lockedAt: new Date() }));
		await expect(attachGuardedWallet(input, scope)).rejects.toMatchObject({ status: 409 });
		expect(mockInspect).not.toHaveBeenCalled();
		expect(mockCreate).not.toHaveBeenCalled();
	});

	it('refuses when a batch locks the hot wallet before the guard is written', async () => {
		mockUpdateMany.mockResolvedValue({ count: 0 });
		await expect(attachGuardedWallet(input, scope)).rejects.toMatchObject({ status: 409 });
		expect(mockCreate).not.toHaveBeenCalled();
	});

	it('refuses a smart wallet that does not verify on chain', async () => {
		mockInspect.mockRejectedValue(new Error('Expected exactly one UTxO carrying the token, found 0'));
		await expect(attachGuardedWallet(input, scope)).rejects.toMatchObject({ status: 409 });
		expect(mockCreate).not.toHaveBeenCalled();
	});

	it('refuses a smart wallet whose agent is another key', async () => {
		mockInspect.mockResolvedValue({ scriptAddress: 's', policyId: 'p', agentVkh: 'f'.repeat(56), assets: [] });
		await expect(attachGuardedWallet(input, scope)).rejects.toMatchObject({ status: 409 });
		expect(mockCreate).not.toHaveBeenCalled();
	});

	it('registers with the hot wallet as agent and the source escrow', async () => {
		const record = await attachGuardedWallet({ ...input, register: { mandate } }, scope);
		expect(mockRegister).toHaveBeenCalledWith(
			expect.objectContaining({
				agentVkhs: [AGENT],
				escrowAddresses: ['addr_test1escrow'],
				nodeId: 'node',
				orgId: 'org',
				registryGate: true,
				governedAsset: 'lovelace',
			}),
		);
		expect(record).toEqual(
			expect.objectContaining({ exchainWalletId: 'wal_01M3P5ZM0EP8R4NCQWS7TBWZFZ', mandateEnglish: 'up to 50 ADA' }),
		);
	});

	it('refuses a mandate whose daily limit is not the on-chain period limit', async () => {
		await expect(
			attachGuardedWallet({ ...input, register: { mandate: { ...mandate, daily: '5' } } }, scope),
		).rejects.toMatchObject({ status: 400 });
		expect(mockRegister).not.toHaveBeenCalled();
	});

	it('registers a tUSDM wallet against its tUSDM limit', async () => {
		const record = await attachGuardedWallet(
			{ ...input, governedAsset: TUSDM_ID, register: { mandate: { ...mandate, daily: '100000000' } } },
			scope,
		);
		expect(mockRegister).toHaveBeenCalledWith(expect.objectContaining({ governedAsset: TUSDM_ID }));
		expect(mockCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ governedAsset: TUSDM_ID }) });
		expect(record).toEqual(expect.objectContaining({ governedAsset: TUSDM_ID }));
	});

	it('refuses a tUSDM mandate measured against the lovelace limit', async () => {
		await expect(
			attachGuardedWallet({ ...input, governedAsset: TUSDM_ID, register: { mandate } }, scope),
		).rejects.toMatchObject({ status: 400 });
		expect(mockRegister).not.toHaveBeenCalled();
	});

	it('refuses an asset the on-chain limit does not list', async () => {
		mockInspect.mockResolvedValue({
			scriptAddress: 'addr_test1script',
			policyId: 'c'.repeat(56),
			agentVkh: AGENT,
			assets: [{ unit: 'lovelace', quantity: 1n, limit: 1n, spentInPeriod: 0n }],
		});
		await expect(attachGuardedWallet({ ...input, governedAsset: TUSDM_ID }, scope)).rejects.toMatchObject({
			status: 409,
		});
		expect(mockCreate).not.toHaveBeenCalled();
	});

	it('refuses an asset the network does not offer', async () => {
		const usdcx = '1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34.5553444378';
		await expect(attachGuardedWallet({ ...input, governedAsset: usdcx }, scope)).rejects.toMatchObject({
			status: 400,
		});
		expect(mockCreate).not.toHaveBeenCalled();
	});

	it('forwards explicit and local Hydra participant party keys when registering with Exchain', async () => {
		const explicitKey = '11'.repeat(32);
		const participantRawKey = '22'.repeat(32);
		mockFindParticipants.mockResolvedValue([
			{ HydraSecretKey: { hydraSK: `enc:${participantRawKey}` } },
			{ HydraSecretKey: { hydraSK: `enc:${explicitKey}` } },
		]);
		mockRegister.mockResolvedValue({
			walletId: 'wal_01M3P5ZM0EP8R4NCQWS7TBWZFZ',
			mandateEnglish: 'cap',
			alreadyRegistered: false,
		});

		const attached = await attachGuardedWallet({ ...input, register: { mandate, hydraParties: [explicitKey] } }, scope);

		expect(mockRegister).toHaveBeenCalledWith(
			expect.objectContaining({
				hydraParties: [participantRawKey, explicitKey],
			}),
		);
		expect(mockCreate).toHaveBeenCalledWith({
			data: expect.objectContaining({
				hydraPartyVkey: participantRawKey,
				hydraSigningKeyEncrypted: `enc:${participantRawKey}`,
			}),
		});
		expect(attached).not.toHaveProperty('hydraSigningKeyEncrypted');
		expect(attached.hydraPartyVkey).toBe(participantRawKey);
	});

	it('generates and registers a stable Hydra party key when no prior head exists', async () => {
		mockFindParticipants.mockResolvedValue([]);
		mockRegister.mockResolvedValue({
			walletId: 'wal_01M3P5ZM0EP8R4NCQWS7TBWZFZ',
			mandateEnglish: 'cap',
			alreadyRegistered: false,
		});

		const attached = await attachGuardedWallet({ ...input, register: { mandate } }, scope);

		expect(mockRegister).toHaveBeenCalledWith(
			expect.objectContaining({
				hydraParties: ['99'.repeat(32)],
			}),
		);
		expect(mockCreate).toHaveBeenCalledWith({
			data: expect.objectContaining({
				hydraPartyVkey: '99'.repeat(32),
				hydraSigningKeyEncrypted: `enc:${'99'.repeat(32)}`,
			}),
		});
		expect(attached).not.toHaveProperty('hydraSigningKeyEncrypted');
		expect(attached.hydraPartyVkey).toBe('99'.repeat(32));
	});
});
