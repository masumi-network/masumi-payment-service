import express from 'express';
import { CONFIG } from '@masumi/payment-core/config';
import { logger } from '@masumi/payment-core/logger';
import { initJobs, stopJobs } from '@/services/monitoring';
import { createConfig, createServer } from 'express-zod-api';
import { router } from '@/routes/index';
import ui, { JsonObject } from 'swagger-ui-express';
import { generateOpenAPI } from '@/utils/generator/swagger-generator';
import { cleanupDB, initDB, prisma } from '@masumi/payment-core/db';
import { ApiKeyStatus } from '@/generated/prisma/client';
import path from 'path';
import { sellerEvidenceParser } from '@/services/dispute-disclosure/body-parser';
import { requestTiming } from '@/utils/middleware/request-timing';
import { DEFAULTS } from '@masumi/payment-core/config';
import { requestLogger } from '@/utils/middleware/request-logger';
import { robotsNoindex, serveRobotsTxt } from '@/utils/middleware/robots-noindex';
import { allowSameOriginFraming } from '@/utils/middleware/allow-same-origin-framing';
import { generateApiKeySecureHash } from '@masumi/payment-core/api-key-hash';
import { usesPublicEncryptionKey } from '@/utils/security/public-encryption-key';
import { migrateApiKeyEncryption } from '@/utils/startup-migrations/api-key-encryption';
import { migrateWebhookEncryption } from '@/utils/startup-migrations/webhook-encryption';
import { backfillTransactionAgentIdentifiers } from '@/utils/startup-migrations/backfill-transaction-agent-identifiers';
import { backfillTransactionAgentNames } from '@/utils/startup-migrations/backfill-transaction-agent-names';
import { warnOutOfSyncV2PaymentSources } from '@/utils/startup-migrations/warn-out-of-sync-v2-sources';
import { blockchainStateMonitorService } from '@/services/monitoring';
import fs from 'fs';
import { getHydraConnectionManager } from './services/hydra-connection-manager/hydra-connection-manager.service';
import helmet from 'helmet';
import { CORS_EXPOSED_HEADERS_VALUE } from '@/utils/cors-headers';
import { startEventLoopStallMonitor } from '@/utils/monitoring/event-loop-lag';

const __dirname = path.resolve();

async function initialize() {
	await initDB();

	await migrateApiKeyEncryption();
	await migrateWebhookEncryption();
	await backfillTransactionAgentIdentifiers();
	await backfillTransactionAgentNames();
	await warnOutOfSyncV2PaymentSources();

	// Public keys only warn, by design: see docs/security.md, Accepted Risks #4.
	const publicAdminHashes = await Promise.all(
		[DEFAULTS.DEFAULT_ADMIN_KEY, DEFAULTS.EXAMPLE_ADMIN_KEY].map((key) => generateApiKeySecureHash(key)),
	);
	const publicKeyRow = await prisma.apiKey.findFirst({
		where: { tokenHash: { in: publicAdminHashes }, status: ApiKeyStatus.Active },
		select: { id: true },
	});
	if (publicKeyRow !== null) {
		logger.warn('*****************************************************************');
		logger.warn('*  WARNING: A public ADMIN_KEY (default or .env.example) is in use. *');
		logger.warn('*  This is a security risk. For production environments, please *');
		logger.warn('*  set a secure ADMIN_KEY in .env before seeding or change it in the admin tool now   *');
		logger.warn('*****************************************************************');
	}
	if (usesPublicEncryptionKey()) {
		logger.warn('*****************************************************************');
		logger.warn('*  WARNING: ENCRYPTION_KEY is the public .env.example value.     *');
		logger.warn('*  A database copy exposes every encrypted secret. Use it only   *');
		logger.warn('*  for a one-off or local setup.                                *');
		logger.warn('*****************************************************************');
	}
	await initJobs();

	// Reconnect to any enabled Hydra heads that are reachable
	await getHydraConnectionManager().initialize();
	logger.info('Hydra connection manager initialized', { component: 'hydra' });

	// Start blockchain state monitoring
	await blockchainStateMonitorService.startMonitoring(30000); // Monitor every 30 seconds
	logger.info('Blockchain state monitoring service started', {
		component: 'monitoring',
		intervalSeconds: 30,
	});

	logger.info('All services initialized successfully', { component: 'main' });
}

