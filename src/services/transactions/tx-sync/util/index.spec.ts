import { Network, OnChainState, PaymentSourceType } from '@/generated/prisma/client';
import {
	BigNum,
	Credential,
	EnterpriseAddress,
	ExUnits,
	PlutusData,
	Redeemer,
	RedeemerTag,
	Redeemers,
	ScriptHash,
	Transaction,
	TransactionBody,
	TransactionHash,
	TransactionInput,
	TransactionInputs,
	TransactionOutputs,
	TransactionWitnessSet,
} from '@emurgo/cardano-serialization-lib-nodejs';
import { Constr, Data } from 'lucid-cardano';
import { SmartContractState } from '@/utils/generator/contract-generator';
import {
	checkPaymentAmountsMatch,
	extractOnChainTransactionData,
	getCardanoFeesBuyer,
	getCardanoFeesSeller,
	redeemerToOnChainState,
} from './index';

const V1 = PaymentSourceType.Web3CardanoV1;
const V2 = PaymentSourceType.Web3CardanoV2;

it('pairs a Spend redeemer with the ledger-sorted input when CBOR inputs are unsorted', () => {
	const contractAddress = EnterpriseAddress.new(0, Credential.from_scripthash(ScriptHash.from_hex('11'.repeat(28))))
		.to_address()
		.to_bech32();
	const principal = (byte: string) => new Constr(0, [new Constr(0, [byte.repeat(28)]), new Constr(1, [])]);
	const datum = Data.to(
		new Constr(0, [
			principal('aa'),
			principal('bb'),
			'01'.repeat(16),
			'02'.repeat(16),
			'03'.repeat(32),
			'04'.repeat(16),
			0n,
			'',
			'',
			1n,
			2n,
			3n,
			4n,
			0n,
			0n,
			new Constr(0, []),
		]),
	);
	const contractInputHash = 'ff'.repeat(32);
	const walletInputHash = '00'.repeat(32);
	const inputs = TransactionInputs.new();
	inputs.add(TransactionInput.new(TransactionHash.from_hex(contractInputHash), 0));
	inputs.add(TransactionInput.new(TransactionHash.from_hex(walletInputHash), 0));
	const body = TransactionBody.new(inputs, TransactionOutputs.new(), BigNum.from_str('200000'));
	const redeemers = Redeemers.new();
	redeemers.add(
		Redeemer.new(
			RedeemerTag.new_spend(),
			BigNum.from_str('1'),
			PlutusData.from_hex(Data.to(new Constr(1, []))),
			ExUnits.new(BigNum.from_str('1'), BigNum.from_str('1')),
		),
	);
	const witnesses = TransactionWitnessSet.new();
	witnesses.set_redeemers(redeemers);
	const transaction = Transaction.new(body, witnesses);
	const indexedInput = {
		address: contractAddress,
		amount: [{ unit: 'lovelace', quantity: '2000000' }],
		tx_hash: contractInputHash,
		output_index: 0,
		data_hash: null,
		inline_datum: datum,
		reference_script_hash: null,
		collateral: false,
	};
	const indexedOutput = {
		address: contractAddress,
		amount: indexedInput.amount,
		output_index: 0,
		data_hash: null,
		inline_datum: datum,
		collateral: false,
		reference_script_hash: null,
	};
	const result = extractOnChainTransactionData(
		{
			blockTime: 0,
			tx: { tx_hash: 'aa'.repeat(32) },
			block: { confirmations: 1 },
			metadata: {
				fees: 200_000n,
				block_height: 0,
				block_time: 0,
				output_amount: [],
				utxo_count: 2,
				withdrawal_count: 0,
				asset_mint_or_burn_count: 0,
				redeemer_count: 1,
				valid_contract: true,
			},
			utxos: { hash: 'aa'.repeat(32), inputs: [indexedInput], outputs: [indexedOutput] },
			transaction,
		},
		{ smartContractAddress: contractAddress, network: Network.Preprod, paymentSourceType: V1 },
	);

	expect(transaction.body().inputs().get(0).transaction_id().to_hex()).toBe(contractInputHash);
	expect(result.type).toBe('Transaction');
	if (result.type === 'Transaction') {
		expect(result.entries).toEqual([
			expect.objectContaining({ redeemerIndex: 1, redeemerVersion: 1, valueInput: indexedInput }),
		]);
	}
});

