/** Run against an isolated migrated database with SELLER_EVIDENCE_DATABASE_URL. */
import { afterAll, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { DEFAULTS } from '@masumi/payment-core/config';
import { generateHash } from '@/utils/crypto';

const url = process.env.SELLER_EVIDENCE_DATABASE_URL;
const postgres = url ? describe : describe.skip;
if (url) process.env.DATABASE_URL = url;
const { prisma, cleanupDB } = await import('@masumi/payment-core/db');
const { getPaymentScriptV2 } = await import('@masumi/payment-source-v2');
const { prepareSellerEvidence } = await import('./seller-evidence');
const { deliverDisputeEvidence } = await import('./delivery');

postgres('seller evidence delivery', () => {
	const previous = process.env.DISPUTE_EVIDENCE_TARGETS;
	afterAll(async () => {
		jest.restoreAllMocks();
		if (previous == null) delete process.env.DISPUTE_EVIDENCE_TARGETS;
		else process.env.DISPUTE_EVIDENCE_TARGETS = previous;
		await cleanupDB();
	});

	it('waits for confirmation, retries a missing case once across workers and never sends a stale result', async () => {
		const admin = DEFAULTS.ADMIN_WALLET1_PREPROD;
		const cooldownTime = 1000 + Math.floor(Math.random() * 1_000_000);
		const { smartContractAddress } = await getPaymentScriptV2([admin], 1, cooldownTime, 'Preprod');
		const target = { network: 'Preprod', smartContractAddress, origin: 'https://admin.example', token: randomUUID() };
		process.env.DISPUTE_EVIDENCE_TARGETS = JSON.stringify([target]);
		const source = await prisma.paymentSource.create({
			data: {
				network: 'Preprod',
				paymentSourceType: 'Web3CardanoV2',
				smartContractAddress,
				cooldownTime,
				feeRatePermille: 50,
				requiredAdminSignatures: 1,
				PaymentSourceConfig: { create: { rpcProvider: 'Blockfrost', rpcProviderApiKey: 'unused' } },
				AdminWallets: { create: { order: 0, walletAddress: admin } },
			},
		});
		const evidence = { inputData: 'a question', resultData: 'a result' };
		const inputHash = generateHash(evidence.inputData);
		const resultHash = generateHash(evidence.resultData);
		const disputeTxHash = 'a'.repeat(64);
		const staged = prepareSellerEvidence({ layer: 'L1', inputHash, PaymentSource: source }, resultHash, evidence);
		const payment = await prisma.paymentRequest.create({
			data: {
				blockchainIdentifier: randomUUID(),
				PaymentSource: { connect: { id: source.id } },
				requestedBy: {
					create: {
						token: randomUUID(),
						tokenHash: randomUUID(),
						status: 'Active',
						canPay: true,
						canRead: true,
						canAdmin: false,
						networkLimit: ['cardano:preprod'],
					},
				},
				NextAction: { create: { requestedAction: 'WaitingForExternalAction' } },
				CurrentTransaction: { create: { txHash: disputeTxHash, status: 'Pending' } },
				onChainState: 'ResultSubmitted',
				inputHash,
				resultHash,
				submitResultTime: 1n,
				unlockTime: 2n,
				externalDisputeUnlockTime: 3n,
				buyerCoolDownTime: 0n,
				sellerCoolDownTime: 0n,
				SellerDisputeEvidence: { create: staged },
			},
		});
		const post = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(new Response(null, { status: 409 }))
			.mockResolvedValueOnce(Response.json({ stored: true, disputeTxHash }));
		const where = { id: payment.id };
		await deliverDisputeEvidence();
		await prisma.paymentRequest.update({ where, data: { onChainState: 'Disputed' } });
		await deliverDisputeEvidence();
		expect(post).not.toHaveBeenCalled();
		await prisma.paymentRequest.update({ where, data: { CurrentTransaction: { update: { status: 'Confirmed' } } } });
		await deliverDisputeEvidence();
		await deliverDisputeEvidence();
		expect(post).toHaveBeenCalledTimes(1);
		await prisma.sellerDisputeEvidence.updateMany({
			where: { paymentRequestId: payment.id },
			data: { nextAttemptAt: new Date(0) },
		});
		await Promise.all([deliverDisputeEvidence(), deliverDisputeEvidence()]);
		await deliverDisputeEvidence();
		expect(post).toHaveBeenCalledTimes(2);
		const receipt = await prisma.sellerDisputeEvidence.findFirstOrThrow({ where: { paymentRequestId: payment.id } });
		expect(receipt.deliveredTxHash).toBe(disputeTxHash);
		await prisma.paymentRequest.update({
			where,
			data: { resultHash: generateHash('replacement'), CurrentTransaction: { update: { txHash: 'b'.repeat(64) } } },
		});
		await deliverDisputeEvidence();
		expect(post).toHaveBeenCalledTimes(2);

		// A wallet-authenticated seller can deliver without any dashboard credential.
		const { MeshWallet, checkSignature, resolvePaymentKeyHash } = await import('@meshsdk/core');
		const { generateOfflineWallet } = await import('@/utils/generator/wallet-generator');
		const { encrypt } = await import('@/utils/security/encryption');
		const words = MeshWallet.brew(false);
		const mnemonic = typeof words === 'string' ? words.split(' ') : words;
		const walletAddress = (await generateOfflineWallet('Preprod', mnemonic).getUnusedAddresses())[0];
		const seller = await prisma.hotWallet.create({
			data: {
				PaymentSource: { connect: { id: source.id } },
				type: 'Selling',
				walletAddress,
				walletVkey: resolvePaymentKeyHash(walletAddress),
				Secret: { create: { encryptedMnemonic: encrypt(mnemonic.join(' ')) } },
			},
		});
		const nextHash = 'b'.repeat(64);
		process.env.DISPUTE_EVIDENCE_TARGETS = JSON.stringify([
			{ network: target.network, smartContractAddress, origin: target.origin },
		]);
		await prisma.paymentRequest.update({ where, data: { resultHash, smartContractWalletId: seller.id } });
		post.mockResolvedValueOnce(Response.json({ stored: true, disputeTxHash: nextHash }));
		await deliverDisputeEvidence();
		expect(post).toHaveBeenCalledTimes(3);
		const init = post.mock.calls[2][1]!;
		expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
		const sent = JSON.parse(String(init.body)) as {
			proof: { key: string; signature: string };
			validUntil: number;
			walletAddress: string;
		};
		expect(sent.walletAddress).toBe(walletAddress);
		const digest = generateHash(
			JSON.stringify([
				'masumi-dispute-v1',
				'evidence',
				'Preprod',
				smartContractAddress,
				payment.blockchainIdentifier,
				nextHash,
				null,
				null,
				sent.validUntil,
				inputHash,
				resultHash,
			]),
		);
		expect(await checkSignature(digest, sent.proof, walletAddress)).toBe(true);
	}, 15000);
});
