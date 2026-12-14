import { afterEach, expect, it } from '@jest/globals';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { blockfrostOptions, meshBlockfrost } from './endpoint';

const env = { ...process.env };
afterEach(() => {
	process.env = { ...env };
});

it('sends the same custom key and path from Mesh and Blockfrost JS without changing mainnet', async () => {
	const requests: string[] = [];
	const server = createServer((req, res) => {
		requests.push(`${req.url} ${req.headers.project_id}`);
		res.setHeader('content-type', 'application/json');
		res.end('{"height":42}');
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	try {
		const address = server.address();
		if (!address || typeof address === 'string') throw new Error('Missing test port');
		process.env.BLOCKFROST_BASE_URL_PREPROD = `http://127.0.0.1:${address.port}/prefix/api/v0/`;
		process.env.BLOCKFROST_CUSTOM_KEY_PREPROD = 'opaque';
		const api = new BlockFrostAPI(blockfrostOptions('preprodOld', 'preprod'));
		await api.blocksLatest();
		await meshBlockfrost('preprodOld').get('blocks/latest');
		expect(requests).toEqual(Array(2).fill('/prefix/api/v0/blocks/latest opaque'));
		expect(blockfrostOptions('mainnetOriginal')).toEqual({ network: 'mainnet', projectId: 'mainnetOriginal' });
	} finally {
		server.closeAllConnections();
		server.close();
	}
});
it('keeps network tags local and rejects mismatched networks and unsafe URLs', () => {
	process.env.BLOCKFROST_BASE_URL_PREPROD = 'https://preprod.insight.iagon.com/api/v0';
	expect(() => blockfrostOptions('preprodOld')).toThrow('Missing custom');
	expect(() => blockfrostOptions('mainnetOld', 'preprod')).toThrow('does not match');
	expect(blockfrostOptions('preprod:opaque').projectId).toBe('opaque');
	expect(() => blockfrostOptions('preprod:opaque', 'mainnet')).toThrow();
	process.env.BLOCKFROST_BASE_URL_PREPROD = 'http://example.org';
	expect(() => blockfrostOptions('preprod:opaque')).toThrow();
});
