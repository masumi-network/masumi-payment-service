import { koiosConfig } from '../koios/client';
import { meshKoios } from '../koios/mesh';
import { BlockfrostProvider } from '@meshsdk/core';
import createHttpError from 'http-errors';

type Chain = 'preprod' | 'mainnet';

// Mesh call sites carry only the stored project ID. Keep the network tag local
// for providers whose keys work across multiple networks.
export function blockfrostOptions(key: string, network?: Chain) {
	const prefix = key.slice(0, 7);
	const chain = network ?? (prefix === 'mainnet' || prefix === 'preprod' ? prefix : undefined);
	if (!chain) {
		if (process.env.BLOCKFROST_BASE_URL_PREPROD?.trim() || process.env.BLOCKFROST_BASE_URL_MAINNET?.trim()) {
			throw createHttpError(500, 'Use a network-prefixed RPC key for custom Blockfrost endpoints');
		}
		return { projectId: key };
	}
	const suffix = chain.toUpperCase();
	const root = process.env[`BLOCKFROST_BASE_URL_${suffix}`]?.trim();
	const tagged = /^(mainnet|preprod):/.test(key);
	if ((tagged && !root) || ((prefix === 'mainnet' || prefix === 'preprod') && prefix !== chain)) {
		throw createHttpError(500, 'RPC key does not match the configured Blockfrost network or endpoint');
	}
	if (!root) return { network: chain, projectId: key };
	if (prefix !== chain) throw createHttpError(500, 'Custom RPC keys must be prefixed with the network');
	const url = URL.parse(root);
	if (
		!url ||
		(url.protocol !== 'https:' &&
			!(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw createHttpError(500, `Invalid BLOCKFROST_BASE_URL_${suffix}`);
	}
	const projectId = process.env[`BLOCKFROST_CUSTOM_KEY_${suffix}`]?.trim() || (tagged ? key.slice(8) : undefined);
	if (!projectId) throw createHttpError(500, 'Missing custom Blockfrost key');
	return {
		network: chain,
		projectId,
		customBackend: url.href.replace(/\/+$/, ''),
		gotOptions: { followRedirect: false },
	};
}

export function meshBlockfrost(key: string): BlockfrostProvider {
	const koios = koiosConfig(key);
	if (koios) return meshKoios(koios);
	const options = blockfrostOptions(key);
	if (!options.customBackend) return new BlockfrostProvider(key);
	// The pinned Mesh URL constructor forces mainnet and drops project_id.
	// Use its network-aware constructor and override only the HTTP transport.
	const provider = new BlockfrostProvider(key);
	const { defaults } = (
		provider as unknown as {
			_axiosInstance: { defaults: { baseURL: string; headers: { project_id: string }; maxRedirects: number } };
		}
	)._axiosInstance;
	defaults.baseURL = options.customBackend;
	defaults.headers.project_id = options.projectId;
	defaults.maxRedirects = 0;
	return provider;
}