function registerShutdownHandlers() {
	const shutdown = async (signal: string) => {
		try {
			logger.info(`Received ${signal}. Shutting down gracefully...`);
			await stopJobs();
			blockchainStateMonitorService.stopMonitoring();
			await cleanupDB();
		} catch (e) {
			logger.error('Error during shutdown', e);
		} finally {
			process.exit(0);
		}
	};

	process.on('SIGINT', () => void shutdown('SIGINT'));
	process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

export async function startApp() {
	// First, so a stall during startup (history replay, migrations) is reported too.
	startEventLoopStallMonitor();
	logger.info('Initializing services');
	await initialize();

	const PORT = CONFIG.PORT;
	logger.info('Starting web server', { component: 'server' }, { port: PORT });
	const serverConfig = createConfig({
		jsonParser: express.json({
			reviver: (key: string, value: unknown): unknown => (key === '__proto__' ? undefined : value),
		}),
		inputSources: {
			//read from body on get requests
			get: ['query', 'params'],
			post: ['body', 'params'],
			put: ['body', 'params'],
			patch: ['body', 'params'],
			delete: ['body', 'params'],
		},
		startupLogo: false,
		beforeRouting: ({ app }) => {
			// Add request logger middleware
			app.use(requestTiming);
			app.use(requestLogger);
			app.use(
				helmet({
					contentSecurityPolicy: {
						directives: {
							defaultSrc: ["'self'"],
							baseUri: ["'self'"],
							// The admin UI calls a few third-party services directly from the browser:
							// Blockfrost (validating the API key during setup, across networks) and
							// CoinGecko (the ADA/USD rate). EVM chain RPCs are NOT listed: the UI never
							// calls them directly — reachability and balances are checked server-side.
							connectSrc: ["'self'", 'https://*.blockfrost.io', 'https://api.coingecko.com'],
							fontSrc: ["'self'", 'data:'],
							// Frames the admin UI may embed: our own pages (the OpenAPI docs), plus the
							// partner co-sign dashboard on the MAS-596 demo page when one is configured.
							frameSrc: ["'self'", ...(CONFIG.EXCHAIN_DASHBOARD_ORIGIN ? [CONFIG.EXCHAIN_DASHBOARD_ORIGIN] : [])],
							frameAncestors: ["'none'"],
							imgSrc: ["'self'", 'data:'],
							objectSrc: ["'none'"],
							workerSrc: ["'self'", 'blob:'],
							// 'wasm-unsafe-eval' lets the bundled Mesh SDK (Cardano serialization) compile
							// its WebAssembly. It permits WASM only, not arbitrary JS eval.
							scriptSrc: ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"],
							styleSrc: ["'self'", "'unsafe-inline'"],
						},
					},
					crossOriginEmbedderPolicy: false,
					crossOriginOpenerPolicy: { policy: 'same-origin' },
					crossOriginResourcePolicy: { policy: 'same-origin' },
					originAgentCluster: false,
					referrerPolicy: { policy: 'no-referrer' },
					strictTransportSecurity: false,
					xContentTypeOptions: true,
					xDnsPrefetchControl: false,
					xDownloadOptions: false,
					xFrameOptions: { action: 'deny' },
					xPermittedCrossDomainPolicies: false,
					xPoweredBy: true,
					xXssProtection: false,
				}),
			);

			app.use(robotsNoindex);
			app.use(sellerEvidenceParser());
			app.get('/robots.txt', serveRobotsTxt);

			const replacer = (_key: string, value: unknown): unknown => {
				if (typeof value === 'bigint') {
					return value.toString();
				}
				if (value instanceof Date) {
					return value.toISOString();
				}
				return value;
			};
			const docs = generateOpenAPI();
			const docsString = JSON.stringify(docs, replacer, 4);

			// Read custom CSS
			let customCss = '';
			try {
				customCss = fs.readFileSync(path.join(__dirname, 'public/assets/swagger-custom.css'), 'utf8');
			} catch {
				logger.warn('Custom CSS file not found, using default styling');
			}

			logger.info('************** Now serving the API documentation at localhost:' + PORT + '/docs **************');

			// Serve static assets
			app.use('/assets', express.static(path.join(__dirname, 'public/assets')));

			app.use(
				'/docs',
				allowSameOriginFraming,
				ui.serve,
				ui.setup(JSON.parse(docsString) as JsonObject, {
					explorer: false,
					customSiteTitle: 'Payment Service API Documentation',
					customfavIcon: '/assets/swagger_favicon.svg',
					customCss: customCss,
					swaggerOptions: {
						persistAuthorization: false,
						tryItOutEnabled: true,
						displayRequestDuration: true,
						deepLinking: true,
						filter: true,
						validatorUrl: 'none',
						docExpansion: 'list',
						defaultModelsExpandDepth: 0,
						syntaxHighlight: {
							activate: true,
							theme: 'agate',
						},
					},
					customJsStr: `
								// hide the default Swagger branding text inside the topbar link
								document.addEventListener('DOMContentLoaded', function() {
									var topbarLink = document.querySelector('.topbar-wrapper .link');
								if (topbarLink) topbarLink.style.display = 'none';
							});
							document.addEventListener('keydown', function(e) {
								if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
									e.preventDefault();
									var filterInput = document.querySelector('.operation-filter-input');
									if (filterInput) {
										filterInput.focus();
										filterInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
									}
								}
							});

							// Enhanced filter: match tags, paths, and descriptions
							(function() {
								var input, debounceTimer;
								function waitForFilter() {
									input = document.querySelector('.operation-filter-input');
									if (!input) return setTimeout(waitForFilter, 300);
									input.setAttribute('placeholder', 'Filter by tag, endpoint, or description...');
									// Clone and replace to strip Swagger's built-in event listeners
									var clone = input.cloneNode(true);
									var parent = input.parentNode;
									parent.replaceChild(clone, input);
									input = clone;
									// Wrap input with a container for the clear button
									var wrapper = document.createElement('div');
									wrapper.className = 'filter-wrapper';
									input.parentNode.insertBefore(wrapper, input);
									wrapper.appendChild(input);
									var clearBtn = document.createElement('button');
									clearBtn.className = 'filter-clear-btn';
									clearBtn.type = 'button';
									clearBtn.innerHTML = '&times;';
									clearBtn.title = 'Clear filter';
									clearBtn.style.display = 'none';
									wrapper.appendChild(clearBtn);
									function updateClearBtn() {
										clearBtn.style.display = input.value ? '' : 'none';
									}
									input.addEventListener('input', function() {
										updateClearBtn();
										clearTimeout(debounceTimer);
										debounceTimer = setTimeout(applyFilter, 150);
									});
									clearBtn.addEventListener('click', function() {
										input.value = '';
										updateClearBtn();
										applyFilter();
										input.focus();
									});
								}
								function applyFilter() {
									var query = (input.value || '').toLowerCase().trim();
									var sections = document.querySelectorAll('.opblock-tag-section');
									sections.forEach(function(section) {
										if (!query) {
											section.style.display = '';
											section.querySelectorAll('.opblock').forEach(function(op) { op.style.display = ''; });
											return;
										}
										var tag = (section.querySelector('.opblock-tag') || {}).textContent || '';
										var tagMatch = tag.toLowerCase().indexOf(query) !== -1;
										var ops = section.querySelectorAll('.opblock');
										var anyOpMatch = false;
										ops.forEach(function(op) {
											var path = (op.querySelector('.opblock-summary-path') || {}).textContent || '';
											var desc = (op.querySelector('.opblock-summary-description') || {}).textContent || '';
											var method = (op.querySelector('.opblock-summary-method') || {}).textContent || '';
											var match = path.toLowerCase().indexOf(query) !== -1
												|| method.toLowerCase().indexOf(query) !== -1
												|| tagMatch
												|| desc.toLowerCase().indexOf(query) !== -1;
											op.style.display = match ? '' : 'none';
											if (match) anyOpMatch = true;
										});
										section.style.display = (tagMatch || anyOpMatch) ? '' : 'none';
									});
								}
								waitForFilter();
							})();

							// Sync the built-in dark-mode toggle (lightbulb) with data-theme
							(function() {
								var ready = false;
								function getOldBg() {
									var el = document.querySelector('.swagger-ui');
									return el ? getComputedStyle(el).backgroundColor : null;
								}
								function syncTheme() {
									var isDark = document.documentElement.classList.contains('dark-mode')
										|| (!ready && window.matchMedia('(prefers-color-scheme: dark)').matches);
									var oldBg = ready ? getOldBg() : null;
									document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
									if (ready && oldBg) {
										var overlay = document.createElement('div');
										overlay.className = 'theme-fade-overlay';
										overlay.style.backgroundColor = oldBg;
										document.body.appendChild(overlay);
										requestAnimationFrame(function() {
											overlay.classList.add('fade-out');
											overlay.addEventListener('transitionend', function() {
												overlay.remove();
											});
										});
									}
								}
								// Initial sync - no overlay
								syncTheme();
								// Start observing only after a delay so startup class changes are ignored
								setTimeout(function() {
									ready = true;
									var observer = new MutationObserver(function(mutations) {
										mutations.forEach(function(m) {
											if (m.attributeName === 'class') syncTheme();
										});
									});
									observer.observe(document.documentElement, { attributes: true });
								}, 750);
							})();
						`,
				}),
			);
			app.get('/api-docs', (_, res) => {
				res.json(JSON.parse(docsString));
			});

			//serve the static admin files
			const adminDistDir = path.resolve(__dirname, 'frontend/dist');

			// Land browsers on the admin interface instead of a bare 404.
			//
			// Deliberately matches on an EXPLICIT html media type rather than
			// `req.accepts('html')`: the latter also matches the `Accept: */*`
			// that curl, health probes and most API clients send, which would
			// redirect them into a static HTML bundle they can't parse. Browsers
			// always name `text/html` (or `application/xhtml+xml`) outright, so
			// requiring it keeps the redirect to genuine navigations.
			app.get('/', (req, res, next) => {
				const wantsHtmlDocument =
					req.accepts('html') === 'html' &&
					/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(req.headers.accept ?? '');

				if (!wantsHtmlDocument) {
					return next();
				}
				res.redirect(302, '/admin/');
			});

			app.use('/admin', express.static(adminDistDir));
			app.use('/_next', express.static(path.join(adminDistDir, '_next')));
			// Every admin route, served as its own pre-rendered page.
			//
			// Mounted as middleware rather than a wildcard `get`: a hard reload of
			// /admin/hydra-heads fell through the wildcard and was answered by the
			// API's JSON 404, so the admin worked until someone pressed refresh.
			// Prefix mounting has no pattern to get wrong.
			app.use('/admin', (req, res, next) => {
				if (req.method !== 'GET' && req.method !== 'HEAD') {
					return next();
				}
				// Static assets were already handled above; anything with an
				// extension that reached here does not exist.
				if (req.path.match(/\.[a-zA-Z0-9]+$/)) {
					return next();
				}

				const routeName = req.path.replace(/^\/+/, '').replace(/\/+$/, '');
				const htmlFile = routeName === '' ? 'index.html' : `${routeName}.html`;
				const requestedPath = path.resolve(adminDistDir, htmlFile);

				// Ensure resolved path stays inside frontend/dist (prevents path traversal)
				const relativeToBase = path.relative(adminDistDir, requestedPath);
				const isOutsideBase = relativeToBase.startsWith('..') || path.isAbsolute(relativeToBase);

				// Read and send rather than `res.sendFile`: sendFile hands its errors
				// to the API's error handler, which answers them as a JSON 404 — so a
				// hard reload of a real admin page returned an API error instead of
				// the page, and the page was there the whole time.
				const isMissing = isOutsideBase || !fs.existsSync(requestedPath);
				const fileToSend = isMissing ? path.join(adminDistDir, '404.html') : requestedPath;
				try {
					res
						.status(isMissing ? 404 : 200)
						.type('html')
						.send(fs.readFileSync(fileToSend));
				} catch {
					next();
				}
			});
		},
		http: {
			listen: PORT,
		},
		cors: ({ defaultHeaders }) => ({
			...defaultHeaders,
			'Access-Control-Allow-Headers': '*',
			'Access-Control-Max-Age': '5000',
			'Access-Control-Allow-Origin': '*',
			'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH',
			'Access-Control-Expose-Headers': CORS_EXPOSED_HEADERS_VALUE,
		}),
		logger: logger,
	});

	await createServer(serverConfig, router);
	logger.info('Web server started successfully', { component: 'server' }, { port: PORT });
	registerShutdownHandlers();
}
