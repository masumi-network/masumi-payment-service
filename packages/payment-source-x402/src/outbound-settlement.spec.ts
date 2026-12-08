import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createPublicClient, http } from 'viem';
import { base } from 'viem/chains';

type AnyMock = jest.Mock<(...args: any[]) => any>;

const mockFindMany = jest.fn() as AnyMock;
const mockAttemptUpdateMany = jest.fn() as AnyMock;
const mockSettlementFindUnique = jest.fn() as AnyMock;
const mockSettlementCreate = jest.fn() as AnyMock;
const mockUnitValueUpdateMany = jest.fn() as AnyMock;
const mockUnitValueFindFirst = jest.fn() as AnyMock;
const mockBuildPublicClient = jest.fn() as AnyMock;

const prismaMock = {
	x402PaymentAttempt: { findMany: mockFindMany, updateMany: mockAttemptUpdateMany },
	x402Settlement: { findUnique: mockSettlementFindUnique, create: mockSettlementCreate },
	unitValue: { updateMany: mockUnitValueUpdateMany, findFirst: mockUnitValueFindFirst },
	$transaction: jest.fn((callback: (tx: unknown) => unknown) => callback(prismaMock)),
};

jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	Prisma: {},
	X402PaymentDirection: { OutboundPayment: 'OutboundPayment', InboundSettle: 'InboundSettle' },
	X402PaymentStatus: { Verified: 'Verified', Settled: 'Settled', Failed: 'Failed' },
	prisma: prismaMock,
}));
jest.unstable_mockModule('@masumi/payment-core/logger', () => ({
	logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
// The chain is the boundary: a fake client by default, a real Base client in the opt-in case.
jest.unstable_mockModule('./balance', () => ({ buildPublicClient: mockBuildPublicClient }));
jest.unstable_mockModule('./internal', () => ({ assertRpcServesDeclaredChain: jest.fn() }));

const { resolveExpiredX402OutboundPayments } = await import('./outbound-settlement');

const WALLET = '0xc05cff3bcd177b24898874eaa0d92b5eb4df2499';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const NONCE = '0x' + 'ab'.repeat(32);
const VALID_BEFORE_S = 1_800_000_000;

function attempt(overrides: Record<string, unknown> = {}) {
	return {
		id: 'attempt-1',
		createdAt: new Date((VALID_BEFORE_S - 300) * 1000),
		apiKeyId: 'key-1',
		asset: USDC_BASE,
		amount: 3000n,
		payTo: '0xf08e0d1dc12420e22122e630e5bd4b2a1d2b43b2',
		paymentPayloadHash: 'hash-1',
		supportedPaymentSourceId: null,
		registryRequestId: null,
		reservedCreditUnit: `eip155:8453:${USDC_BASE}`,
		reservedCreditRowId: 'credit-row-1',
		authorizationNonce: NONCE,
		authorizationValidBefore: new Date(VALID_BEFORE_S * 1000),
		Network: { id: 'net-1', caip2Id: 'eip155:8453', rpcUrl: 'https://rpc.invalid', displayName: 'Base' },
		EvmWallet: { address: WALLET },
		...overrides,
	};
}

function fakeChain({ finalizedTs, used }: { finalizedTs: number; used: boolean }) {
	return {
		getBlock: jest.fn(async (args: { blockNumber?: bigint }) =>
			args.blockNumber == null
				? { number: 1_000_000n, timestamp: BigInt(finalizedTs) }
				: { number: args.blockNumber, timestamp: BigInt(finalizedTs) - 2_000n },
		),
		readContract: jest.fn(async (_args: unknown) => used),
		getLogs: jest.fn(async () => [{ transactionHash: '0xsettled' }]),
	};
}

describe('resolveExpiredX402OutboundPayments', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockFindMany.mockResolvedValue([attempt()]);
		mockAttemptUpdateMany.mockResolvedValue({ count: 1 });
		mockSettlementFindUnique.mockResolvedValue(null);
		mockSettlementCreate.mockResolvedValue({});
		mockUnitValueUpdateMany.mockResolvedValue({ count: 1 });
	});

	it('marks an expired unused authorization Failed and gives the reservation back', async () => {
		const chain = fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: false });
		mockBuildPublicClient.mockResolvedValue(chain);

		const webhooks = await resolveExpiredX402OutboundPayments();

		// Read at the finalized block, so a reorg cannot undo the verdict.
		expect(chain.readContract).toHaveBeenCalledWith(
			expect.objectContaining({ args: [WALLET, NONCE], blockNumber: 1_000_000n }),
		);
		expect(mockAttemptUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: 'attempt-1', status: 'Verified' },
				data: expect.objectContaining({ status: 'Failed' }),
			}),
		);
		expect(mockUnitValueUpdateMany).toHaveBeenCalledWith({
			where: { id: 'credit-row-1' },
			data: { amount: { increment: 3000n } },
		});
		expect(webhooks).toEqual([
			expect.objectContaining({ attemptId: 'attempt-1', success: false, payer: WALLET, txHash: null }),
		]);
	});

	it('marks a used authorization Settled with its tx hash and refunds nothing', async () => {
		mockBuildPublicClient.mockResolvedValue(fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: true }));

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(mockAttemptUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'Settled' } }));
		expect(mockSettlementCreate).toHaveBeenCalledWith({
			data: expect.objectContaining({ paymentAttemptId: 'attempt-1', txHash: '0xsettled', success: true }),
		});
		expect(mockUnitValueUpdateMany).not.toHaveBeenCalled();
		expect(webhooks).toEqual([expect.objectContaining({ success: true, txHash: '0xsettled' })]);
	});

	it('leaves the attempt alone until the finalized chain is past validBefore', async () => {
		// The seller can still submit it: wall-clock says expired, the finalized block does not.
		const chain = fakeChain({ finalizedTs: VALID_BEFORE_S, used: false });
		mockBuildPublicClient.mockResolvedValue(chain);

		expect(await resolveExpiredX402OutboundPayments()).toEqual([]);
		expect(chain.readContract).not.toHaveBeenCalled();
		expect(mockAttemptUpdateMany).not.toHaveBeenCalled();
	});

	it('does not refund when another run already resolved the attempt', async () => {
		mockBuildPublicClient.mockResolvedValue(fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: false }));
		mockAttemptUpdateMany.mockResolvedValue({ count: 0 });

		expect(await resolveExpiredX402OutboundPayments()).toEqual([]);
		expect(mockUnitValueUpdateMany).not.toHaveBeenCalled();
	});

	it('refunds nothing for an unlimited key but still resolves the attempt', async () => {
		mockFindMany.mockResolvedValue([attempt({ reservedCreditUnit: null, reservedCreditRowId: null })]);
		mockBuildPublicClient.mockResolvedValue(fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: false }));

		expect(await resolveExpiredX402OutboundPayments()).toHaveLength(1);
		expect(mockUnitValueUpdateMany).not.toHaveBeenCalled();
		expect(mockUnitValueFindFirst).not.toHaveBeenCalled();
	});

	it('skips the network without throwing when the RPC is down', async () => {
		mockBuildPublicClient.mockResolvedValue({
			getBlock: jest.fn(async () => {
				throw new Error('rpc down');
			}),
		});

		await expect(resolveExpiredX402OutboundPayments()).resolves.toEqual([]);
		expect(mockAttemptUpdateMany).not.toHaveBeenCalled();
	});
});

