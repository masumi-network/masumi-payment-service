import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createPublicClient, http } from 'viem';
import { base } from 'viem/chains';

type AnyMock = jest.Mock<(...args: any[]) => any>;

const mockGroupBy = jest.fn() as AnyMock;
const mockFindMany = jest.fn() as AnyMock;
const mockAttemptUpdateMany = jest.fn() as AnyMock;
const mockUnitValueUpdateMany = jest.fn() as AnyMock;
const mockUnitValueFindFirst = jest.fn() as AnyMock;
const mockBuildPublicClient = jest.fn() as AnyMock;

const prismaMock = {
	x402PaymentAttempt: { groupBy: mockGroupBy, findMany: mockFindMany, updateMany: mockAttemptUpdateMany },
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
const PAY_TO = '0xf08e0d1dc12420e22122e630e5bd4b2a1d2b43b2';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const NONCE = '0x' + 'ab'.repeat(32);
const VALID_BEFORE_S = 1_800_000_000;
const BASE_NETWORK = { id: 'net-1', caip2Id: 'eip155:8453', rpcUrl: 'https://rpc.invalid', displayName: 'Base' };

function attempt(overrides: Record<string, unknown> = {}) {
	return {
		id: 'attempt-1',
		createdAt: new Date((VALID_BEFORE_S - 300) * 1000),
		apiKeyId: 'key-1',
		asset: USDC_BASE,
		amount: 3000n,
		payTo: PAY_TO,
		paymentPayloadHash: 'hash-1',
		supportedPaymentSourceId: null,
		registryRequestId: null,
		reservedCreditUnit: `eip155:8453:${USDC_BASE}`,
		reservedCreditRowId: 'credit-row-1',
		authorizationMethod: 'eip3009',
		authorizationNonce: NONCE,
		authorizationValidBefore: new Date(VALID_BEFORE_S * 1000),
		Network: BASE_NETWORK,
		EvmWallet: { address: WALLET },
		...overrides,
	};
}

function fakeChain({ finalizedTs, used }: { finalizedTs: number; used: boolean | ((args: any) => unknown) }) {
	return {
		getBlock: jest.fn(async (args: { blockNumber?: bigint }) =>
			args.blockNumber == null
				? { number: 1_000_000n, timestamp: BigInt(finalizedTs) }
				: { number: args.blockNumber, timestamp: BigInt(finalizedTs) - 2_000n },
		),
		readContract: jest.fn(async (args: any) => (typeof used === 'function' ? used(args) : used)),
		getLogs: jest.fn(async (_args: unknown) => [{ transactionHash: '0xsettled', args: { value: 3000n } }]),
	};
}

// One network with the given attempts; findMany serves them once, then an empty page.
function pending(...attempts: Array<ReturnType<typeof attempt>>) {
	const networkIds = [...new Set(attempts.map((a) => a.Network.id))];
	mockGroupBy.mockResolvedValue(networkIds.map((networkId) => ({ networkId })));
	mockFindMany.mockImplementation(async (args: any) =>
		args.where.OR == null ? attempts.filter((a) => a.Network.id === args.where.networkId) : [],
	);
}

describe('resolveExpiredX402OutboundPayments', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		pending(attempt());
		mockAttemptUpdateMany.mockResolvedValue({ count: 1 });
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
			expect.objectContaining({
				attemptId: 'attempt-1',
				direction: 'OutboundPayment',
				success: false,
				payer: WALLET,
				txHash: null,
			}),
		]);
	});

	it('marks a used authorization Settled with its tx hash on the attempt and refunds nothing', async () => {
		mockBuildPublicClient.mockResolvedValue(fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: true }));

		const webhooks = await resolveExpiredX402OutboundPayments();

		// No X402Settlement row: those record inbound income, and the prisma mock has no such model.
		expect(mockAttemptUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({ data: { status: 'Settled', settlementTxHash: '0xsettled' } }),
		);
		expect(mockUnitValueUpdateMany).not.toHaveBeenCalled();
		expect(webhooks).toEqual([expect.objectContaining({ success: true, txHash: '0xsettled' })]);
	});

	it('reads a Permit2 nonce from the Permit2 bitmap: unused bit -> Failed', async () => {
		// nonce 513 = word 2, bit 1. Bit 0 set in the word must not count as this nonce.
		pending(attempt({ authorizationMethod: 'permit2', authorizationNonce: '513' }));
		const chain = fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: () => 0b01n });
		mockBuildPublicClient.mockResolvedValue(chain);

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(chain.readContract).toHaveBeenCalledWith(
			expect.objectContaining({ address: PERMIT2, functionName: 'nonceBitmap', args: [WALLET, 2n] }),
		);
		expect(webhooks).toEqual([expect.objectContaining({ success: false })]);
		expect(mockUnitValueUpdateMany).toHaveBeenCalledTimes(1);
	});

	it('reads a Permit2 nonce from the Permit2 bitmap: set bit -> Settled via the tx that carries the nonce', async () => {
		pending(attempt({ authorizationMethod: 'permit2', authorizationNonce: '513' }));
		const chain = {
			...fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: () => 0b10n }),
			// Four equal transfers to this seller in the window: only the last tx spent nonce 513
			// (0x201). The ones before it are unreadable, misaligned or without calldata.
			getLogs: jest.fn(async (_args: unknown) => [
				{ transactionHash: '0xotherpayment', args: { value: 3000n } },
				{ transactionHash: '0xmisaligned', args: { value: 3000n } },
				{ transactionHash: '0xnoinput', args: { value: 3000n } },
				{ transactionHash: '0xsettled', args: { value: 3000n } },
			]),
			// The other payment's tx is not readable on this RPC: that must not hide the match.
			getTransaction: jest.fn(async ({ hash }: { hash: string }) => {
				if (hash === '0xotherpayment') throw new Error('transaction not found');
				// The nonce bytes appear, but straddle two calldata words: not this nonce.
				if (hash === '0xmisaligned')
					return { input: '0xdeadbeef' + '0'.repeat(32) + '201'.padStart(64, '0') + '0'.repeat(32) };
				if (hash === '0xnoinput') return {};
				return { input: '0xdeadbeef' + '201'.padStart(64, '0') };
			}),
		};
		mockBuildPublicClient.mockResolvedValue(chain);

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(chain.getLogs).toHaveBeenCalledWith(expect.objectContaining({ args: { from: WALLET, to: PAY_TO } }));
		expect(webhooks).toEqual([expect.objectContaining({ success: true, txHash: '0xsettled' })]);
		expect(mockUnitValueUpdateMany).not.toHaveBeenCalled();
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
		pending(attempt({ reservedCreditUnit: null, reservedCreditRowId: null }));
		mockBuildPublicClient.mockResolvedValue(fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: false }));

		expect(await resolveExpiredX402OutboundPayments()).toHaveLength(1);
		expect(mockUnitValueUpdateMany).not.toHaveBeenCalled();
		expect(mockUnitValueFindFirst).not.toHaveBeenCalled();
	});

	it('resolves the next attempt when one read throws', async () => {
		pending(attempt({ id: 'stuck', asset: '0x' + '11'.repeat(20) }), attempt({ id: 'good' }));
		const chain = fakeChain({
			finalizedTs: VALID_BEFORE_S + 60,
			used: (args: any) => {
				if (args.address !== USDC_BASE) throw new Error('execution reverted');
				return false;
			},
		});
		mockBuildPublicClient.mockResolvedValue(chain);

		expect(await resolveExpiredX402OutboundPayments()).toEqual([expect.objectContaining({ attemptId: 'good' })]);
	});

	it('resolves a healthy network when another network RPC is down', async () => {
		const otherNetwork = { ...BASE_NETWORK, id: 'net-dead', caip2Id: 'eip155:1' };
		pending(attempt({ id: 'dead', Network: otherNetwork }), attempt({ id: 'good' }));
		const healthy = fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: false });
		mockBuildPublicClient.mockImplementation(async (network: any) =>
			network.id === 'net-dead'
				? {
						getBlock: jest.fn(async (_args: unknown) => {
							throw new Error('rpc down');
						}),
					}
				: healthy,
		);

		expect(await resolveExpiredX402OutboundPayments()).toEqual([expect.objectContaining({ attemptId: 'good' })]);
	});

	it('pages past a full page of attempts on one network', async () => {
		const firstPage = Array.from({ length: 100 }, (_, i) => attempt({ id: `a-${String(i).padStart(3, '0')}` }));
		mockGroupBy.mockResolvedValue([{ networkId: 'net-1' }]);
		mockFindMany.mockImplementation(async (args: any) =>
			args.where.OR == null ? firstPage : args.where.OR[1].id.gt === 'a-099' ? [attempt({ id: 'b-000' })] : [],
		);
		mockBuildPublicClient.mockResolvedValue(fakeChain({ finalizedTs: VALID_BEFORE_S + 60, used: false }));

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(webhooks).toHaveLength(101);
		expect(webhooks[webhooks.length - 1]).toEqual(expect.objectContaining({ attemptId: 'b-000' }));
	});
});

