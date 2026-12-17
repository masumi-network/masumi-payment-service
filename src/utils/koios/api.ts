import { z } from '@masumi/payment-core/zod';
import createHttpError from 'http-errors';
import { koiosClient, type KoiosConfig, type Page } from './client';
import { amounts, asset, hash, output, quantity, transactions, value } from './transactions';

const tip = z.object({
	hash,
	block_height: z.number().int(),
	abs_slot: z.number().int(),
	block_time: z.number().int(),
});
const utxo = value.extend({
	address: z.string(),
	stake_address: z.string().nullable(),
	block_height: z.number().int(),
});
const params = z.object({
	epoch_no: z.number().int(),
	coins_per_utxo_size: z.union([quantity, z.number().int()]),
	max_val_size: z.number().int(),
	max_tx_size: z.number().int(),
	cost_models: z.object({
		PlutusV1: z.array(z.number().int()),
		PlutusV2: z.array(z.number().int()),
		PlutusV3: z.array(z.number().int()),
	}),
});
function assetQuery(unit: string) {
	if (!/^[a-f0-9]{56}(?:[a-f0-9]{2}){0,32}$/i.test(unit)) throw createHttpError(400, 'Invalid asset unit');
	return `_asset_policy=${unit.slice(0, 56)}&_asset_name=${unit.slice(56)}`;
}
function field(data: z.infer<ReturnType<typeof z.json>> | undefined, key: string) {
	return data && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, key) ? data[key] : undefined;
}
export async function addressInfo(client: ReturnType<typeof koiosClient>, address: string) {
	const rows = await client.rows(
		'address_info',
		z.object({ address: z.string(), stake_address: z.string().nullable(), utxo_set: z.array(value) }),
		{ _addresses: [address] },
	);
	if (rows.length > 1 || (rows.length && rows[0].address !== address))
		throw createHttpError(502, 'Invalid Koios address snapshot');
	return rows[0] ?? { address, stake_address: null, utxo_set: [] };
}
export function koiosApi(config: KoiosConfig) {
	const client = koiosClient(config);
	const { history, ...tx } = transactions(client);
	async function addresses(address: string) {
		const snapshot = await addressInfo(client, address);
		return { address, amount: amounts(snapshot.utxo_set), stake_address: snapshot.stake_address };
	}
	async function addressesUtxos(address: string, { page = 1, count = 100, order = 'asc' }: Page = {}) {
		const rows = await client.rows(
			`address_utxos?order=block_height.${order},tx_hash.${order},tx_index.${order}&limit=${count}&offset=${(page - 1) * count}`,
			utxo,
			{ _addresses: [address], _extended: true },
		);
		const ids = [...new Set(rows.map((o) => o.tx_hash))];
		const blocks = new Map<string, string>();
		for (let i = 0; i < ids.length; i += 12) {
			const data = await client.rows('tx_info', z.object({ tx_hash: hash, block_hash: hash }), {
				_tx_hashes: ids.slice(i, i + 12),
			});
			for (const t of data) blocks.set(t.tx_hash, t.block_hash);
		}
		return rows.map((o) => {
			const block = blocks.get(o.tx_hash);
			if (!block || o.address !== address) throw createHttpError(502, 'Invalid Koios address output');
			return { ...output(o, address), block };
		});
	}
	async function addressesUtxosAll(address: string) {
		const snapshot = await addressInfo(client, address);
		return snapshot.utxo_set.map((o) => output(o, address));
	}
	return {
		...tx,
		addresses,
		addressesExtended: addresses,
		addressesUtxos,
		addressesUtxosAll,
		addressesTransactions: (address: string, page?: Page) => history('address_txs', { _addresses: [address] }, page),
		assetsTransactions: (unit: string, page?: Page) =>
			history(`asset_txs?${assetQuery(unit)}&_history=true`, undefined, page),
		async blocksLatest() {
			const b = await client.one('tip', tip);
			return { hash: b.hash, height: b.block_height, time: b.block_time, slot: b.abs_slot };
		},
		async blocks(id: string) {
			const b = await client.one(
				'block_info',
				tip.extend({ parent_hash: hash.nullable(), num_confirmations: z.number().int().nonnegative() }),
				{
					_block_hashes: [id],
				},
			);
			if (b.hash !== id) throw createHttpError(502, 'Koios block hash mismatch');
			return {
				hash: b.hash,
				height: b.block_height,
				time: b.block_time,
				slot: b.abs_slot,
				confirmations: b.num_confirmations,
				previous_block: b.parent_hash,
			};
		},
		async epochsLatestParameters() {
			const row = await client.one('epoch_params?order=epoch_no.desc&limit=1', params);
			return { ...row, epoch: row.epoch_no, cost_models_raw: row.cost_models };
		},
		async assetsAddresses(unit: string, { count = 100, page = 1, order = 'asc' }: Page = {}) {
			const rows = await client.rows(
				`asset_addresses?${assetQuery(unit)}&order=payment_address.${order}&limit=${count}&offset=${(page - 1) * count}`,
				z.object({ payment_address: z.string(), quantity }),
			);
			return rows.map((x) => ({ address: x.payment_address, quantity: x.quantity }));
		},
		async assetsById(unit: string) {
			const row = await client.one(
				`asset_info?${assetQuery(unit)}`,
				z.object({
					policy_id: z.string(),
					asset_name: z.string().nullable(),
					minting_tx_metadata: z.json().nullable(),
					total_supply: quantity,
				}),
			);
			const name = row.asset_name ?? '';
			if (row.policy_id + name !== unit) throw createHttpError(502, 'Koios asset mismatch');
			const metadata = field(field(row.minting_tx_metadata, '721'), row.policy_id);
			return {
				asset: unit,
				quantity: row.total_supply,
				onchain_metadata: field(metadata, name) ?? field(metadata, Buffer.from(name, 'hex').toString('utf8')) ?? null,
			};
		},
		async accountsAddressesAssetsAll(stake: string) {
			const rows = await client.all('account_assets?order=policy_id.asc,asset_name.asc', asset, {
				_stake_addresses: [stake],
			});
			return rows.map((a) => ({ unit: a.policy_id + (a.asset_name ?? ''), quantity: a.quantity }));
		},
	};
}
