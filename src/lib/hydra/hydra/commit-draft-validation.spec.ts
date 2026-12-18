import { describe, expect, it } from '@jest/globals';
import {
	Address,
	AssetName,
	Assets,
	BaseAddress,
	BigInt as CardanoBigInt,
	BigNum,
	ConstrPlutusData,
	Credential,
	Ed25519KeyHash,
	EnterpriseAddress,
	MultiAsset,
	PlutusData,
	PlutusList,
	PlutusMap,
	PlutusMapValues,
	Redeemer,
	Redeemers,
	RedeemerTag,
	ExUnits,
	ScriptDataHash,
	ScriptHash,
	Transaction,
	TransactionBody,
	TransactionHash,
	TransactionInput,
	TransactionInputs,
	TransactionOutput,
	TransactionOutputs,
	TransactionWitnessSet,
	Value,
} from '@emurgo/cardano-serialization-lib-nodejs';
import type { UTxO } from '@meshsdk/core';
import { HydraTransactionType, type HydraTransaction } from './types';
import {
	assertHydraCommitSignedBody,
	DEFAULT_HYDRA_DEPOSIT_SCRIPT_HASH,
	readHydraCommitDraftInputReferences,
	validateHydraCommitDraft,
} from './commit-draft-validation';

const COMMIT_TX_HASH = 'a6fcca277c6ff7595131b6112b1ec6ccbff8a16b8c5db1e1a86b4fa7ccd23ab4';
// Inputs the hydra-node funds from its OWN dedicated Cardano key. Deliberately
// absent from the wallet view, since the decoupled node key is not the wallet.
const NODE_FEE_TX_HASH = 'e'.repeat(64);
const NODE_COLLATERAL_TX_HASH = 'f'.repeat(64);
// A plain wallet UTxO that is NOT part of the requested commit — the wallet must
// never sign it.
const OTHER_WALLET_TX_HASH = 'c'.repeat(64);
const HEAD_ID = '22cc3e117a6e471dd7a34cfa8d0ae7ba057068ddf01c44a97513ec03';
const COMMIT_ADDRESS =
	'addr_test1qp6ctf8vcjxzd53et7p0hlqyncn59stnfd4g8mp978v33r6dlzjvt4s2t6wn3v993pu9aea4h3z0jeyn6lsvw6hugtesfx55dd';
const NODE_CHANGE_ADDRESS = 'addr_test1vp6ctf8vcjxzd53et7p0hlqyncn59stnfd4g8mp978v33rca69gdx';
const DEPOSIT_ADDRESS = EnterpriseAddress.new(
	0,
	Credential.from_scripthash(ScriptHash.from_hex(DEFAULT_HYDRA_DEPOSIT_SCRIPT_HASH)),
)
	.to_address()
	.to_bech32();
const OTHER_SCRIPT_ADDRESS = 'addr_test1wq4erflxvet45fr9hrrldflevr2cwr83x622vlejzhspf3gn6jry8';
const NOW_MS = 1_784_735_000_000;
const SLOT_CONFIG = {
	zeroTime: NOW_MS,
	zeroSlot: 129_100_000,
	slotLength: 1_000,
	startEpoch: 0,
	epochLength: 432_000,
};
const SERIALIZED_COMMIT_OUTPUT =
	'd8799fd8799fd8799f581c7585a4ecc48c26d2395f82fbfc049e2742c1734b6a83ec25f1d9188fffd8799fd8799fd8799f581c4df8a4c5d60a5e9d38b0a588785ee7b5bc44f96493d7e0c76afc42f3ffffffffa140a1401a004c4b40d87980d87a80ff';
