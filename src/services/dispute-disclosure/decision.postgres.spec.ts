import { afterAll, describe, expect, it, jest } from '@jest/globals';
import { Credential, EnterpriseAddress, FixedTransaction, PrivateKey } from '@emurgo/cardano-serialization-lib-nodejs';
import { randomBytes, randomUUID } from 'node:crypto';
import { generateOfflineWallet } from '@/utils/generator/wallet-generator';
import { generateHash } from '@/utils/crypto';
import { encrypt } from '@/utils/security/encryption';
import {
	DEFAULT_PROTOCOL_PARAMETERS,
	DEFAULT_V3_COST_MODEL_LIST,
	MeshWallet,
	resolvePaymentKeyHash,
	checkSignature,
} from '@meshsdk/core';
import cbor from 'cbor';
import { generateBlockchainIdentifier } from '@masumi/payment-core/blockchain-identifier';
import { intentHash, hasQuorum, readDecision } from './decision';
import { parseHydraTransactionEvidence } from '@/services/hydra-connection-manager/hydra-transaction-evidence';

const url = process.env.SELLER_EVIDENCE_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const { prisma, cleanupDB } = await import('@masumi/payment-core/db');
const { getPaymentScriptV2 } = await import('@masumi/payment-source-v2');
const { buildHydraDispute, asV2Provider } = await import('@masumi/payment-source-v2/builders/hydra-dispute');
const { applyTerminalHydraSpends } = await import('@/services/hydra-connection-manager/hydra-datum-terminal');
const { partyDecision } = await import('./party');
const { disputeWindow } = await import('./relay');

function identity() {
	const key = PrivateKey.generate_ed25519();
	const hash = key.to_public().hash();
	return {
		key,
		walletAddress: EnterpriseAddress.new(0, Credential.from_keyhash(hash)).to_address().to_bech32(),
		walletVkey: hash.to_hex(),
	};
}

const words = MeshWallet.brew(false);
const mnemonic = typeof words === 'string' ? words.split(' ') : words;
const walletAddress = (await generateOfflineWallet('Preprod', mnemonic).getUnusedAddresses())[0];
const buyer = { walletAddress, walletVkey: resolvePaymentKeyHash(walletAddress) },
	seller = identity(),
	admin = identity();
const ownRef = { txHash: '11'.repeat(32), outputIndex: 0 };
const buyerValue = [{ unit: 'lovelace', amount: '10000000' }];
const hash = intentHash(ownRef, buyerValue, []);
const headers = 'a10127';
const signature = admin.key
	.sign(cbor.encode(['Signature1', Buffer.from(headers, 'hex'), Buffer.alloc(0), Buffer.from(hash, 'hex')]))
	.to_hex();
const decision = {
	ownRef,
	buyerValue,
	sellerValue: [],
	intentHash: hash,
	pinnedResultHash: 'ab'.repeat(32),
	adminSignatures: [{ verificationKey: admin.key.to_public().to_hex(), protectedHeaders: headers, signature }],
};
const source = await getPaymentScriptV2([admin.walletAddress, admin.walletAddress], 2, 1000, 'Preprod');
const amount = [{ unit: 'lovelace', quantity: '10000000' }];
const build = async (quantity = '10000000') =>
	await buildHydraDispute({
		provider: asV2Provider({ fetchProtocolParameters: async () => DEFAULT_PROTOCOL_PARAMETERS }),
		costModels: { PlutusV3: DEFAULT_V3_COST_MODEL_LIST },
		script: source.script,
		escrow: {
			input: ownRef,
			output: { address: source.smartContractAddress, amount: [{ unit: 'lovelace', quantity }] },
		},
		collateral: {
			input: { txHash: '44'.repeat(32), outputIndex: 1 },
			output: { address: seller.walletAddress, amount: [{ unit: 'lovelace', quantity: '5000000' }] },
		},
		decision,
		buyerAddress: buyer.walletAddress,
		sellerAddress: seller.walletAddress,
		invalidBefore: 124000,
		invalidAfter: 125000,
	});

it('waits for the first spendable slot even after the millisecond deadline', () => {
	const slotConfig = { zeroTime: 1000000, zeroSlot: 0, slotLength: 1000, startEpoch: 0, epochLength: 432000 };
	const unlock = 1010500n;
	expect(() => disputeWindow('preprod', { slotConfig }, unlock)).toThrow('head clock');
	expect(() => disputeWindow('preprod', { slotConfig, nowMs: 1010999 }, unlock)).toThrow('settlement slot');
	expect(disputeWindow('preprod', { slotConfig, nowMs: 1011000 }, unlock).invalidBefore).toBe(11);
});

