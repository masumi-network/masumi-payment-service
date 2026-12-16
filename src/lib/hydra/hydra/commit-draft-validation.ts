import {
	Address,
	EnterpriseAddress,
	FixedTransaction,
	NetworkInfo,
	PlutusData,
	RedeemerTagKind,
	Transaction,
	type PlutusMap,
	type Value,
} from '@emurgo/cardano-serialization-lib-nodejs';
import type { SlotConfig, UTxO } from '@meshsdk/core';
import { HydraTransactionType, type HydraTransaction } from './types';

/**
 * `vDeposit` hash from the Hydra script catalogue bundled with this deployment.
 * Upstream's `script-hashes.json` labels this one as the 2.4.x head script; the
 * preprod chain shows it holding deposits. See `DEFAULT_HYDRA_HEAD_SCRIPT_HASH`.
 */
export const DEFAULT_HYDRA_DEPOSIT_SCRIPT_HASH = 'eafae2c32f99ab347c7bb15961e0e84c74305f9088c1a7b8abf88e7f';

const MAX_COMMIT_DRAFT_BYTES = 64 * 1024;
const DEFAULT_MAX_FEE_LOVELACE = 10_000_000n;
const DEFAULT_MAX_DEADLINE_FROM_NOW_MS = 24 * 60 * 60 * 1000;
const DEADLINE_CLOCK_SKEW_MS = 5 * 60 * 1000;

class HydraCommitDraftValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'HydraCommitDraftValidationError';
	}
}

export type ValidateHydraCommitDraftOptions = {
	draft: HydraTransaction;
	commitUtxos: UTxO[];
	/**
	 * Local wallet UTxO snapshot. Used as a cheap first-pass reject of any
	 * non-committed input already known to belong to this wallet. It is NOT
	 * authoritative on its own — a vkey witness signs every input under the
	 * wallet key hash, including UTxOs absent from this snapshot — so the caller
	 * additionally resolves each non-committed input on-chain (see
	 * `readHydraCommitDraftInputReferences`) and rejects wallet-key-owned ones.
	 */
	walletUtxos: UTxO[];
	expectedHeadId: string;
	depositScriptHash?: string;
	nowMs?: number;
	maxDeadlineFromNowMs?: number;
	maxFeeLovelace?: bigint;
	/** Slot timeline of the L1 chain on which the deposit transaction executes. */
	slotConfig: SlotConfig;
	/**
	 * Commit UTxOs locked at this Plutus script (28-byte hex) instead of plain key
	 * outputs. The draft then spends a script, so it carries a script data hash,
	 * and the committed outputs keep their inline datum. Everything else is
	 * validated as for a plain commit.
	 */
	scriptCommit?: { scriptHash: string };
};

export type ValidatedHydraCommitDraft = {
	txId: string;
	deadlineMs: number;
	depositOutputIndex: number;
	invalidHereafterSlot: bigint;
};

/**
 * Validate every wallet-relevant part of an untrusted hydra-node `/commit`
 * response before asking the wallet to sign it.
 */