// Same commit output but carrying a CIP-68 (label 333) fungible token whose
// on-chain asset name `0014df10745553444d` is 9 bytes long — its CBOR bytestring
// header is `0x49`, the exact byte that a naive AssetName.to_hex() leaks.
const TOKEN_POLICY = '16a55b2a349361ff88c03788f93e1e966e5d689605d044fef722ddde';
const TOKEN_NAME = '0014df10745553444d';
const TOKEN_QUANTITY = 2_000_000_000n;
const TOKEN_SERIALIZED_COMMIT_OUTPUT =
	'd8799fd8799fd8799f581c7585a4ecc48c26d2395f82fbfc049e2742c1734b6a83ec25f1d9188fffd8799fd8799fd8799f581c4df8a4c5d60a5e9d38b0a588785ee7b5bc44f96493d7e0c76afc42f3ffffffffa240a1401a004c4b40581c16a55b2a349361ff88c03788f93e1e966e5d689605d044fef722dddea1490014df10745553444d1a77359400d87980d87a80ff';

const commitUtxo = utxo(COMMIT_TX_HASH, 1, COMMIT_ADDRESS, '5000000');
const otherWalletUtxo = utxo(OTHER_WALLET_TX_HASH, 0, COMMIT_ADDRESS, '7000000');

