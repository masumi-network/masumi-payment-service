/**
 * Control-plane HTTP server.
 *
 * Plain HTTP by design: TLS terminates at a load balancer or ingress, so the
 * container has no certificate state to keep durable. It honours
 * `X-Forwarded-Proto` for logging only — the token, not the transport, is what
 * authorises a request here.
 *
 * Every route is authenticated before its handler runs, using the tier
 * declared in the route table.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { HostConfig } from '../config.js';
import { readCapabilities } from '../capabilities.js';
import { PeerFirewallPendingError, PortExhaustedError, type PortAllocator } from '../registry/ports.js';
import type { NodeRegistryStore } from '../registry/store.js';
import type { ExchangeStore } from '../registry/exchange-store.js';
import { acceptsCommands, isUsable, restartCountOf, type NodeRecord, type PeerRecord } from '../registry/types.js';
import { getOwnString, getOwnValue, isPlainObject } from '../registry/json.js';
import { isVerificationKeyCborHex } from '../keys.js';
import { parsePeerAdvertise } from '../peer-address.js';
import { createBoundedPeerResolver, PeerResolverUnavailableError } from '../peer-dns.js';
import type { Supervisor, SupervisorLogger } from '../supervisor/supervisor.js';
import { authenticate, authenticateNode, type AuthResult } from './auth.js';
import { nonceLogRef } from './nonce-log-ref.js';
import { isHostApiError, HostApiError } from './http-error.js';
import { renderHostLandingPage, renderNotFoundPage, wantsHtmlDocument } from './landing.js';
import { renderSwaggerDocsPage, resolveDocsAsset } from './docs-page.js';
import { createDocsAssetServer } from './docs-assets.js';
import { buildOpenApiDocument } from './openapi.js';
import { ProvisionError, acknowledgeEscrow, provisionNode, setPeers, type ProvisionDeps } from './provision.js';
import { requestRemoval, requestRestart, requestStart, requestStop } from './transitions.js';
import {
	buildProxyQuery,
	isProxyableHttpPath,
	isProxyableWebSocketPath,
	matchNodeApiProxy,
	queryOf,
} from './proxy-path.js';
import {
	buildPeerAllowlist,
	renderNftables,
	resolvePeerAllowlist,
	type PeerHostnameResolver,
} from './peer-allowlist.js';
import { registerInvite } from './exchange-admin.js';
import { proxyHttp, proxyWebSocket } from './proxy.js';
import { dispatchPrivilegedInit } from './privileged-init.js';
import { readBlockfrostLatestParameters, type ReadCurrentL1Parameters } from './init-admission.js';
import { matchRoute } from './routes.js';
import { applyControlPlaneLimits } from './server-limits.js';
import { toPublicNode, type PublicNode } from './serialize.js';

const MAX_BODY_BYTES = 256 * 1024;
// The supervisor checks every 15 seconds. Four missed ticks make a cached
// chain observation too old to authorize a deposit with an on-chain deadline.
const MAX_HEALTH_OBSERVATION_AGE_MS = 60_000;

export type ServerDeps = {
	config: HostConfig;
	store: NodeRegistryStore;
	exchange: ExchangeStore;
	ports: PortAllocator;
	supervisor: Supervisor;
	provision: ProvisionDeps;
	resolvePeerHostname?: PeerHostnameResolver;
	logger: SupervisorLogger;
	readCurrentL1Parameters?: ReadCurrentL1Parameters;
};

function send(response: ServerResponse, status: number, body: unknown): void {
	const payload = JSON.stringify(body ?? null);
	response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
	response.end(payload);
}

function sendHtml(response: ServerResponse, status: number, body: string, headOnly = false): void {
	response.writeHead(status, {
		'Content-Type': 'text/html; charset=utf-8',
		'Content-Length': Buffer.byteLength(body),
		'Cache-Control': 'no-store',
		// The docs page has a Try-it-out panel an operator pastes a bearer
		// token into — never let it be framed, sniffed, or leak its origin
		// through outbound links.
		'X-Content-Type-Options': 'nosniff',
		'X-Frame-Options': 'DENY',
		'Referrer-Policy': 'no-referrer',
	});
	response.end(headOnly ? undefined : body);
}

/**
 * The fall-through 404: HTML with a pointer home for genuine browser
 * navigations, the unchanged JSON shape for everything else.
 */