export function validateHydraCommitDraft({
	draft,
	commitUtxos,
	walletUtxos,
	expectedHeadId,
	depositScriptHash = DEFAULT_HYDRA_DEPOSIT_SCRIPT_HASH,
	nowMs = Date.now(),
	maxDeadlineFromNowMs = DEFAULT_MAX_DEADLINE_FROM_NOW_MS,
	maxFeeLovelace = DEFAULT_MAX_FEE_LOVELACE,
	slotConfig,
	scriptCommit,
}: ValidateHydraCommitDraftOptions): ValidatedHydraCommitDraft {
	const commitScriptHash = scriptCommit ? normalizeHash(scriptCommit.scriptHash, 'commit script hash', 56) : null;
	if (draft.type !== HydraTransactionType.TxConwayEra && draft.type !== HydraTransactionType.UnwitnessedTxConwayEra) {
		fail(`unexpected transaction type ${JSON.stringify(draft.type)}`);
	}
	if (!/^[0-9a-fA-F]{56}$/.test(expectedHeadId)) {
		fail('expected head identifier must be 28-byte hex');
	}
	if (!/^[0-9a-fA-F]{56}$/.test(depositScriptHash)) {
		fail('configured deposit script hash must be 28-byte hex');
	}
	if (commitUtxos.length === 0) {
		fail('at least one commit UTxO is required');
	}
	if (!Number.isFinite(nowMs) || !Number.isFinite(maxDeadlineFromNowMs) || maxDeadlineFromNowMs <= 0) {
		fail('invalid commit deadline validation bounds');
	}

	const cborHex = normalizeHex(draft.cborHex, 'commit transaction CBOR');
	if (cborHex.length / 2 > MAX_COMMIT_DRAFT_BYTES) {
		fail(`commit transaction exceeds ${MAX_COMMIT_DRAFT_BYTES} bytes`);
	}

	let transaction: Transaction;
	try {
		transaction = Transaction.from_hex(cborHex);
	} catch {
		fail('commit transaction CBOR is not a valid Cardano transaction');
	}
	if (!transaction.is_valid()) {
		fail('commit transaction is marked invalid');
	}

	const body = transaction.body();
	assertNoUnexpectedBodyFeatures(body, commitScriptHash != null);
	if (commitScriptHash != null) assertOnlyCommitScriptRuns(transaction, commitUtxos);
	const txId = hashTransactionBody(cborHex);
	if (draft.txId !== undefined && normalizeHash(draft.txId, 'advertised transaction id') !== txId) {
		fail('advertised transaction id does not match the transaction body');
	}

	const commitByReference = mapUtxosByReference(commitUtxos, 'commit');
	const walletByReference = mapUtxosByReference(walletUtxos, 'wallet');
	const inputReferences = readInputReferences(body.inputs());

	// Every committed UTxO must be spent into the deposit.
	for (const reference of commitByReference.keys()) {
		if (!inputReferences.includes(reference)) {
			fail(`transaction does not spend requested commit input ${reference}`);
		}
	}
	// Decoupled node-key model: the hydra-node funds the deposit's fee, collateral
	// and change from its OWN dedicated Cardano key, which is deliberately NOT this
	// participant's funding wallet. The wallet adds only a PARTIAL witness set, so
	// the buyer-safety requirement is precisely that NO non-committed input belongs
	// to the funding wallet — the wallet must never sign anything beyond its
	// committed UTxOs. This snapshot pass is a cheap first line; because a vkey
	// witness authorises every input under the wallet key hash (not only the
	// fetched snapshot), the caller ALSO resolves each non-committed input on-chain
	// and rejects wallet-key-owned ones. Fee/change/(inert) collateral are the
	// node's own inputs/outputs; the ledger enforces overall balance and the node
	// signs its own parts. Buyer value is protected by (a) every committed UTxO
	// being spent, (b) the deposit output value equalling the committed value, and
	// (c) the deposit datum binding to the buyer's exact committed UTxO references +
	// outputs (validateDepositDatum).
	const nonCommitInputs = inputReferences.filter((reference) => !commitByReference.has(reference));
	for (const reference of nonCommitInputs) {
		if (walletByReference.has(reference)) {
			fail(`transaction spends non-committed wallet input ${reference}; the wallet must sign only its committed UTxOs`);
		}
	}
	const collateralInputs = body.collateral();
	if (collateralInputs) {
		for (const reference of readInputReferences(collateralInputs)) {
			if (walletByReference.has(reference)) {
				fail(`transaction uses wallet UTxO ${reference} as collateral; collateral must be the node's own input`);
			}
		}
	}

	const firstCommitAddress = parseAddress(commitUtxos[0].output.address, 'commit UTxO address');
	const networkId = firstCommitAddress.network_id();
	for (const utxo of commitUtxos) {
		const address = parseAddress(utxo.output.address, `commit UTxO ${utxoReference(utxo)} address`);
		if (address.network_id() !== networkId) {
			fail('commit UTxOs span multiple Cardano networks');
		}
		if (commitScriptHash != null) {
			const scriptHash = address.payment_cred()?.to_scripthash()?.to_hex().toLowerCase();
			if (scriptHash !== commitScriptHash || utxo.output.plutusData == null || utxo.output.scriptRef != null) {
				fail(`commit UTxO ${utxoReference(utxo)} is not an inline-datum output at the commit script`);
			}
		} else if (utxo.output.plutusData != null || utxo.output.dataHash != null || utxo.output.scriptRef != null) {
			fail(`commit UTxO ${utxoReference(utxo)} is not a plain output`);
		}
	}
	const bodyNetworkId = body.network_id();
	if (bodyNetworkId !== undefined && Number(bodyNetworkId.kind()) !== networkId) {
		fail('transaction network id does not match the committed outputs');
	}

	const outputs = body.outputs();
	if (outputs.len() !== 2) {
		fail(`transaction must contain exactly one deposit output and one fee change output; received ${outputs.len()}`);
	}
	const matchingDepositOutputs: number[] = [];
	for (let index = 0; index < outputs.len(); index += 1) {
		const output = outputs.get(index);
		const paymentCredential = output.address().payment_cred();
		if (paymentCredential?.to_scripthash()?.to_hex().toLowerCase() === depositScriptHash.toLowerCase()) {
			matchingDepositOutputs.push(index);
		}
	}
	if (matchingDepositOutputs.length !== 1) {
		fail(`transaction must contain exactly one output at the trusted Hydra deposit script`);
	}

	const depositOutputIndex = matchingDepositOutputs[0];
	// Hydra 2.4.1 observes, claims, and recovers only output #0 of a deposit.
	// A matching script output elsewhere can pass wallet signing yet never enter the head.
	if (depositOutputIndex !== 0) {
		fail('deposit output must be at index 0');
	}
	const depositOutput = outputs.get(depositOutputIndex);
	if (!EnterpriseAddress.from_address(depositOutput.address())) {
		fail('deposit output must use the trusted enterprise script address shape');
	}
	if (depositOutput.address().network_id() !== networkId) {
		fail('deposit output is on the wrong Cardano network');
	}
	if (depositOutput.data_hash() !== undefined || depositOutput.script_ref() !== undefined) {
		fail('deposit output must use only an inline datum and no reference script');
	}
	// Deposit output value must equal exactly the committed value. Together with
	// the datum binding below this is what protects the buyer: the funds it signs
	// away land, in full, in a deposit that credits its own committed UTxOs. The
	// node's separate change output is not constrained here — it holds only the
	// node's own leftover fuel, which the buyer never signs for.
	const expectedDepositValue = normalizeMeshAmounts(commitUtxos.flatMap((utxo) => utxo.output.amount));
	assertValueMapEquals(normalizeCardanoValue(depositOutput.amount()), expectedDepositValue, 'deposit output value');

	const fee = BigInt(body.fee().to_str());
	if (fee > maxFeeLovelace) {
		fail(`commit transaction fee ${fee.toString()} exceeds the ${maxFeeLovelace.toString()} lovelace limit`);
	}

	const inlineDatum = depositOutput.plutus_data();
	if (!inlineDatum) {
		fail('deposit output is missing its inline datum');
	}
	const deadlineMs = validateDepositDatum({
		datum: inlineDatum,
		expectedHeadId: expectedHeadId.toLowerCase(),
		commitByReference,
		networkId,
		nowMs,
		maxDeadlineFromNowMs,
	});

	const ttl = body.ttl_bignum();
	if (!ttl) {
		fail('commit transaction has no upper validity bound');
	}
	const invalidHereafterSlot = validateCommitValidityUpperBound(ttl.to_str(), deadlineMs, nowMs, slotConfig);
	return { txId, deadlineMs, depositOutputIndex, invalidHereafterSlot };
}

