import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { logger } from '@masumi/payment-core/logger';
const transportMock = jest.fn<typeof import('./transport').fetchHydraHost>();
jest.unstable_mockModule('./transport', () => ({ fetchHydraHost: transportMock }));

let HydraHostRequestError: typeof import('./client').HydraHostRequestError;
let fetchHostCapabilities: typeof import('./client').fetchHostCapabilities;
let fetchHostNodeHealth: typeof import('./client').fetchHostNodeHealth;
let forgetHostInvite: typeof import('./client').forgetHostInvite;
let provisionNodeOnHost: typeof import('./client').provisionNodeOnHost;
let removeUnclaimedHostNode: typeof import('./client').removeUnclaimedHostNode;
let dispatchInitOnHost: typeof import('./client').dispatchInitOnHost;

beforeAll(async () => {
	({
		HydraHostRequestError,
		fetchHostCapabilities,
		fetchHostNodeHealth,
		forgetHostInvite,
		provisionNodeOnHost,
		removeUnclaimedHostNode,
		dispatchInitOnHost,
	} = await import('./client'));
});

describe('admitted Host Init dispatch', () => {
	it('uses the node-specific admin route after the caller admits Init', async () => {
		transportMock.mockResolvedValueOnce(new Response(JSON.stringify({ dispatched: true }), { status: 202 }));
		await dispatchInitOnHost('https://hydra.example.com', 'admin-token', 'node-1', { allowInsecureHttp: false });
		const [url, options] = transportMock.mock.calls[0];
		expect(url).toBe('https://hydra.example.com/v1/nodes/node-1/init');
		expect(options).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer admin-token' } });
	});
});

describe('Hydra Host node health freshness', () => {
	const health = (body: Record<string, unknown>) => {
		transportMock.mockResolvedValueOnce(
			new Response(JSON.stringify({ state: 'Running', usable: true, chainSynced: true, ...body }), { status: 200 }),
		);
		return fetchHostNodeHealth('https://hydra.example.com', 'user-token', 'node-1', { allowInsecureHttp: false });
	};
	const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

	it('treats a Host without the freshness field or a check time as unverified', async () => {
		await expect(health({})).resolves.toMatchObject({ usable: true, chainSynced: true, observationFresh: false });
	});

	it('judges an older Host by a recent lastCheckedAt', async () => {
		await expect(health({ lastCheckedAt: secondsAgo(15) })).resolves.toMatchObject({ observationFresh: true });
	});

	it('keeps an older Host unverified once lastCheckedAt is past the cap', async () => {
		await expect(health({ lastCheckedAt: secondsAgo(61) })).resolves.toMatchObject({ observationFresh: false });
	});

	it('keeps an older Host unverified when lastCheckedAt lies in the future', async () => {
		await expect(health({ lastCheckedAt: secondsAgo(-30) })).resolves.toMatchObject({ observationFresh: false });
	});

	it('trusts a reported freshness over lastCheckedAt in both directions', async () => {
		await expect(health({ observationFresh: false, lastCheckedAt: secondsAgo(1) })).resolves.toMatchObject({
			observationFresh: false,
		});
		await expect(health({ observationFresh: true, lastCheckedAt: secondsAgo(600) })).resolves.toMatchObject({
			observationFresh: true,
		});
	});
});

afterEach(() => {
	transportMock.mockReset();
});

describe('removing an unclaimed Host node', () => {
	const options = { allowInsecureHttp: false };
	const remove = () => removeUnclaimedHostNode('https://hydra.example.com', 'admin-token', 'node-1', options);

	it('keeps the node when an old Host lacks the guarded route', async () => {
		transportMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
		transportMock.mockResolvedValueOnce(new Response(JSON.stringify({ nodeId: 'node-1' }), { status: 200 }));
		await expect(remove()).rejects.toMatchObject({ status: 404 });
		expect(transportMock).toHaveBeenCalledTimes(2);
	});

	it('accepts a missing node only after the Host confirms it is gone', async () => {
		transportMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
		transportMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'no such node' }), { status: 404 }));
		await expect(remove()).resolves.toBeUndefined();
		expect(transportMock).toHaveBeenCalledTimes(2);
	});

	it('keeps the node when both paths miss a proxy prefix', async () => {
		transportMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
		transportMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
		await expect(remove()).rejects.toMatchObject({ status: 404 });
		expect(transportMock).toHaveBeenCalledTimes(2);
	});

	it('keeps a node claimed by an invite', async () => {
		transportMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'node is claimed' }), { status: 409 }));
		await expect(remove()).rejects.toMatchObject({ status: 409 });
		expect(transportMock).toHaveBeenCalledTimes(1);
	});
});