describe('validateHydraCommitDraft', () => {
	it('accepts a decoupled draft where the node funds the fee and change', () => {
		const draft = buildDraft();
		const result = validate(draft);

		expect(result.txId).toMatch(/^[0-9a-f]{64}$/);
		expect(result.deadlineMs).toBe(NOW_MS + 60_000);
		expect(result.depositOutputIndex).toBe(0);
		expect(result.invalidHereafterSlot).toBe(129_100_000n);
	});

	it('rejects a real CBOR draft whose sole deposit output follows node change', () => {
		const draft = buildDraft({ depositFirst: false });
		const outputs = Transaction.from_hex(draft.cborHex).body().outputs();
		expect(outputs.get(0).address().to_bech32()).toBe(NODE_CHANGE_ADDRESS);
		expect(outputs.get(1).address().to_bech32()).toBe(DEPOSIT_ADDRESS);
		expect(() => validate(draft)).toThrow('deposit output must be at index 0');
	});

	it('rejects an advertised id that does not hash to the body', () => {
		const draft = { ...buildDraft(), txId: 'f'.repeat(64) };
		expect(() => validate(draft)).toThrow('advertised transaction id does not match');
	});

	it('rejects a deposit for another Hydra head', () => {
		expect(() =>
			validateHydraCommitDraft({
				...baseValidationOptions(buildDraft()),
				expectedHeadId: 'd'.repeat(56),
			}),
		).toThrow('head id does not match');
	});

	it('rejects a serialized commit output that changes the committed value', () => {
		const alteredOutput = SERIALIZED_COMMIT_OUTPUT.replace('1a004c4b40', '1a004c4b41');
		expect(() => validate(buildDraft({ serializedOutput: alteredOutput }))).toThrow(
			'does not exactly match the expected value',
		);
	});

	it('rejects spending a non-committed wallet input', () => {
		const draft = buildDraft({ feeInputHashes: [OTHER_WALLET_TX_HASH] });
		expect(() =>
			validateHydraCommitDraft({
				...baseValidationOptions(draft),
				walletUtxos: [commitUtxo, otherWalletUtxo],
			}),
		).toThrow(`spends non-committed wallet input ${OTHER_WALLET_TX_HASH}#0`);
	});

	it('allows the node to fund the fee from an input the wallet does not own', () => {
		expect(() => validate(buildDraft({ feeInputHashes: [NODE_FEE_TX_HASH] }))).not.toThrow();
	});

	it('allows the node to fund the fee from several of its own inputs', () => {
		expect(() => validate(buildDraft({ feeInputHashes: [NODE_FEE_TX_HASH, 'd'.repeat(64)] }))).not.toThrow();
	});

	it('rejects a wallet UTxO used as collateral', () => {
		const draft = buildDraft({ collateralInputHashes: [OTHER_WALLET_TX_HASH] });
		expect(() =>
			validateHydraCommitDraft({
				...baseValidationOptions(draft),
				walletUtxos: [commitUtxo, otherWalletUtxo],
			}),
		).toThrow(`uses wallet UTxO ${OTHER_WALLET_TX_HASH}#0 as collateral`);
	});

	it('allows inert node-owned collateral', () => {
		expect(() => validate(buildDraft({ collateralInputHashes: [NODE_COLLATERAL_TX_HASH] }))).not.toThrow();
	});

	it('rejects a lookalike output at an untrusted script', () => {
		expect(() => validate(buildDraft({ depositAddress: OTHER_SCRIPT_ADDRESS }))).toThrow(
			'exactly one output at the trusted Hydra deposit script',
		);
	});

	it('rejects a trusted payment script wrapped in an attacker staking address', () => {
		const scriptCredential = EnterpriseAddress.from_address(Address.from_bech32(DEPOSIT_ADDRESS))?.payment_cred();
		expect(scriptCredential).toBeDefined();
		const stakedDepositAddress = BaseAddress.new(
			0,
			scriptCredential!,
			Credential.from_keyhash(Ed25519KeyHash.from_hex('e'.repeat(56))),
		)
			.to_address()
			.to_bech32();
		expect(() => validate(buildDraft({ depositAddress: stakedDepositAddress }))).toThrow(
			'trusted enterprise script address shape',
		);
	});

	it('rejects a deposit output value that differs from the committed value', () => {
		expect(() => validate(buildDraft({ depositLovelace: 4_999_999n }))).toThrow(
			'deposit output value does not exactly match',
		);
	});

	it('accepts a CIP-68 multi-asset commit, matching raw asset-name bytes', () => {
		// Regression: AssetName.to_hex() returns the CBOR-wrapped bytestring, so a
		// 9-byte name gains a leading `49`. The validator must compare raw asset-name
		// bytes against the mesh unit or every token commit is wrongly rejected.
		const tokenCommitUtxo = utxo(COMMIT_TX_HASH, 1, COMMIT_ADDRESS, '5000000');
		tokenCommitUtxo.output.amount.push({ unit: TOKEN_POLICY + TOKEN_NAME, quantity: TOKEN_QUANTITY.toString() });
		const draft = buildDraft({
			serializedOutput: TOKEN_SERIALIZED_COMMIT_OUTPUT,
			depositToken: { policyHex: TOKEN_POLICY, nameHex: TOKEN_NAME, quantity: TOKEN_QUANTITY },
		});
		expect(() =>
			validateHydraCommitDraft({
				...baseValidationOptions(draft),
				commitUtxos: [tokenCommitUtxo],
				walletUtxos: [tokenCommitUtxo, otherWalletUtxo],
			}),
		).not.toThrow();
	});

	it('rejects node-funded ADA padding that would make the deposit unabsorbable', () => {
		// A plain token output needs less ADA than the deposit's inline-datum output.
		// Hydra requires exact equality to absorb it, even if the node funds the difference.
		const tokenCommitUtxo = utxo(COMMIT_TX_HASH, 1, COMMIT_ADDRESS, '1500000');
		tokenCommitUtxo.output.amount.push({ unit: TOKEN_POLICY + TOKEN_NAME, quantity: TOKEN_QUANTITY.toString() });
		const draft = buildDraft({
			serializedOutput: TOKEN_SERIALIZED_COMMIT_OUTPUT.replace('1a004c4b40', '1a0016e360'),
			depositLovelace: 3_000_000n,
			depositToken: { policyHex: TOKEN_POLICY, nameHex: TOKEN_NAME, quantity: TOKEN_QUANTITY },
		});
		expect(() =>
			validateHydraCommitDraft({
				...baseValidationOptions(draft),
				commitUtxos: [tokenCommitUtxo],
				walletUtxos: [tokenCommitUtxo, otherWalletUtxo],
			}),
		).toThrow('deposit output value does not exactly match');
	});

	it('rejects reduced token quantity even when the node adds ADA', () => {
		const tokenCommitUtxo = utxo(COMMIT_TX_HASH, 1, COMMIT_ADDRESS, '5000000');
		tokenCommitUtxo.output.amount.push({ unit: TOKEN_POLICY + TOKEN_NAME, quantity: TOKEN_QUANTITY.toString() });
		const draft = buildDraft({
			serializedOutput: TOKEN_SERIALIZED_COMMIT_OUTPUT,
			depositLovelace: 6_000_000n,
			depositToken: { policyHex: TOKEN_POLICY, nameHex: TOKEN_NAME, quantity: TOKEN_QUANTITY - 1n },
		});
		expect(() =>
			validateHydraCommitDraft({
				...baseValidationOptions(draft),
				commitUtxos: [tokenCommitUtxo],
				walletUtxos: [tokenCommitUtxo, otherWalletUtxo],
			}),
		).toThrow('deposit output value does not exactly match');
	});

	it('rejects a datum that credits extra ADA not present in the committed input', () => {
		const draft = buildDraft({
			serializedOutput: SERIALIZED_COMMIT_OUTPUT.replace('1a004c4b40', '1a005b8d80'),
			depositLovelace: 6_000_000n,
		});
		expect(() => validate(draft)).toThrow('does not exactly match the expected value');
	});

	it('rejects a multi-asset commit whose deposit token quantity is inflated', () => {
		const tokenCommitUtxo = utxo(COMMIT_TX_HASH, 1, COMMIT_ADDRESS, '5000000');
		tokenCommitUtxo.output.amount.push({ unit: TOKEN_POLICY + TOKEN_NAME, quantity: TOKEN_QUANTITY.toString() });
		const draft = buildDraft({
			serializedOutput: TOKEN_SERIALIZED_COMMIT_OUTPUT,
			depositToken: { policyHex: TOKEN_POLICY, nameHex: TOKEN_NAME, quantity: TOKEN_QUANTITY + 1n },
		});
		expect(() =>
			validateHydraCommitDraft({
				...baseValidationOptions(draft),
				commitUtxos: [tokenCommitUtxo],
				walletUtxos: [tokenCommitUtxo, otherWalletUtxo],
			}),
		).toThrow('deposit output value does not exactly match');
	});

	it('rejects an excessive L1 fee', () => {
		expect(() => validate(buildDraft({ fee: 10_000_001n }))).toThrow('exceeds the 10000000 lovelace limit');
	});

	it('rejects an expired deposit deadline', () => {
		expect(() => validate(buildDraft({ deadlineMs: NOW_MS - 600_000 }))).toThrow(
			'deadline is expired or unreasonably far',
		);
	});

	it('rejects a validity upper bound detached from the current L1 slot', () => {
		expect(() => validate(buildDraft({ ttl: 129_200_000 }))).toThrow(
			'upper validity bound is stale or unreasonably far in the future',
		);
	});

	it('requires the validity upper bound to precede the recovery deadline', () => {
		expect(() => validate(buildDraft({ ttl: 129_100_060 }))).toThrow(
			'upper validity bound does not precede the deposit deadline',
		);
	});

	// Regression for the 2.4.1 upgrade: the node now caps a deposit tx's own
	// validity window at min(200s, depositPeriod/2) — 200s at our deployed
	// periods — versus 2.3's much looser bound, and the deadline itself is now
	// `deposit + depositActivation + 2*depositPeriod` rather than `deposit +
	// 3*depositPeriod`. Neither change requires touching this validator: the
	// existing ±5min (DEADLINE_CLOCK_SKEW_MS) acceptance window comfortably
	// contains the new 200s cap, and the deadline-precedence check only needs
	// the TTL to land before whatever deadline the datum states. A draft shaped
	// exactly like a real 2.4.1 one — TTL ~200s ahead of now, deadline at
	// `now + activation(600s) + 2*DP(600s)` on preprod — must still be accepted
	// unchanged.
	it('accepts a 2.4.1-shaped draft: TTL near the new 200s node cap, deadline at deposit+activation+2*DP', () => {
		const ttlSlot = SLOT_CONFIG.zeroSlot + 200; // ~200s ahead of now, hydra 2.4.1's maxGraceTime cap
		const depositPeriodSeconds = 600; // preprod
		const depositActivationSeconds = 600; // preprod default (== DP, see F2 ruling)
		const deadlineMs = NOW_MS + (depositActivationSeconds + 2 * depositPeriodSeconds) * 1000;

		const result = validate(buildDraft({ ttl: ttlSlot, deadlineMs }));

		expect(result.deadlineMs).toBe(deadlineMs);
		expect(result.invalidHereafterSlot).toBe(BigInt(ttlSlot));
	});

	it('pins the trusted deposit script catalogue hash', () => {
		expect(DEFAULT_HYDRA_DEPOSIT_SCRIPT_HASH).toBe('85653fecc2d185c67b90ad223021df0c5c170f20b91628c09e42be83');
	});
});

