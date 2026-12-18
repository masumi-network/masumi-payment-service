import express from 'express';
import { once } from 'node:events';
import { sellerEvidenceParser } from './body-parser';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Network, PaymentSourceType, TransactionLayer } from '@masumi/payment-core/db';
import { generateHash } from '@/utils/crypto';
import { decrypt } from '@/utils/security/encryption';
import { prepareSellerEvidence, sellerEvidenceSchema } from './seller-evidence';
import { evidenceTargets, sendEvidence } from './destination';

const target = {
	network: Network.Preprod,
	smartContractAddress: 'contract',
	origin: 'https://admin.example',
	token: 't'.repeat(40),
};
const data = { inputData: '{"prompt": "hello"}', resultData: 'answer\n' };
const payment = {
	layer: TransactionLayer.L1,
	inputHash: generateHash(data.inputData),
	PaymentSource: {
		network: Network.Preprod,
		smartContractAddress: 'contract',
		paymentSourceType: PaymentSourceType.Web3CardanoV2,
	},
};
const resultHash = generateHash(data.resultData);
const previous = process.env.DISPUTE_EVIDENCE_TARGETS;
afterEach(() => {
	jest.restoreAllMocks();
	if (previous === undefined) delete process.env.DISPUTE_EVIDENCE_TARGETS;
	else process.env.DISPUTE_EVIDENCE_TARGETS = previous;
});

describe('automatic seller evidence', () => {
	it('accepts large results on the two opt-in routes without relaxing other JSON limits', async () => {
		process.env.DISPUTE_EVIDENCE_TARGETS = JSON.stringify([target]);
		const app = express().use(sellerEvidenceParser()).use(express.json());
		app.use((_req, res) => {
			res.sendStatus(204);
		});
		app.use(((error, _req, res, _next) => res.sendStatus(error.status)) as express.ErrorRequestHandler);
		const server = app.listen(0, '127.0.0.1');
		try {
			await once(server, 'listening');
			const address = server.address();
			if (!address || typeof address === 'string') throw new Error('No HTTP port');
			const send = async (path: string) =>
				(
					await fetch('http://127.0.0.1:' + address.port + '/api/v1/' + path, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ disputeEvidence: { ...data, resultData: 'x'.repeat(150000) } }),
					})
				).status;
			expect(await send('payment/submit-result')).toBe(204);
			expect(await send('dispute-disclosure/seller')).toBe(204);
			expect(await send('payment')).toBe(413);
		} finally {
			server.close();
		}
	});
	it('preserves the exact hash preimages, encrypted at rest', () => {
		process.env.DISPUTE_EVIDENCE_TARGETS = JSON.stringify([target]);
		const staged = prepareSellerEvidence(payment, resultHash.toUpperCase(), data);
		expect(staged.resultHash).toBe(resultHash);
		expect(staged.encryptedData).not.toContain('answer');
		expect(JSON.parse(decrypt(staged.encryptedData))).toEqual(data);
		expect(() => prepareSellerEvidence(payment, resultHash, { ...data, resultData: 'answer' })).toThrow('hashes');
		expect(() => prepareSellerEvidence(payment, resultHash, { ...data, inputData: '{}' })).toThrow('hashes');
	});
	it('requires the exact network, contract, version and supports both layers', () => {
		for (const destinations of [
			[],
			[{ ...target, network: Network.Mainnet }],
			[{ ...target, smartContractAddress: 'other' }],
		]) {
			process.env.DISPUTE_EVIDENCE_TARGETS = JSON.stringify(destinations);
			expect(() => prepareSellerEvidence(payment, resultHash, data)).toThrow('destination');
		}
		process.env.DISPUTE_EVIDENCE_TARGETS = JSON.stringify([target]);
		expect(() => prepareSellerEvidence({ ...payment, layer: TransactionLayer.L2 }, resultHash, data)).not.toThrow();
		expect(() =>
			prepareSellerEvidence(
				{ ...payment, PaymentSource: { ...payment.PaymentSource, paymentSourceType: PaymentSourceType.Web3CardanoV1 } },
				resultHash,
				data,
			),
		).toThrow('V2');
	});
	it('rejects unsafe and ambiguous destinations without echoing credentials', () => {
		for (const origin of [
			'http://admin.example',
			'https://user:pass@admin.example',
			'https://admin.example/path',
			'invalid',
		]) {
			expect(() => evidenceTargets(JSON.stringify([{ ...target, origin }]))).toThrow(
				/^Invalid DISPUTE_EVIDENCE_TARGETS$/,
			);
		}
		expect(() =>
			evidenceTargets(
				JSON.stringify([target, { ...target, origin: 'https://different.example', token: 'u'.repeat(40) }]),
			),
		).toThrow('Invalid');
		expect(sellerEvidenceSchema.safeParse({ ...data, origin: 'https://different.example' }).success).toBe(false);
	});
	it('refuses redirects and does not acknowledge a different dispute transaction', async () => {
		const post = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(Response.json({ stored: true, disputeTxHash: 'b'.repeat(64) }));
		const payload = { ...data, blockchainIdentifier: 'job', disputeTxHash: 'a'.repeat(64) };
		await expect(sendEvidence(target, payload)).resolves.toBe(false);
		expect(post).toHaveBeenCalledWith(
			'https://admin.example/api/v1/disputed-payment/evidence',
			expect.objectContaining({ redirect: 'error' }),
		);
	});
});