// Opt-in: reads Base mainnet. The EIP-3009 nonce is from a real settled payment (tx 0x8c8791e6…,
// block 67794466), so this proves the ABIs, the finalized read and the log lookup on the chain.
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
		mockUnitValueUpdateMany.mockResolvedValue({ count: 1 });
	});

	it('finds the used EIP-3009 nonce settled, with its tx hash', async () => {
		pending(
			attempt({
				createdAt,
				authorizationNonce: settledNonce,
				authorizationValidBefore: new Date(createdAt.getTime() + 300_000),
			}),
		);

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(webhooks).toEqual([expect.objectContaining({ success: true, txHash: settledTx })]);
	}, 60_000);

	it('finds a never-used EIP-3009 nonce unsettled', async () => {
		pending(attempt({ createdAt, authorizationValidBefore: new Date(createdAt.getTime() + 300_000) }));

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(webhooks).toEqual([expect.objectContaining({ success: false })]);
		expect(mockUnitValueUpdateMany).toHaveBeenCalledTimes(1);
	}, 60_000);

	it('reads the real Permit2 bitmap and finds a never-used nonce unsettled', async () => {
		pending(
			attempt({
				createdAt,
				authorizationMethod: 'permit2',
				authorizationNonce: (2n ** 200n + 7n).toString(),
				authorizationValidBefore: new Date(createdAt.getTime() + 300_000),
			}),
		);

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(webhooks).toEqual([expect.objectContaining({ success: false })]);
	}, 60_000);

	it('picks the Permit2 tx that spent the nonce among equal transfers to the same payee', async () => {
		// Real x402 Permit2 settlement (block 67785307). The same payer sent this payee the same
		// amount many times around it, so only the calldata nonce tells the txs apart.
		const settledAtMs = 1_796_747_437_000;
		pending(
			attempt({
				createdAt: new Date(settledAtMs - 120_000),
				amount: 1000n,
				payTo: '0x47D63bf8C32186Bf279D10355c9c6194469e0606',
				authorizationMethod: 'permit2',
				authorizationNonce: '52889052775314332465141814119994563303264064858776385671871861080658983505685',
				authorizationValidBefore: new Date(settledAtMs + 60_000),
				EvmWallet: { address: '0x28835900229Dd1956e37A5081eC1C2330B385902' },
			}),
		);

		const webhooks = await resolveExpiredX402OutboundPayments();

		expect(webhooks).toEqual([
			expect.objectContaining({
				success: true,
				txHash: '0xed0e3fa3b5d97ba3204da2c1e8d5e5a6315fef013fa18185fdba788a8a46b10d',
			}),
		]);
	}, 120_000);
});