describe('getCardanoFeesSeller', () => {
	// Redeemer alts mirror the Aiken `Action` enum in both
	// smart-contracts/payment/validators/vested_pay.ak (V1) and
	// smart-contracts/payment-v2/validators/vested_pay.ak (V2).
	it('attributes the share to seller for Withdraw (0) on V1 and V2', () => {
		expect(getCardanoFeesSeller(0, 1_000_000n, V1)).toBe(1_000_000n);
		expect(getCardanoFeesSeller(0, 1_000_000n, V2)).toBe(1_000_000n);
	});

	it('attributes the share to seller for SubmitResult (5) on V1 and V2', () => {
		expect(getCardanoFeesSeller(5, 1_000_000n, V1)).toBe(1_000_000n);
		expect(getCardanoFeesSeller(5, 1_000_000n, V2)).toBe(1_000_000n);
	});

	it('attributes the share to seller for AuthorizeRefund (6) on V1 and V2', () => {
		// AuthorizeRefund is the seller cooperating with a disputed refund —
		// fee is the seller's responsibility in both contract versions.
		expect(getCardanoFeesSeller(6, 1_000_000n, V1)).toBe(1_000_000n);
		expect(getCardanoFeesSeller(6, 1_000_000n, V2)).toBe(1_000_000n);
	});

	it('attributes 0 to seller for alt 2 on both source types (buyer-paid)', () => {
		// V1 alt 2 = CancelRefund (buyer-signed). V2 alt 2 = AuthorizeWithdrawal
		// (also buyer-signed; see smart-contracts/payment-v2/validators/
		// vested_pay.ak:491-492 `must_be_signed_by(buyer_vk)`). Both flows are
		// driven from the purchases/ services so the buyer's hot wallet
		// supplies the inputs and pays the on-chain fee.
		expect(getCardanoFeesSeller(2, 1_000_000n, V1)).toBe(0n);
		expect(getCardanoFeesSeller(2, 1_000_000n, V2)).toBe(0n);
	});

	it('attributes 0 to seller for buyer-side and admin redeemers', () => {
		// 1 RequestRefund (buyer), 2 CancelRefund/AuthorizeWithdrawal (buyer),
		// 3 WithdrawRefund (buyer), 4 WithdrawDisputed (admin — admin wallet
		// pays, neither party is debited).
		for (const otherRedeemer of [1, 2, 3, 4]) {
			expect(getCardanoFeesSeller(otherRedeemer, 1_000_000n, V1)).toBe(0n);
			expect(getCardanoFeesSeller(otherRedeemer, 1_000_000n, V2)).toBe(0n);
		}
	});

	it('attributes 0 to seller for unknown redeemer versions', () => {
		expect(getCardanoFeesSeller(99, 1_000_000n, V1)).toBe(0n);
		expect(getCardanoFeesSeller(99, 1_000_000n, V2)).toBe(0n);
	});

	it('handles zero share without dividing', () => {
		expect(getCardanoFeesSeller(0, 0n, V1)).toBe(0n);
	});
});

describe('getCardanoFeesBuyer', () => {
	it('attributes the share to buyer for RequestRefund (1) on V1 and V2', () => {
		expect(getCardanoFeesBuyer(1, 1_000_000n, V1)).toBe(1_000_000n);
		expect(getCardanoFeesBuyer(1, 1_000_000n, V2)).toBe(1_000_000n);
	});

	it('attributes the share to buyer for alt 2 on both source types', () => {
		// V1 alt 2 = CancelRefund (buyer-signed). V2 alt 2 = AuthorizeWithdrawal
		// (also buyer-signed; see smart-contracts/payment-v2/validators/
		// vested_pay.ak:491-492 `must_be_signed_by(buyer_vk)`).
		expect(getCardanoFeesBuyer(2, 1_000_000n, V1)).toBe(1_000_000n);
		expect(getCardanoFeesBuyer(2, 1_000_000n, V2)).toBe(1_000_000n);
	});

	it('attributes the share to buyer for WithdrawRefund (3) on V1 and V2', () => {
		expect(getCardanoFeesBuyer(3, 1_000_000n, V1)).toBe(1_000_000n);
		expect(getCardanoFeesBuyer(3, 1_000_000n, V2)).toBe(1_000_000n);
	});

	it('attributes 0 to buyer for WithdrawDisputed (4) on V1 and V2', () => {
		// Alt 4 is admin-driven; admin wallet pays the on-chain fee. Buyer is
		// not debited here. Disputed payouts to buyer/seller are derived from
		// UTxO outputs by calculateValueChange in the DisputedWithdrawn branch.
		expect(getCardanoFeesBuyer(4, 1_000_000n, V1)).toBe(0n);
		expect(getCardanoFeesBuyer(4, 1_000_000n, V2)).toBe(0n);
	});

	it('attributes 0 to buyer for seller-only redeemers (0, 5, 6)', () => {
		// Alt 6 = AuthorizeRefund (seller). Previously misattributed to buyer
		// under the false rationale that V1 reused alt 6 for an admin flow —
		// the contract has a separate alt 4 for admin WithdrawDisputed.
		for (const sellerRedeemer of [0, 5, 6]) {
			expect(getCardanoFeesBuyer(sellerRedeemer, 1_000_000n, V1)).toBe(0n);
			expect(getCardanoFeesBuyer(sellerRedeemer, 1_000_000n, V2)).toBe(0n);
		}
	});

	it('attributes 0 to buyer for unknown redeemer versions', () => {
		expect(getCardanoFeesBuyer(99, 1_000_000n, V1)).toBe(0n);
		expect(getCardanoFeesBuyer(99, 1_000_000n, V2)).toBe(0n);
	});
});

