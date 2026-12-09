// Run scripts/migrate.sh while this process holds a Postgres advisory lock, so
// containers that start at the same time migrate one after the other.
//
// Why not rely on the lock that `prisma migrate deploy` takes itself: Prisma
// waits for it with a blocking `pg_advisory_lock` call inside a transaction. A
// `CREATE INDEX CONCURRENTLY` migration in the first container then waits for
// that transaction's snapshot, Postgres detects a deadlock (40P01), and the
// migration fails (P3018, then P3009 on every later start).
//
// This script polls with `pg_try_advisory_lock` instead. Each poll is one short
// statement, and the session is idle between polls, so a waiting container
// holds no snapshot that a concurrent index build must wait for.
//
// Exit codes: the exit code of migrate.sh, 1 when the database cannot be
// reached or the lock wait times out, 128 + signal number after SIGTERM/SIGINT.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// Any fixed bigint works. It must differ from Prisma's own key (72707369).
const LOCK_KEY = 72707370;
const POLL_MS = 2000;
const CONNECT_TIMEOUT_SECONDS = readSeconds('MIGRATE_CONNECT_TIMEOUT_SECONDS', 60);
const LOCK_TIMEOUT_SECONDS = readSeconds('MIGRATE_LOCK_TIMEOUT_SECONDS', 900);
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 };
// Wrong password, unknown role, unknown database: a retry cannot fix these.
const FATAL_CONNECT_CODES = new Set(['28000', '28P01', '3D000']);
// Same path as packages/payment-core/src/db.ts, which writes it at app start.
const CA_CERT_PATH = 'certs/ca-certificate.crt';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(appDir);

function log(message) {
	console.error(`[migrate-locked] ${message}`);
}

function readSeconds(name, fallback) {
	const raw = process.env[name];
	if (raw === undefined || raw === '') return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1) {
		log(`ERROR: ${name} must be a whole number of seconds >= 1, got "${raw}"`);
		process.exit(1);
	}
	return value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Close a session without hanging. pg's end() waits for the server to close an
// idle socket, which never happens on a half-open session; cut it off instead.
async function endSession(client) {
	let ended = false;
	const done = client
		.end()
		.catch(() => {})
		.then(() => {
			ended = true;
		});
	let timer;
	await Promise.race([done, new Promise((resolve) => (timer = setTimeout(resolve, POLL_MS)))]);
	clearTimeout(timer);
	if (!ended) client.connection.stream.destroy();
}

// Mirror the app: with DATABASE_CA_CERT set, verify the server against it.
function connectionString(databaseUrl) {
	const cert = process.env.DATABASE_CA_CERT;
	if (!cert) return databaseUrl;
	const url = new URL(databaseUrl);
	if (url.searchParams.has('sslrootcert')) return databaseUrl;
	fs.mkdirSync(path.dirname(CA_CERT_PATH), { recursive: true });
	fs.writeFileSync(CA_CERT_PATH, cert.replace(/\\n/g, '\n'));
	url.searchParams.set('sslrootcert', path.resolve(CA_CERT_PATH));
	return url.toString();
}

async function connect(databaseUrl, shouldStop = () => false) {
	const deadline = Date.now() + CONNECT_TIMEOUT_SECONDS * 1000;
	for (let attempt = 1; ; attempt++) {
		const client = new pg.Client({
			connectionString: connectionString(databaseUrl),
			// Never wait past the overall deadline on one attempt.
			connectionTimeoutMillis: Math.max(1000, Math.min(10000, deadline - Date.now())),
			keepAlive: true,
			// A half-open session must not hang the heartbeat or the release.
			query_timeout: 10000,
			application_name: 'masumi-migrate-locked',
		});
		// A lost connection must not crash the process while migrate.sh runs.
		client.on('error', (error) => log(`database connection error: ${error.message}`));
		try {
			await client.connect();
			return client;
		} catch (error) {
			await client.end().catch(() => {});
			if (FATAL_CONNECT_CODES.has(error.code)) {
				throw new Error(`cannot connect to the database: ${error.message}`);
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`cannot connect to the database after ${attempt} attempts in ${CONNECT_TIMEOUT_SECONDS}s: ${error.message}`,
				);
			}
			if (shouldStop()) throw new Error('stopped while connecting');
			log(`database not reachable (attempt ${attempt}): ${error.message}; retrying`);
			await sleep(POLL_MS);
		}
	}
}

