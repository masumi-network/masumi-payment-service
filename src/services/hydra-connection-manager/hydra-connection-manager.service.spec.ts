import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { HydraErrorType, HydraHeadStatus, Network, OnChainState, TransactionStatus } from '@/generated/prisma/client';
import { SmartContractState } from '@masumi/payment-core/smart-contract-state';
import {
	CustomHydraHead,
	deriveHydraVerificationKeyCborHex,
	HydraNode,
	HydraProtocolError,
	HydraTransactionType,
	HydraTransportError,
	type HydraConfirmedTransaction,
} from '@/lib/hydra';
import { HydraNodeEvent } from '@/lib/hydra/hydra/types';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encrypt } from '@/utils/security/encryption';

const mockTransactionFindFirst = jest.fn<(_args: unknown) => Promise<unknown>>();
const mockTransactionFindUnique = jest.fn<(_args: unknown) => Promise<unknown>>();
const mockHydraHeadFindUnique = jest.fn<(_args: unknown) => Promise<unknown>>();
const mockHydraHeadUpdate = jest.fn<(_args: unknown) => Promise<{ ownerEpoch: bigint }>>();
const mockHydraHeadUpdateMany = jest.fn<(_args: unknown) => Promise<{ count: number }>>();
const mockPrismaTransaction = jest.fn<(...args: any[]) => Promise<unknown>>();
const mockQueryRaw = jest.fn<(...args: any[]) => Promise<unknown[]>>();
const mockPaymentRequestUpdateMany = jest.fn<(_args: unknown) => Promise<{ count: number }>>();
const mockPurchaseRequestUpdateMany = jest.fn<(_args: unknown) => Promise<{ count: number }>>();
const mockApplyDatum = jest.fn<(_args: unknown) => Promise<'applied' | 'irrelevant' | 'retry'>>();
const mockApplyTerminal = jest.fn<(_args: unknown) => Promise<'applied' | 'irrelevant' | 'retry'>>();
const mockFindRequestLineages =
	jest.fn<(_paymentSourceId: string, _identifiers: Iterable<string>) => Promise<Map<string, unknown[]>>>();
const mockParseEvidence = jest.fn<(cborHex: string) => unknown>();
const mockFetchUtxos = jest.fn<(_txId?: string) => Promise<unknown[]>>();
const mockDecodeV2ContractDatum = jest.fn<(...args: unknown[]) => unknown>();
const mockRecordHeadError = jest.fn<(...args: unknown[]) => Promise<boolean>>();
const mockTriggerPostTxFailed = jest.fn<(...args: unknown[]) => Promise<void>>();

const transactionClient = {
	$queryRaw: mockQueryRaw,
	hydraHead: { updateMany: mockHydraHeadUpdateMany },
	paymentRequest: { updateMany: mockPaymentRequestUpdateMany },
	purchaseRequest: { updateMany: mockPurchaseRequestUpdateMany },
};

jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	prisma: {
		$transaction: mockPrismaTransaction,
		transaction: { findFirst: mockTransactionFindFirst, findUnique: mockTransactionFindUnique },
		hydraHead: {
			findUnique: mockHydraHeadFindUnique,
			update: mockHydraHeadUpdate,
			updateMany: mockHydraHeadUpdateMany,
		},
	},
}));