describe('checkPaymentAmountsMatch', () => {
	const TOKEN = 'abc123.deadbeef';
	// Above CONSTANTS.MIN_COLLATERAL_LOVELACE (1_435_230n) so the collateral
	// clears the lower bound and only the locked-lovelace bound is exercised.
	const COLLATERAL = 5_000_000n;

	it('rejects a token-only request whose collateral exceeds the locked lovelace', () => {
		// Regression: a buyer locks the min-utxo ADA + the requested tokens but
		// sets collateral_return_lovelace above the locked ADA. Every seller
		// spend path (`lovelace_of(input) >= collateral_return_lovelace`) would
		// then abort forever, so tx-sync must reject the UTxO instead of adopting
		// the poisoned datum and letting the seller work for free.
		const expected = [{ unit: TOKEN, amount: 100n }];
		const actual = [
			{ unit: 'lovelace', quantity: '3000000' }, // 3 ADA locked < 5 ADA collateral
			{ unit: TOKEN, quantity: '100' },
		];
		expect(checkPaymentAmountsMatch(expected, actual, COLLATERAL)).toBe(false);
	});

	it('accepts a token-only request whose collateral fits within the locked lovelace', () => {
		const expected = [{ unit: TOKEN, amount: 100n }];
		const actual = [
			{ unit: 'lovelace', quantity: '6000000' }, // 6 ADA locked >= 5 ADA collateral
			{ unit: TOKEN, quantity: '100' },
		];
		expect(checkPaymentAmountsMatch(expected, actual, COLLATERAL)).toBe(true);
	});

	it('accepts a token-only request when collateral exactly equals the locked lovelace', () => {
		const expected = [{ unit: TOKEN, amount: 100n }];
		const actual = [
			{ unit: 'lovelace', quantity: '5000000' }, // 5 ADA locked == 5 ADA collateral
			{ unit: TOKEN, quantity: '100' },
		];
		expect(checkPaymentAmountsMatch(expected, actual, COLLATERAL)).toBe(true);
	});

	it('still bounds collateral for ADA-inclusive requests (unchanged behaviour)', () => {
		const expected = [
			{ unit: '', amount: 1_000_000n },
			{ unit: TOKEN, amount: 100n },
		];
		const actual = [
			{ unit: 'lovelace', quantity: '3000000' }, // 3 ADA locked < 5 ADA collateral
			{ unit: TOKEN, quantity: '100' },
		];
		expect(checkPaymentAmountsMatch(expected, actual, COLLATERAL)).toBe(false);
	});

	it('accepts a matching ADA-inclusive request with sufficient lovelace', () => {
		const expected = [
			{ unit: '', amount: 1_000_000n },
			{ unit: TOKEN, amount: 100n },
		];
		const actual = [
			{ unit: 'lovelace', quantity: '7000000' }, // covers 1 ADA payment + 5 ADA collateral
			{ unit: TOKEN, quantity: '100' },
		];
		expect(checkPaymentAmountsMatch(expected, actual, COLLATERAL)).toBe(true);
	});

	it('rejects duplicate ADA requests when the total exceeds the output after collateral', () => {
		const expected = [
			{ unit: '', amount: 6_000_000n },
			{ unit: 'lovelace', amount: 6_000_000n },
		];
		const actual = [{ unit: 'lovelace', quantity: '13000000' }];
		expect(checkPaymentAmountsMatch(expected, actual, COLLATERAL)).toBe(false);
	});

	it('sums duplicate ADA output rows before comparing the requested amount', () => {
		const expected = [{ unit: '', amount: 10_000_000n }];
		const actual = [
			{ unit: '', quantity: '4000000' },
			{ unit: 'lovelace', quantity: '6000000' },
		];
		expect(checkPaymentAmountsMatch(expected, actual, 0n)).toBe(true);
	});

	it('rejects duplicate token requests when their total exceeds the output', () => {
		const expected = [
			{ unit: TOKEN, amount: 5n },
			{ unit: TOKEN, amount: 5n },
		];
		const actual = [{ unit: TOKEN, quantity: '5' }];
		expect(checkPaymentAmountsMatch(expected, actual, 0n)).toBe(false);
	});

	it('sums token output rows using the canonical asset unit', () => {
		const expected = [{ unit: TOKEN.toUpperCase(), amount: 10n }];
		const actual = [
			{ unit: TOKEN, quantity: '4' },
			{ unit: TOKEN.toUpperCase(), quantity: '6' },
		];
		expect(checkPaymentAmountsMatch(expected, actual, 0n)).toBe(true);
	});

	it('does not change the requested or locked amount rows', () => {
		const expected = [{ unit: 'lovelace', amount: 1_000_000n }];
		const actual = [{ unit: 'lovelace', quantity: '1000000' }];
		expect(checkPaymentAmountsMatch(expected, actual, 0n)).toBe(true);
		expect(expected).toEqual([{ unit: 'lovelace', amount: 1_000_000n }]);
		expect(actual).toEqual([{ unit: 'lovelace', quantity: '1000000' }]);
	});

	it('rejects negative collateral and sub-minimum collateral', () => {
		const expected = [{ unit: TOKEN, amount: 100n }];
		const actual = [
			{ unit: 'lovelace', quantity: '6000000' },
			{ unit: TOKEN, quantity: '100' },
		];
		expect(checkPaymentAmountsMatch(expected, actual, -1n)).toBe(false);
		expect(checkPaymentAmountsMatch(expected, actual, 1n)).toBe(false);
	});
});