it('requires both pre-registered wallets for a tokenless head and scopes the readiness cache to the head and party pair', async () => {
	const { MeshWallet, checkSignature } = await import('@meshsdk/core');
	const { generateOfflineWallet } = await import('@/utils/generator/wallet-generator');
	const { encrypt } = await import('@/utils/security/encryption');
	const { disputeHeadReady } = await import('./head-ready');
	const words = MeshWallet.brew(false);
	const mnemonic = typeof words === 'string' ? words.split(' ') : words;
	const walletAddress = (await generateOfflineWallet(Network.Preprod, mnemonic).getUnusedAddresses())[0];
	const buyer = { walletAddress, Secret: { encryptedMnemonic: encrypt(mnemonic.join(' ')) } };
	const head = '01'.repeat(28);
	const { network, smartContractAddress, origin } = target;
	process.env.DISPUTE_EVIDENCE_TARGETS = JSON.stringify([
		{ network, smartContractAddress, origin },
		{ network, smartContractAddress: 'other', origin },
	]);
	const fetcher = jest
		.spyOn(globalThis, 'fetch')
		.mockResolvedValueOnce(Response.json({ ready: true }))
		.mockResolvedValueOnce(Response.json({ ready: false }))
		.mockResolvedValueOnce(new Response(null, { status: 409 }));
	await expect(disputeHeadReady(target, head, buyer, 'seller')).resolves.toBe(true);
	const init = fetcher.mock.calls[0][1]!;
	expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
	const sent = JSON.parse(String(init.body)) as { proof: { key: string; signature: string }; validUntil: number };
	const hash = generateHash(
		JSON.stringify([
			'masumi-head-ready-v1',
			network,
			smartContractAddress,
			head,
			walletAddress,
			'seller',
			sent.validUntil,
		]),
	);
	expect(await checkSignature(hash, sent.proof, walletAddress)).toBe(true);
	await expect(disputeHeadReady(target, head, buyer, 'seller')).resolves.toBe(true);
	await expect(disputeHeadReady(target, head, buyer, 'different-seller')).resolves.toBe(false);
	await expect(disputeHeadReady(target, '02'.repeat(28), buyer, 'seller')).resolves.toBe(false);
	expect(fetcher).toHaveBeenCalledTimes(3);
	process.env.DISPUTE_EVIDENCE_TARGETS = JSON.stringify([target]);
	fetcher.mockResolvedValueOnce(new Response(null, { status: 409 }));
	await expect(disputeHeadReady(target, '03'.repeat(28), buyer, 'seller')).resolves.toBe(false);
	expect(fetcher.mock.calls[3][1]?.headers).toMatchObject({ Authorization: 'Bearer ' + target.token });
});