jest.unstable_mockModule('@masumi/payment-core/logger', () => ({
	logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.unstable_mockModule('./hydra-datum-sync', () => ({
	applyDatumStateToLocalRequests: mockApplyDatum,
	findHydraRequestLineages: mockFindRequestLineages,
}));

// Mocked separately since the terminal spend moved to its own module: leaving it
// on the sync mock let the real terminal module load and ask that mock for
// constants it does not carry.
jest.unstable_mockModule('./hydra-datum-terminal', () => ({
	applyTerminalHydraSpends: mockApplyTerminal,
}));

jest.unstable_mockModule('./hydra-transaction-evidence', () => ({
	parseHydraTransactionEvidence: mockParseEvidence,
}));

jest.unstable_mockModule('@/utils/converter/string-datum-convert', () => ({
	decodeV2ContractDatum: mockDecodeV2ContractDatum,
}));

jest.unstable_mockModule('@/services/hydra-head-error/record', () => ({
	recordHeadError: mockRecordHeadError,
}));

jest.unstable_mockModule('@/services/webhooks/events.service', () => ({
	webhookEventsService: { triggerHydraHeadPostTxFailed: mockTriggerPostTxFailed },
}));

const { HydraConnectionManager } = await import('./hydra-connection-manager.service');
const { failClosedAfterStatusPersistenceFailure } = await import('./head-status-persistence');
const { resolveNodeAuthToken } = await import('./head-configuration');

it('derives the Host credential for one node before runtime transport uses it', () => {
	const host = { encryptedUserToken: encrypt('u'.repeat(40)) };
	expect(resolveNodeAuthToken(host, 'node-1')).toBe('b90d56dadfb3e960e97f4dc4de836a46402b7b44f0d396f269e3464189ac8179');
	expect(resolveNodeAuthToken(host, 'node-2')).not.toBe(resolveNodeAuthToken(host, 'node-1'));
});

function confirmedTransaction(txId: string): HydraConfirmedTransaction {
	return {
		type: HydraTransactionType.TxConwayEra,
		cborHex: txId,
		description: '',
		txId,
		confirmedAtMs: Date.parse('2026-07-22T10:00:00Z'),
		snapshotSequence: txId === 't1' ? 1 : 2,
		snapshotTransactionIndex: 0,
	};
}

function connectableConfiguredHead(id = 'head-1') {
	const localSigningKey = `5820${'11'.repeat(32)}`;
	const remoteSigningKey = `5820${'22'.repeat(32)}`;
	return {
		id,
		isEnabled: true,
		status: HydraHeadStatus.Idle,
		initTxHash: null,
		headIdentifier: null,
		lastReconciledSnapshotSequence: null,
		lastReconciledSnapshotTransactionIndex: null,
		LocalParticipant: {
			walletId: 'local-wallet',
			hostNodeId: 'node-1',
			nodeHttpUrl: 'http://127.0.0.1:4001',
			nodeUrl: 'ws://127.0.0.1:4001',
			HydraSecretKey: { hydraSK: encrypt(localSigningKey) },
			HydraHost: {
				encryptedUserToken: encrypt('host-user-token'),
				allowInsecureHttp: true,
				pauseStopRequestedAt: null as Date | null,
			},
		},
		RemoteParticipants: [
			{
				walletId: 'remote-wallet',
				HydraVerificationKey: { hydraVK: deriveHydraVerificationKeyCborHex(remoteSigningKey) },
			},
		],
		HydraRelation: {
			network: Network.Preprod,
			localHotWalletId: 'local-wallet',
			remoteWalletId: 'remote-wallet',
			LocalHotWallet: {
				deletedAt: null,
				PaymentSource: { network: Network.Preprod, deletedAt: null, disableSyncAt: null },
			},
			RemoteWallet: {
				PaymentSource: { network: Network.Preprod, deletedAt: null, disableSyncAt: null },
			},
		},
	};
}

/**
 * Reach into the private per-head session the way these tests used to reach
 * into the manager's parallel maps: fabricate an attachment, or inspect the
 * one the code under test left behind.
 */
type FabricatedAttachment = { head: unknown; provider: unknown; ownerEpoch: bigint };
type SessionReachIn = {
	attach: (attachment: FabricatedAttachment) => void;
	attachment: { head: unknown; provider: unknown } | null;
	_statusQueue?: Promise<void> | null;
};
function sessionOf(manager: unknown, hydraHeadId: string): SessionReachIn {
	return (manager as { sessionFor: (id: string) => SessionReachIn }).sessionFor(hydraHeadId);
}
function attachFabricatedHead(manager: unknown, hydraHeadId: string, head: unknown, provider: unknown = {}): void {
	sessionOf(manager, hydraHeadId).attach({ head, provider, ownerEpoch: 1n });
}

describe('HydraConnectionManager confirmed transaction output sync', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockHydraHeadUpdate.mockResolvedValue({ ownerEpoch: 1n });
		mockPrismaTransaction.mockImplementation(
			async (operation: (tx: unknown) => Promise<unknown>) => await operation(transactionClient),
		);
		mockPaymentRequestUpdateMany.mockResolvedValue({ count: 0 });
		mockPurchaseRequestUpdateMany.mockResolvedValue({ count: 0 });
		mockTransactionFindFirst.mockResolvedValue(null);
		mockTransactionFindUnique.mockResolvedValue(null);
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			initTxHash: 'a'.repeat(64),
			status: HydraHeadStatus.Idle,
			headIdentifier: null,
			openedAt: null,
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 0n,
			HydraRelation: {
				LocalHotWallet: {
					PaymentSource: {
						id: 'source-1',
						network: Network.Preprod,
						smartContractAddress: 'addr_test1_contract',
					},
				},
			},
		});
		mockHydraHeadUpdateMany.mockResolvedValue({ count: 1 });
		mockFetchUtxos.mockResolvedValue([]);
		mockApplyDatum.mockResolvedValue('applied');
		mockApplyTerminal.mockResolvedValue('irrelevant');
		mockFindRequestLineages.mockResolvedValue(new Map());
		mockDecodeV2ContractDatum.mockReturnValue({
			blockchainIdentifier: 'blockchain-1',
			state: SmartContractState.ResultSubmitted,
		});
		mockParseEvidence.mockImplementation((txId) => ({
			txHash: txId,
			inputs: [],
			spends: [],
			signerVkeys: [],
			outputs: [
				{
					outputIndex: txId === 't1' ? 1 : 2,
					address: 'addr_test1_contract',
					amount: [{ unit: 'lovelace', quantity: '10000000' }],
					plutusData: 'd87980',
				},
			],
		}));
	});

	it('fails closed before transport startup when a legacy head has no remote verification key', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			id: 'legacy-head',
			isEnabled: true,
			status: HydraHeadStatus.Idle,
			initTxHash: null,
			LocalParticipant: {
				walletId: 'wallet-1',
				nodeHttpUrl: 'http://127.0.0.1:4001',
				nodeUrl: 'ws://127.0.0.1:4001',
				HydraSecretKey: { hydraSK: 'not-reached' },
			},
			RemoteParticipants: [],
		});

		await expect(manager.connect({ id: 'legacy-head' })).rejects.toThrow(/exactly one configured remote participant/);
	});

	it('fails closed when participant wallets do not match the head relation', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			id: 'corrupt-head',
			isEnabled: true,
			status: HydraHeadStatus.Idle,
			initTxHash: null,
			LocalParticipant: {
				walletId: 'wrong-local-wallet',
				nodeHttpUrl: 'http://127.0.0.1:4001',
				nodeUrl: 'ws://127.0.0.1:4001',
				HydraSecretKey: { hydraSK: 'not-reached' },
			},
			RemoteParticipants: [{ walletId: 'remote-wallet', HydraVerificationKey: { hydraVK: 'not-reached' } }],
			HydraRelation: { localHotWalletId: 'local-wallet', remoteWalletId: 'remote-wallet' },
		});

		await expect(manager.connect({ id: 'corrupt-head' })).rejects.toThrow(/did not match the wallets/);
	});

	it('fails closed when relation participants belong to different networks', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			id: 'cross-network-head',
			isEnabled: true,
			status: HydraHeadStatus.Idle,
			initTxHash: null,
			LocalParticipant: {
				walletId: 'local-wallet',
				hostNodeId: 'node-1',
				nodeHttpUrl: 'http://127.0.0.1:4001',
				nodeUrl: 'ws://127.0.0.1:4001',
				HydraSecretKey: { hydraSK: 'not-reached' },
			},
			RemoteParticipants: [{ walletId: 'remote-wallet', HydraVerificationKey: { hydraVK: 'not-reached' } }],
			HydraRelation: {
				network: Network.Preprod,
				localHotWalletId: 'local-wallet',
				remoteWalletId: 'remote-wallet',
				LocalHotWallet: {
					deletedAt: null,
					PaymentSource: { network: Network.Preprod, deletedAt: null, disableSyncAt: null },
				},
				RemoteWallet: {
					PaymentSource: { network: Network.Mainnet, deletedAt: null, disableSyncAt: null },
				},
			},
		});

		await expect(manager.connect({ id: 'cross-network-head' })).rejects.toThrow(/same network/);
	});

	it('fails closed when a relation payment source has sync disabled', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			id: 'disabled-source-head',
			isEnabled: true,
			status: HydraHeadStatus.Idle,
			initTxHash: null,
			LocalParticipant: {
				walletId: 'local-wallet',
				hostNodeId: 'node-1',
				nodeHttpUrl: 'http://127.0.0.1:4001',
				nodeUrl: 'ws://127.0.0.1:4001',
				HydraSecretKey: { hydraSK: 'not-reached' },
			},
			RemoteParticipants: [{ walletId: 'remote-wallet', HydraVerificationKey: { hydraVK: 'not-reached' } }],
			HydraRelation: {
				network: Network.Preprod,
				localHotWalletId: 'local-wallet',
				remoteWalletId: 'remote-wallet',
				LocalHotWallet: {
					deletedAt: null,
					PaymentSource: { network: Network.Preprod, deletedAt: null, disableSyncAt: new Date() },
				},
				RemoteWallet: {
					PaymentSource: { network: Network.Preprod, deletedAt: null, disableSyncAt: null },
				},
			},
		});

		await expect(manager.connect({ id: 'disabled-source-head' })).rejects.toThrow(/active, sync-enabled/);
	});

	it('fails closed before loading keys or starting transport when the head is disabled', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			id: 'disabled-head',
			isEnabled: false,
			status: HydraHeadStatus.Idle,
			initTxHash: null,
		});

		await expect(manager.connect({ id: 'disabled-head' })).rejects.toThrow(/head disabled-head is disabled/);
	});

	it('refuses a reconnect after the Host requested its nodes stop', async () => {
		const manager = new HydraConnectionManager();
		const head = connectableConfiguredHead();
		head.LocalParticipant.HydraHost.pauseStopRequestedAt = new Date();
		mockHydraHeadFindUnique.mockResolvedValue(head);
		const probe = jest.spyOn(manager as unknown as { probeNode: () => Promise<void> }, 'probeNode');

		await expect(manager.connect({ id: head.id })).rejects.toThrow(/stopped nodes for maintenance/);
		expect(probe).not.toHaveBeenCalled();
	});

	it('shares one in-flight transport startup across concurrent connect callers', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue(connectableConfiguredHead());
		let releaseProbe!: () => void;
		let markProbeStarted!: () => void;
		const probeStarted = new Promise<void>((resolve) => {
			markProbeStarted = resolve;
		});
		const probeResult = new Promise<void>((resolve) => {
			releaseProbe = resolve;
		});
		const probeSpy = jest
			.spyOn(manager as unknown as { probeNode: () => Promise<void> }, 'probeNode')
			.mockImplementation(async () => {
				markProbeStarted();
				return await probeResult;
			});
		const connectSpy = jest.spyOn(CustomHydraHead.prototype, 'connect').mockImplementation(async () => undefined);

		try {
			const firstConnect = manager.connect({ id: 'head-1' });
			await probeStarted;
			const secondConnect = manager.connect({ id: 'head-1' });

			expect(mockHydraHeadFindUnique).toHaveBeenCalledTimes(1);
			releaseProbe();
			await Promise.all([firstConnect, secondConnect]);
			expect(connectSpy).toHaveBeenCalledTimes(1);
			expect(manager.isConnected('head-1')).toBe(true);
		} finally {
			probeSpy.mockRestore();
			connectSpy.mockRestore();
		}
	});

	it('does not publish a transport revoked while its reachability probe is pending', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue(connectableConfiguredHead());
		let releaseProbe!: () => void;
		let markProbeStarted!: () => void;
		const probeStarted = new Promise<void>((resolve) => {
			markProbeStarted = resolve;
		});
		const probeResult = new Promise<void>((resolve) => {
			releaseProbe = resolve;
		});
		const probeSpy = jest
			.spyOn(manager as unknown as { probeNode: () => Promise<void> }, 'probeNode')
			.mockImplementation(async () => {
				markProbeStarted();
				return await probeResult;
			});
		const connectSpy = jest.spyOn(CustomHydraHead.prototype, 'connect').mockImplementation(async () => undefined);

		try {
			const pendingConnect = manager.connect({ id: 'head-1' });
			await probeStarted;
			await manager.disconnect('head-1');
			releaseProbe();

			await expect(pendingConnect).rejects.toThrow('transport was revoked while connecting');
			expect(connectSpy).not.toHaveBeenCalled();
			expect(manager.isConnected('head-1')).toBe(false);
		} finally {
			probeSpy.mockRestore();
			connectSpy.mockRestore();
		}
	});

	// Init answers a transport error with a retryable 502 that names its reason,
	// and records no head error. The reason is what tells a node still starting
	// from a wrong URL or token.
	describe('when the node probe fails', () => {
		const previousTrustedHosts = process.env.HYDRA_TRUSTED_PRIVATE_HOSTS;
		const servers: Server[] = [];
		const listen = async (server: Server): Promise<string> => {
			servers.push(server);
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
			return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		};
		const configuredAt = (url: string) => {
			const head = connectableConfiguredHead();
			head.LocalParticipant.nodeHttpUrl = url;
			head.LocalParticipant.nodeUrl = url.replace(/^http/, 'ws');
			return head;
		};
		beforeEach(() => {
			process.env.HYDRA_TRUSTED_PRIVATE_HOSTS = '127.0.0.1';
		});
		afterEach(async () => {
			if (previousTrustedHosts === undefined) delete process.env.HYDRA_TRUSTED_PRIVATE_HOSTS;
			else process.env.HYDRA_TRUSTED_PRIVATE_HOSTS = previousTrustedHosts;
			await Promise.all(
				servers.splice(0).map(
					(server) =>
						new Promise<void>((resolve) => {
							server.closeAllConnections();
							server.close(() => resolve());
						}),
				),
			);
		});

		it('keeps the refused socket error as the cause', async () => {
			const manager = new HydraConnectionManager();
			const server = createServer();
			const url = await listen(server);
			await new Promise<void>((resolve) => server.close(() => resolve()));
			mockHydraHeadFindUnique.mockResolvedValue(configuredAt(url));

			const error = await manager.connect({ id: 'head-1' }).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(HydraTransportError);
			// A node that is down must not read as one too slow to answer.
			expect((error as Error).message).toContain('unreachable for head head-1');
			expect((error as HydraTransportError).cause).toMatchObject({ code: 'ECONNREFUSED' });
			expect(manager.isConnected('head-1')).toBe(false);
		});

		// A node too slow to answer and a node that is down need different fixes.
		it('says the probe timed out', async () => {
			const manager = new HydraConnectionManager() as unknown as {
				probeNode: (id: string, url: string, token: string | undefined, timeoutMs: number) => Promise<void>;
			};
			const url = await listen(createServer(() => undefined));
			const probeTimeoutMs = 50;
			const error = await manager
				.probeNode('head-1', url, undefined, probeTimeoutMs)
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(HydraTransportError);
			expect((error as Error).message).toContain(`did not answer within ${probeTimeoutMs}ms`);
		});

		it('names the status a node answered with', async () => {
			const manager = new HydraConnectionManager();
			const url = await listen(createServer((_request, reply) => reply.writeHead(401).end()));
			mockHydraHeadFindUnique.mockResolvedValue(configuredAt(url));

			const error = await manager.connect({ id: 'head-1' }).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(HydraTransportError);
			expect((error as Error).message).toContain('answered the probe with HTTP 401');
		});

		it('includes the Hydra Host JSON error detail on non-OK probe responses', async () => {
			const manager = new HydraConnectionManager();
			const url = await listen(
				createServer((_request, reply) => {
					reply.writeHead(409, { 'Content-Type': 'application/json' });
					reply.end(JSON.stringify({ error: 'node is Failed, its API is closed' }));
				}),
			);
			mockHydraHeadFindUnique.mockResolvedValue(configuredAt(url));

			const error = await manager.connect({ id: 'head-1' }).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(HydraTransportError);
			expect((error as Error).message).toContain('answered the probe with HTTP 409: node is Failed, its API is closed');
		});

		it('refuses an untrusted private Host before its runtime probe sends a request', async () => {
			let hits = 0;
			const url = await listen(
				createServer((_request, reply) => {
					hits += 1;
					reply.writeHead(200).end();
				}),
			);
			process.env.HYDRA_TRUSTED_PRIVATE_HOSTS = '';
			mockHydraHeadFindUnique.mockResolvedValue(configuredAt(url));
			const manager = new HydraConnectionManager();
			await expect(manager.connect({ id: 'head-1' })).rejects.toMatchObject({ cause: { statusCode: 400 } });
			expect(hits).toBe(0);
			expect(mockHydraHeadUpdate).not.toHaveBeenCalled();
		});

		it('keeps later runtime requests guarded after the initial probe succeeds', async () => {
			let hits = 0;
			const url = await listen(
				createServer((_request, reply) => {
					hits += 1;
					reply.writeHead(200).end('{}');
				}),
			);
			process.env.HYDRA_TRUSTED_PRIVATE_HOSTS = '';
			mockHydraHeadFindUnique.mockResolvedValue(configuredAt(url));
			const manager = new HydraConnectionManager();
			const probeSpy = jest
				.spyOn(manager as unknown as { probeNode: () => Promise<void> }, 'probeNode')
				.mockResolvedValue(undefined);
			const connectSpy = jest.spyOn(CustomHydraHead.prototype, 'connect').mockImplementation(async function (
				this: CustomHydraHead,
			) {
				await this.mainNode.get('/head');
			});
			try {
				await expect(manager.connect({ id: 'head-1' })).rejects.toMatchObject({ cause: { statusCode: 400 } });
				expect(hits).toBe(0);
			} finally {
				probeSpy.mockRestore();
				connectSpy.mockRestore();
			}
		});

		// Real servers: the redirect mode is a runtime behavior, and CI runs the production Node.
		it('reports a redirect as its status and does not follow it', async () => {
			const listen = (server: Server) =>
				new Promise<number>((resolve) =>
					server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
				);
			let targetHits = 0;
			const target = createServer((_request, reply) => {
				targetHits += 1;
				reply.writeHead(200).end();
			});
			const targetPort = await listen(target);
			const node = createServer((_request, reply) => {
				reply.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/protocol-parameters` }).end();
			});
			const nodePort = await listen(node);
			const manager = new HydraConnectionManager() as unknown as {
				probeNode: (hydraHeadId: string, httpUrl: string, authToken?: string) => Promise<void>;
			};

			try {
				await expect(manager.probeNode('head-1', `http://127.0.0.1:${nodePort}`, 'host-user-token')).rejects.toThrow(
					'answered the probe with HTTP 302',
				);
				expect(targetHits).toBe(0);
			} finally {
				node.close();
				target.close();
			}
		});

		// A retry cannot fix a blank token, so it must not read as unreachable.
		it('raises a blank token as a protocol error before probing', async () => {
			const manager = new HydraConnectionManager();
			const head = connectableConfiguredHead();
			head.LocalParticipant.HydraHost.encryptedUserToken = encrypt('   ');
			mockHydraHeadFindUnique.mockResolvedValue(head);
			const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('the probe must not run'));

			await expect(manager.connect({ id: 'head-1' })).rejects.toBeInstanceOf(HydraProtocolError);
			expect(fetchSpy).not.toHaveBeenCalled();
		});
	});

	it('does not publish a transport revoked while its owner epoch is being acquired', async () => {
		// The second revocation window: epoch acquisition awaits the database
		// after the probe's generation check passed, so a disconnect landing in
		// that gap must still win over the connect.
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue(connectableConfiguredHead());
		let releaseEpoch!: () => void;
		let markEpochAcquisitionStarted!: () => void;
		const epochAcquisitionStarted = new Promise<void>((resolve) => {
			markEpochAcquisitionStarted = resolve;
		});
		const epochResult = new Promise<{ ownerEpoch: bigint }>((resolve) => {
			releaseEpoch = () => resolve({ ownerEpoch: 1n });
		});
		mockHydraHeadUpdate.mockImplementation(async () => {
			markEpochAcquisitionStarted();
			return await epochResult;
		});
		const probeSpy = jest
			.spyOn(manager as unknown as { probeNode: () => Promise<void> }, 'probeNode')
			.mockResolvedValue(undefined);
		const connectSpy = jest.spyOn(CustomHydraHead.prototype, 'connect').mockImplementation(async () => undefined);

		try {
			const pendingConnect = manager.connect({ id: 'head-1' });
			await epochAcquisitionStarted;
			await manager.disconnect('head-1');
			releaseEpoch();

			await expect(pendingConnect).rejects.toThrow('transport was revoked while connecting');
			expect(connectSpy).not.toHaveBeenCalled();
			expect(manager.isConnected('head-1')).toBe(false);
		} finally {
			probeSpy.mockRestore();
			connectSpy.mockRestore();
		}
	});

	it.each([
		['disabled', { isEnabled: false, initTxHash: 'a'.repeat(64) }],
		['not independently verified', { isEnabled: true, initTxHash: null }],
	])('does not apply confirmed L2 evidence when the durable head is %s', async (_reason, durableHead) => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue(durableHead);

		await expect(manager.handleTxConfirmed('head-1', 't1', confirmedTransaction('t1'))).resolves.toBe('retry');

		expect(mockParseEvidence).not.toHaveBeenCalled();
		expect(mockApplyDatum).not.toHaveBeenCalled();
		expect(mockApplyTerminal).not.toHaveBeenCalled();
	});

	it('serializes status writes so a slow earlier state cannot overwrite a later state', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		let releaseFirst!: () => void;
		mockHydraHeadUpdateMany.mockImplementationOnce(
			async () =>
				await new Promise<{ count: number }>((resolve) => {
					releaseFirst = () => resolve({ count: 1 });
				}),
		);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);
		head.emit('StatusChange', { status: HydraHeadStatus.Open });
		head.emit('StatusChange', { status: HydraHeadStatus.Final });
		await new Promise((resolve) => setImmediate(resolve));
		expect(mockHydraHeadUpdateMany).toHaveBeenCalledTimes(1);
		releaseFirst();
		await manager.flushHeadStatus('head-1');
		expect(mockHydraHeadUpdateMany).toHaveBeenCalledTimes(2);
		expect(
			mockHydraHeadUpdateMany.mock.calls.map(([call]) => (call as { data: { status: string } }).data.status),
		).toEqual([HydraHeadStatus.Open, HydraHeadStatus.Final]);
	});

	it('persists a rollback frame received while websocket disconnect is in flight', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & {
			mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock; disconnect: jest.Mock };
		};
		const disconnect = jest.fn(async () => {
			head.emit('StatusChange', {
				status: HydraHeadStatus.FanoutPossible,
				headId: 'a'.repeat(56),
				snapshotNumber: 9,
			});
		});
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn(), disconnect });
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Final,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: new Date('2026-07-22T12:00:00Z'),
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		mockQueryRaw.mockResolvedValue([
			{
				id: 'head-1',
				hydraRelationId: 'relation-1',
				isEnabled: true,
				status: HydraHeadStatus.Final,
				headIdentifier: 'a'.repeat(56),
				fanoutTxHash: null,
			},
		]);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);
		attachFabricatedHead(manager, 'head-1', head);

		await manager.disconnect('head-1');

		expect(disconnect).toHaveBeenCalledTimes(1);
		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					status: HydraHeadStatus.FanoutPossible,
					finalizedAt: null,
					reconciliationCompletedAt: null,
				}),
			}),
		);
		expect(sessionOf(manager, 'head-1').attachment).toBeNull();
	});

	it('does not let an older disconnect tear down a replacement transport or its status queue', async () => {
		const manager = new HydraConnectionManager();
		let signalDisconnectStarted!: () => void;
		const disconnectStarted = new Promise<void>((resolve) => {
			signalDisconnectStarted = resolve;
		});
		let finishDisconnect!: () => void;
		const disconnectFinished = new Promise<void>((resolve) => {
			finishDisconnect = resolve;
		});
		const oldMainNode = Object.assign(new EventEmitter(), {
			disconnect: jest.fn(async () => {
				signalDisconnectStarted();
				await disconnectFinished;
			}),
		});
		const oldHead = Object.assign(new EventEmitter(), { mainNode: oldMainNode });
		const replacementHead = Object.assign(new EventEmitter(), {
			mainNode: Object.assign(new EventEmitter(), { disconnect: jest.fn(async () => undefined) }),
		});
		attachFabricatedHead(manager, 'head-1', oldHead, { generation: 'old' });

		const draining = manager.disconnect('head-1');
		await disconnectStarted;
		const session = sessionOf(manager, 'head-1');
		const replacementAttachment = { head: replacementHead, provider: { generation: 'replacement' }, ownerEpoch: 2n };
		const replacementStatus = Promise.resolve();
		session.attach(replacementAttachment);
		session._statusQueue = replacementStatus;
		finishDisconnect();

		await draining;

		expect(session.attachment).toBe(replacementAttachment);
		expect(session._statusQueue).toBe(replacementStatus);
		expect(oldMainNode.disconnect).toHaveBeenCalledTimes(1);
	});

	it('drains a headless rollback and removes listeners when pinned connect then rejects', async () => {
		const manager = new HydraConnectionManager();
		(manager as unknown as { probeNode: () => Promise<void> }).probeNode = async () => undefined;
		// The rollback disables the head and schedules a transport release; that
		// release would outlive this test and read the next test's mocked rows.
		(manager as unknown as { scheduleStatusPersistenceRecovery: jest.Mock }).scheduleStatusPersistenceRecovery =
			jest.fn();
		const localSigningKey = `5820${'11'.repeat(32)}`;
		const remoteSigningKey = `5820${'22'.repeat(32)}`;
		const configuredHead = {
			id: 'head-1',
			isEnabled: true,
			status: HydraHeadStatus.Open,
			initTxHash: 'b'.repeat(64),
			headIdentifier: 'a'.repeat(56),
			lastReconciledSnapshotSequence: null,
			lastReconciledSnapshotTransactionIndex: null,
			LocalParticipant: {
				walletId: 'local-wallet',
				hostNodeId: 'node-1',
				nodeHttpUrl: 'http://127.0.0.1:4001',
				nodeUrl: 'ws://127.0.0.1:4001',
				HydraSecretKey: { hydraSK: encrypt(localSigningKey) },
				HydraHost: { encryptedUserToken: encrypt('host-user-token'), allowInsecureHttp: true },
			},
			RemoteParticipants: [
				{
					walletId: 'remote-wallet',
					HydraVerificationKey: { hydraVK: deriveHydraVerificationKeyCborHex(remoteSigningKey) },
				},
			],
			HydraRelation: {
				network: Network.Preprod,
				localHotWalletId: 'local-wallet',
				remoteWalletId: 'remote-wallet',
				LocalHotWallet: {
					deletedAt: null,
					PaymentSource: { network: Network.Preprod, deletedAt: null, disableSyncAt: null },
				},
				RemoteWallet: {
					PaymentSource: { network: Network.Preprod, deletedAt: null, disableSyncAt: null },
				},
			},
		};
		mockHydraHeadFindUnique.mockResolvedValueOnce(configuredHead).mockResolvedValueOnce({
			isEnabled: true,
			status: HydraHeadStatus.Open,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 4n,
			// Matches the epoch this connect acquires: the rollback below must pass
			// the ownership fence, not be mistaken for a superseded session's write.
			ownerEpoch: 1n,
		});
		mockQueryRaw.mockResolvedValue([
			{
				id: 'head-1',
				hydraRelationId: 'relation-1',
				isEnabled: true,
				status: HydraHeadStatus.Open,
				headIdentifier: 'a'.repeat(56),
				fanoutTxHash: null,
				ownerEpoch: 1n,
			},
		]);
		let createdHead: CustomHydraHead | undefined;
		const connectSpy = jest.spyOn(CustomHydraHead.prototype, 'connect').mockImplementation(async function (
			this: CustomHydraHead,
		) {
			createdHead = this;
			this.emit('StatusChange', { status: HydraHeadStatus.Idle });
			throw new Error('pinned connect rejected after Idle rollback');
		});
		const nodeDisconnectSpy = jest.spyOn(HydraNode.prototype, 'disconnect').mockResolvedValue(undefined);

		try {
			await expect(manager.connect({ id: 'head-1' })).rejects.toThrow('pinned connect rejected after Idle rollback');
		} finally {
			connectSpy.mockRestore();
			nodeDisconnectSpy.mockRestore();
		}

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					status: HydraHeadStatus.Idle,
					isEnabled: false,
					initTxHash: null,
				}),
			}),
		);
		expect(createdHead?.listenerCount('StatusChange')).toBe(0);
		expect(createdHead?.mainNode.listenerCount('StatusChange')).toBe(0);
		expect(sessionOf(manager, 'head-1')._statusQueue ?? null).toBeNull();
		expect(sessionOf(manager, 'head-1').attachment).toBeNull();
	});

	// A connect that fails builds a new transport each time, so the replay error
	// window must outlive it, or a stuck head writes a row per reconnect. Only a
	// deliberate disconnect ends it, also when no transport is attached.
	it('records a repeated replay error once across failed connects until a disconnect', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue(connectableConfiguredHead());
		mockRecordHeadError.mockResolvedValue(true);
		const probeSpy = jest
			.spyOn(manager as unknown as { probeNode: () => Promise<void> }, 'probeNode')
			.mockResolvedValue(undefined);
		const connectSpy = jest.spyOn(CustomHydraHead.prototype, 'connect').mockImplementation(async function (
			this: CustomHydraHead,
		) {
			this.mainNode.emit(HydraNodeEvent.HistoryReplayFailed, new Error('Hydra frame head id did not match'));
			throw new Error('pinned connect rejected');
		});
		const nodeDisconnectSpy = jest.spyOn(HydraNode.prototype, 'disconnect').mockResolvedValue(undefined);
		const replayRows = () => mockRecordHeadError.mock.calls.filter((call) => call[4] === 'HistoryReplay');

		try {
			await expect(manager.connect({ id: 'head-1' })).rejects.toThrow('pinned connect rejected');
			await expect(manager.connect({ id: 'head-1' })).rejects.toThrow('pinned connect rejected');
			expect(replayRows()).toHaveLength(1);

			await manager.disconnect('head-1');
			await expect(manager.connect({ id: 'head-1' })).rejects.toThrow('pinned connect rejected');
			expect(replayRows()).toHaveLength(2);
		} finally {
			await manager.disconnect('head-1');
			probeSpy.mockRestore();
			connectSpy.mockRestore();
			nodeDisconnectSpy.mockRestore();
		}
	});

	// The node posts a contest on its own when a peer closes on an old snapshot.
	// When that post fails nothing is waiting on it, so without a record and an
	// alert the operator never learns why. Every failure is announced; a failed
	// Close already has its caller's CommandFailed row, so it gets no second one.
	it('announces every L1 transaction the node could not post and records it once', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { status: HydraHeadStatus } };
		head.mainNode = Object.assign(new EventEmitter(), { status: HydraHeadStatus.Closed });
		mockRecordHeadError.mockResolvedValue(true);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.mainNode.emit('PostTxFailed', { postChainTxTag: 'CloseTx', reason: 'NotEnoughFuel', answersCommand: true });
		head.mainNode.emit('PostTxFailed', {
			postChainTxTag: 'ContestTx',
			reason: 'NotEnoughFuel: fund the node',
			answersCommand: false,
		});

		expect(mockTriggerPostTxFailed.mock.calls.map(([payload]) => payload)).toEqual([
			expect.objectContaining({ hydraHeadId: 'head-1', postChainTxTag: 'CloseTx', reportedToCaller: true }),
			expect.objectContaining({
				hydraHeadId: 'head-1',
				headStatus: HydraHeadStatus.Closed,
				postChainTxTag: 'ContestTx',
				reason: 'NotEnoughFuel: fund the node',
				reportedToCaller: false,
			}),
		]);
		expect(mockRecordHeadError).toHaveBeenCalledTimes(1);
		expect(mockRecordHeadError).toHaveBeenCalledWith(
			'head-1',
			HydraHeadStatus.Closed,
			HydraErrorType.PostTxOnChainFailed,
			'ContestTx failed: NotEnoughFuel: fund the node',
			'PostTx:ContestTx',
		);
	});

	it('persists the close admission gate when another participant closes the head', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Open,
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 0n,
		});
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Closed, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ status: HydraHeadStatus.Closed, isClosing: true }),
			}),
		);
	});

	/**
	 * HeadIsClosed carries no transaction id, so the close transaction is read
	 * from the node's own state output. Written after the status CAS and guarded
	 * on null: it is an informational field and must never be able to disturb the
	 * transition itself.
	 */
	it('names the transaction that closed the head', async () => {
		const manager = new HydraConnectionManager();
		const closeTx = 'f'.repeat(64);
		const fetchHeadOutputTxId = jest.fn(async () => closeTx);
		const head = new EventEmitter() as EventEmitter & {
			mainNode: EventEmitter & {
				pinExpectedHeadId: jest.Mock;
				fetchHeadOutputTxId: jest.Mock<() => Promise<string | undefined>>;
			};
		};
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn(), fetchHeadOutputTxId });
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Open,
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 0n,
		});
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Closed, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(fetchHeadOutputTxId).toHaveBeenCalledTimes(1);
		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith({
			where: { id: 'head-1', closeTxHash: null },
			data: { closeTxHash: closeTx },
		});
	});

	it('still closes the head when the close transaction cannot be read', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & {
			mainNode: EventEmitter & {
				pinExpectedHeadId: jest.Mock;
				fetchHeadOutputTxId: jest.Mock<() => Promise<string | undefined>>;
			};
		};
		head.mainNode = Object.assign(new EventEmitter(), {
			pinExpectedHeadId: jest.fn(),
			fetchHeadOutputTxId: jest.fn(async (): Promise<string | undefined> => {
				throw new Error('node unreachable');
			}),
		});
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Open,
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 0n,
		});
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Closed, headId: 'a'.repeat(56) });
		await expect(manager.flushHeadStatus('head-1')).resolves.toBeUndefined();

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ status: HydraHeadStatus.Closed }),
			}),
		);
		expect(mockHydraHeadUpdateMany).not.toHaveBeenCalledWith(
			expect.objectContaining({ data: expect.objectContaining({ closeTxHash: expect.anything() }) }),
		);
	});

	it('pins a fresh head only after its identifier is durably CAS-persisted', async () => {
		const manager = new HydraConnectionManager();
		const order: string[] = [];
		const pinExpectedHeadId = jest.fn(() => order.push('pin'));
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId });
		mockHydraHeadUpdateMany.mockImplementation(async () => {
			expect(pinExpectedHeadId).not.toHaveBeenCalled();
			order.push('persist');
			return { count: 1 };
		});
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Initializing, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(order).toEqual(['persist', 'pin']);
		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ headIdentifier: null }),
				data: expect.objectContaining({ headIdentifier: 'a'.repeat(56) }),
			}),
		);
	});

	it('does not pin and fails closed when every durable status CAS fails', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		mockHydraHeadUpdateMany.mockResolvedValue({ count: 0 });
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Initializing, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		// Three status CAS misses, then the fail-closed write: first only from
		// enabled (it misses here, as every write does), then unconditionally.
		expect(mockHydraHeadUpdateMany).toHaveBeenCalledTimes(5);
		expect(mockHydraHeadUpdateMany).toHaveBeenLastCalledWith({
			where: { id: 'head-1', retiredAt: null },
			data: {
				isEnabled: false,
				initTxHash: null,
				initChainSlot: null,
				initChainHash: null,
				reconciliationCompletedAt: null,
			},
		});
		expect(head.mainNode.pinExpectedHeadId).not.toHaveBeenCalled();
	});

	it('rejects a head-id mismatch without mutating or pinning', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		mockHydraHeadFindUnique.mockResolvedValue({
			status: HydraHeadStatus.Initializing,
			headIdentifier: 'b'.repeat(56),
			openedAt: null,
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 0n,
		});
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Initializing, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).not.toHaveBeenCalled();
		expect(head.mainNode.pinExpectedHeadId).not.toHaveBeenCalled();
	});

	it('does not persist or pin a queued status after the head is disabled', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: false,
			status: HydraHeadStatus.Initializing,
			headIdentifier: null,
			openedAt: null,
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 0n,
		});
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Open, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).not.toHaveBeenCalled();
		expect(head.mainNode.pinExpectedHeadId).not.toHaveBeenCalled();
	});

	it('still invalidates finality when a queued regression observes a just-disabled head', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		const fanoutTxHash = 'f'.repeat(64);
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: false,
			status: HydraHeadStatus.Final,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: new Date('2026-07-22T12:00:00Z'),
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		mockQueryRaw.mockResolvedValue([
			{
				id: 'head-1',
				hydraRelationId: 'relation-1',
				isEnabled: false,
				status: HydraHeadStatus.Final,
				headIdentifier: 'a'.repeat(56),
				fanoutTxHash,
			},
		]);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.FanoutPossible, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenNthCalledWith(1, {
			where: {
				id: 'head-1',
				isEnabled: false,
				status: HydraHeadStatus.Final,
				headIdentifier: 'a'.repeat(56),
				fanoutTxHash,
			},
			data: {
				isEnabled: false,
				initTxHash: null,
				initChainSlot: null,
				initChainHash: null,
				reconciliationCompletedAt: null,
			},
		});
	});

	it('atomically invalidates Final derivations when the authenticated live head rolls back to fanout-possible', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		const openedAt = new Date('2026-07-22T10:00:00Z');
		const closedAt = new Date('2026-07-22T11:00:00Z');
		const finalizedAt = new Date('2026-07-22T12:00:00Z');
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Final,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt,
			closedAt,
			finalizedAt,
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		mockQueryRaw.mockResolvedValue([
			{
				id: 'head-1',
				hydraRelationId: 'relation-1',
				isEnabled: true,
				status: HydraHeadStatus.Final,
				headIdentifier: 'a'.repeat(56),
			},
		]);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', {
			status: HydraHeadStatus.FanoutPossible,
			headId: 'a'.repeat(56),
			snapshotNumber: 9,
		});
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith({
			where: {
				id: 'head-1',
				isEnabled: true,
				status: HydraHeadStatus.Final,
				headIdentifier: 'a'.repeat(56),
			},
			data: expect.objectContaining({
				status: HydraHeadStatus.FanoutPossible,
				finalizedAt: null,
				fanoutTxHash: null,
				reconciliationCompletedAt: null,
				isClosing: true,
			}),
		});
		expect(mockPaymentRequestUpdateMany).toHaveBeenCalledWith({
			where: { hydraFanoutHandoffHeadId: 'head-1' },
			data: {
				hydraFanoutHandoffHeadId: null,
				hydraFanoutHandoffTxHash: null,
				hydraFanoutHandoffOutputIndex: null,
			},
		});
		expect(mockPurchaseRequestUpdateMany).toHaveBeenCalledTimes(1);
	});

	it('retries a serializable rollback conflict instead of dropping the authenticated frame', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Final,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: new Date('2026-07-22T12:00:00Z'),
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		mockQueryRaw.mockResolvedValue([
			{
				id: 'head-1',
				hydraRelationId: 'relation-1',
				isEnabled: true,
				status: HydraHeadStatus.Final,
				headIdentifier: 'a'.repeat(56),
				fanoutTxHash: null,
			},
		]);
		mockPrismaTransaction.mockRejectedValueOnce(Object.assign(new Error('serialization conflict'), { code: 'P2034' }));
		const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		try {
			head.emit('StatusChange', {
				status: HydraHeadStatus.FanoutPossible,
				headId: 'a'.repeat(56),
			});
			await manager.flushHeadStatus('head-1');
		} finally {
			randomSpy.mockRestore();
		}

		expect(mockPrismaTransaction).toHaveBeenCalledTimes(2);
		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ id: 'head-1', status: HydraHeadStatus.Final }),
				data: expect.objectContaining({ status: HydraHeadStatus.FanoutPossible, finalizedAt: null }),
			}),
		);
	});

	it('schedules status recovery only after the durable quarantine attempt settles', async () => {
		const manager = new HydraConnectionManager();
		const head = {} as CustomHydraHead;
		let resolveWrite!: (value: { count: number }) => void;
		let markWriteStarted!: () => void;
		const writeStarted = new Promise<void>((resolve) => {
			markWriteStarted = resolve;
		});
		const writeResult = new Promise<{ count: number }>((resolve) => {
			resolveWrite = resolve;
		});
		mockHydraHeadUpdateMany.mockImplementationOnce(async () => {
			markWriteStarted();
			return await writeResult;
		});
		const scheduleRecovery = jest.fn();
		const failClosed = failClosedAfterStatusPersistenceFailure(
			{
				quarantine: jest.fn(),
				clearQuarantineAfterReobservation: jest.fn(),
				scheduleRecovery,
				reconcileSibling: jest.fn(),
				onStaleOwner: jest.fn(),
			},
			'head-1',
			head,
			1n,
		);
		await writeStarted;

		expect(scheduleRecovery).not.toHaveBeenCalled();
		resolveWrite({ count: 1 });
		await failClosed;
		expect(scheduleRecovery).toHaveBeenCalledTimes(1);
	});

	it('fails closed and re-observes without deadlocking when status persistence exhausts retries', async () => {
		const manager = new HydraConnectionManager();
		const mainNode = Object.assign(new EventEmitter(), {
			disconnect: jest.fn(async () => undefined),
			pinExpectedHeadId: jest.fn(),
		});
		const head = Object.assign(new EventEmitter(), { mainNode });
		attachFabricatedHead(manager, 'head-1', head);
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Final,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			initTxHash: null,
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: new Date('2026-07-22T12:00:00Z'),
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		const conflict = Object.assign(new Error('serialization conflict'), { code: 'P2034' });
		mockPrismaTransaction.mockRejectedValue(conflict);
		const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		try {
			head.emit('StatusChange', {
				status: HydraHeadStatus.FanoutPossible,
				headId: 'a'.repeat(56),
			});
			const txOutcome = manager.handleTxConfirmed('head-1', 'tx-after-rollback');

			await expect(txOutcome).resolves.toBe('retry');
			await expect(manager.reconcileEnabledState('head-1')).resolves.toBe(false);
		} finally {
			randomSpy.mockRestore();
		}

		expect(mockTransactionFindFirst).not.toHaveBeenCalled();
		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith({
			where: { id: 'head-1', isEnabled: true, retiredAt: null },
			data: {
				isEnabled: false,
				initTxHash: null,
				initChainSlot: null,
				initChainHash: null,
				reconciliationCompletedAt: null,
			},
		});
		expect(mainNode.disconnect).toHaveBeenCalledTimes(1);
		expect(manager.isConnected('head-1')).toBe(false);
	});

	// A session of a finalized head reports Final once its replay proves the
	// fanout. An Idle naming no head means the node lost that history.
	it.each([
		['after the fanout handoff completed', 'f'.repeat(64)],
		['while the fanout handoff is pending', null],
	])(
		'keeps a finalized head whose node shows no finalization instead of rolling it back (%s)',
		async (_case, fanoutTxHash) => {
			const manager = new HydraConnectionManager();
			const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
			head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
			mockHydraHeadFindUnique.mockResolvedValue({
				isEnabled: true,
				status: HydraHeadStatus.Final,
				hydraRelationId: 'relation-1',
				headIdentifier: 'a'.repeat(56),
				openedAt: new Date('2026-07-22T10:00:00Z'),
				closedAt: new Date('2026-07-22T11:00:00Z'),
				finalizedAt: new Date('2026-07-22T12:00:00Z'),
				contestationDeadline: new Date('2026-07-22T11:30:00Z'),
				latestSnapshotNumber: 9n,
			});
			mockQueryRaw.mockResolvedValue([
				{
					id: 'head-1',
					hydraRelationId: 'relation-1',
					isEnabled: true,
					status: HydraHeadStatus.Final,
					headIdentifier: 'a'.repeat(56),
					fanoutTxHash,
				},
			]);
			const session = sessionOf(manager, 'head-1') as unknown as {
				quarantine(h: unknown): void;
				isQuarantined: boolean;
			};
			session.quarantine({});
			(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
				'head-1',
				head,
			);

			head.emit('StatusChange', { status: HydraHeadStatus.Idle });
			await manager.flushHeadStatus('head-1');

			expect(mockPrismaTransaction).not.toHaveBeenCalled();
			expect(mockHydraHeadUpdateMany).not.toHaveBeenCalled();
			expect(mockPaymentRequestUpdateMany).not.toHaveBeenCalled();
			expect(session.isQuarantined).toBe(true);
		},
	);

	it('quarantines a contradictory post-confirmation regression without erasing adopted L1 lineage', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		const fanoutTxHash = 'f'.repeat(64);
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Final,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: new Date('2026-07-22T12:00:00Z'),
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		mockQueryRaw.mockResolvedValue([
			{
				id: 'head-1',
				hydraRelationId: 'relation-1',
				isEnabled: true,
				status: HydraHeadStatus.Final,
				headIdentifier: 'a'.repeat(56),
				finalizedAt: new Date('2026-07-22T12:00:00Z'),
				fanoutTxHash,
				reconciliationCompletedAt: new Date('2026-07-22T12:01:00Z'),
			},
		]);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.FanoutPossible, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledTimes(1);
		expect(mockHydraHeadUpdateMany).toHaveBeenNthCalledWith(1, {
			where: {
				id: 'head-1',
				isEnabled: true,
				status: HydraHeadStatus.Final,
				headIdentifier: 'a'.repeat(56),
				fanoutTxHash,
			},
			data: {
				isEnabled: false,
				initTxHash: null,
				initChainSlot: null,
				initChainHash: null,
				reconciliationCompletedAt: null,
			},
		});
		expect(mockPaymentRequestUpdateMany).not.toHaveBeenCalled();
		expect(mockPurchaseRequestUpdateMany).not.toHaveBeenCalled();
	});

	it('lowers the durable signed tip so Final 9 -> Open 8 -> Final 8 can converge', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		const finalState = {
			isEnabled: true,
			status: HydraHeadStatus.Final,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: new Date('2026-07-22T12:00:00Z'),
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		};
		mockHydraHeadFindUnique.mockResolvedValueOnce(finalState).mockResolvedValueOnce({
			...finalState,
			status: HydraHeadStatus.Open,
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 8n,
		});
		mockQueryRaw.mockResolvedValue([
			{
				id: 'head-1',
				hydraRelationId: 'relation-1',
				isEnabled: true,
				status: HydraHeadStatus.Final,
				headIdentifier: 'a'.repeat(56),
				fanoutTxHash: null,
			},
		]);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Open, headId: 'a'.repeat(56), snapshotNumber: 8 });
		await manager.flushHeadStatus('head-1');
		head.emit('StatusChange', { status: HydraHeadStatus.Final, headId: 'a'.repeat(56), snapshotNumber: 8 });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				data: expect.objectContaining({
					status: HydraHeadStatus.Open,
					latestSnapshotNumber: 8n,
					finalizedAt: null,
				}),
			}),
		);
		expect(mockHydraHeadUpdateMany).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				data: expect.objectContaining({ status: HydraHeadStatus.Final, finalizedAt: expect.any(Date) }),
			}),
		);
	});

	it('quarantines only the regressing head instead of violating the pre-close index after a late rollback to Open', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Closed,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: null,
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		const rolledBackHead = {
			id: 'head-1',
			hydraRelationId: 'relation-1',
			isEnabled: true,
			status: HydraHeadStatus.Closed,
			headIdentifier: 'a'.repeat(56),
			finalizedAt: null,
			fanoutTxHash: null,
			reconciliationCompletedAt: null,
		};
		mockQueryRaw.mockResolvedValueOnce([{ id: 'relation-1' }]).mockResolvedValueOnce([
			rolledBackHead,
			{
				...rolledBackHead,
				id: 'replacement-head',
				status: HydraHeadStatus.Open,
				headIdentifier: 'b'.repeat(56),
			},
		]);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Open, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledTimes(1);
		expect(mockHydraHeadUpdateMany).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				where: expect.objectContaining({ id: 'head-1' }),
				data: expect.objectContaining({
					status: HydraHeadStatus.Closed,
					isEnabled: false,
					initTxHash: null,
				}),
			}),
		);
		const updateData = (mockHydraHeadUpdateMany.mock.calls[0]?.[0] as { data?: Record<string, unknown> })?.data;
		expect(updateData).not.toHaveProperty('isClosing', false);
		expect(updateData).not.toHaveProperty('contestationDeadline', null);
		const lockedHeadQuery = (
			(mockQueryRaw.mock.calls[1]?.[0] as { strings?: readonly string[] } | undefined)?.strings ?? []
		).join(' ');
		expect(lockedHeadQuery).toContain('WHERE "hydraRelationId" = ');
		expect(lockedHeadQuery).toContain('ORDER BY "id"');
		expect(lockedHeadQuery.indexOf('ORDER BY "id"')).toBeLessThan(lockedHeadQuery.indexOf('FOR UPDATE'));
	});

	it('persists a settling-to-settling rollback on head A without touching an Open replacement head B', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Final,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: new Date('2026-07-22T12:00:00Z'),
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		const rolledBackHead = {
			id: 'head-1',
			hydraRelationId: 'relation-1',
			isEnabled: true,
			status: HydraHeadStatus.Final,
			headIdentifier: 'a'.repeat(56),
			finalizedAt: new Date('2026-07-22T12:00:00Z'),
			fanoutTxHash: null,
			reconciliationCompletedAt: null,
		};
		mockQueryRaw.mockResolvedValueOnce([{ id: 'relation-1' }]).mockResolvedValueOnce([
			rolledBackHead,
			{
				...rolledBackHead,
				id: 'replacement-head',
				status: HydraHeadStatus.Open,
				headIdentifier: 'b'.repeat(56),
			},
		]);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.FanoutPossible, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledTimes(1);
		expect(mockHydraHeadUpdateMany).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				where: expect.objectContaining({ id: 'head-1' }),
				data: expect.objectContaining({
					status: HydraHeadStatus.FanoutPossible,
					finalizedAt: null,
					fanoutTxHash: null,
					isClosing: true,
				}),
			}),
		);
	});

	it('rechecks a replacement in a fresh snapshot after the partial pre-close index races', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		const durableHead = {
			id: 'head-1',
			hydraRelationId: 'relation-1',
			isEnabled: true,
			status: HydraHeadStatus.Final,
			headIdentifier: 'a'.repeat(56),
			fanoutTxHash: null,
		};
		mockHydraHeadFindUnique.mockResolvedValue({
			...durableHead,
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: new Date('2026-07-22T12:00:00Z'),
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		mockQueryRaw
			.mockResolvedValueOnce([{ id: 'relation-1' }])
			.mockResolvedValueOnce([durableHead])
			.mockResolvedValueOnce([{ id: 'relation-1' }])
			.mockResolvedValueOnce([
				durableHead,
				{
					...durableHead,
					id: 'replacement-head',
					status: HydraHeadStatus.Idle,
					headIdentifier: null,
				},
			]);
		mockHydraHeadUpdateMany
			.mockRejectedValueOnce(Object.assign(new Error('active head raced'), { code: 'P2002' }))
			.mockResolvedValue({ count: 1 });
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', {
			status: HydraHeadStatus.Open,
			headId: 'a'.repeat(56),
		});
		await manager.flushHeadStatus('head-1');

		expect(mockPrismaTransaction).toHaveBeenCalledTimes(2);
		expect(mockHydraHeadUpdateMany).toHaveBeenLastCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ id: 'head-1' }),
				data: expect.objectContaining({
					status: HydraHeadStatus.Final,
					isEnabled: false,
					initTxHash: null,
					finalizedAt: null,
					reconciliationCompletedAt: null,
				}),
			}),
		);
	});

	it('reopens L2 admission metadata only when a live Closed head rolls back to Open', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Closed,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: new Date('2026-07-22T11:00:00Z'),
			finalizedAt: null,
			contestationDeadline: new Date('2026-07-22T11:30:00Z'),
			latestSnapshotNumber: 9n,
		});
		mockQueryRaw.mockResolvedValue([
			{
				id: 'head-1',
				hydraRelationId: 'relation-1',
				isEnabled: true,
				status: HydraHeadStatus.Closed,
				headIdentifier: 'a'.repeat(56),
			},
		]);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Open, headId: 'a'.repeat(56), snapshotNumber: 9 });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					status: HydraHeadStatus.Open,
					closedAt: null,
					closeTxHash: null,
					contestationDeadline: null,
					isClosing: false,
					closeRefusedAt: null,
				}),
			}),
		);
	});

	it('quarantines a live rollback past Open and clears its replay cursor', async () => {
		const manager = new HydraConnectionManager();
		// Nothing reconnects a disabled head, so nothing else would release this transport.
		const disconnect = jest.spyOn(manager, 'disconnect').mockResolvedValue();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Open,
			hydraRelationId: 'relation-1',
			headIdentifier: 'a'.repeat(56),
			openedAt: new Date('2026-07-22T10:00:00Z'),
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 4n,
		});
		mockQueryRaw.mockResolvedValue([
			{
				id: 'head-1',
				hydraRelationId: 'relation-1',
				isEnabled: true,
				status: HydraHeadStatus.Open,
				headIdentifier: 'a'.repeat(56),
			},
		]);
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Initializing, headId: 'a'.repeat(56) });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					status: HydraHeadStatus.Initializing,
					isEnabled: false,
					initTxHash: null,
					openedAt: null,
					lastReconciledSnapshotSequence: null,
					lastReconciledSnapshotTransactionIndex: null,
					latestSnapshotNumber: 0n,
				}),
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
		expect(disconnect).toHaveBeenCalledWith('head-1');
	});

	it('does not overwrite an existing lifecycle timestamp on a duplicate status frame', async () => {
		const manager = new HydraConnectionManager();
		const head = new EventEmitter() as EventEmitter & { mainNode: EventEmitter & { pinExpectedHeadId: jest.Mock } };
		head.mainNode = Object.assign(new EventEmitter(), { pinExpectedHeadId: jest.fn() });
		const openedAt = new Date('2026-07-22T10:00:00Z');
		mockHydraHeadFindUnique.mockResolvedValue({
			status: HydraHeadStatus.Open,
			openedAt,
			closedAt: null,
			finalizedAt: null,
			contestationDeadline: null,
			latestSnapshotNumber: 3n,
		});
		(manager as unknown as { setupEventHandlers: (id: string, value: unknown) => void }).setupEventHandlers(
			'head-1',
			head,
		);

		head.emit('StatusChange', { status: HydraHeadStatus.Open, snapshotNumber: 3 });
		await manager.flushHeadStatus('head-1');

		expect(mockHydraHeadUpdateMany).toHaveBeenCalledWith(
			expect.objectContaining({ data: expect.not.objectContaining({ openedAt: expect.anything() }) }),
		);
	});

	it('applies T1 then T2 from each immutable CBOR body even when the current snapshot has neither output', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });

		await expect(manager.handleTxConfirmed('head-1', 't1', confirmedTransaction('t1'))).resolves.toBe('applied');
		await expect(manager.handleTxConfirmed('head-1', 't2', confirmedTransaction('t2'))).resolves.toBe('applied');

		expect(mockFetchUtxos).not.toHaveBeenCalled();
		expect(mockApplyDatum).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				txId: 't1',
				network: Network.Preprod,
				outputReference: { txHash: 't1', outputIndex: 1 },
				newOnChainState: OnChainState.ResultSubmitted,
			}),
		);
		expect(mockApplyDatum).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ txId: 't2', outputReference: { txHash: 't2', outputIndex: 2 } }),
		);
	});

	it('finds and confirms a pending reservation by its exact intended hash', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });
		mockTransactionFindFirst.mockResolvedValue({ id: 'intended-only-reservation' });
		mockTransactionFindUnique.mockResolvedValue({ status: TransactionStatus.Confirmed });

		await expect(
			manager.handleTxConfirmed('head-1', 'accepted-hash', confirmedTransaction('accepted-hash')),
		).resolves.toBe('applied');

		expect(mockTransactionFindFirst).toHaveBeenCalledWith({
			where: {
				OR: [{ txHash: 'accepted-hash' }, { txHash: null, intendedTxHash: 'accepted-hash' }],
				layer: 'L2',
				hydraHeadId: 'head-1',
				status: TransactionStatus.Pending,
			},
			select: { id: true },
		});
		expect(mockApplyDatum).toHaveBeenCalledWith(
			expect.objectContaining({
				txId: 'accepted-hash',
				transactionEvidence: expect.objectContaining({ txHash: 'accepted-hash' }),
			}),
		);
	});

	it('returns retry when confirmed CBOR cannot be parsed', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });
		mockParseEvidence.mockReturnValue(null);

		await expect(manager.handleTxConfirmed('head-1', 'broken', confirmedTransaction('broken'))).resolves.toBe('retry');
		expect(mockFetchUtxos).not.toHaveBeenCalled();
	});

	function duplicateOutputEvidence(txHash: string, inputs: Array<{ txHash: string; outputIndex: number }> = []) {
		return {
			txHash,
			inputs,
			spends: [],
			signerVkeys: [],
			outputs: [0, 1].map((outputIndex) => ({
				outputIndex,
				address: 'addr_test1_contract',
				amount: [{ unit: 'lovelace', quantity: '10000000' }],
				plutusData: 'd87980',
			})),
		};
	}

	function localLineage(overrides: Record<string, unknown> = {}) {
		return {
			currentHydraUtxoTxHash: 'escrow-tx',
			currentHydraUtxoOutputIndex: 0,
			CurrentTransaction: { txHash: 'escrow-tx', intendedTxHash: null, hydraHeadId: 'head-1' },
			TransactionHistory: [],
			...overrides,
		};
	}

	it('keeps duplicate outputs retryable when the tx consumes the local escrow output', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });
		mockFindRequestLineages.mockResolvedValue(new Map([['blockchain-1', [localLineage()]]]));
		mockParseEvidence.mockReturnValue(duplicateOutputEvidence('duplicate', [{ txHash: 'escrow-tx', outputIndex: 0 }]));

		await expect(manager.handleTxConfirmed('head-1', 'duplicate', confirmedTransaction('duplicate'))).resolves.toBe(
			'retry',
		);
		expect(mockApplyDatum).not.toHaveBeenCalled();
	});

	it('keeps duplicate outputs retryable when the tx is the local pending transaction', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });
		mockFindRequestLineages.mockResolvedValue(
			new Map([
				[
					'blockchain-1',
					[
						localLineage({
							CurrentTransaction: { txHash: null, intendedTxHash: 'duplicate-pending', hydraHeadId: 'head-1' },
						}),
					],
				],
			]),
		);
		mockParseEvidence.mockReturnValue(duplicateOutputEvidence('duplicate-pending'));
		mockTransactionFindFirst.mockResolvedValue({ id: 'pending-1' });
		mockTransactionFindUnique.mockResolvedValue({ status: TransactionStatus.Pending });

		await expect(
			manager.handleTxConfirmed('head-1', 'duplicate-pending', confirmedTransaction('duplicate-pending')),
		).resolves.toBe('retry');
		expect(mockApplyDatum).not.toHaveBeenCalled();
	});

	it('skips a peer tx that copies a local identifier without touching its escrow', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });
		mockFindRequestLineages.mockResolvedValue(new Map([['blockchain-1', [localLineage()]]]));
		// The peer spends only its own funds; the local escrow output stays unspent.
		mockParseEvidence.mockReturnValue(duplicateOutputEvidence('peer-copy', [{ txHash: 'peer-funds', outputIndex: 3 }]));

		await expect(manager.handleTxConfirmed('head-1', 'peer-copy', confirmedTransaction('peer-copy'))).resolves.toBe(
			'irrelevant',
		);
		expect(mockFindRequestLineages).toHaveBeenCalledWith('source-1', ['blockchain-1']);
		expect(mockApplyDatum).not.toHaveBeenCalled();
	});

	it('ignores duplicate contract outputs whose identifier has no local request', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });
		mockDecodeV2ContractDatum.mockReturnValue({
			blockchainIdentifier: 'external-duplicate',
			state: SmartContractState.ResultSubmitted,
		});
		mockParseEvidence.mockReturnValue(duplicateOutputEvidence('external-dust'));

		await expect(
			manager.handleTxConfirmed('head-1', 'external-dust', confirmedTransaction('external-dust')),
		).resolves.toBe('irrelevant');
		expect(mockFindRequestLineages).toHaveBeenCalledWith('source-1', ['external-duplicate']);
		expect(mockApplyDatum).not.toHaveBeenCalled();
	});

	it('leaves a pending terminal action Pending when no exact terminal spend is proven', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });
		mockTransactionFindFirst.mockResolvedValue({ id: 'pending-terminal' });
		mockTransactionFindUnique.mockResolvedValue({ status: TransactionStatus.Pending });
		mockParseEvidence.mockReturnValue({
			inputs: [],
			spends: [],
			outputs: [],
			signerVkeys: [],
		});

		await expect(
			manager.handleTxConfirmed('head-1', 'pending-terminal', confirmedTransaction('pending-terminal')),
		).resolves.toBe('retry');
		expect(mockApplyDatum).not.toHaveBeenCalled();
		expect(mockApplyTerminal).toHaveBeenCalled();
	});

	it('retains replay evidence when one escrow applies but another remains retryable', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });
		mockTransactionFindFirst.mockResolvedValue({ id: 'shared-transaction' });
		mockTransactionFindUnique.mockResolvedValue({ status: TransactionStatus.Confirmed });
		mockApplyDatum.mockResolvedValue('retry');

		await expect(
			manager.handleTxConfirmed('head-1', 'partially-applied', confirmedTransaction('partially-applied')),
		).resolves.toBe('retry');
	});

	it('still applies a terminal spend when an unrelated contract output has a malformed datum', async () => {
		const manager = new HydraConnectionManager();
		attachFabricatedHead(manager, 'head-1', { mainNode: {} }, { fetchUTxOs: mockFetchUtxos });
		mockDecodeV2ContractDatum.mockImplementation(() => {
			throw new Error('malformed datum');
		});
		mockApplyTerminal.mockResolvedValue('applied');

		await expect(
			manager.handleTxConfirmed('head-1', 'terminal-with-garbage', confirmedTransaction('terminal-with-garbage')),
		).resolves.toBe('applied');
		expect(mockApplyTerminal).toHaveBeenCalled();
	});
});