describe('redeemerToOnChainState', () => {
	const noContract = null;
	const valueMatches = true;

	it('Withdraw (0) → Withdrawn', () => {
		expect(redeemerToOnChainState(0, noContract, valueMatches)).toBe(OnChainState.Withdrawn);
	});

	describe('RequestRefund (1)', () => {
		it('maps to RefundRequested when no result hash present', () => {
			expect(
				redeemerToOnChainState(1, { resultHash: null, state: SmartContractState.RefundRequested }, valueMatches),
			).toBe(OnChainState.RefundRequested);
		});

		it('maps to RefundRequested when result hash is empty string', () => {
			expect(
				redeemerToOnChainState(1, { resultHash: '', state: SmartContractState.RefundRequested }, valueMatches),
			).toBe(OnChainState.RefundRequested);
		});

		it('maps to Disputed when result hash is non-empty (result already submitted then refund-requested)', () => {
			expect(
				redeemerToOnChainState(1, { resultHash: 'abc123', state: SmartContractState.Disputed }, valueMatches),
			).toBe(OnChainState.Disputed);
		});
	});

	describe('AuthorizeWithdrawal / CancelRefund (2)', () => {
		it('maps to WithdrawAuthorized when new state is WithdrawAuthorized', () => {
			expect(
				redeemerToOnChainState(2, { resultHash: 'abc', state: SmartContractState.WithdrawAuthorized }, valueMatches),
			).toBe(OnChainState.WithdrawAuthorized);
		});

		it('maps to Disputed when cancel-refund leaves state=Disputed with a result hash', () => {
			expect(redeemerToOnChainState(2, { resultHash: 'abc', state: SmartContractState.Disputed }, valueMatches)).toBe(
				OnChainState.Disputed,
			);
		});

		it('maps to ResultSubmitted when cancel-refund leaves state=ResultSubmitted', () => {
			expect(
				redeemerToOnChainState(2, { resultHash: 'abc', state: SmartContractState.ResultSubmitted }, valueMatches),
			).toBe(OnChainState.ResultSubmitted);
		});

		it('maps to FundsLocked on cancel-refund without result hash when values match', () => {
			expect(redeemerToOnChainState(2, { resultHash: null, state: SmartContractState.FundsLocked }, valueMatches)).toBe(
				OnChainState.FundsLocked,
			);
		});

		it('maps to FundsOrDatumInvalid on cancel-refund without result hash when values mismatch (state-change attack defence)', () => {
			expect(redeemerToOnChainState(2, { resultHash: null, state: SmartContractState.FundsLocked }, false)).toBe(
				OnChainState.FundsOrDatumInvalid,
			);
		});
	});

	it('WithdrawRefund (3) → RefundWithdrawn', () => {
		expect(redeemerToOnChainState(3, noContract, valueMatches)).toBe(OnChainState.RefundWithdrawn);
	});

	it('WithdrawDisputed (4) → DisputedWithdrawn', () => {
		expect(redeemerToOnChainState(4, noContract, valueMatches)).toBe(OnChainState.DisputedWithdrawn);
	});

	describe('SubmitResult (5)', () => {
		it('maps to ResultSubmitted when new state is ResultSubmitted', () => {
			expect(
				redeemerToOnChainState(5, { resultHash: 'abc', state: SmartContractState.ResultSubmitted }, valueMatches),
			).toBe(OnChainState.ResultSubmitted);
		});

		it('maps to Disputed when SubmitResult races a RefundRequested (state stays Disputed)', () => {
			expect(redeemerToOnChainState(5, { resultHash: 'abc', state: SmartContractState.Disputed }, valueMatches)).toBe(
				OnChainState.Disputed,
			);
		});

		it('maps to Disputed when SubmitResult is performed on a RefundRequested input', () => {
			// State transition for the Disputed branch of submitResult — see
			// determineNewContractState in submit-result/service.ts.
			expect(
				redeemerToOnChainState(5, { resultHash: 'abc', state: SmartContractState.RefundRequested }, valueMatches),
			).toBe(OnChainState.Disputed);
		});
	});

	describe('AuthorizeRefund (6)', () => {
		it('maps to RefundAuthorized when new state is RefundAuthorized', () => {
			expect(
				redeemerToOnChainState(6, { resultHash: null, state: SmartContractState.RefundAuthorized }, valueMatches),
			).toBe(OnChainState.RefundAuthorized);
		});

		it('falls back to RefundRequested when state field is anything else', () => {
			expect(
				redeemerToOnChainState(6, { resultHash: null, state: SmartContractState.RefundRequested }, valueMatches),
			).toBe(OnChainState.RefundRequested);
		});
	});

	it('returns null for unknown redeemer versions', () => {
		expect(redeemerToOnChainState(99, noContract, valueMatches)).toBeNull();
	});
});