function sendNotFound(request: IncomingMessage, response: ServerResponse): void {
	if (wantsHtmlDocument(request.headers.accept)) {
		sendHtml(response, 404, renderNotFoundPage());
		return;
	}
	send(response, 404, { error: 'not found' });
}

async function readBody(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = chunk as Buffer;
		size += buffer.length;
		if (size > MAX_BODY_BYTES) {
			throw new ProvisionError('request body is too large', 400);
		}
		chunks.push(buffer);
	}
	if (size === 0) {
		return null;
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		throw new ProvisionError('request body is not valid JSON', 400);
	}
}

function readPeers(body: unknown): PeerRecord[] {
	if (!isPlainObject(body)) {
		throw new ProvisionError('expected an object with a "peers" array', 400);
	}
	const peers = getOwnValue(body, 'peers');
	if (!Array.isArray(peers)) {
		throw new ProvisionError('"peers" must be an array', 400);
	}
	return peers.map((entry, index) => {
		if (!isPlainObject(entry)) {
			throw new ProvisionError(`peers[${index}] must be an object`, 400);
		}
		const advertise = getOwnString(entry, 'advertise');
		const hydraVerificationKey = getOwnString(entry, 'hydraVerificationKey');
		const cardanoVerificationKey = getOwnString(entry, 'cardanoVerificationKey');
		if (advertise === undefined || hydraVerificationKey === undefined || cardanoVerificationKey === undefined) {
			throw new ProvisionError(`peers[${index}] needs advertise, hydraVerificationKey and cardanoVerificationKey`, 400);
		}
		// Checked here rather than at the file write: these go straight into the
		// `.vk` envelopes hydra-node parses at startup, so a malformed one is a
		// node that never comes up, reported as a start failure rather than as the
		// bad request it is.
		for (const [field, key] of [
			['hydraVerificationKey', hydraVerificationKey],
			['cardanoVerificationKey', cardanoVerificationKey],
		] as const) {
			if (!isVerificationKeyCborHex(key)) {
				throw new ProvisionError(`peers[${index}].${field} must be a 5820-prefixed 32-byte key cborHex`, 400);
			}
		}
		return { advertise, hydraVerificationKey, cardanoVerificationKey };
	});
}