/** Ensure wallet signing only added witnesses and did not replace the body. */
export function assertHydraCommitSignedBody(signedCborHex: string, expectedTxId: string): void {
	const cborHex = normalizeHex(signedCborHex, 'signed commit transaction CBOR');
	try {
		// Parse purely to reject malformed CBOR; the id is hashed from the raw hex.
		Transaction.from_hex(cborHex);
	} catch {
		fail('signed commit transaction CBOR is not a valid Cardano transaction');
	}
	if (hashTransactionBody(cborHex) !== normalizeHash(expectedTxId, 'expected transaction id')) {
		fail('wallet signing changed the validated commit transaction body');
	}
}

export function resolveHydraDepositScriptHash(configuredHash = process.env.HYDRA_DEPOSIT_SCRIPT_HASH): string {
	const scriptHash = configuredHash?.trim() || DEFAULT_HYDRA_DEPOSIT_SCRIPT_HASH;
	return normalizeHash(scriptHash, 'Hydra deposit script hash', 56);
}

/**
 * Every input reference (regular + collateral) a commit draft spends, as
 * `txHash#index` strings. The caller resolves these on-chain to enforce the
 * key-scoped wallet-input safety invariant that the pure validator cannot: a
 * Cardano vkey witness authorises EVERY input under the wallet's payment key
 * hash, not only the fetched UTxO snapshot, so the wallet-owned inputs must be
 * checked against on-chain ownership rather than a possibly-stale local view.
 */
