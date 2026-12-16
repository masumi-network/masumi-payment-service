import { afterEach, expect, it } from '@jest/globals';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { koiosApi } from './api';
import { koiosConfig } from './client';
import { meshBlockfrost } from '../blockfrost/endpoint';

const env = { ...process.env };
afterEach(() => {
	process.env = { ...env };
});
async function withKoios(handler: RequestListener, check: (api: ReturnType<typeof koiosApi>) => Promise<void>) {
	const server = createServer(handler);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	try {
		const address = server.address();
		if (!address || typeof address === 'string') throw new Error('Missing port');
		process.env.CARDANO_PROVIDER_PREPROD = 'koios';
		process.env.KOIOS_BASE_URL_PREPROD = `http://127.0.0.1:${address.port}/api/v1/`;
		process.env.KOIOS_API_KEY_PREPROD = 'testToken';
		await check(koiosApi(koiosConfig('preprodLegacy')!));
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

it('keeps bearer credentials separate and uses native Koios for reads, Mesh and submission', async () => {
	const seen: string[] = [];
	await withKoios(
		(req, res) => {
			seen.push([req.method, req.url, req.headers.authorization, req.headers.project_id ?? ''].join(' '));
			res.setHeader('content-type', 'application/json');
			if (req.url?.endsWith('/submittx')) {
				res.statusCode = 202;
				res.end(JSON.stringify('a'.repeat(64)));
				return;
			}
			res.end(JSON.stringify([{ hash: 'b'.repeat(64), block_height: 123, abs_slot: 12, block_time: 45 }]));
		},
		async (api) => {
			expect((await api.blocksLatest()).height).toBe(123);
			const mesh = meshBlockfrost('preprodLegacy');
			await mesh.get('tip');
			expect(await mesh.submitTx('deadbeef')).toBe('a'.repeat(64));
			expect(seen).toEqual([
				'GET /api/v1/tip Bearer testToken ',
				'GET /api/v1/tip Bearer testToken ',
				'POST /api/v1/submittx Bearer testToken ',
			]);
			expect(koiosConfig('mainnetLegacy')).toBeUndefined();
			expect(() => koiosConfig('mainnetLegacy', 'preprod')).toThrow();
		},
	);
});
it('preserves same-block transaction order across pages even when hash order differs', async () => {
	const rows = [0, 1, 2].map((n) => ({
		tx_hash: String(n).repeat(64),
		block_height: 1,
		tx_timestamp: 1,
		tx_block_index: 2 - n,
	}));
	await withKoios(
		(req, res) => {
			const url = new URL(req.url!, 'http://localhost');
			const offset = Number(url.searchParams.get('offset'));
			res.end(
				JSON.stringify(
					url.pathname.endsWith('tx_info') || url.searchParams.has('block_height')
						? rows
						: rows.slice(offset, offset + 1),
				),
			);
		},
		async (api) => {
			const pages = await Promise.all([1, 2, 3].map((page) => api.addressesTransactions('addr', { count: 1, page })));
			expect(pages.flat().map((x) => x.tx_index)).toEqual([0, 1, 2]);
		},
	);
});
it('adds quantities beyond Number precision exactly and treats endpoint 404 as an outage', async () => {
	await withKoios(
		(req, res) => {
			if (!req.url?.includes('address_info')) {
				res.statusCode = 404;
				res.end();
				return;
			}
			res.end(
				JSON.stringify([
					{
						address: 'addr',
						stake_address: null,
						utxo_set: [0, 1].map((tx_index) => ({
							tx_index,
							tx_hash: 'f'.repeat(64),
							block_height: 1,
							address: 'addr',
							stake_address: null,
							datum_hash: null,
							inline_datum: null,
							reference_script: null,
							value: '9007199254740993',
							asset_list: [],
						})),
					},
				]),
			);
		},
		async (api) => {
			expect((await api.addresses('addr')).amount).toEqual([{ unit: 'lovelace', quantity: '18014398509481986' }]);
			await expect(api.txs('f'.repeat(64))).rejects.toMatchObject({ status: 502 });
		},
	);
});

it('does not turn a Koios outage into an empty wallet or successful evaluation', async () => {
	await withKoios(
		(req, res) => {
			if (req.url?.endsWith('/ogmios')) {
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: 3010 } }));
				return;
			}
			res.statusCode = 503;
			res.end();
		},
		async () => {
			const provider = meshBlockfrost('preprodLegacy');
			await expect(provider.fetchAddressUTxOs('addr')).rejects.toMatchObject({ status: 502 });
			await expect(provider.evaluateTx('deadbeef')).rejects.toBeDefined();
		},
	);
});

it('treats a known transaction with missing CBOR as transient, never absent', async () => {
	const id = 'a'.repeat(64);
	await withKoios(
		(req, res) => {
			res.end(
				JSON.stringify(
					req.url?.endsWith('tx_info')
						? [
								{
									tx_hash: id,
									block_hash: 'b'.repeat(64),
									block_height: 1,
									absolute_slot: 1,
									tx_timestamp: 1,
									tx_block_index: 0,
									fee: '1',
									inputs: [],
									outputs: [],
								},
							]
						: [],
				),
			);
		},
		async (api) => {
			await expect(api.txs(id)).rejects.toMatchObject({ status: 502 });
		},
	);
});

it('retains the parent anchor and ledger admission parameters from Koios', async () => {
	const hash = 'a'.repeat(64),
		parent = 'b'.repeat(64);
	await withKoios(
		(req, res) => {
			res.end(
				JSON.stringify([
					req.url?.includes('epoch_params')
						? {
								epoch_no: 331,
								coins_per_utxo_size: '4310',
								max_val_size: 5000,
								max_tx_size: 16384,
								cost_models: { PlutusV1: [1], PlutusV2: [2], PlutusV3: [3] },
							}
						: { hash, parent_hash: parent, block_height: 10, block_time: 100, abs_slot: 12, num_confirmations: 3 },
				]),
			);
		},
		async (api) => {
			expect(await api.epochsLatestParameters()).toMatchObject({
				epoch: 331,
				max_tx_size: 16384,
				cost_models_raw: { PlutusV3: [3] },
			});
			expect(await api.blocks(hash)).toMatchObject({ previous_block: parent, confirmations: 3 });
		},
	);
});
it('distinguishes unspent outputs from an unknown spender and rejects a different reference', async () => {
	const id = 'a'.repeat(64);
	let index = 0;
	await withKoios(
		(req, res) => {
			if (req.url?.includes('address_txs')) {
				res.end('[]');
				return;
			}
			res.end(
				JSON.stringify([{ tx_hash: id, tx_index: index, block_height: 2, address: 'addr', is_spent: index !== 0 }]),
			);
		},
		async (api) => {
			expect(await api.lookupOutputSpend(id, 0, 'addr')).toBeNull();
			index = 1;
			expect(await api.lookupOutputSpend(id, 1, 'addr')).toBeUndefined();
			await expect(api.lookupOutputSpend(id, 0, 'addr')).rejects.toMatchObject({ status: 502 });
		},
	);
});
