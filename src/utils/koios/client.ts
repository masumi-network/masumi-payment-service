import createHttpError from 'http-errors';
import { z } from '@masumi/payment-core/zod';

export type Chain = 'preprod' | 'mainnet';
export type Page = { count?: number; page?: number; order?: 'asc' | 'desc' };

export function koiosConfig(key: string, network?: Chain) {
	const prefix = key.slice(0, 7);
	const chain = network ?? (prefix === 'mainnet' || prefix === 'preprod' ? prefix : undefined);
	if (!chain) {
		if (['PREPROD', 'MAINNET'].some((s) => process.env[`CARDANO_PROVIDER_${s}`]?.trim() === 'koios'))
			throw createHttpError(500, 'Koios requires a network-prefixed source key');
		return;
	}
	const suffix = chain.toUpperCase();
	const selection = process.env[`CARDANO_PROVIDER_${suffix}`]?.trim() || 'blockfrost';
	if (selection === 'blockfrost') return;
	if (selection !== 'koios' || prefix !== chain) throw createHttpError(500, 'Invalid Cardano provider or network');
	const root =
		process.env[`KOIOS_BASE_URL_${suffix}`]?.trim() ||
		`https://${chain === 'mainnet' ? 'api' : chain}.koios.rest/api/v1`;
	const url = URL.parse(root);
	if (
		!url ||
		(url.protocol !== 'https:' &&
			!(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw createHttpError(500, 'Invalid Koios base URL');
	return { chain, root: url.href.replace(/\/+$/, ''), token: process.env[`KOIOS_API_KEY_${suffix}`]?.trim() };
}
export type KoiosConfig = NonNullable<ReturnType<typeof koiosConfig>>;
type Params = { [name: string]: string | string[] | boolean | number };

export function koiosClient(config: KoiosConfig) {
	async function rows<T>(path: string, schema: z.ZodType<T>, body?: Params) {
		const response = await fetch(`${config.root}/${path}`, {
			method: body ? 'POST' : 'GET',
			redirect: 'error',
			signal: AbortSignal.timeout(20000),
			headers: {
				...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
				...(body ? { 'Content-Type': 'application/json' } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		});
		// A missing endpoint or an auth failure is never proof a transaction is absent.
		if (!response.ok) throw createHttpError(response.status === 429 ? 429 : 502, 'Koios request failed');
		const parsed = z.array(schema).safeParse(await response.json());
		if (!parsed.success) throw createHttpError(502, 'Invalid Koios response');
		return parsed.data;
	}
	async function one<T>(path: string, schema: z.ZodType<T>, body?: Params) {
		const data = await rows(path, schema, body);
		if (data.length === 0) throw createHttpError(404, 'Cardano record not found');
		if (data.length !== 1) throw createHttpError(502, 'Ambiguous Koios response');
		return data[0];
	}
	async function all<T>(path: string, schema: z.ZodType<T>, body?: Params) {
		const items: T[] = [];
		for (;;) {
			const page = await rows(`${path}&limit=100&offset=${items.length}`, schema, body);
			if (!page.length) return items;
			items.push(...page);
			if (page.length < 100) return items;
		}
	}
	return { rows, one, all };
}
export type Client = ReturnType<typeof koiosClient>;