describe('readHydraCommitDraftInputReferences', () => {
	it('returns every regular and collateral input reference', () => {
		const draft = buildDraft({
			feeInputHashes: [NODE_FEE_TX_HASH, 'd'.repeat(64)],
			collateralInputHashes: [NODE_COLLATERAL_TX_HASH],
		});
		const { inputs, collateral } = readHydraCommitDraftInputReferences(draft.cborHex);
		expect(inputs).toEqual([`${COMMIT_TX_HASH}#1`, `${NODE_FEE_TX_HASH}#0`, `${'d'.repeat(64)}#0`]);
		expect(collateral).toEqual([`${NODE_COLLATERAL_TX_HASH}#0`]);
	});

	it('returns an empty collateral list when the draft has none', () => {
		const { collateral } = readHydraCommitDraftInputReferences(buildDraft().cborHex);
		expect(collateral).toEqual([]);
	});

	it('rejects malformed CBOR', () => {
		expect(() => readHydraCommitDraftInputReferences('not-hex')).toThrow('commit transaction CBOR');
	});
});

describe('validateHydraCommitDraft with a script commit', () => {
	const scriptHash = Address.from_bech32(OTHER_SCRIPT_ADDRESS).payment_cred()!.to_scripthash()!.to_hex();
	const walletDatum = 'd8799f4100ff';
	const scriptUtxo: UTxO = {
		input: { txHash: COMMIT_TX_HASH, outputIndex: 1 },
		output: {
			address: OTHER_SCRIPT_ADDRESS,
			amount: [{ unit: 'lovelace', quantity: '5000000' }],
			plutusData: walletDatum,
			// Blockfrost also reports the inline datum's hash.
			dataHash: 'a'.repeat(64),
		},
	};

	function validateScript(draft: HydraTransaction, commitUtxo = scriptUtxo) {
		return validateHydraCommitDraft({
			...baseValidationOptions(draft),
			commitUtxos: [commitUtxo],
			walletUtxos: [],
			scriptCommit: { scriptHash },
		});
	}

	it('accepts a script spend that keeps the inline datum', () => {
		const draft = buildDraft({ serializedOutput: serializedScriptOutput(walletDatum), scriptDataHash: true });
		expect(validateScript(draft).depositOutputIndex).toBe(0);
	});

	it('rejects a script data hash on a plain commit', () => {
		expect(() => validate(buildDraft({ scriptDataHash: true }))).toThrow('unexpected script data hash');
	});

	it('rejects a deposit that changes the inline datum', () => {
		const draft = buildDraft({ serializedOutput: serializedScriptOutput('d8799f4101ff'), scriptDataHash: true });
		expect(() => validateScript(draft)).toThrow('changes the committed inline datum');
	});

	it('rejects a deposit that drops the inline datum', () => {
		const draft = buildDraft({ serializedOutput: serializedScriptOutput(null), scriptDataHash: true });
		expect(() => validateScript(draft)).toThrow('output datum has an invalid constructor shape');
	});

	it('rejects a second redeemer that would run another script', () => {
		const spend = commitSpendIndex([NODE_FEE_TX_HASH]);
		const draft = buildDraft({
			serializedOutput: serializedScriptOutput(walletDatum),
			scriptDataHash: true,
			redeemers: [
				{ tag: 'spend', index: spend },
				{ tag: 'spend', index: 1 - spend },
			],
		});
		expect(() => validateScript(draft)).toThrow('exactly one redeemer');
	});

	it('rejects a redeemer that spends an input other than the committed one', () => {
		const draft = buildDraft({
			serializedOutput: serializedScriptOutput(walletDatum),
			scriptDataHash: true,
			redeemers: [{ tag: 'spend', index: 1 - commitSpendIndex([NODE_FEE_TX_HASH]) }],
		});
		expect(() => validateScript(draft)).toThrow('must spend the committed UTxO');
	});

	it('rejects a commit UTxO at another script', () => {
		const elsewhere = { ...scriptUtxo, output: { ...scriptUtxo.output, address: COMMIT_ADDRESS } };
		const draft = buildDraft({ serializedOutput: serializedScriptOutput(walletDatum), scriptDataHash: true });
		expect(() => validateScript(draft, elsewhere)).toThrow('is not an inline-datum output at the commit script');
	});

	function serializedScriptOutput(datumHex: string | null): string {
		const lovelace = PlutusMap.new();
		lovelace.insert(PlutusData.new_bytes(Buffer.alloc(0)), plutusValues(integer(5_000_000n)));
		const value = PlutusMap.new();
		value.insert(PlutusData.new_bytes(Buffer.alloc(0)), plutusValues(PlutusData.new_map(lovelace)));
		return constructor(0, [
			PlutusData.from_address(Address.from_bech32(OTHER_SCRIPT_ADDRESS)),
			PlutusData.new_map(value),
			datumHex == null ? constructor(0, []) : constructor(2, [PlutusData.from_hex(datumHex)]),
			constructor(1, []),
		]).to_hex();
	}
});