export function createControlPlane(deps: ServerDeps): Server {
	const { config, store, exchange, ports, supervisor, provision, logger } = deps;
	const readCurrentL1Parameters = deps.readCurrentL1Parameters ?? readBlockfrostLatestParameters;
	const resolvePeerHostname = deps.resolvePeerHostname ?? createBoundedPeerResolver();
	// Bound once so every response reports the guard this host actually enforces.
	const publicNode = (record: NodeRecord): PublicNode => toPublicNode(record, config.drift);
	const tokens = { adminToken: config.adminToken, userToken: config.userToken };
	const serveDocsAsset = createDocsAssetServer();
	// Said once, not on every call: the proxy sees one for each request a service
	// makes. It is the signal that a service is still on the credential that
	// reaches every node on this Host.
	let hasWarnedHostWideUserToken = false;
	const authenticateForNode = (header: string | undefined, nodeId: string): AuthResult => {
		const auth = authenticateNode(header, tokens, nodeId, { acceptHostWideUserToken: config.acceptHostWideUserToken });
		if (auth.ok && auth.hostWideUserToken === true && !hasWarnedHostWideUserToken) {
			hasWarnedHostWideUserToken = true;
			logger.warn(
				'[api] a request used the Host-wide user token on a node route; it reaches every node on this Host. ' +
					'Move the payment service to node tokens, then set HYDRA_HOST_ACCEPT_HOST_WIDE_USER_TOKEN=false',
			);
		}
		return auth;
	};
	const tickSupervisor = (): void => {
		void supervisor.tick().catch((error: unknown) => {
			logger.error(`[api] supervisor tick failed: ${(error as Error).message}`);
		});
	};

	// Node API sockets, by node, so a stop or restart can cut the ones already
	// open. The upgrade gate only refuses new sessions, and an open session
	// would keep forwarding commands until the supervisor drains the node.
	// A socket is tracked before its record is read, so an upgrade racing the
	// request is either refused by the gate or closed here.
	const nodeSockets = new Map<string, Set<Duplex>>();
	const trackNodeSocket = (nodeId: string, socket: Duplex): void => {
		const sockets = nodeSockets.get(nodeId) ?? new Set<Duplex>();
		nodeSockets.set(nodeId, sockets);
		sockets.add(socket);
		socket.once('close', () => {
			sockets.delete(socket);
			if (sockets.size === 0 && nodeSockets.get(nodeId) === sockets) {
				nodeSockets.delete(nodeId);
			}
		});
	};
	const closeNodeSockets = (nodeId: string): void => {
		for (const socket of nodeSockets.get(nodeId) ?? []) {
			socket.destroy();
		}
	};

	const server = createServer((request, response) => {
		void (async () => {
			// The host must never appear in search engines. setHeader merges into
			// the later writeHead calls, so this covers every response this handler
			// writes (the proxy strips a same-name upstream header; raw-socket
			// upgrade replies bypass it, but crawlers never send Upgrade).
			response.setHeader('X-Robots-Tag', 'noindex, nofollow');
			// Per response, so an answer pipelined behind a proxied one does not
			// inherit its opt-out from the idle timeout.
			response.setTimeout(server.timeout);
			const method = request.method ?? 'GET';
			const pathname = new URL(request.url ?? '/', 'http://placeholder').pathname;

			// The unauthenticated surface: the landing page, the OpenAPI document
			// and its Swagger UI. All static — endpoint shapes are public in the
			// repository anyway; everything stateful stays behind the bearer token.
			if (method === 'GET' || method === 'HEAD') {
				if (pathname === '/') {
					sendHtml(response, 200, renderHostLandingPage(), method === 'HEAD');
					return;
				}
				if (pathname === '/openapi.json') {
					// Pretty-printed, like the payment service's document: this file is
					// read by humans as often as by generators.
					const body = JSON.stringify(buildOpenApiDocument(), null, 4);
					response.writeHead(200, {
						'Content-Type': 'application/json; charset=utf-8',
						'Content-Length': Buffer.byteLength(body),
						'Cache-Control': 'no-store',
						'X-Content-Type-Options': 'nosniff',
					});
					response.end(method === 'HEAD' ? undefined : body);
					return;
				}
				if (pathname === '/docs' || pathname === '/docs/') {
					sendHtml(response, 200, renderSwaggerDocsPage(), method === 'HEAD');
					return;
				}
				if (pathname.startsWith('/docs/assets/')) {
					const asset = resolveDocsAsset(pathname.slice('/docs/assets/'.length));
					if (asset === null) {
						sendNotFound(request, response);
						return;
					}
					await serveDocsAsset(response, asset, method === 'HEAD');
					return;
				}
			}

			const route = matchRoute(method, pathname);
			if (route === null) {
				await handleNodeApiProxy(method, pathname, request, response);
				return;
			}

			// The forget route carries a nonce that may still be redeemable.
			const logPath = route.nonce === undefined ? pathname : pathname.replace(route.nonce, nonceLogRef(route.nonce));
			const auth =
				route.tier === 'user' && route.nodeId !== undefined
					? authenticateForNode(request.headers.authorization, route.nodeId)
					: authenticate(request.headers.authorization, tokens, route.tier);
			if (!auth.ok) {
				// Never echo the presented credential, and never say which token
				// would have worked.
				logger.warn(`[api] ${method} ${logPath} rejected: ${auth.message}`);
				send(response, auth.status, { error: auth.message });
				return;
			}

			try {
				await handle(route.kind, route.nodeId, route.nonce, request, response);
			} catch (error) {
				if (error instanceof PeerResolverUnavailableError) {
					logger.warn(`[api] ${method} ${logPath} refused: ${error.message}`);
					response.setHeader('Retry-After', '1');
					send(response, 503, { error: 'peer resolver is temporarily unavailable' });
					return;
				}
				if (isHostApiError(error)) {
					send(response, error.status, { error: error.message });
					return;
				}
				// A full host is not a broken one, and the caller routes on the
				// difference: 500 says "this host is unwell, investigate", 507 says
				// "this one is at capacity, provision on another". Every node slot
				// being in use is an ordinary condition on a host that is working
				// perfectly.
				if (error instanceof PortExhaustedError) {
					logger.warn(`[api] ${method} ${logPath} refused: ${error.message}`);
					send(response, 507, { error: error.message });
					return;
				}
				// Free slots exist, but none is shut to its previous head's peers yet.
				// Transient: the next firewall refresh frees them, so this is not 507.
				if (error instanceof PeerFirewallPendingError) {
					logger.warn(`[api] ${method} ${logPath} refused: ${error.message}`);
					send(response, 503, { error: error.message });
					return;
				}
				logger.error(`[api] ${method} ${logPath} failed: ${(error as Error).message}`);
				send(response, 500, { error: 'internal error' });
			}
		})().catch((error: unknown) => {
			logger.error(`[api] request failed before dispatch: ${(error as Error).message}`);
			if (!response.headersSent && !response.writableEnded) {
				send(response, 500, { error: 'internal error' });
			} else if (!response.writableEnded) {
				response.destroy();
			}
		});
	});

	// Proxied node traffic opts out of the idle timeout per socket, since a quiet
	// head is legitimately silent for long stretches.
	applyControlPlaneLimits(server, config.ports.capacity, (message) => logger.warn(message));

	// WebSocket upgrades never reach the request handler, so they are
	// authenticated and authorised here on their own path.
	server.on('upgrade', (request, socket, head) => {
		// Node drops its own error listener from an upgrade socket. A client reset
		// while the record is read or the node handshake runs would crash the Host.
		socket.on('error', (error) => logger.warn(`[api] websocket upgrade socket failed: ${error.message}`));
		void (async () => {
			const rejectUpgrade = (status: number, reason: string): void => {
				logger.warn(`[api] websocket upgrade rejected: ${reason}`);
				socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
				socket.destroy();
			};

			const pathname = new URL(request.url ?? '/', 'http://placeholder').pathname;
			const target = matchNodeApiProxy(pathname);
			if (target === null || !isProxyableWebSocketPath(target.subPath)) {
				rejectUpgrade(404, 'Not Found');
				return;
			}

			const auth = authenticateForNode(request.headers.authorization, target.nodeId);
			if (!auth.ok) {
				rejectUpgrade(auth.status, auth.status === 403 ? 'Forbidden' : 'Unauthorized');
				return;
			}
			trackNodeSocket(target.nodeId, socket);

			const record = await store.read(target.nodeId).catch(() => null);
			if (record === null) {
				rejectUpgrade(404, 'Not Found');
				return;
			}
			if (!acceptsCommands(record)) {
				rejectUpgrade(409, 'Conflict');
				return;
			}

			const query = buildProxyQuery(queryOf(request.url));
			if (query === null) {
				rejectUpgrade(400, 'Bad Request');
				return;
			}

			proxyWebSocket(request, socket, head, record.apiPort, target.subPath, query, (message) =>
				logger.error(`[api] ${message}`),
			);
		})().catch((error: unknown) => {
			logger.error(`[api] websocket upgrade failed: ${(error as Error).message}`);
			if (!socket.destroyed) {
				socket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
				socket.destroy();
			}
		});
	});

	async function handle(
		kind: string,
		nodeId: string | undefined,
		nonce: string | undefined,
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> {
		switch (kind) {
			case 'initNode': {
				await dispatchPrivilegedInit(store, nodeId ?? '', logger, config, readCurrentL1Parameters);
				send(response, 202, { dispatched: true });
				return;
			}
			case 'capabilities': {
				const capabilities = await readCapabilities({
					release: config.release,
					hydraNodeBin: config.hydraNodeBin,
					ledgerProtocolParametersFile: config.ledgerProtocolParametersFile,
					network: config.network,
					exchangePort: config.exchangePort,
					exchangeUrl: config.publicExchangeUrl,
					slots: () => ({ used: ports.used, capacity: config.ports.capacity }),
				});
				send(response, 200, capabilities);
				return;
			}

			case 'registerInvite': {
				const body = await readBody(request);
				send(response, 201, await registerInvite(exchange, store, body));
				return;
			}

			case 'listInvites': {
				// A watermark rather than a per-invite poll: the owning service asks
				// once and learns about every redemption since it last asked.
				const since = Number(new URL(request.url ?? '/', 'http://host.invalid').searchParams.get('redeemedSince') ?? 0);
				const { invites, now } = await exchange.listInvitesWithWatermark();
				const changed = Number.isFinite(since)
					? invites.filter((invite) => invite.redeemedAt !== null && invite.redeemedAt > since)
					: invites;
				send(response, 200, { invites: changed, now });
				return;
			}

			case 'forgetInvite': {
				const params = new URL(request.url ?? '/', 'http://host.invalid').searchParams;
				const keepReplay = params.get('keepReplay') === 'true';
				const discardRedemption = params.get('discardRedemption') === 'true';
				if (!(await exchange.forgetInvite(nonce ?? '', store, { keepReplay, discardRedemption }))) {
					throw new HostApiError('redemption needs explicit discard or peer setup is still pending', 409);
				}
				send(response, 200, { forgotten: true });
				return;
			}

			case 'checkPeer': {
				const body = await readBody(request);
				const advertise = isPlainObject(body) ? getOwnString(body, 'advertise') : undefined;
				if (advertise === undefined) {
					throw new ProvisionError('expected an object with an "advertise" string', 400);
				}
				// The grammar first and the policy second, the order setPeers uses, so a
				// string that is not host:port never reaches a DNS lookup.
				if (parsePeerAdvertise(advertise) === null) {
					send(response, 200, { allowed: false, reason: 'the peer address must be host:port' });
					return;
				}
				const rejection = await provision.checkPeerTarget(advertise);
				send(response, 200, rejection === null ? { allowed: true } : { allowed: false, reason: rejection });
				return;
			}

			case 'peerAllowlist': {
				const range = { start: config.ports.peerStart, count: config.ports.capacity };
				// Taken before the registry is read, never after: see
				// `PortAllocator.peerFirewallGeneration`.
				const generation = ports.peerFirewallGeneration();
				const allowlist = await resolvePeerAllowlist(
					buildPeerAllowlist(await store.list(), range),
					config.allowPrivatePeers,
					resolvePeerHostname,
				);
				send(response, 200, {
					...allowlist,
					peerRange: range,
					generation,
					nftables: renderNftables(allowlist, range),
				});
				return;
			}

			case 'peerAllowlistApplied': {
				const body = await readBody(request);
				const generation = isPlainObject(body) ? getOwnString(body, 'generation') : undefined;
				if (generation === undefined) {
					throw new HostApiError('expected an object with a "generation" string', 400);
				}
				const released = ports.acknowledgePeerFirewall(generation);
				if (released === null) {
					throw new HostApiError(
						'the running Host did not issue this generation; run hydra-peer-firewall refresh again',
						409,
					);
				}
				if (released.length > 0) {
					logger.info(`[api] peer firewall applied; peer port(s) ${released.join(', ')} may be reused`);
				}
				send(response, 200, { released });
				return;
			}

			case 'listNodes': {
				const records = await store.list();
				send(response, 200, { nodes: records.map(publicNode) });
				return;
			}

			case 'getNode': {
				const record = await store.read(nodeId ?? '');
				if (record === null) {
					send(response, 404, { error: 'no such node' });
					return;
				}
				send(response, 200, publicNode(record));
				return;
			}

			case 'provisionNode': {
				const body = await readBody(request);
				const idempotencyKey =
					(typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : '') || '';
				// Resolved once, because the activation below defaults from it.
				const requestDepositPeriodSeconds = numberOr(body, 'depositPeriodSeconds', config.defaultDepositPeriodSeconds);
				// Read before the override is consulted, so a malformed body still 400s.
				// Folding this into the `??` below would skip validation entirely once an
				// operator set the override, and a negative or non-numeric activation
				// would be answered 201 instead of rejected.
				const requestDepositActivationSeconds = numberOr(body, 'depositActivationSeconds', requestDepositPeriodSeconds);
				const rawHydraSigningKey = isPlainObject(body) ? getOwnValue(body, 'hydraSigningKey') : undefined;
				let hydraSigningKey: string | undefined;
				if (rawHydraSigningKey !== undefined && rawHydraSigningKey !== null) {
					if (typeof rawHydraSigningKey !== 'string' || rawHydraSigningKey.trim().length === 0) {
						throw new HostApiError('hydraSigningKey must be a non-empty string', 400);
					}
					hydraSigningKey = rawHydraSigningKey;
				}
				const result = await provisionNode(
					{
						idempotencyKey,
						network: config.network,
						contestationPeriodSeconds: numberOr(
							body,
							'contestationPeriodSeconds',
							config.defaultContestationPeriodSeconds,
						),
						depositPeriodSeconds: requestDepositPeriodSeconds,
						unsyncedPeriodSeconds: numberOr(body, 'unsyncedPeriodSeconds', config.defaultUnsyncedPeriodSeconds),
						// An explicit HYDRA_HOST_DEPOSIT_ACTIVATION_SECONDS wins outright.
						// It is the operator's escape hatch, and it has to beat the request:
						// every current payment-service build always sends this field, so an
						// override that only filled an ABSENT field would never apply to
						// anything. Setting it breaks the activation == depositPeriod
						// invariant this deployment reports deadlines against — see
						// docs/hydra-2.4.1-upgrade-runbook.md.
						//
						// Without an override, the request's own value, falling back to the
						// period THIS request asked for rather than to this Host's own
						// default period. An older payment-service build omits the field
						// entirely, and defaulting from our own config would pair our
						// activation against their period — e.g. a mainnet node provisioned
						// with depositPeriod 1200 would run activation 300, cutting the
						// maturity wait 4x. That wait is what rules out an L1 rollback
						// before funds count on L2, and nothing would report it.
						depositActivationSeconds: config.depositActivationSecondsOverride ?? requestDepositActivationSeconds,
						...(hydraSigningKey !== undefined ? { hydraSigningKey } : {}),
					},
					provision,
				);
				// The only response that ever carries key material.
				send(response, result.replayed ? 200 : 201, {
					...publicNode(result.record),
					secrets: result.secrets,
				});
				return;
			}

			case 'escrowAck': {
				const record = await acknowledgeEscrow(nodeId ?? '', provision);
				tickSupervisor();
				send(response, 200, publicNode(record));
				return;
			}

			case 'setPeers': {
				const peers = readPeers(await readBody(request));
				const record = await setPeers(nodeId ?? '', peers, provision);
				tickSupervisor();
				send(response, 200, publicNode(record));
				return;
			}

			// Lifecycle endpoints express intent; the guarded transitions validate
			// the precondition and the supervisor performs the work, including the
			// drain. No handler writes `state` or `desired` directly.
			case 'startNode': {
				const record = await requestStart(store, nodeId ?? '');
				tickSupervisor();
				send(response, 202, publicNode(record));
				return;
			}

			case 'stopNode': {
				const record = await requestStop(store, nodeId ?? '');
				closeNodeSockets(record.nodeId);
				tickSupervisor();
				send(response, 202, publicNode(record));
				return;
			}

			case 'restartNode': {
				const record = await requestRestart(store, nodeId ?? '');
				closeNodeSockets(record.nodeId);
				tickSupervisor();
				send(response, 202, publicNode(record));
				return;
			}

			case 'removeNode': {
				const force = new URL(request.url ?? '/', 'http://placeholder').searchParams.get('force') === 'true';
				const record = await requestRemoval(store, nodeId ?? '', { force });
				closeNodeSockets(record.nodeId);
				tickSupervisor();
				send(response, 202, publicNode(record));
				return;
			}

			case 'removeUnclaimedNode': {
				const record = await exchange.removeUnclaimedNode(
					nodeId ?? '',
					async () => await requestRemoval(store, nodeId ?? '', { force: false }),
				);
				if (record === null) throw new HostApiError('an invite has claimed this node', 409);
				closeNodeSockets(record.nodeId);
				tickSupervisor();
				send(response, 202, publicNode(record));
				return;
			}

			case 'nodeHealth': {
				const record = await store.read(nodeId ?? '');
				if (record === null) {
					send(response, 404, { error: 'no such node' });
					return;
				}
				const checkedAt = record.lastObservation?.checkedAt;
				const observationAgeMs = checkedAt === undefined ? Number.NaN : Date.now() - Date.parse(checkedAt);
				const observationFresh =
					Number.isFinite(observationAgeMs) &&
					observationAgeMs >= 0 &&
					observationAgeMs <= MAX_HEALTH_OBSERVATION_AGE_MS;
				// `usable` is the question this endpoint exists to answer, and the
				// state alone cannot answer it: the supervisor's last probe is what
				// knows whether the node is still responding. A stale observation
				// cannot establish current readiness for an L1 deposit.
				send(response, 200, {
					nodeId: record.nodeId,
					state: record.state,
					desired: record.desired,
					usable: observationFresh && isUsable(record),
					observationFresh,
					responsive: record.lastObservation?.responsive ?? null,
					chainSynced: record.lastObservation?.chainSynced ?? null,
					driftSeconds: record.lastObservation?.driftSeconds ?? null,
					drift: record.lastObservation?.drift ?? null,
					lastCheckedAt: record.lastObservation?.checkedAt ?? null,
					restartRequested: record.restartRequested === true,
					restartCount: restartCountOf(record),
					lastStopUndrained: record.lastStopUndrained,
					failureReason: record.failureReason ?? null,
				});
				return;
			}

			default:
				sendNotFound(request, response);
		}
	}

	/**
	 * Forward an HTTP request to the node's own API.
	 *
	 * Reached only when the control-plane table did not match, and gated by its
	 * own allow-list rather than by whatever the node happens to expose.
	 */
	async function handleNodeApiProxy(
		method: string,
		pathname: string,
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> {
		const target = matchNodeApiProxy(pathname);
		if (target === null || !isProxyableHttpPath(method, target.subPath)) {
			sendNotFound(request, response);
			return;
		}

		const auth = authenticateForNode(request.headers.authorization, target.nodeId);
		if (!auth.ok) {
			send(response, auth.status, { error: auth.message });
			return;
		}

		const record = await store.read(target.nodeId);
		if (record === null) {
			send(response, 404, { error: 'no such node' });
			return;
		}
		if (!acceptsCommands(record)) {
			// Proxying to a node that is not up would surface as a connection
			// refused; saying so plainly is more useful than a 502.
			send(response, 409, { error: `node is ${describeAdmission(record)}, its API is closed` });
			return;
		}

		// After auth, so an unauthenticated caller learns nothing from the shape of
		// the refusal, and before the node is contacted.
		const query = buildProxyQuery(queryOf(request.url));
		if (query === null) {
			send(response, 400, { error: 'unsupported query parameter for this node API path' });
			return;
		}

		// Only an authenticated caller gets here, and a node may take its time.
		// Per response, not per socket: a pipelined response gets the socket,
		// and with it this timeout, only when its turn comes. After the last
		// answer Node arms the keep-alive timeout itself.
		response.setTimeout(0);
		proxyHttp(request, response, record.apiPort, target.subPath, query, (message) => logger.error(`[api] ${message}`));
	}

	return server;
}

/** Why a node refuses commands: a pending stop or restart reads as one, even while the state is still `Running`. */
function describeAdmission(record: NodeRecord): string {
	if (record.state !== 'Running') {
		return record.state;
	}
	return record.desired === 'Stopped' ? 'stopping' : 'restarting';
}

/**
 * Read an optional positive-integer field.
 *
 * A present-but-invalid value is rejected rather than silently replaced by the
 * default: quietly provisioning a node with a contestation period the caller
 * never asked for is worse than refusing the request.
 */
function numberOr(body: unknown, key: string, fallback: number): number {
	if (!isPlainObject(body)) {
		return fallback;
	}
	const value = getOwnValue(body, key);
	if (value === undefined || value === null) {
		return fallback;
	}
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
		throw new HostApiError(`${key} must be a positive whole number of seconds`, 400);
	}
	return value;
}
