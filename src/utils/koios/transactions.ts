import { FixedTransaction } from '@emurgo/cardano-serialization-lib-nodejs';
import { z } from '@masumi/payment-core/zod';
import createHttpError from 'http-errors';
import type { Client, Page } from './client';

export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const quantity = z.string().regex(/^\d+$/);
export const asset = z.object({ policy_id: z.string(), asset_name: z.string().nullable(), quantity });
export const value = z.object({
	tx_hash: hash,
	tx_index: z.number().int().nonnegative(),
	value: quantity,
	asset_list: z.array(asset),
	datum_hash: hash.nullable(),
	inline_datum: z.object({ bytes: z.string() }).nullable(),
	reference_script: z.object({ hash: z.string() }).passthrough().nullable(),
});
const io = value.extend({ payment_addr: z.object({ bech32: z.string() }) });
const position = z.object({
	tx_hash: hash,
	block_height: z.number().int(),
	tx_timestamp: z.number().int(),
	tx_block_index: z.number().int(),
});
const info = position.extend({
	block_hash: hash,
	absolute_slot: z.number().int(),
	fee: quantity,
	inputs: z.array(io),
	outputs: z.array(io),
	reference_inputs: z.array(io).nullish(),
	collateral_inputs: z.array(io).nullish(),
	withdrawals: z.array(z.json()).nullish(),
	assets_minted: z.array(z.json()).nullish(),
	plutus_contracts: z.array(z.json()).nullish(),
});
export function amounts(outputs: Array<z.infer<typeof value>>) {
	const totals = new Map<string, bigint>();
	for (const o of outputs) {
		totals.set('lovelace', (totals.get('lovelace') ?? 0n) + BigInt(o.value));
		for (const item of o.asset_list) {
			const unit = item.policy_id + (item.asset_name ?? '');
			totals.set(unit, (totals.get(unit) ?? 0n) + BigInt(item.quantity));
		}
	}
	return [...totals].map(([unit, n]) => ({ unit, quantity: n.toString() }));
}
export function output(o: z.infer<typeof value>, address: string) {
	return {
		address,
		tx_hash: o.tx_hash,
		output_index: o.tx_index,
		amount: amounts([o]),
		data_hash: o.datum_hash,
		inline_datum: o.inline_datum?.bytes ?? null,
		reference_script_hash: o.reference_script?.hash ?? null,
	};
}
export function transactions(client: Client) {
	async function detail(id: string) {
		const row = await client.one('tx_info', info, {
			_tx_hashes: [id],
			_inputs: true,
			_assets: true,
			_scripts: true,
			_bytecode: true,
			_withdrawals: true,
		});
		if (row.tx_hash !== id) throw createHttpError(502, 'Koios returned a different transaction');
		return row;
	}
	async function txsCbor(id: string) {
		const row = await client.one(
			'tx_cbor',
			z.object({ tx_hash: hash, cbor: z.string().regex(/^(?:[0-9a-f]{2})+$/i) }),
			{ _tx_hashes: [id] },
		);
		if (row.tx_hash !== id || FixedTransaction.from_hex(row.cbor).transaction_hash().to_hex() !== id)
			throw createHttpError(502, 'Koios CBOR hash mismatch');
		return row;
	}
	async function txs(id: string) {
		const row = await detail(id);
		// tx_info proved presence. Missing CBOR now means incomplete indexing,
		// never a missing transaction that a caller could safely retry.
		const { cbor } = await txsCbor(id).catch(() => {
			throw createHttpError(502, 'Koios could not verify the indexed transaction');
		});
		const tx = FixedTransaction.from_hex(cbor);
		return {
			hash: id,
			block: row.block_hash,
			block_height: row.block_height,
			block_time: row.tx_timestamp,
			index: row.tx_block_index,
			slot: row.absolute_slot,
			fees: row.fee,
			valid_contract: tx.is_valid(),
			output_amount: amounts(row.outputs),
			utxo_count: row.outputs.length + row.inputs.length,
			withdrawal_count: row.withdrawals?.length ?? 0,
			asset_mint_or_burn_count: row.assets_minted?.length ?? 0,
			redeemer_count: tx.witness_set().redeemers()?.len() ?? 0,
		};
	}
	async function txsUtxos(id: string) {
		const row = await detail(id);
		const input = (o: z.infer<typeof io>, collateral = false, reference = false) => ({
			...output(o, o.payment_addr.bech32),
			collateral,
			reference,
		});
		return {
			hash: id,
			inputs: [
				...row.inputs.map((o) => input(o)),
				...(row.reference_inputs ?? []).map((o) => input(o, false, true)),
				...(row.collateral_inputs ?? []).map((o) => input(o, true)),
			],
			outputs: row.outputs.map((o) => input(o)).sort((a, b) => a.output_index - b.output_index),
		};
	}
	// Koios omits the within-block index from address_txs. Include the whole
	// boundary blocks before sorting, even if a page cuts through one of them.
	async function history(
		path: string,
		body: { _addresses: string[] } | undefined,
		{ count = 100, page = 1, order = 'asc' }: Page = {},
	) {
		const offset = (page - 1) * count;
		const sep = path.includes('?') ? '&' : '?';
		const query = path + sep + `order=block_height.${order},tx_hash.${order}`;
		const schema = z.object({ tx_hash: hash, block_height: z.number().int() });
		const window = await client.rows(`${query}&offset=${offset}&limit=${count}`, schema, body);
		if (!window.length) return [];
		const first = window[0].block_height,
			last = window[window.length - 1].block_height;
		const boundaries = await client.all(`${query}&block_height=in.(${first},${last})`, schema, body);
		const start = boundaries.findIndex((x) => x.tx_hash === window[0].tx_hash);
		if (start < 0 || !boundaries.some((x) => x.tx_hash === window[window.length - 1].tx_hash))
			throw createHttpError(502, 'Koios history changed while paging');
		const ids = [...boundaries, ...window.filter((x) => x.block_height !== first && x.block_height !== last)].map(
			(x) => x.tx_hash,
		);
		const rows: Array<z.infer<typeof position>> = [];
		for (let i = 0; i < ids.length; i += 12) {
			const batch = ids.slice(i, i + 12);
			const data = await client.rows('tx_info', position, { _tx_hashes: batch });
			if (data.length !== batch.length || !batch.every((id) => data.some((x) => x.tx_hash === id)))
				throw createHttpError(502, 'Incomplete Koios transaction history');
			rows.push(...data);
		}
		return rows
			.sort(
				(a, b) =>
					(order === 'desc' ? -1 : 1) * (a.block_height - b.block_height || a.tx_block_index - b.tx_block_index),
			)
			.slice(start, start + window.length)
			.map((x) => ({
				tx_hash: x.tx_hash,
				block_height: x.block_height,
				block_time: x.tx_timestamp,
				tx_index: x.tx_block_index,
			}));
	}
	// Only repair and deposit recovery need a spender. Koios gives us a
	// spent flag, so identify the actual consuming input before returning a hash.
	async function lookupOutputSpend(id: string, index: number, address: string) {
		const ref = z.object({ tx_hash: hash, tx_index: z.number().int() });
		const row = await client.one(
			'utxo_info',
			ref.extend({ address: z.string(), is_spent: z.boolean(), block_height: z.number().int() }),
			{ _utxo_refs: [`${id}#${index}`], _extended: true },
		);
		if (row.tx_hash !== id || row.tx_index !== index || row.address !== address)
			throw createHttpError(502, 'Koios output mismatch');
		if (!row.is_spent) return null;
		// Bound work on busy contracts. Inconclusive evidence leaves state unchanged.
		for (let offset = 0; offset < 120; offset += 12) {
			const candidates = await client.rows(
				`address_txs?order=block_height.asc,tx_hash.asc&limit=12&offset=${offset}`,
				z.object({ tx_hash: hash }),
				{ _addresses: [address], _after_block_height: row.block_height },
			);
			if (!candidates.length) break;
			const ids = candidates.map((c) => c.tx_hash);
			const data = await client.rows('tx_utxos', z.object({ tx_hash: hash, inputs: z.array(ref) }), {
				_tx_hashes: ids,
			});
			for (const t of data) {
				if (!ids.includes(t.tx_hash) || !t.inputs.some((input) => input.tx_hash === id && input.tx_index === index))
					continue;
				const tx = FixedTransaction.from_hex((await txsCbor(t.tx_hash)).cbor);
				if (!tx.is_valid()) continue;
				const inputs = tx.body().inputs();
				for (let i = 0; i < inputs.len(); i++) {
					const input = inputs.get(i);
					if (input.transaction_id().to_hex() === id && input.index() === index) return t.tx_hash;
				}
			}
			if (candidates.length < 12) break;
		}
		return undefined;
	}
	return { txs, txsCbor, txsUtxos, history, lookupOutputSpend };
}
