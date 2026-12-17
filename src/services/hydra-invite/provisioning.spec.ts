/**
 * A reserved node has to be acknowledged, however many attempts it took.
 *
 * The escrow-ack used to sit inside the branch that had just written the
 * participant row. A first attempt that died after the create — or whose ack
 * call failed — left the node in `PendingEscrow`, and the retry found the row,
 * took the `existing` branch and returned without acking. The Host's supervisor
 * removes an unacknowledged node once its escrow TTL is up (an hour by
 * default), so the node named by an invite that may be valid for another thirty
 * days is deleted underneath it, leaving a participant row pointing at nothing.
 */

import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Network } from '@/generated/prisma/client';
import type { Mock } from 'jest-mock';

type AnyMock = Mock<(...args: any[]) => any>;

const mockFindMany = jest.fn() as AnyMock;
const mockHostFindUnique = jest.fn() as AnyMock;
const mockWithPauseLease = jest.fn() as AnyMock;
const mockFindFirst = jest.fn() as AnyMock;
const mockCreate = jest.fn() as AnyMock;
const mockAcknowledge = jest.fn() as AnyMock;
const mockProvision = jest.fn() as AnyMock;
const mockFetchCapabilities = jest.fn() as AnyMock;
const mockGuardedWalletFindUnique = jest.fn() as AnyMock;

class HydraHostRequestError extends Error {
	constructor(
		message: string,
		readonly status: number | null,
	) {
		super(message);
	}
}

jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	prisma: {
		hydraHost: { findMany: mockFindMany, findUnique: mockHostFindUnique },
		hydraLocalParticipant: { findFirst: mockFindFirst, create: mockCreate },
		guardedWallet: { findUnique: mockGuardedWalletFindUnique },
	},
}));

jest.unstable_mockModule('@/utils/security/encryption', () => ({
	encrypt: (value: string) => `enc:${value}`,
	decrypt: (value: string) => value.replace(/^enc:/, ''),
}));

jest.unstable_mockModule('@/services/hydra-host/client', () => ({
	HydraHostRequestError,
	acknowledgeEscrowOnHost: mockAcknowledge,
	fetchHostCapabilities: mockFetchCapabilities,
	hostNodeUrls: () => ({ nodeUrl: 'https://host/node', nodeHttpUrl: 'https://host/node/http' }),
	provisionNodeOnHost: mockProvision,
}));

jest.unstable_mockModule('@/services/hydra-host/placement', () => ({
	HostIncompatibleError: class extends Error {},
	assertHostCompatible: () => undefined,
	selectPlacementHost: (hosts: Array<{ id: string }>) => hosts[0],
}));

jest.unstable_mockModule('@/services/hydra-host/compatibility', () => ({
	expectedHostCapabilitiesForNetwork: () => ({}),
}));

jest.unstable_mockModule('@/services/hydra-host/pause', () => ({
	HOST_LEASE_WAIT_MS: 10_000,
	withHostPauseLease: mockWithPauseLease,
}));

jest.unstable_mockModule('./node-keys', () => ({
	deriveNodeCardanoVkey: () => 'cardano-vkey',
}));

let reserveNodeForExchange: typeof import('./provisioning').reserveNodeForExchange;

const PERIODS = {
	contestationPeriodSeconds: 120,
	depositPeriodSeconds: 600,
	unsyncedPeriodSeconds: 300,
	depositActivationSeconds: 600,
};

beforeAll(async () => {
	({ reserveNodeForExchange } = await import('./provisioning'));
});

beforeEach(() => {
	jest.clearAllMocks();
	mockGuardedWalletFindUnique.mockResolvedValue(null);
	mockFetchCapabilities.mockResolvedValue({
		exchangePort: 4600,
		exchangeUrl: 'https://exchange.example.com:4600/exchange',
		ledgerParamsHash: 'params-hash',
		nodeSlots: { used: 0, capacity: 32 },
	});
	mockFindMany.mockResolvedValue([
		{
			id: 'host-1',
			name: 'host',
			network: Network.Preprod,
			status: 'Active',
			baseUrl: 'https://host',
			allowInsecureHttp: false,
			encryptedAdminToken: 'enc:admin-token',
			ledgerParamsHash: 'params-hash',
			exchangePort: 4600,
		},
	]);
	mockProvision.mockResolvedValue({
		nodeId: 'node-1',
		advertise: 'host:5599',
		hydraVerificationKey: 'hydra-vkey',
		cardanoVerificationKey: 'cardano-vkey-raw',
		secrets: { hydraSigningKey: 'hydra-sk', cardanoSigningKey: 'cardano-sk' },
	});
	mockFindFirst.mockResolvedValue(null);
	mockHostFindUnique.mockResolvedValue({
		status: 'Active',
		pausedAt: null,
		baseUrl: 'https://host',
		allowInsecureHttp: false,
		encryptedAdminToken: 'enc:admin-token',
	});
	mockWithPauseLease.mockImplementation(async (_hostId: string, action: () => Promise<void>) => {
		await action();
		return true;
	});
	mockCreate.mockResolvedValue({ id: 'participant-1' });
	mockAcknowledge.mockResolvedValue(undefined);
});