async function tryLock(client) {
	const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY]);
	return rows[0].locked === true;
}

async function acquireLock(client) {
	const deadline = Date.now() + LOCK_TIMEOUT_SECONDS * 1000;
	let announced = false;
	for (;;) {
		if (await tryLock(client)) return;
		if (!announced) {
			log('another container is migrating; waiting for it to finish');
			announced = true;
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`timed out after ${LOCK_TIMEOUT_SECONDS}s waiting for another container to finish migrating (MIGRATE_LOCK_TIMEOUT_SECONDS)`,
			);
		}
		await sleep(POLL_MS);
	}
}

// The lock session is idle while migrate.sh runs. Ping it, so an idle-session
// timeout or a NAT drop does not end it and release the lock mid-migration.
// When the session is lost anyway, take the lock again on a new one, and keep
// trying while another container holds it: its Prisma may deadlock with ours.
function holdLock(databaseUrl, initialClient) {
	let client = initialClient;
	let held = true;
	let released = false;
	let warned = false;
	const check = async () => {
		if (released) return;
		if (held) {
			try {
				await client.query('SELECT 1');
				return;
			} catch (error) {
				if (released) return;
				log(`lost the migration lock session: ${error.message}; taking the lock again`);
				held = false;
				await endSession(client);
			}
		}
		if (released) return;
		try {
			client = await connect(databaseUrl, () => released);
			if (released) return;
			held = await tryLock(client);
			if (!held && !warned) {
				log('WARNING: another container took the migration lock while this one migrates');
				warned = true;
			}
			if (!held) await endSession(client);
		} catch (error) {
			// A timed-out lock query leaves its session open; close it.
			await endSession(client);
			if (!released) log(`WARNING: cannot take the migration lock again: ${error.message}`);
		}
	};
	// Chain the checks, so a slow reconnect never overlaps the next one.
	let tick = Promise.resolve();
	const timer = setInterval(() => {
		tick = tick.then(check).catch((error) => log(`heartbeat error: ${error.message}`));
	}, POLL_MS);
	return async () => {
		released = true;
		clearInterval(timer);
		// End the session first: that also fails a heartbeat stuck on it.
		// Closing the session releases the advisory lock.
		await endSession(client);
		await tick;
		// A reconnect that finished meanwhile opened a new session.
		await endSession(client);
	};
}

function runMigrations(databaseUrl, onChild) {
	return new Promise((resolve) => {
		const child = spawn('sh', ['scripts/migrate.sh'], {
			stdio: 'inherit',
			env: { ...process.env, DATABASE_URL: databaseUrl },
		});
		onChild(child);
		child.on('error', (error) => {
			log(`cannot start scripts/migrate.sh: ${error.message}`);
			resolve(1);
		});
		child.on('exit', (code, signal) => {
			resolve(code ?? SIGNAL_EXIT[signal] ?? 1);
		});
	});
}

async function main() {
	const databaseUrl = process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL;
	if (!databaseUrl) {
		log('ERROR: neither MIGRATE_DATABASE_URL nor DATABASE_URL is set');
		return 1;
	}

	let child = null;
	for (const signal of Object.keys(SIGNAL_EXIT)) {
		process.on(signal, () => {
			if (child && child.exitCode === null && child.signalCode === null) {
				child.kill(signal);
			} else {
				log(`${signal} received, stopping`);
				process.exit(SIGNAL_EXIT[signal]);
			}
		});
	}

	let client;
	try {
		client = await connect(databaseUrl);
		await acquireLock(client);
	} catch (error) {
		log(`ERROR: ${error.message}`);
		if (client) await endSession(client);
		return 1;
	}

	const release = holdLock(databaseUrl, client);
	try {
		return await runMigrations(databaseUrl, (spawned) => {
			child = spawned;
		});
	} finally {
		await release();
	}
}

process.exitCode = await main();
