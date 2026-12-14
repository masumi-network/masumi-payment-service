import * as Mesh from '@meshsdk/core';
import { addressInfo } from './api';
import type { value } from './transactions';
import createHttpError from 'http-errors';
import { koiosClient, type KoiosConfig } from './client';

// Both providers implement the Mesh fetcher, submitter, listener and evaluator
// contracts. Keep the pinned V1 implementation on the shared side of the V2 bridge.
export function meshKoios(config: KoiosConfig) {
	const provider = new Mesh.KoiosProvider(config.chain === 'mainnet' ? 'api' : 'preprod', config.token ?? '');
	// Mesh's custom URL overload forces mainnet and sends Bearer undefined.
	const transport = (
		provider as unknown as {
			_axiosInstance: {
				defaults: { baseURL: string; timeout: number; maxRedirects: number; headers: { Authorization?: string } };
				interceptors: {
					response: { use: (fn: (response: { data: { error?: object }; config: { url: string } }) => object) => void };
				};
			};
		}
	)._axiosInstance;
	transport.defaults.baseURL = config.root;
	transport.defaults.timeout = 20000;
	transport.defaults.maxRedirects = 0;
	if (!config.token) delete transport.defaults.headers.Authorization;
	// Mesh otherwise turns an Ogmios JSON-RPC error into an empty evaluation.
	transport.interceptors.response.use((response) => {
		if (response.config.url === 'ogmios' && response.data.error) throw createHttpError(502, 'Koios evaluation failed');
		return response;
	});
	// Mesh catches every address_info error and reports an empty wallet.
	const client = koiosClient(config);
	const converter = provider as unknown as { toUTxO: (row: typeof value._output, address: string) => Mesh.UTxO };
	provider.fetchAddressUTxOs = async (address, asset) => {
		const { utxo_set: rows } = await addressInfo(client, address);
		const outputs = rows.map((row) =>
			converter.toUTxO(
				{ ...row, asset_list: row.asset_list.map((a) => ({ ...a, asset_name: a.asset_name ?? '' })) },
				address,
			),
		);
		return asset === undefined ? outputs : outputs.filter((o) => o.output.amount.some((item) => item.unit === asset));
	};
	return provider as unknown as Mesh.BlockfrostProvider;
}