describe('reserveNodeForExchange', () => {
	it('refuses a pause that began after Host placement, before provisioning', async () => {
		mockHostFindUnique.mockResolvedValue({ pausedAt: new Date() });

		await expect(reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS)).rejects.toMatchObject({
			status: 409,
		});
		expect(mockProvision).not.toHaveBeenCalled();
		expect(mockCreate).not.toHaveBeenCalled();
	});

	it('does not provision while rotation holds the Host lease', async () => {
		mockWithPauseLease.mockResolvedValue(false);

		await expect(reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS)).rejects.toMatchObject({
			status: 409,
		});
		expect(mockFetchCapabilities).not.toHaveBeenCalled();
		expect(mockProvision).not.toHaveBeenCalled();
	});

	// A token update can run while this call waits for the lease; the old token would be refused.
	it('provisions with the admin token read under the lease', async () => {
		mockHostFindUnique.mockResolvedValue({
			status: 'Active',
			pausedAt: null,
			baseUrl: 'https://host',
			allowInsecureHttp: false,
			encryptedAdminToken: 'enc:rotated-admin-token',
		});

		await reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS);

		expect(mockProvision).toHaveBeenCalledWith(
			'https://host',
			'rotated-admin-token',
			'nonce-1',
			PERIODS,
			expect.anything(),
		);
	});

	// Placement picked an Active Host, but the operator may change its status during the wait.
	it('refuses a Host that stopped being Active while the call waited for the lease', async () => {
		mockHostFindUnique.mockResolvedValue({
			status: 'Draining',
			pausedAt: null,
			baseUrl: 'https://host',
			allowInsecureHttp: false,
			encryptedAdminToken: 'enc:admin-token',
		});

		await expect(reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS)).rejects.toMatchObject({
			status: 409,
		});
		expect(mockProvision).not.toHaveBeenCalled();
	});

	// Two invites minted on one Host at once must not refuse each other.
	it('waits for a lease held by another short action', async () => {
		await reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS);

		expect(mockWithPauseLease).toHaveBeenCalledWith('host-1', expect.any(Function), 10_000);
	});

	it('acknowledges escrow on the node it just recorded', async () => {
		const reserved = await reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS);

		expect(mockCreate).toHaveBeenCalled();
		expect(mockAcknowledge).toHaveBeenCalledWith('https://host', 'admin-token', 'node-1', expect.anything());
		expect(reserved.hostExchangeUrl).toBe('https://exchange.example.com:4600/exchange');
	});

	// The Host discloses key material exactly once, so a replayed provision
	// returns none. That path already has the keys and must still seal escrow.
	it('acknowledges escrow on a replay that reuses the participant row', async () => {
		mockFindFirst.mockResolvedValue({ id: 'participant-1', walletId: 'wallet-1' });
		mockProvision.mockResolvedValue({
			nodeId: 'node-1',
			advertise: 'host:5599',
			hydraVerificationKey: 'hydra-vkey',
			cardanoVerificationKey: 'cardano-vkey-raw',
			secrets: null,
		});

		const reserved = await reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS);

		expect(reserved.localParticipantId).toBe('participant-1');
		expect(mockCreate).not.toHaveBeenCalled();
		expect(mockAcknowledge).toHaveBeenCalledWith('https://host', 'admin-token', 'node-1', expect.anything());
	});

	// Two redemptions of one invite with different wallets: the second replays
	// the node the first reserved and must not reuse wallet A's participant.
	it('refuses a concurrent redemption of the same nonce by another wallet', async () => {
		// B's replay reaches the Host only after A has written its row: the
		// interleaving where B finds wallet A's participant.
		let stored: { id: string; walletId: string } | null = null;
		let markStored = () => {};
		const rowStored = new Promise<void>((resolve) => (markStored = resolve));
		let provisionCalls = 0;
		mockProvision.mockImplementation(async () => {
			const isFirst = provisionCalls++ === 0;
			if (!isFirst) await rowStored;
			return {
				nodeId: 'node-1',
				advertise: 'host:5599',
				hydraVerificationKey: 'hydra-vkey',
				cardanoVerificationKey: 'cardano-vkey-raw',
				secrets: isFirst ? { hydraSigningKey: 'hydra-sk', cardanoSigningKey: 'cardano-sk' } : null,
			};
		});
		mockFindFirst.mockImplementation(async () => stored);
		mockCreate.mockImplementation(async (args: { data: { Wallet: { connect: { id: string } } } }) => {
			stored = { id: 'participant-a', walletId: args.data.Wallet.connect.id };
			markStored();
			return { id: stored.id };
		});

		const [a, b] = await Promise.allSettled([
			reserveNodeForExchange(Network.Preprod, 'wallet-a', 'nonce-1', PERIODS),
			reserveNodeForExchange(Network.Preprod, 'wallet-b', 'nonce-1', PERIODS),
		]);

		expect(a.status).toBe('fulfilled');
		expect(a.status === 'fulfilled' && a.value.localParticipantId).toBe('participant-a');
		expect(b.status === 'rejected' && String(b.reason)).toMatch(/different wallet/);
		expect(mockCreate).toHaveBeenCalledTimes(1);
		expect(mockAcknowledge).toHaveBeenCalledTimes(1);
	});

	// A sequential replay by another wallet finds the row and must refuse it.
	it('refuses, without acking, a replay whose participant belongs to another wallet', async () => {
		mockFindFirst.mockResolvedValue({ id: 'participant-1', walletId: 'wallet-a' });
		mockProvision.mockResolvedValue({
			nodeId: 'node-1',
			advertise: 'host:5599',
			hydraVerificationKey: 'hydra-vkey',
			cardanoVerificationKey: 'cardano-vkey-raw',
			secrets: null,
		});

		await expect(reserveNodeForExchange(Network.Preprod, 'wallet-b', 'nonce-1', PERIODS)).rejects.toThrow(
			/different wallet/,
		);
		expect(mockAcknowledge).not.toHaveBeenCalled();
	});

	// No row and no secrets means the material exists only on the Host. Acking
	// there would seal the disclosure path on a node we could never operate.
	it('refuses, without acking, when neither the keys nor a prior row exist', async () => {
		mockProvision.mockResolvedValue({
			nodeId: 'node-1',
			advertise: 'host:5599',
			hydraVerificationKey: 'hydra-vkey',
			cardanoVerificationKey: 'cardano-vkey-raw',
			secrets: null,
		});

		await expect(reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS)).rejects.toThrow(
			/disclosed no keys/,
		);
		expect(mockAcknowledge).not.toHaveBeenCalled();
	});

	// A retried redemption replays the invite's nonce. Its node already holds a
	// slot, so the Host reports itself full, but the Host answers the replay
	// before it takes a port. The service must not refuse it from the count.
	it('acknowledges a replay on a full host', async () => {
		mockFetchCapabilities.mockResolvedValue({
			exchangePort: 4600,
			exchangeUrl: 'https://exchange.example.com:4600/exchange',
			ledgerParamsHash: 'params-hash',
			nodeSlots: { used: 1, capacity: 1 },
		});
		mockFindFirst.mockResolvedValue({ id: 'participant-1', walletId: 'wallet-1' });
		mockProvision.mockResolvedValue({
			nodeId: 'node-1',
			advertise: 'host:5599',
			hydraVerificationKey: 'hydra-vkey',
			cardanoVerificationKey: 'cardano-vkey-raw',
			secrets: null,
		});

		const reserved = await reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS);

		expect(mockProvision).toHaveBeenCalledWith('https://host', 'admin-token', 'nonce-1', PERIODS, expect.anything());
		expect(reserved.localParticipantId).toBe('participant-1');
		expect(mockAcknowledge).toHaveBeenCalledWith('https://host', 'admin-token', 'node-1', expect.anything());
	});

	it('explains a full host when the Host refuses a new node', async () => {
		mockProvision.mockRejectedValue(
			new HydraHostRequestError('POST /v1/nodes on the hydra host failed (507): all 1 node slots are in use', 507),
		);

		await expect(reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS)).rejects.toThrow(
			/no free node slots; drain this host.*all 1 node slots are in use/,
		);
		expect(mockCreate).not.toHaveBeenCalled();
		expect(mockAcknowledge).not.toHaveBeenCalled();
	});

	// The Host holds released peer ports until its firewall refresh lands, and
	// answers 503 meanwhile. Passed through, that became an opaque 500 with no
	// hint that a retry 30 seconds later succeeds.
	it('tells the caller to retry while the Host waits for its peer firewall', async () => {
		mockProvision.mockRejectedValue(
			new HydraHostRequestError(
				'POST /v1/nodes on the hydra host failed (503): every free node slot waits for the peer firewall',
				503,
			),
		);

		const failure = await reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS).catch(
			(error: unknown) => error,
		);

		expect(failure).toMatchObject({
			statusCode: 503,
			expose: true,
			headers: { 'Retry-After': '30' },
			message: expect.stringMatching(/retry in 30 seconds.*every free node slot waits for the peer firewall/),
		});
		expect(mockCreate).not.toHaveBeenCalled();
		expect(mockAcknowledge).not.toHaveBeenCalled();
	});

	it('explains a Host that refuses new nodes', async () => {
		mockProvision.mockRejectedValue(
			new HydraHostRequestError('POST /v1/nodes on the hydra host failed (409): maxTxSize 16384, above 15000', 409),
		);

		await expect(reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS)).rejects.toMatchObject({
			status: 409,
			message: expect.stringMatching(/refused to provision a node: .*maxTxSize 16384, above 15000/),
		});
		expect(mockCreate).not.toHaveBeenCalled();
	});

	it('passes any other Host error through', async () => {
		const failure = new HydraHostRequestError('POST /v1/nodes on the hydra host failed (500): internal error', 500);
		mockProvision.mockRejectedValue(failure);

		await expect(reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS)).rejects.toBe(failure);
	});

	// First-fit is only stable if the database returns the Hosts in a fixed order.
	it('reads the hosts oldest first', async () => {
		await reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS);
		expect(mockFindMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { createdAt: 'asc' } }));
	});

	it('passes the guarded wallet stable hydraSigningKey when provisioning a node', async () => {
		const stableVkey = 'ab'.repeat(32);
		const stableSk = `5820${'cd'.repeat(32)}`;
		mockGuardedWalletFindUnique.mockResolvedValue({
			hydraPartyVkey: stableVkey,
			hydraSigningKeyEncrypted: `enc:${stableSk}`,
		});
		mockProvision.mockResolvedValue({
			nodeId: 'node-guarded',
			advertise: '127.0.0.1:5001',
			peerPort: 5001,
			hydraVerificationKey: `5820${stableVkey}`,
			cardanoVerificationKey: `5820${'ee'.repeat(32)}`,
			secrets: { hydraSigningKey: stableSk, cardanoSigningKey: `5820${'ff'.repeat(32)}` },
		});

		await reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS);

		expect(mockProvision).toHaveBeenCalledWith(
			expect.any(String),
			expect.any(String),
			'nonce-1',
			expect.objectContaining({ ...PERIODS, hydraSigningKey: stableSk }),
			expect.anything(),
		);
		expect(mockAcknowledge).toHaveBeenCalled();
	});

	it('refuses with 409 if an older Hydra Host ignores the guarded wallet stable hydraSigningKey', async () => {
		const stableVkey = 'ab'.repeat(32);
		const otherVkey = '12'.repeat(32);
		const stableSk = `5820${'cd'.repeat(32)}`;
		mockGuardedWalletFindUnique.mockResolvedValue({
			hydraPartyVkey: stableVkey,
			hydraSigningKeyEncrypted: `enc:${stableSk}`,
		});
		mockProvision.mockResolvedValue({
			nodeId: 'node-old-host',
			advertise: '127.0.0.1:5001',
			peerPort: 5001,
			hydraVerificationKey: `5820${otherVkey}`,
			cardanoVerificationKey: `5820${'ee'.repeat(32)}`,
			secrets: { hydraSigningKey: `5820${'34'.repeat(32)}`, cardanoSigningKey: `5820${'ff'.repeat(32)}` },
		});

		await expect(reserveNodeForExchange(Network.Preprod, 'wallet-1', 'nonce-1', PERIODS)).rejects.toMatchObject({
			status: 409,
			message: expect.stringMatching(/ignored the guarded wallet's stable Hydra party key/),
		});
		expect(mockCreate).not.toHaveBeenCalled();
		expect(mockAcknowledge).not.toHaveBeenCalled();
	});
});