describe('extractOnChainTransactionData', () => {
	const contract = { smartContractAddress: 'addr_test1escrow', network: Network.Preprod, paymentSourceType: V2 };
	const escrowOutput = { address: contract.smartContractAddress, inline_datum: 'd87980', reference_script_hash: null };
	const walletInput = { address: 'addr_test1smartwallet', inline_datum: 'd87980', reference_script_hash: null };
	/** Only the fields the classifier reads before it decodes datums. */
	const txWith = (inputs: object[], hasRedeemers: boolean) =>
		({
			utxos: { inputs, outputs: [escrowOutput] },
			transaction: { witness_set: () => ({ redeemers: () => (hasRedeemers ? { len: () => 1 } : undefined) }) },
		}) as unknown as Parameters<typeof extractOnChainTransactionData>[0];

	it('reads a plain lock with no redeemers as Initial', () => {
		expect(extractOnChainTransactionData(txWith([], false), contract)).toEqual({
			type: 'Initial',
			valueOutputs: [escrowOutput],
		});
	});

	it('reads a guarded lock, which spends the smart wallet with a redeemer, as Initial', () => {
		// The redeemer belongs to the smart wallet script, not the escrow.
		expect(extractOnChainTransactionData(txWith([walletInput], true), contract)).toEqual({
			type: 'Initial',
			valueOutputs: [escrowOutput],
		});
	});

	it('still refuses a contract spend without a redeemer', () => {
		const escrowInput = { ...walletInput, address: contract.smartContractAddress };
		expect(extractOnChainTransactionData(txWith([escrowInput], false), contract)).toEqual({
			type: 'Invalid',
			error: 'Smart Contract redeemer invalid',
		});
	});
});