describe('assertHydraCommitSignedBody', () => {
	it('accepts witness-only signing and rejects a changed transaction body', () => {
		const original = buildDraft();
		const validated = validate(original);

		expect(() => assertHydraCommitSignedBody(original.cborHex, validated.txId)).not.toThrow();
		expect(() => assertHydraCommitSignedBody(buildDraft({ fee: 400_001n }).cborHex, validated.txId)).toThrow(
			'changed the validated commit transaction body',
		);
	});
});

function validate(draft: HydraTransaction) {
	return validateHydraCommitDraft(baseValidationOptions(draft));
}

function baseValidationOptions(draft: HydraTransaction) {
	return {
		draft,
		commitUtxos: [commitUtxo],
		walletUtxos: [commitUtxo, otherWalletUtxo],
		expectedHeadId: HEAD_ID,
		nowMs: NOW_MS,
		slotConfig: SLOT_CONFIG,
	};
}

function utxo(txHash: string, outputIndex: number, address: string, lovelace: string): UTxO {
	return {
		input: { txHash, outputIndex },
		output: {
			address,
			amount: [{ unit: 'lovelace', quantity: lovelace }],
		},
	};
}

function buildDraft({
	serializedOutput = SERIALIZED_COMMIT_OUTPUT,
	depositAddress = DEPOSIT_ADDRESS,
	depositLovelace = 5_000_000n,
	depositToken,
	deadlineMs = NOW_MS + 60_000,
	feeInputHashes = [NODE_FEE_TX_HASH],
	collateralInputHashes = [],
	fee = 400_000n,
	changeAddress = NODE_CHANGE_ADDRESS,
	changeLovelace = 999_600_000n,
	depositFirst = true,
	ttl = 129_100_000,
	scriptDataHash = false,
	redeemers,
}: {
	serializedOutput?: string;
	depositAddress?: string;
	depositLovelace?: bigint;
	depositToken?: { policyHex: string; nameHex: string; quantity: bigint };
	deadlineMs?: number;
	feeInputHashes?: string[];
	collateralInputHashes?: string[];
	fee?: bigint;
	changeAddress?: string;
	changeLovelace?: bigint;
	depositFirst?: boolean;
	ttl?: number;
	scriptDataHash?: boolean;
	/** Defaults to one spend of the committed input when `scriptDataHash` is set. */
	redeemers?: Array<{ tag: 'spend' | 'mint'; index: number }>;
} = {}): HydraTransaction {
	const inputs = TransactionInputs.new();
	inputs.add(TransactionInput.new(TransactionHash.from_hex(COMMIT_TX_HASH), 1));
	for (const txHash of feeInputHashes) {
		inputs.add(TransactionInput.new(TransactionHash.from_hex(txHash), 0));
	}

	const depositValue = Value.new(BigNum.from_str(depositLovelace.toString()));
	if (depositToken) {
		const multiAsset = MultiAsset.new();
		const assets = Assets.new();
		assets.insert(
			AssetName.new(Buffer.from(depositToken.nameHex, 'hex')),
			BigNum.from_str(depositToken.quantity.toString()),
		);
		multiAsset.insert(ScriptHash.from_hex(depositToken.policyHex), assets);
		depositValue.set_multiasset(multiAsset);
	}
	const depositOutput = TransactionOutput.new(Address.from_bech32(depositAddress), depositValue);
	depositOutput.set_plutus_data(
		constructor(0, [
			PlutusData.new_bytes(Buffer.from(HEAD_ID, 'hex')),
			PlutusData.new_integer(CardanoBigInt.from_str(deadlineMs.toString())),
			list([
				constructor(0, [
					constructor(0, [
						PlutusData.new_bytes(Buffer.from(COMMIT_TX_HASH, 'hex')),
						PlutusData.new_integer(CardanoBigInt.from_str('1')),
					]),
					PlutusData.new_bytes(Buffer.from(serializedOutput, 'hex')),
				]),
			]),
		]),
	);
	const changeOutput = TransactionOutput.new(
		Address.from_bech32(changeAddress),
		Value.new(BigNum.from_str(changeLovelace.toString())),
	);
	const outputs = TransactionOutputs.new();
	outputs.add(depositFirst ? depositOutput : changeOutput);
	outputs.add(depositFirst ? changeOutput : depositOutput);

	const body = TransactionBody.new_tx_body(inputs, outputs, BigNum.from_str(fee.toString()));
	body.set_ttl(BigNum.from_str(ttl.toString()));
	if (scriptDataHash) body.set_script_data_hash(ScriptDataHash.from_hex('0'.repeat(64)));
	if (collateralInputHashes.length > 0) {
		const collateral = TransactionInputs.new();
		for (const txHash of collateralInputHashes) {
			collateral.add(TransactionInput.new(TransactionHash.from_hex(txHash), 0));
		}
		body.set_collateral(collateral);
	}
	const witnessSet = TransactionWitnessSet.new();
	const redeemerList =
		redeemers ?? (scriptDataHash ? [{ tag: 'spend' as const, index: commitSpendIndex(feeInputHashes) }] : []);
	if (redeemerList.length > 0) {
		const all = Redeemers.new();
		for (const entry of redeemerList) {
			all.add(
				Redeemer.new(
					entry.tag === 'spend' ? RedeemerTag.new_spend() : RedeemerTag.new_mint(),
					BigNum.from_str(String(entry.index)),
					constructor(3, []),
					ExUnits.new(BigNum.from_str('1000000'), BigNum.from_str('500000000')),
				),
			);
		}
		witnessSet.set_redeemers(all);
	}
	const transaction = Transaction.new(body, witnessSet);
	return {
		type: HydraTransactionType.TxConwayEra,
		description: '',
		cborHex: transaction.to_hex(),
	};
}

/** The committed input's position in the ledger's sorted input set. */
function commitSpendIndex(feeInputHashes: string[]): number {
	const references = [`${COMMIT_TX_HASH}#1`, ...feeInputHashes.map((hash) => `${hash}#0`)].sort();
	return references.indexOf(`${COMMIT_TX_HASH}#1`);
}

function constructor(alternative: number, fields: PlutusData[]): PlutusData {
	const fieldList = PlutusList.new();
	for (const field of fields) fieldList.add(field);
	return PlutusData.new_constr_plutus_data(ConstrPlutusData.new(BigNum.from_str(alternative.toString()), fieldList));
}

function integer(value: bigint): PlutusData {
	return PlutusData.new_integer(CardanoBigInt.from_str(value.toString()));
}

function plutusValues(value: PlutusData): PlutusMapValues {
	const values = PlutusMapValues.new();
	values.add(value);
	return values;
}

function list(items: PlutusData[]): PlutusData {
	const values = PlutusList.new();
	for (const item of items) values.add(item);
	return PlutusData.new_list(values);
}