export function readHydraCommitDraftInputReferences(cborHex: string): { inputs: string[]; collateral: string[] } {
	const normalized = normalizeHex(cborHex, 'commit transaction CBOR');
	let transaction: Transaction;
	try {
		transaction = Transaction.from_hex(normalized);
	} catch {
		fail('commit transaction CBOR is not a valid Cardano transaction');
	}
	const body = transaction.body();
	const collateral = body.collateral();
	return {
		inputs: readInputReferences(body.inputs()),
		collateral: collateral ? readInputReferences(collateral) : [],
	};
}

function validateDepositDatum({
	datum,
	expectedHeadId,
	commitByReference,
	networkId,
	nowMs,
	maxDeadlineFromNowMs,
}: {
	datum: PlutusData;
	expectedHeadId: string;
	commitByReference: Map<string, UTxO>;
	networkId: number;
	nowMs: number;
	maxDeadlineFromNowMs: number;
}): number {
	const fields = expectConstructor(datum, 0n, 3, 'deposit datum');
	const headId = expectBytes(fields.get(0), 28, 'deposit datum head id').toString('hex');
	if (headId !== expectedHeadId) {
		fail('deposit datum head id does not match the connected head');
	}

	const deadline = expectInteger(fields.get(1), 'deposit datum deadline');
	if (deadline > BigInt(Number.MAX_SAFE_INTEGER)) {
		fail('deposit datum deadline exceeds the safe timestamp range');
	}
	const deadlineMs = Number(deadline);
	if (deadlineMs < nowMs - DEADLINE_CLOCK_SKEW_MS || deadlineMs > nowMs + maxDeadlineFromNowMs) {
		fail('deposit datum deadline is expired or unreasonably far in the future');
	}

	const commits = fields.get(2).as_list();
	if (!commits || commits.len() !== commitByReference.size) {
		fail('deposit datum does not contain exactly the requested commits');
	}
	const seen = new Set<string>();
	for (let index = 0; index < commits.len(); index += 1) {
		const commitFields = expectConstructor(commits.get(index), 0n, 2, `deposit commit ${index}`);
		const referenceFields = expectConstructor(commitFields.get(0), 0n, 2, `deposit commit ${index} reference`);
		const txHash = expectBytes(referenceFields.get(0), 32, `deposit commit ${index} transaction hash`).toString('hex');
		const outputIndex = expectInteger(referenceFields.get(1), `deposit commit ${index} output index`);
		if (outputIndex < 0n || outputIndex > 0xffff_ffffn) {
			fail(`deposit commit ${index} has an invalid output index`);
		}
		const reference = `${txHash}#${outputIndex.toString()}`;
		const expectedUtxo = commitByReference.get(reference);
		if (!expectedUtxo || seen.has(reference)) {
			fail(`deposit datum contains an unexpected or duplicate input ${reference}`);
		}
		seen.add(reference);

		const serializedOutput = expectBytes(commitFields.get(1), undefined, `deposit commit ${index} serialized output`);
		validateSerializedCommitOutput(serializedOutput, expectedUtxo, networkId, index);
	}
	return deadlineMs;
}

