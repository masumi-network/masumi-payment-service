import { Address, Ed25519Signature, PublicKey } from '@emurgo/cardano-serialization-lib-nodejs';
import { blake2b } from 'ethereum-cryptography/blake2b.js';
import { Constr, Data } from 'lucid-cardano';
import cbor from 'cbor';
import { z } from '@masumi/payment-core/zod';

const assets = z
	.array(
		z.object({
			unit: z.string().regex(/^(?:lovelace|[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}|)$/i),
			amount: z.string().regex(/^\d{1,20}$/),
		}),
	)
	.max(256);
const signature = z.object({
	verificationKey: z.string().regex(/^[0-9a-f]{64}$/i),
	protectedHeaders: z.string().regex(/^(?:[0-9a-f]{2}){0,256}$/i),
	signature: z.string().regex(/^[0-9a-f]{128}$/i),
});
export const decisionSchema = z.object({
	ownRef: z.object({ txHash: z.string().regex(/^[a-f0-9]{64}$/), outputIndex: z.number().int().min(0).max(65535) }),
	buyerValue: assets,
	sellerValue: assets,
	adminSignatures: z.array(signature).min(1).max(256),
	pinnedResultHash: z.string().regex(/^[0-9a-f]{64}$/i),
	intentHash: z.string().regex(/^[0-9a-f]{56}$/),
});
export type Decision = z.infer<typeof decisionSchema>;
type Payout = Decision['buyerValue'];

export function payoutMap(values: Payout) {
	const amounts = new Map<string, bigint>();
	for (const { unit, amount } of values) {
		const key = unit.toLowerCase() === 'lovelace' ? '' : unit.toLowerCase();
		if (BigInt(amount) > 0n) amounts.set(key, (amounts.get(key) ?? 0n) + BigInt(amount));
	}
	const outer = new Map<string, Map<string, bigint>>();
	for (const key of [...amounts.keys()].sort()) {
		const policy = key.slice(0, 56);
		const names = outer.get(policy) ?? new Map<string, bigint>();
		names.set(key.slice(56), amounts.get(key)!);
		outer.set(policy, names);
	}
	return outer;
}

export function intentHash(ownRef: Decision['ownRef'], buyer: Payout, seller: Payout) {
	const data = new Constr<Data>(0, [
		new Constr<Data>(0, [ownRef.txHash, BigInt(ownRef.outputIndex)]),
		payoutMap(buyer),
		payoutMap(seller),
	]);
	return Buffer.from(blake2b(Buffer.from(Data.to(data), 'hex'), 28)).toString('hex');
}

export function hasQuorum(decision: Decision, slots: string[], required: number | null) {
	if (!required || required < 1 || decision.adminSignatures.length > slots.length) return false;
	const hash = intentHash(decision.ownRef, decision.buyerValue, decision.sellerValue);
	if (hash !== decision.intentHash) return false;
	const raw = Buffer.from(hash, 'hex');
	const valid = new Set<string>();
	for (const sig of decision.adminSignatures) {
		const key = PublicKey.from_hex(sig.verificationKey);
		const keyHash = key.hash().to_hex();
		if (!slots.includes(keyHash) || valid.has(keyHash)) continue;
		const proof = Ed25519Signature.from_hex(sig.signature);
		for (const payload of [raw, Buffer.from(blake2b(raw, 28))]) {
			const bytes = cbor.encode(['Signature1', Buffer.from(sig.protectedHeaders, 'hex'), Buffer.alloc(0), payload]);
			if (key.verify(bytes, proof)) {
				valid.add(keyHash);
				break;
			}
		}
	}
	return slots.filter((slot) => valid.has(slot)).length >= required;
}

function readValue(field: Data): Payout {
	if (!(field instanceof Map)) throw new Error('Invalid payout');
	const values: Payout = [];
	for (const [policy, names] of field) {
		if (typeof policy !== 'string' || !(names instanceof Map)) throw new Error('Invalid policy');
		for (const [name, quantity] of names) {
			if (
				typeof name !== 'string' ||
				typeof quantity !== 'bigint' ||
				(policy === '' && name !== '') ||
				(policy !== '' && policy.length !== 56)
			)
				throw new Error('Invalid asset');
			values.push({ unit: policy + name, amount: quantity.toString() });
		}
	}
	return values;
}

// Witness data is not snapshot-bound. Only use independently authenticated
// admin minima, and check the body-bound tagged outputs separately.
export function readDecision(redeemer: string, ownRef: Decision['ownRef'], resultHash: string): Decision | null {
	try {
		const data = Data.from(redeemer);
		if (!(data instanceof Constr) || data.index !== 4 || data.fields.length !== 3) return null;
		const [buyer, seller, proofs] = data.fields;
		if (!Array.isArray(proofs)) return null;
		const buyerValue = readValue(buyer),
			sellerValue = readValue(seller);
		const adminSignatures = proofs.map((proof) => {
			if (!(proof instanceof Constr) || proof.index !== 0 || proof.fields.length !== 3)
				throw new Error('Invalid admin signature');
			const [verificationKey, protectedHeaders, signature] = proof.fields;
			return { verificationKey, protectedHeaders, signature };
		});
		return decisionSchema.parse({
			ownRef,
			pinnedResultHash: resultHash,
			buyerValue,
			sellerValue,
			adminSignatures,
			intentHash: intentHash(ownRef, buyerValue, sellerValue),
		});
	} catch {
		return null;
	}
}

export function decisionPayouts(decision: Decision) {
	function amounts(values: Payout) {
		return [...payoutMap(values)].flatMap(([policy, names]) =>
			[...names].map(([name, amount]) => ({ unit: policy + name, amount })),
		);
	}
	return { buyer: amounts(decision.buyerValue), seller: amounts(decision.sellerValue) };
}

export function verifyDecision(
	decision: Decision,
	source: { AdminWallets: Array<{ walletAddress: string }>; requiredAdminSignatures: number | null },
) {
	const slots = source.AdminWallets.map(
		(w) => Address.from_bech32(w.walletAddress).payment_cred()?.to_keyhash()?.to_hex() ?? '',
	);
	try {
		return hasQuorum(decision, slots, source.requiredAdminSignatures);
	} catch {
		// Invalid encoded public keys or signatures cannot authorize a relay.
		return false;
	}
}
