import canonicalStringify from 'canonical-json';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@jest/globals';
import {
	BigNum,
	Credential,
	EnterpriseAddress,
	FixedTransaction,
	make_vkey_witness,
	PlutusData,
	PrivateKey,
	Transaction,
	TransactionBody,
	TransactionHash,
	TransactionInput,
	TransactionInputs,
	TransactionOutput,
	TransactionOutputs,
	TransactionWitnessSet,
	Value,
	Vkeywitnesses,
	Redeemers,
	Redeemer,
	RedeemerTag,
	ExUnits,
} from '@emurgo/cardano-serialization-lib-nodejs';
import { serializeData } from '@meshsdk/core';
import { generateBlockchainIdentifier } from '@masumi/payment-core/blockchain-identifier';
import { SmartContractState } from '@masumi/payment-core/smart-contract-state';
import { createDatumFromBlockchainIdentifierV2 } from '@masumi/payment-source-v2';
import { verifyHydraMembership } from '@/lib/hydra/hydra/snapshot-membership';
import { snapshotConfirmedMessageSchema } from '@/lib/hydra/hydra/schemas';
import {
	hydraSnapshotSignableBytes,
	serializeHydraSnapshotOutput,
	verifyHydraSnapshot,
} from '@/lib/hydra/hydra/snapshot-verification';
import { disputeMembership, escrowHistory } from './hydra-proof';
import { disputeMessageHash } from './signing';
import { generateHash } from '@/utils/crypto';

describe('Hydra 2.5 escrow membership', () => {
	const fixture = JSON.parse(
		readFileSync('src/lib/hydra/hydra/__fixtures__/recorded-signed-snapshots-2.5.0.json', 'utf8'),
	) as { partyKeys: string[]; withWalletDeposit: unknown };
	const frame = snapshotConfirmedMessageSchema.parse(fixture.withWalletDeposit);
	const output = Object.values(frame.snapshot.utxo)[0];
	const member = serializeHydraSnapshotOutput(output);
	it('proves the same output before and after a pending deposit without sending other outputs', async () => {
		verifyHydraSnapshot(frame, fixture.partyKeys);
		const proof = await disputeMembership(frame, member);
		const bytes = hydraSnapshotSignableBytes(frame);
		expect(bytes.subarray(-68).toString('hex')).toBe('5820' + proof.decommitHash + '5820' + proof.commitHash);
		expect(JSON.stringify(proof)).not.toContain(output.address);
		verifyHydraMembership({
			accumulator: proof.appliedAccumulator,
			commitment: proof.commitment,
			witness: proof.witness,
			serializedOutput: member,
		});
		verifyHydraMembership({
			accumulator: proof.accumulator,
			commitment: proof.preCommitment!,
			witness: proof.preWitness!,
			serializedOutput: member,
		});
		const request = {
			network: 'Preprod' as const,
			action: 'evidence' as const,
			smartContractAddress: 'contract',
			blockchainIdentifier: 'payment',
			disputeTxHash: 'fe'.repeat(32),
			headIdentifier: frame.headId,
			disputeOutputIndex: 0,
			validUntil: 100,
			inputData: 'a',
			resultData: 'b',
			hydraProof: { ...proof, history: [{ cborHex: '01', outputIndex: 0 }] },
		};
		const signed = disputeMessageHash(request);
		expect(signed).toEqual(
			generateHash(
				JSON.stringify([
					'masumi-dispute-v1',
					'evidence',
					'Preprod',
					'contract',
					'payment',
					'fe'.repeat(32),
					frame.headId,
					0,
					100,
					generateHash('a'),
					generateHash('b'),
					generateHash(canonicalStringify(request.hydraProof)),
				]),
			),
		);
		expect(disputeMessageHash({ ...request, hydraProof: { ...request.hydraProof, history: [] } })).not.toBe(signed);
		expect(disputeMessageHash({ ...request, resultData: 'B' })).not.toBe(signed);
	});
	it('refuses pending-only and byte-identical duplicate outputs', async () => {
		const pending = Object.values(frame.snapshot.utxoToCommit!)[0];
		await expect(disputeMembership(frame, serializeHydraSnapshotOutput(pending))).rejects.toThrow();
		const duplicate = {
			...frame,
			snapshot: { ...frame.snapshot, utxo: { ...frame.snapshot.utxo, ['aa'.repeat(32) + '#0']: output } },
		};
		await expect(disputeMembership(duplicate, member)).rejects.toThrow('history unavailable');
	});
	it('refuses legacy Hydra 2.4.1 snapshots missing appliedAccumulator', async () => {
		const legacy = {
			...frame,
			snapshot: { ...frame.snapshot, appliedAccumulator: undefined },
		};
		await expect(disputeMembership(legacy, member)).rejects.toThrow('history unavailable');
	});
});