function validateSerializedCommitOutput(bytes: Buffer, expectedUtxo: UTxO, networkId: number, index: number): void {
	let outputData: PlutusData;
	try {
		outputData = PlutusData.from_bytes(bytes);
	} catch {
		fail(`deposit commit ${index} contains invalid serialized output data`);
	}
	const outputFields = expectConstructor(outputData, 0n, 4, `deposit commit ${index} serialized output`);

	let serializedAddress: Address;
	try {
		serializedAddress = outputFields.get(0).as_address(NetworkInfo.new(networkId, 0));
	} catch {
		fail(`deposit commit ${index} contains an invalid address`);
	}
	const expectedAddress = parseAddress(
		expectedUtxo.output.address,
		`commit UTxO ${utxoReference(expectedUtxo)} address`,
	);
	if (serializedAddress.to_hex() !== expectedAddress.to_hex()) {
		fail(`deposit commit ${index} changes the committed output address`);
	}

	const serializedValue = normalizePlutusValue(outputFields.get(1), `deposit commit ${index} value`);
	const expectedValue = normalizeMeshAmounts(expectedUtxo.output.amount);
	assertValueMapEquals(serializedValue, expectedValue, `deposit commit ${index} value`);
	const inlineDatum = expectedUtxo.output.plutusData;
	if (inlineDatum == null) {
		expectConstructor(outputFields.get(2), 0n, 0, `deposit commit ${index} output datum`);
	} else {
		// Plutus `OutputDatum`: constructor 2 wraps an inline datum. The head
		// recreates the output from these bytes, so they must be the wallet's datum.
		const datumFields = expectConstructor(outputFields.get(2), 2n, 1, `deposit commit ${index} output datum`);
		if (datumFields.get(0).to_hex() !== parsePlutusData(inlineDatum, `commit UTxO ${index} datum`).to_hex()) {
			fail(`deposit commit ${index} changes the committed inline datum`);
		}
	}
	expectConstructor(outputFields.get(3), 1n, 0, `deposit commit ${index} reference script`);
}

function assertNoUnexpectedBodyFeatures(body: ReturnType<Transaction['body']>, spendsCommitScript: boolean): void {
	// `script data hash` / `mint` / `reference inputs` stay rejected below: their
	// presence is the ledger's signal of Plutus script execution. Collateral is
	// therefore INERT here — a Conway tx can only ever consume collateral when a
	// Plutus script fails phase-2, which requires a script_data_hash. hydra-node
	// 2.3.0 attaches a collateral input (+ optional return) to its deposit draft
	// even though the deposit spends no scripts; rejecting it blocked every commit.
	// We allow collateral ONLY while the script-execution features remain absent,
	// so the signer's collateral can never actually be taken.
	// A script commit must carry a script data hash. Its collateral is then live,
	// but it is the node's own input: no non-committed input may belong to the
	// signer key or sit at any script (`commit-input-safety.ts`), and the only
	// redeemer spends the committed UTxO (`assertOnlyCommitScriptRuns`).
	const unexpectedFeatures: Array<[string, unknown]> = [
		['certificates', body.certs()],
		['withdrawals', body.withdrawals()],
		['protocol update', body.update()],
		['validity start', body.validity_start_interval_bignum()],
		['mint', body.mint()],
		['reference inputs', body.reference_inputs()],
		['script data hash', spendsCommitScript ? undefined : body.script_data_hash()],
		['voting procedures', body.voting_procedures()],
		['voting proposals', body.voting_proposals()],
		['treasury donation', body.donation()],
		['current treasury value', body.current_treasury_value()],
	];
	const unexpected = unexpectedFeatures.find(([, value]) => value !== undefined);
	if (unexpected) {
		fail(`commit transaction contains unexpected ${unexpected[0]}`);
	}
}