describe('HydraConnectionManager durable enable-state convergence', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('connects an enabled head instead of waiting for process restart', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Idle,
			initTxHash: null,
		});
		const connect = jest.spyOn(manager, 'connect').mockResolvedValue();

		await expect(manager.reconcileEnabledState('head-1')).resolves.toBe(true);

		expect(connect).toHaveBeenCalledWith({ id: 'head-1' });
	});

	it('releases a finalized head whose fanout handoff completed instead of reconnecting it', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Final,
			initTxHash: 'a'.repeat(64),
			reconciliationCompletedAt: new Date('2026-07-22T12:01:00Z'),
		});
		const disconnect = jest.spyOn(manager, 'disconnect').mockResolvedValue();
		const connect = jest.spyOn(manager, 'connect').mockResolvedValue();

		await expect(manager.reconcileEnabledState('head-1')).resolves.toBe(false);

		// The mock returns the field whatever is selected; real Prisma would not.
		expect(mockHydraHeadFindUnique).toHaveBeenCalledWith(
			expect.objectContaining({ select: expect.objectContaining({ reconciliationCompletedAt: true }) }),
		);
		expect(disconnect).toHaveBeenCalledWith('head-1');
		expect(connect).not.toHaveBeenCalled();
	});

	// After a restart, the replay of a finalized head is what finishes its handoff.
	it('still connects a finalized head whose fanout handoff is pending', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Final,
			initTxHash: 'a'.repeat(64),
			reconciliationCompletedAt: null,
		});
		const connect = jest.spyOn(manager, 'connect').mockResolvedValue();

		await expect(manager.reconcileEnabledState('head-1')).resolves.toBe(true);

		expect(connect).toHaveBeenCalledWith({ id: 'head-1' });
	});

	it('refuses to reconnect an initialized head without independent InitTx evidence', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Open,
			initTxHash: null,
		});
		const disconnect = jest.spyOn(manager, 'disconnect').mockResolvedValue();
		const connect = jest.spyOn(manager, 'connect').mockResolvedValue();

		await expect(manager.reconcileEnabledState('head-1')).resolves.toBe(false);

		expect(disconnect).toHaveBeenCalledWith('head-1');
		expect(connect).not.toHaveBeenCalled();
	});

	it('skips reconnecting without scheduling retries while the Host has stopped nodes for maintenance', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique.mockResolvedValue({
			isEnabled: true,
			status: HydraHeadStatus.Open,
			initTxHash: 'a'.repeat(64),
			reconciliationCompletedAt: null,
			LocalParticipant: {
				HydraHost: { pauseStopRequestedAt: new Date('2026-12-18T12:00:00Z') },
			},
		});
		const disconnect = jest.spyOn(manager, 'disconnect').mockResolvedValue();
		const connect = jest.spyOn(manager, 'connect').mockResolvedValue();
		const schedule = jest.spyOn(manager as unknown as { scheduleReconnect: (id: string) => void }, 'scheduleReconnect');

		await expect(manager.reconcileEnabledState('head-1')).resolves.toBe(false);

		expect(disconnect).toHaveBeenCalledWith('head-1');
		expect(connect).not.toHaveBeenCalled();
		expect(schedule).not.toHaveBeenCalled();
	});

	it('serializes stale toggles and converges to the latest durable flag', async () => {
		const manager = new HydraConnectionManager();
		mockHydraHeadFindUnique
			.mockResolvedValueOnce({ isEnabled: false, status: HydraHeadStatus.Open, initTxHash: 'a'.repeat(64) })
			.mockResolvedValueOnce({ isEnabled: true, status: HydraHeadStatus.Open, initTxHash: 'a'.repeat(64) });
		const disconnect = jest.spyOn(manager, 'disconnect').mockResolvedValue();
		const connect = jest.spyOn(manager, 'connect').mockResolvedValue();

		const staleDisable = manager.reconcileEnabledState('head-1');
		const laterEnable = manager.reconcileEnabledState('head-1');
		await Promise.all([staleDisable, laterEnable]);

		expect(disconnect.mock.invocationCallOrder[0]).toBeLessThan(connect.mock.invocationCallOrder[0]);
		expect(connect).toHaveBeenCalledWith({ id: 'head-1' });
	});
});