it('matches admin CBOR and binds the weighted quorum to the specific payout and output', async () => {
	// Independent fixture from masumi-admin buildDisputeIntentHash.
	expect(hash).toBe('2e9fc1e3fedbee3522d3865af98a69c49e606ef86cd96a0a1fb62205');
	const slots = [admin.walletVkey, admin.walletVkey];
	expect(hasQuorum(decision, slots, 2)).toBe(true);
	expect(hasQuorum(decision, [admin.walletVkey, seller.walletVkey], 2)).toBe(false);
	expect(hasQuorum({ ...decision, ownRef: { ...ownRef, outputIndex: 1 } }, slots, 2)).toBe(false);
	expect(hasQuorum({ ...decision, buyerValue: [] }, slots, 2)).toBe(false);
	const tx = await build();
	const body = FixedTransaction.from_hex(tx).body();
	expect(body.inputs().len()).toBe(1);
	expect(body.fee().to_str()).toBe('0');
	expect(body.collateral_return()?.amount().coin().to_str()).toBe('5000000');
	const evidence = parseHydraTransactionEvidence(tx)!;
	expect(evidence.outputs).toHaveLength(1);
	expect(evidence.outputs[0]).toMatchObject({ address: buyer.walletAddress, amount });
	const extracted = readDecision(evidence.spends[0].disputeRedeemer!, ownRef, decision.pinnedResultHash)!;
	expect(hasQuorum(extracted, slots, 2)).toBe(true);
});

it('tags the relayer residual without changing signed minima', async () => {
	const evidence = parseHydraTransactionEvidence(await build('12000000'))!;
	expect(evidence.outputs[1]).toMatchObject({
		address: seller.walletAddress,
		amount: [{ unit: 'lovelace', quantity: '2000000' }],
		plutusData: evidence.outputs[0].plutusData,
	});
	expect(readDecision(evidence.spends[0].disputeRedeemer!, ownRef, decision.pinnedResultHash)?.intentHash).toBe(hash);
});