/**
 * hydra-node 2.4 caps a deposit transaction's own validity window at
 * `min(maxGraceTime, depositPeriod / 2)`, where `maxGraceTime` is a fixed 200s
 * (`HTTPServer.hs`). At our deployed deposit periods that cap is 200s on
 * preprod and mainnet (DP 600s/1200s ⇒ DP/2 is 300s/600s, both above the 200s
 * ceiling) and 60s on the local devnet harness (DP 120s ⇒ DP/2 = 60s).
 *
 * The `DEADLINE_CLOCK_SKEW_MS` bound below (±5 min = ±300s) already covers
 * every one of those: it was sized as a clock-skew allowance on OUR OWN
 * node's draft, not as an echo of the node's own cap, so it does not need to
 * shrink to track 2.4's tighter window. Do not add a second, tighter
 * `<= min(200s, DP/2)` assertion here — it would defend against nothing (the
 * node that drafted this already enforced its own cap before returning it,
 * and the real guard is the deadline-precedence check just below) while
 * risking a false rejection of a legitimate draft whenever this service's and
 * the node's clocks disagree by more than the new, narrower margin.
 */
function validateCommitValidityUpperBound(
	ttlValue: string,
	depositDeadlineMs: number,
	nowMs: number,
	slotConfig: SlotConfig,
): bigint {
	if (
		!Number.isSafeInteger(slotConfig.zeroTime) ||
		slotConfig.zeroTime < 0 ||
		!Number.isSafeInteger(slotConfig.zeroSlot) ||
		slotConfig.zeroSlot < 0 ||
		!Number.isSafeInteger(slotConfig.slotLength) ||
		slotConfig.slotLength <= 0
	) {
		fail('invalid L1 slot configuration for commit validation');
	}
	const ttl = BigInt(ttlValue);
	if (ttl < 0n || ttl > BigInt(Number.MAX_SAFE_INTEGER)) {
		fail('commit transaction upper validity slot is outside the safe range');
	}
	const ttlSlot = Number(ttl);
	const ttlStartMs = (ttlSlot - slotConfig.zeroSlot) * slotConfig.slotLength + slotConfig.zeroTime;
	const ttlEndMs = ttlStartMs + slotConfig.slotLength;
	if (!Number.isSafeInteger(ttlStartMs) || !Number.isSafeInteger(ttlEndMs)) {
		fail('commit transaction upper validity time is outside the safe range');
	}
	if (ttlEndMs < nowMs - DEADLINE_CLOCK_SKEW_MS || ttlStartMs > nowMs + DEADLINE_CLOCK_SKEW_MS) {
		fail('commit transaction upper validity bound is stale or unreasonably far in the future');
	}
	// Hydra records the deposit's creation time from this upper validity slot.
	// It must precede the recovery deadline embedded in the deposit datum.
	if (ttlStartMs >= depositDeadlineMs) {
		fail('commit transaction upper validity bound does not precede the deposit deadline');
	}
	return ttl;
}

function normalizeCardanoValue(value: Value): Map<string, bigint> {
	const result = new Map<string, bigint>([['lovelace', BigInt(value.coin().to_str())]]);
	const multiAsset = value.multiasset();
	if (!multiAsset) return result;
	const policies = multiAsset.keys();
	for (let policyIndex = 0; policyIndex < policies.len(); policyIndex += 1) {
		const policy = policies.get(policyIndex);
		const assets = multiAsset.get(policy);
		if (!assets) fail('transaction value contains a missing asset map');
		const names = assets.keys();
		for (let nameIndex = 0; nameIndex < names.len(); nameIndex += 1) {
			const name = names.get(nameIndex);
			const quantity = assets.get(name);
			if (!quantity) fail('transaction value contains a missing asset quantity');
			// AssetName.to_hex() returns the CBOR-wrapped bytestring (header + body),
			// e.g. a 9-byte name gains a leading `49`. Mesh keys assets by the raw
			// policyId+assetName hex, so use AssetName.name() (raw bytes) to match.
			const assetNameHex = Buffer.from(name.name()).toString('hex');
			result.set(`${policy.to_hex()}${assetNameHex}`.toLowerCase(), BigInt(quantity.to_str()));
		}
	}
	return result;
}