it('links the producer to a buyer-witnessed lock, rejecting omitted steps and substituted references', async () => {
	const buyer = PrivateKey.generate_ed25519();
	const address = (key: PrivateKey) =>
		EnterpriseAddress.new(0, Credential.from_keyhash(key.to_public().hash())).to_address();
	const seller = PrivateKey.generate_ed25519();
	const contract = address(PrivateKey.generate_ed25519());
	const identifier = generateBlockchainIdentifier(
		'11'.repeat(32),
		'22'.repeat(64),
		'33'.repeat(32),
		'44'.repeat(16),
		contract.to_bech32(),
	);
	const data = new Map<string, string>();
	const make = (state: SmartContractState, signer: PrivateKey, previous?: string) => {
		const datum = createDatumFromBlockchainIdentifierV2({
			buyerAddress: address(buyer).to_bech32(),
			sellerAddress: address(seller).to_bech32(),
			blockchainIdentifier: identifier,
			collateralReturnLovelace: 0n,
			inputHash: '55'.repeat(32),
			resultHash: state === SmartContractState.FundsLocked ? null : '66'.repeat(32),
			payByTime: 1n,
			resultTime: 2n,
			unlockTime: 3n,
			externalDisputeUnlockTime: 4n,
			newCooldownTimeBuyer: 0n,
			newCooldownTimeSeller: 0n,
			state,
		});
		const output = TransactionOutput.new(contract, Value.new(BigNum.from_str('10000000')));
		output.set_plutus_data(PlutusData.from_hex(serializeData(datum.value)));
		const outputs = TransactionOutputs.new();
		outputs.add(output);
		const inputs = TransactionInputs.new();
		const ws = TransactionWitnessSet.new();
		if (previous) {
			inputs.add(TransactionInput.new(TransactionHash.from_hex(previous), 0));
			const redeemers = Redeemers.new();
			redeemers.add(
				Redeemer.new(
					RedeemerTag.new_spend(),
					BigNum.zero(),
					PlutusData.from_hex('d87980'),
					ExUnits.new(BigNum.zero(), BigNum.zero()),
				),
			);
			ws.set_redeemers(redeemers);
		}
		const body = TransactionBody.new(inputs, outputs, BigNum.zero());
		const hash = FixedTransaction.new_from_body_bytes(body.to_bytes()).transaction_hash();
		const keys = Vkeywitnesses.new();
		keys.add(make_vkey_witness(hash, signer));
		ws.set_vkeys(keys);
		data.set(hash.to_hex(), Transaction.new(body, ws).to_hex());
		return hash.to_hex();
	};
	const lock = make(SmartContractState.FundsLocked, buyer);
	const submit = make(SmartContractState.ResultSubmitted, seller, lock);
	const dispute = make(SmartContractState.Disputed, buyer, submit);
	const read = (outputIndex = 0) =>
		escrowHistory('Preprod', contract.to_bech32(), identifier, { txHash: dispute, outputIndex }, async (hash) =>
			data.get(hash),
		);
	await expect(read()).resolves.toEqual(
		[lock, submit, dispute].map((hash) => ({ cborHex: data.get(hash), outputIndex: 0 })),
	);
	await expect(read(1)).rejects.toThrow('history unavailable');
	const original = data.get(submit)!;
	data.delete(submit);
	await expect(read()).rejects.toThrow('history unavailable');
	data.set(submit, data.get(lock)!);
	await expect(read()).rejects.toThrow('history unavailable');
	data.set(submit, original);
	make(SmartContractState.FundsLocked, seller);
	await expect(read()).rejects.toThrow('history unavailable');
});