(url ? describe : describe.skip)('confirmed Hydra dispute', () => {
	const previousTargets = process.env.DISPUTE_EVIDENCE_TARGETS;
	afterAll(async () => {
		if (previousTargets === undefined) delete process.env.DISPUTE_EVIDENCE_TARGETS;
		else process.env.DISPUTE_EVIDENCE_TARGETS = previousTargets;
		jest.restoreAllMocks();
		await cleanupDB();
	});
	it('parks a short payment and records a full refund for both parties only with valid tagged outputs', async () => {
		process.env.DISPUTE_EVIDENCE_TARGETS = JSON.stringify([
			{ network: 'Preprod', smartContractAddress: source.smartContractAddress, origin: 'https://disputes.example' },
		]);
		const paymentSourceId = (
			await prisma.paymentSource.create({
				data: {
					network: 'Preprod',
					paymentSourceType: 'Web3CardanoV2',
					smartContractAddress: source.smartContractAddress,
					cooldownTime: 1000,
					feeRatePermille: 50,
					requiredAdminSignatures: 2,
					PaymentSourceConfig: { create: { rpcProvider: 'Blockfrost', rpcProviderApiKey: 'unused' } },
					AdminWallets: { create: [0, 1].map((order) => ({ order, walletAddress: admin.walletAddress })) },
				},
			})
		).id;
		const wallet = async (w: typeof buyer, type: 'Buyer' | 'Seller') => {
			const fields = {
				PaymentSource: { connect: { id: paymentSourceId } },
				walletAddress: w.walletAddress,
				walletVkey: w.walletVkey,
			};
			const base = await prisma.walletBase.create({ data: { ...fields, type } });
			const hot = await prisma.hotWallet.create({
				data: {
					...fields,
					type: type === 'Buyer' ? 'Purchasing' : 'Selling',
					Secret: { create: { encryptedMnemonic: type === 'Buyer' ? encrypt(mnemonic.join(' ')) : 'unused' } },
				},
			});
			return { base, hot };
		};
		const b = await wallet(buyer, 'Buyer'),
			s = await wallet(seller, 'Seller');
		const head = await prisma.hydraHead.create({
			data: {
				status: 'Open',
				isEnabled: true,
				initTxHash: 'fe'.repeat(32),
				headIdentifier: randomBytes(28).toString('hex'),
				HydraRelation: { create: { network: 'Preprod', localHotWalletId: b.hot.id, remoteWalletId: s.base.id } },
			},
		});
		// An evicted producer is recoverable by hash in its head alone, with no plaintext in the database.
		const { retainEscrowTransaction, archivedEscrowTransaction } = await import('./archive');
		const cbor = await build();
		const txHash = FixedTransaction.from_hex(cbor).transaction_hash().to_hex();
		await prisma.$transaction(async (tx) => {
			await retainEscrowTransaction(tx, head.id, txHash, cbor, 'Preprod', source.smartContractAddress);
			await retainEscrowTransaction(tx, head.id, txHash, cbor, 'Preprod', source.smartContractAddress);
		});
		const archive = await prisma.hydraEscrowTransaction.findUniqueOrThrow({
			where: { hydraHeadId_txHash: { hydraHeadId: head.id, txHash } },
		});
		expect(archive.encryptedCbor).not.toContain(cbor);
		expect(await archivedEscrowTransaction(head.id, txHash)).toBe(cbor);
		expect(await archivedEscrowTransaction('different-head', txHash)).toBeUndefined();
		const owner = await prisma.apiKey.create({
			data: {
				token: randomUUID(),
				tokenHash: randomUUID(),
				status: 'Active',
				canPay: true,
				canRead: true,
				canAdmin: false,
				networkLimit: ['cardano:preprod'],
			},
		});
		const ctx = {
			id: owner.id,
			canAdmin: false,
			canRead: true,
			canPay: true,
			networkLimit: ['Preprod' as const],
			caip2NetworkLimit: null,
			walletScopeIds: null,
			x402WalletScopeIds: null,
			usageLimited: false,
		};

		const tx = parseHydraTransactionEvidence(await build())!;
		const common = {
			paymentSourceId,
			layer: 'L2' as const,
			requestedById: owner.id,
			inputHash: 'ab'.repeat(32),
			resultHash: decision.pinnedResultHash,
			onChainState: 'Disputed' as const,
			submitResultTime: 1n,
			unlockTime: 2n,
			externalDisputeUnlockTime: 3n,
			buyerCoolDownTime: 0n,
			sellerCoolDownTime: 0n,
			currentHydraUtxoTxHash: ownRef.txHash,
			currentHydraUtxoOutputIndex: 0,
			currentHydraUtxoValue: amount,
		};
		for (const valid of [true, false]) {
			const blockchainIdentifier = generateBlockchainIdentifier(
				'01'.repeat(32),
				randomBytes(64).toString('hex'),
				'03'.repeat(32),
				'04'.repeat(16),
				source.smartContractAddress,
			);
			const currentTransactionId = (
				await prisma.transaction.create({
					data: { txHash: ownRef.txHash, layer: 'L2', hydraHeadId: head.id, status: 'Confirmed' },
				})
			).id;
			const data = { ...common, blockchainIdentifier, currentTransactionId };
			await prisma.purchaseRequest.create({
				data: {
					...data,
					smartContractWalletId: b.hot.id,
					sellerWalletId: s.base.id,
					isLimitedToHotWallets: false,
					nextActionId: (
						await prisma.purchaseActionData.create({ data: { requestedAction: 'WaitingForExternalAction' } })
					).id,
				},
			});
			await prisma.paymentRequest.create({
				data: {
					...data,
					smartContractWalletId: s.hot.id,
					buyerWalletId: b.base.id,
					nextActionId: (
						await prisma.paymentActionData.create({ data: { requestedAction: 'WaitingForExternalAction' } })
					).id,
				},
			});
			const evidence = valid
				? tx
				: {
						...tx,
						txHash: 'ef'.repeat(32),
						outputs: tx.outputs.map((o) => ({ ...o, amount: [{ unit: 'lovelace', quantity: '9999999' }] })),
					};
			await applyTerminalHydraSpends({
				hydraHeadId: head.id,
				paymentSourceId,
				txId: evidence.txHash,
				transactionEvidence: evidence,
			});
			const receipt = await prisma.hydraDisputeReceipt.findUnique({
				where: { hydraHeadId_blockchainIdentifier: { hydraHeadId: head.id, blockchainIdentifier } },
			});
			expect(receipt?.resolvedTxHash).toBe(valid ? tx.txHash : undefined);
			if (valid) {
				// Exactly one worker may report settlement, and only the payment
				// wallet can attest the actual confirmed transaction hash.
				const { publishDisputeNotifications } = await import('./head-notifications');
				const post = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ recorded: true }));
				await Promise.all([publishDisputeNotifications(), publishDisputeNotifications()]);
				await publishDisputeNotifications();
				expect(post).toHaveBeenCalledTimes(1);
				const sent = JSON.parse(String(post.mock.calls[0][1]!.body)) as {
					action: string;
					validUntil: number;
					proof: { key: string; signature: string };
				};
				expect(sent.action).toBe('settled');
				const digest = generateHash(
					JSON.stringify([
						'masumi-settled-v1',
						'Preprod',
						source.smartContractAddress,
						head.headIdentifier,
						blockchainIdentifier,
						tx.txHash,
						walletAddress,
						sent.validUntil,
					]),
				);
				expect(await checkSignature(digest, sent.proof, walletAddress)).toBe(true);
				// Final handoff keeps the confirmed terminal tx in history.
				const settled = await prisma.purchaseRequest.findUniqueOrThrow({ where: { blockchainIdentifier } });
				await prisma.purchaseRequest.update({
					where: { blockchainIdentifier },
					data: {
						TransactionHistory: { connect: { id: settled.currentTransactionId! } },
						CurrentTransaction: { disconnect: true },
					},
				});
			}
			for (const party of ['buyer', 'seller'] as const) {
				const query = partyDecision(ctx, { network: 'Preprod', blockchainIdentifier, party }, { action: 'query' });
				if (!valid) await expect(query).rejects.toThrow('Waiting for a confirmed');
				else
					await expect(query).resolves.toEqual({
						status: 'settled',
						resolvedTxHash: tx.txHash,
						buyerValue: [{ unit: '', amount: '10000000' }],
						sellerValue: [],
					});
			}
		}
	}, 20000);
});