function normalizePlutusValue(data: PlutusData, label: string): Map<string, bigint> {
	const outerMap = data.as_map();
	if (!outerMap) fail(`${label} is not a Plutus value map`);
	const result = new Map<string, bigint>();
	forEachPlutusMapEntry(outerMap, label, (policyData, tokenMapData) => {
		const policy = expectBytes(policyData, undefined, `${label} policy id`).toString('hex');
		if (policy.length !== 0 && policy.length !== 56) fail(`${label} contains an invalid policy id`);
		const tokenMap = tokenMapData.as_map();
		if (!tokenMap) fail(`${label} policy entry is not a token map`);
		forEachPlutusMapEntry(tokenMap, label, (tokenData, quantityData) => {
			const tokenName = expectBytes(tokenData, undefined, `${label} token name`).toString('hex');
			if (tokenName.length > 64) fail(`${label} contains an oversized token name`);
			const quantity = expectInteger(quantityData, `${label} quantity`);
			if (quantity < 0n) fail(`${label} contains a negative quantity`);
			const unit = policy.length === 0 && tokenName.length === 0 ? 'lovelace' : `${policy}${tokenName}`;
			if (result.has(unit)) fail(`${label} contains duplicate asset ${unit}`);
			result.set(unit, quantity);
		});
	});
	return result;
}

function forEachPlutusMapEntry(
	map: PlutusMap,
	label: string,
	callback: (key: PlutusData, value: PlutusData) => void,
): void {
	const keys = map.keys();
	for (let index = 0; index < keys.len(); index += 1) {
		const key = keys.get(index);
		const values = map.get(key);
		if (!values || values.len() !== 1) fail(`${label} contains a duplicate or missing map value`);
		const value = values.get(0);
		if (!value) fail(`${label} contains a missing map value`);
		callback(key, value);
	}
}

function normalizeMeshAmounts(amounts: UTxO['output']['amount']): Map<string, bigint> {
	const result = new Map<string, bigint>();
	for (const amount of amounts) {
		const unit = amount.unit.toLowerCase();
		if (unit !== 'lovelace' && !/^[0-9a-f]{56,120}$/.test(unit)) {
			fail(`wallet UTxO contains invalid asset unit ${JSON.stringify(amount.unit)}`);
		}
		let quantity: bigint;
		try {
			quantity = BigInt(amount.quantity);
		} catch {
			fail(`wallet UTxO contains invalid quantity ${JSON.stringify(amount.quantity)}`);
		}
		if (quantity < 0n) fail('wallet UTxO contains a negative quantity');
		result.set(unit, (result.get(unit) ?? 0n) + quantity);
	}
	return result;
}

function assertValueMapEquals(actual: Map<string, bigint>, expected: Map<string, bigint>, label: string): void {
	const withoutZeroes = (value: Map<string, bigint>) =>
		new Map([...value.entries()].filter(([, quantity]) => quantity !== 0n));
	const normalizedActual = withoutZeroes(actual);
	const normalizedExpected = withoutZeroes(expected);
	if (
		normalizedActual.size !== normalizedExpected.size ||
		[...normalizedExpected].some(([unit, quantity]) => normalizedActual.get(unit) !== quantity)
	) {
		fail(`${label} does not exactly match the expected value`);
	}
}

function expectConstructor(data: PlutusData, alternative: bigint, fieldCount: number, label: string) {
	const constructor = data.as_constr_plutus_data();
	if (
		!constructor ||
		BigInt(constructor.alternative().to_str()) !== alternative ||
		constructor.data().len() !== fieldCount
	) {
		fail(`${label} has an invalid constructor shape`);
	}
	return constructor.data();
}

function expectBytes(data: PlutusData, byteLength: number | undefined, label: string): Buffer {
	const bytes = data.as_bytes();
	if (!bytes || (byteLength !== undefined && bytes.length !== byteLength)) {
		fail(`${label} is not ${byteLength === undefined ? 'bytes' : `${byteLength} bytes`}`);
	}
	return Buffer.from(bytes);
}