describe('Hydra Host transport security', () => {
	it('does not send a bearer token to a stored remote plaintext URL', async () => {
		const fetchMock = jest.fn<() => Promise<Response>>();
		transportMock.mockImplementation(fetchMock);

		await expect(
			fetchHostCapabilities('http://10.0.0.8:4000', 'admin-token', { allowInsecureHttp: false }),
		).rejects.toThrow(/explicit allowInsecureHttp/);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('sends to HTTP only after the persisted opt-in is supplied', async () => {
		const fetchMock = jest.fn<() => Promise<Response>>().mockResolvedValue(
			new Response(
				JSON.stringify({
					hydraVersion: '0.20.0',
					network: 'Preprod',
					exchangeUrl: 'https://exchange.example.com:8444/exchange',
					nodeSlots: { used: 0, capacity: 2 },
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			),
		);
		transportMock.mockImplementation(fetchMock);

		await expect(
			fetchHostCapabilities('http://10.0.0.8:4000', 'admin-token', { allowInsecureHttp: true }),
		).resolves.toMatchObject({
			hydraVersion: '0.20.0',
			exchangeUrl: 'https://exchange.example.com:8444/exchange',
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('reads the Host release, and leaves it null on a Host that predates reporting it', async () => {
		const respond = (body: object) =>
			jest
				.fn<() => Promise<Response>>()
				.mockResolvedValue(
					new Response(JSON.stringify({ hydraVersion: '0.20.0', network: 'Preprod', ...body }), { status: 200 }),
				);

		transportMock.mockImplementation(respond({ release: { version: '0.29.0-5-gabc1234', commit: 'abc1234' } }));
		await expect(
			fetchHostCapabilities('https://hydra.example.com', 'admin-token', { allowInsecureHttp: false }),
		).resolves.toMatchObject({ release: { version: '0.29.0-5-gabc1234', commit: 'abc1234' } });

		transportMock.mockImplementation(respond({}));
		await expect(
			fetchHostCapabilities('https://hydra.example.com', 'admin-token', { allowInsecureHttp: false }),
		).resolves.toMatchObject({ release: { version: null, commit: null } });
	});

	it('rejects an insecure public Exchange Plane URL reported by the Host', async () => {
		transportMock.mockImplementation(
			jest.fn<() => Promise<Response>>().mockResolvedValue(
				new Response(
					JSON.stringify({
						hydraVersion: '0.20.0',
						network: 'Preprod',
						exchangeUrl: 'http://exchange.example.com:8444/exchange',
						nodeSlots: { used: 0, capacity: 2 },
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				),
			),
		);

		await expect(
			fetchHostCapabilities('https://hydra.example.com', 'admin-token', { allowInsecureHttp: false }),
		).resolves.toMatchObject({ exchangeUrl: null });
	});
});

describe('provisioning against a Host that overrides the deposit activation', () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	function hostResponse(depositActivationSeconds: number): Response {
		return new Response(
			JSON.stringify({
				nodeId: 'node-1',
				advertise: 'hydra1.example.com:5001',
				peerPort: 5001,
				hydraVerificationKey: 'hydra-vk',
				cardanoVerificationKey: 'cardano-vk',
				depositPeriodSeconds: 900,
				depositActivationSeconds,
			}),
			{ status: 201, headers: { 'Content-Type': 'application/json' } },
		);
	}

	// Nothing else on the wire reports this: Capabilities does not carry the
	// activation and the signed invite deliberately excludes it. If the two
	// Hosts of a head disagree, no top-up can be co-signed, and both sides still
	// render usableFrom and absorbBy normally.
	it('warns when the effective activation is not the one asked for', async () => {
		transportMock.mockImplementation(jest.fn<() => Promise<Response>>().mockResolvedValue(hostResponse(777)));
		const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

		await provisionNodeOnHost(
			'https://hydra.example.com',
			'admin-token',
			'idem-1',
			{ depositPeriodSeconds: 900, depositActivationSeconds: 900 },
			{ allowInsecureHttp: false },
		);

		// Through `mock.calls`, not `toHaveBeenCalledWith`: winston's `warn` is
		// overloaded and the spy infers the single-argument form, so the
		// two-argument matcher does not type-check even when it is right at
		// runtime. Same pattern as l2-reservation-recovery.spec.ts.
		expect(warn.mock.calls[0]).toEqual([
			expect.stringContaining('overrode the deposit activation'),
			expect.objectContaining({ requested: 900, effective: 777 }),
		]);
	});

	it('stays quiet when the Host honoured the request', async () => {
		transportMock.mockImplementation(jest.fn<() => Promise<Response>>().mockResolvedValue(hostResponse(900)));
		const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

		await provisionNodeOnHost(
			'https://hydra.example.com',
			'admin-token',
			'idem-2',
			{ depositPeriodSeconds: 900, depositActivationSeconds: 900 },
			{ allowInsecureHttp: false },
		);

		expect(warn).not.toHaveBeenCalled();
	});
});

describe('forgetting an invite on the Host', () => {
	it('marks an intentional redemption discard in the Host request', async () => {
		const fetchMock = jest
			.fn<(input: string | URL | Request) => Promise<Response>>()
			.mockResolvedValue(new Response(JSON.stringify({ forgotten: true }), { status: 200 }));
		transportMock.mockImplementation(fetchMock);

		await forgetHostInvite(
			'https://hydra.example.com',
			'admin-token',
			'nonce123456',
			{ allowInsecureHttp: false },
			{ discardRedemption: true },
		);
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
			'https://hydra.example.com/v1/invites/nonce123456?discardRedemption=true',
		);
	});

	it('keeps the still-redeemable nonce out of the error message', async () => {
		const fetchMock = jest
			.fn<(input: string | URL | Request) => Promise<Response>>()
			.mockResolvedValue(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
		transportMock.mockImplementation(fetchMock);

		const failure = forgetHostInvite('https://hydra.example.com', 'admin-token', 'nonce123456', {
			allowInsecureHttp: false,
		});

		await expect(failure).rejects.toThrow('DELETE /v1/invites/sha256:575140b1803e on the hydra host failed (500)');
		await expect(failure).rejects.not.toThrow(/nonce123456/);
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://hydra.example.com/v1/invites/nonce123456');
	});
});

// A registered address is not always a Host. Whatever answers there used to be
// copied into the error, which the admin API and the admin UI then showed.
describe('what a failed Host call repeats of the reply', () => {
	const failWith = async (body: string, status = 404) => {
		transportMock.mockImplementation(
			jest.fn<() => Promise<Response>>().mockResolvedValue(new Response(body, { status })),
		);
		return await fetchHostCapabilities('https://hydra.example.com', 'admin-token', { allowInsecureHttp: false }).then(
			() => null,
			(error: Error) => error,
		);
	};

	it('does not repeat a reply that is not a Host answer', async () => {
		const error = await failWith('<html>internal-admin-console</html>');

		expect(error?.message).toContain('failed (404)');
		expect(error?.message).not.toContain('internal-admin-console');
	});

	it('does not repeat a JSON reply that is not shaped like a Host error', async () => {
		const error = await failWith(JSON.stringify({ AccessKeyId: 'AKIAEXAMPLE', Token: 'secret-session' }), 403);

		expect(error?.message).toContain('failed (403)');
		expect(error?.message).not.toContain('AKIAEXAMPLE');
		expect(error?.message).not.toContain('secret-session');
	});

	// These are what an operator acts on: a full Host, a refused peer.
	it('still repeats the error a Host reports', async () => {
		const error = await failWith(JSON.stringify({ error: 'all 4 node slots are in use' }), 507);

		expect(error?.message).toContain('failed (507): all 4 node slots are in use');
	});
});

describe('Host response size limit', () => {
	const OVER_LIMIT_BYTES = 16 * 1024 * 1024 + 1;
	const CHUNK_BYTES = 64 * 1024;

	// Twice the cap, finite so an unbounded reader fails the assertions instead
	// of exhausting test memory. Records how far it got and whether it was cancelled.
	const TOTAL_BYTES = 2 * OVER_LIMIT_BYTES;

	function oversizedBody(): { stream: ReadableStream<Uint8Array>; stats: { sent: number; cancelled: boolean } } {
		const stats = { sent: 0, cancelled: false };
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (stats.sent >= TOTAL_BYTES) {
					controller.close();
					return;
				}
				stats.sent += CHUNK_BYTES;
				controller.enqueue(new Uint8Array(CHUNK_BYTES).fill(0x20));
			},
			cancel() {
				stats.cancelled = true;
			},
		});
		return { stream, stats };
	}

	it.each([200, 500])('stops reading a %i body at the byte limit', async (status) => {
		const { stream, stats } = oversizedBody();
		transportMock.mockImplementation(
			jest.fn<() => Promise<Response>>().mockResolvedValue(new Response(stream, { status })),
		);

		const error = await fetchHostCapabilities('https://hydra.example.com', 'admin-token', {
			allowInsecureHttp: false,
		}).catch((caught: unknown) => caught);

		// Booleans, not the error itself: an unbounded reader puts the whole body
		// in the message, and printing a multi-megabyte failure stalls Jest.
		expect(error instanceof HydraHostRequestError).toBe(true);
		expect(error instanceof Error && error.message.includes('exceeded its byte limit')).toBe(true);
		expect(stats.cancelled).toBe(true);
		expect(stats.sent).toBeLessThan(OVER_LIMIT_BYTES + 2 * CHUNK_BYTES);
	});
});

describe('Host error detail', () => {
	it('truncates a long error body before it reaches the message', async () => {
		transportMock.mockImplementation(
			jest
				.fn<() => Promise<Response>>()
				.mockResolvedValue(new Response(JSON.stringify({ error: 'x'.repeat(100_000) }), { status: 500 })),
		);

		const error = await fetchHostCapabilities('https://hydra.example.com', 'admin-token', {
			allowInsecureHttp: false,
		}).catch((caught: unknown) => caught);

		// Booleans, not the message: an untruncated failure would print 100 kB.
		expect(error instanceof HydraHostRequestError && error.status === 500).toBe(true);
		expect(error instanceof Error && error.message.length < 1_000).toBe(true);
		expect(error instanceof Error && error.message.endsWith('…')).toBe(true);
	});
});