// Opt-in: reads Base mainnet. The nonce is from a real settled payment (tx 0x8c8791e6…, block
// 67794466), so this proves the ABI, the finalized read and the log lookup against the chain.
const baseRpcUrl = process.env.X402_OUTBOUND_BASE_RPC_URL;
const describeBase = baseRpcUrl == null ? describe.skip : describe;

describeBase('resolveExpiredX402OutboundPayments against Base mainnet', () => {
	const settledNonce = '0xac338362d5229e654e5c2f38c20c48a633faf8e015ebaba2b57419fe4ca6d714';
	const settledTx = '0x8c8791e67a656038d7fdd70ce7a7787dcd3c6d38672c6741a819b2881a612353';
	let createdAt: Date;

	beforeEach(async () => {
		jest.clearAllMocks();
		const client = createPublicClient({ chain: base, transport: http(baseRpcUrl) });
		mockBuildPublicClient.mockResolvedValue(client);
		const block = await client.getBlock({ blockNumber: 67794466n });
		createdAt = new Date(Number(block.timestamp - 5n) * 1000);
		mockAttemptUpdateMany.mockResolvedValue({ count: 1 });
		mockSettlementFindUnique.mockResolvedValue(null);
		mockSettlementCreate.mockResolvedValue({});
		mockUnitValueUpdateMany.mockResolvedValue({ count: 1 });
	});

	it('finds the used nonce settled, with its tx hash', async () => {
		mockFindMany.mockResolvedValue([
			attempt({
				createdAt,
				authorizationNonce: settledNonce,
				authorizationValidBefore: new Date(createdAt.getTime() + 300_000),
			}),
		]);

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(webhooks).toEqual([expect.objectContaining({ success: true, txHash: settledTx })]);
	}, 60_000);

	it('finds a never-used nonce unsettled', async () => {
		mockFindMany.mockResolvedValue([
			attempt({ createdAt, authorizationValidBefore: new Date(createdAt.getTime() + 300_000) }),
		]);

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(webhooks).toEqual([expect.objectContaining({ success: false })]);
		expect(mockUnitValueUpdateMany).toHaveBeenCalledTimes(1);
	}, 60_000);
});