function expectInteger(data: PlutusData, label: string): bigint {
	const integer = data.as_integer();
	if (!integer) fail(`${label} is not an integer`);
	return BigInt(integer.to_str());
}

/**
 * A script commit runs exactly one script: the committed UTxO's spend. Any other
 * redeemer would let the node spend more under the signer's witness, for
 * example a second UTxO at a script that trusts the same owner key.
 */
function assertOnlyCommitScriptRuns(transaction: Transaction, commitUtxos: UTxO[]): void {
	if (commitUtxos.length !== 1) fail('a script commit commits exactly one UTxO');
	const redeemers = transaction.witness_set().redeemers();
	if (redeemers == null || redeemers.len() !== 1) fail('a script commit must carry exactly one redeemer');
	const redeemer = redeemers.get(0);
	// The ledger indexes spend redeemers by the input's position in the sorted input set.
	const sorted = readInputReferences(transaction.body().inputs()).sort(compareInputReferences);
	const commitIndex = sorted.indexOf(utxoReference(commitUtxos[0]).toLowerCase());
	if (redeemer.tag().kind() !== RedeemerTagKind.Spend || Number(redeemer.index().to_str()) !== commitIndex) {
		fail('the only redeemer of a script commit must spend the committed UTxO');
	}
}

function compareInputReferences(a: string, b: string): number {
	const [hashA, indexA] = a.split('#');
	const [hashB, indexB] = b.split('#');
	if (hashA !== hashB) return hashA < hashB ? -1 : 1;
	return Number(indexA) - Number(indexB);
}

function readInputReferences(inputs: ReturnType<ReturnType<Transaction['body']>['inputs']>): string[] {
	const references: string[] = [];
	for (let index = 0; index < inputs.len(); index += 1) {
		const input = inputs.get(index);
		references.push(`${input.transaction_id().to_hex().toLowerCase()}#${input.index()}`);
	}
	return references;
}

function mapUtxosByReference(utxos: UTxO[], label: string): Map<string, UTxO> {
	const result = new Map<string, UTxO>();
	for (const utxo of utxos) {
		const reference = utxoReference(utxo);
		if (result.has(reference)) fail(`${label} UTxO list contains duplicate ${reference}`);
		result.set(reference, utxo);
	}
	return result;
}

function utxoReference(utxo: UTxO): string {
	return `${normalizeHash(utxo.input.txHash, 'wallet UTxO transaction hash')}#${utxo.input.outputIndex}`;
}

function parsePlutusData(hex: string, label: string): PlutusData {
	try {
		return PlutusData.from_hex(hex);
	} catch {
		fail(`${label} is not valid Plutus data`);
	}
}

function parseAddress(address: string, label: string): Address {
	try {
		return Address.from_bech32(address);
	} catch {
		fail(`${label} is not a valid Cardano address`);
	}
}

// Compute the real transaction id from the ORIGINAL body bytes. Using
// `Transaction.from_hex(...).body().to_bytes()` re-canonicalises the CBOR, so its
// hash diverges from hydra-node's advertised id whenever the node's encoding is
// not byte-identical to CSL's (e.g. Conway deposit drafts that carry collateral).
// `FixedTransaction` preserves the exact serialized body, matching the ledger id.
function hashTransactionBody(cborHex: string): string {
	return FixedTransaction.from_hex(cborHex).transaction_hash().to_hex();
}

function normalizeHex(value: string, label: string): string {
	if (typeof value !== 'string' || value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(value)) {
		fail(`${label} must be non-empty, even-length hex`);
	}
	return value.toLowerCase();
}

function normalizeHash(value: string, label: string, length = 64): string {
	if (typeof value !== 'string' || !new RegExp(`^[0-9a-fA-F]{${length}}$`).test(value)) {
		fail(`${label} must be ${length / 2}-byte hex`);
	}
	return value.toLowerCase();
}

function fail(message: string): never {
	throw new HydraCommitDraftValidationError(message);
}
