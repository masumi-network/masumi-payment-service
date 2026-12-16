import { jest } from '@jest/globals';
import type { UTxO } from '@meshsdk/core';
import {
	buildPreferringAdaOnlyInputs,
	getSpendableWalletUtxos,
	pickCollateralUtxo,
	preferAdaOnlyUtxos,
	rankCollateralCandidates,
	selectCollateralUtxo,
	sortAndLimitUtxos,
	sortUtxosByLovelaceDesc,
} from './index';

type AssetSpec = { unit: string; quantity: string };

function makeUtxo(opts: { txHash?: string; outputIndex?: number; amount: AssetSpec[] }): UTxO {
	return {
		input: {
			txHash: opts.txHash ?? `tx-${Math.random().toString(36).slice(2, 10)}`,
			outputIndex: opts.outputIndex ?? 0,
		},
		output: {
			address: 'addr_test1qrtest',
			amount: opts.amount,
		},
	};
}

const lovelace = (qty: string | number): AssetSpec => ({
	unit: 'lovelace',
	quantity: typeof qty === 'number' ? qty.toString() : qty,
});

const TOKEN_UNIT = 'aaaa.deadbeef';
const token = (qty: string | number): AssetSpec => ({
	unit: TOKEN_UNIT,
	quantity: typeof qty === 'number' ? qty.toString() : qty,
});

describe('sortAndLimitUtxos', () => {
	it('stops as soon as accumulated lovelace exceeds requiredLovelace (single large UTxO case)', () => {
		const utxos = [makeUtxo({ amount: [lovelace(10_000_000)] }), makeUtxo({ amount: [lovelace(5_000_000)] })];
		const result = sortAndLimitUtxos(utxos, 8_000_000);
		// First UTxO alone (10 ADA) covers the 8 ADA target, so the second
		// shouldn't get pulled in even though it's also a valid candidate.
		// Note the accumulator continues "until > requiredLovelace" so an
		// exactly-equal first UTxO would still grab a second — current
		// behavior is documented here.
		expect(result.length).toBeGreaterThanOrEqual(1);
		const total = result.reduce((sum, u) => sum + parseInt(u.output.amount[0].quantity), 0);
		expect(total).toBeGreaterThan(8_000_000);
	});

	it('handles a wallet fragmented into many small UTxOs (worst-case post-5ADA-floor removal)', () => {
		// The pre-V2 limitUtxos rejected every UTxO below 5 ADA. The fix dropped
		// that filter; this test pins the post-fix behaviour so a future
		// regression that re-introduces the floor would fail loudly.
		const utxos = Array.from({ length: 50 }, (_, i) => makeUtxo({ outputIndex: i, amount: [lovelace(1_500_000)] }));
		const result = sortAndLimitUtxos(utxos, 8_000_000);
		// 8 / 1.5 = 5.33, accumulator continues until > target, so it should
		// pick ~6 UTxOs (6 × 1.5M = 9M > 8M).
		expect(result.length).toBeGreaterThanOrEqual(5);
		expect(result.length).toBeLessThanOrEqual(7);
		const total = result.reduce((sum, u) => sum + parseInt(u.output.amount[0].quantity), 0);
		expect(total).toBeGreaterThan(8_000_000);
	});

	it('combines sub-5-ADA UTxOs when no single one meets the target (was the V2-batch bug)', () => {
		// Reproduces the exact CI failure shape: buyer wallet collapsed to a
		// single ~2 ADA change UTxO after V2 batch-payments. Before the fix
		// limitUtxos threw "No suitable UTXOs found" because the 5 ADA filter
		// emptied the candidate set. Now: at least returns what's available.
		const utxos = [makeUtxo({ amount: [lovelace(2_000_000)] })];
		const result = sortAndLimitUtxos(utxos, 8_000_000);
		// Insufficient for the target but we should NOT throw — return what we
		// have and let Mesh's downstream coin selection / build raise a clear
		// "insufficient funds" if it really cannot balance.
		expect(result.length).toBe(1);
		expect(parseInt(result[0].output.amount[0].quantity)).toBe(2_000_000);
	});

	it('prefers pure-lovelace UTxOs over mixed UTxOs via the bloat-asc sort', () => {
		// sortUtxosByBloatAsc orders by `amount.length` ascending — a pure-ADA
		// UTxO has 1 asset entry, a mixed one has 2+. This is the only thing
		// preventing the accumulator from gratuitously dragging native-token
		// UTxOs into a fee-input slot.
		const utxos = [
			makeUtxo({ outputIndex: 0, amount: [lovelace(3_000_000), token(100)] }),
			makeUtxo({ outputIndex: 1, amount: [lovelace(3_000_000)] }),
		];
		const result = sortAndLimitUtxos(utxos, 5_000_000);
		// Pure ADA UTxO sorts first, accumulator picks it first.
		expect(result[0].output.amount.length).toBe(1);
		expect(result[0].output.amount[0].unit).toBe('lovelace');
	});

	it('throws when every candidate has zero lovelace', () => {
		const utxos = [makeUtxo({ amount: [lovelace(0)] }), makeUtxo({ outputIndex: 1, amount: [lovelace(0)] })];
		expect(() => sortAndLimitUtxos(utxos, 8_000_000)).toThrow('No suitable UTXOs found');
	});

	it('throws on an empty utxo list', () => {
		expect(() => sortAndLimitUtxos([], 8_000_000)).toThrow('No suitable UTXOs found');
	});

	it('does not mutate the caller-provided utxo array', () => {
		// sortUtxosByBloatAsc internally uses .sort() which is in-place by default.
		// The function clones via .slice() first; this test pins that contract so a
		// future "just one less allocation" optimization can't re-introduce mutation.
		const utxos = [
			makeUtxo({ outputIndex: 0, amount: [lovelace(3_000_000), token(100)] }),
			makeUtxo({ outputIndex: 1, amount: [lovelace(3_000_000)] }),
			makeUtxo({ outputIndex: 2, amount: [lovelace(3_000_000), token(50), token(25)] }),
		];
		const before = utxos.map((u) => u.input.outputIndex);
		sortAndLimitUtxos(utxos, 5_000_000);
		expect(utxos.map((u) => u.input.outputIndex)).toEqual(before);
	});
});

describe('sortUtxosByLovelaceDesc', () => {
	it('sorts by lovelace descending and is non-mutating', () => {
		const utxos = [
			makeUtxo({ outputIndex: 0, amount: [lovelace(1_000_000)] }),
			makeUtxo({ outputIndex: 1, amount: [lovelace(5_000_000)] }),
			makeUtxo({ outputIndex: 2, amount: [lovelace(3_000_000)] }),
		];
		const before = utxos.map((u) => u.input.outputIndex);
		const result = sortUtxosByLovelaceDesc(utxos);
		expect(result.map((u) => parseInt(u.output.amount[0].quantity))).toEqual([5_000_000, 3_000_000, 1_000_000]);
		// Input order preserved (function should return a new array).
		expect(utxos.map((u) => u.input.outputIndex)).toEqual(before);
	});

	it('treats missing lovelace asset as 0', () => {
		const utxos = [
			makeUtxo({ outputIndex: 0, amount: [token(100)] }),
			makeUtxo({ outputIndex: 1, amount: [lovelace(5_000_000)] }),
		];
		const result = sortUtxosByLovelaceDesc(utxos);
		expect(parseInt(result[0].output.amount.find((a) => a.unit === 'lovelace')?.quantity ?? '0')).toBe(5_000_000);
	});
});

describe('registry inputs with token-carrying UTxOs', () => {
	it('keeps the largest input first for single mints that reuse it as collateral', () => {
		const mixed = makeUtxo({ txHash: 'agent-nft', amount: [lovelace(90_000_000), token(1)] });
		const small = makeUtxo({ txHash: 'ada', amount: [lovelace(1_000_000)] });
		const sorted = sortUtxosByLovelaceDesc([small, mixed]);

		expect(sorted[0]).toBe(mixed);
		// Batch mints choose collateral separately and can prefer the smaller input.
		expect(preferAdaOnlyUtxos(sorted)[0]).toBe(small);
	});

	it('uses the largest mixed input when there is no pure-ADA input', () => {
		const mixed = makeUtxo({ txHash: 'agent-nft', amount: [lovelace(90_000_000), token(1)] });
		expect(preferAdaOnlyUtxos(sortUtxosByLovelaceDesc([mixed]))[0]).toBe(mixed);
	});
});

describe('selectCollateralUtxo', () => {
	it('keeps the reported large ADA UTxO spendable by selecting the smaller qualifying collateral', () => {
		const small = makeUtxo({ txHash: 'small', amount: [lovelace(3_336_392)] });
		const collateral = makeUtxo({ txHash: 'collateral', amount: [lovelace(8_281_874)] });
		const large = makeUtxo({ txHash: 'large', amount: [lovelace(485_435_616)] });

		expect(selectCollateralUtxo([small, collateral, large]).input.txHash).toBe('collateral');
	});

	it('prefers pure ADA over a smaller mixed-asset collateral candidate', () => {
		const mixed = makeUtxo({
			txHash: 'mixed',
			amount: [lovelace(6_000_000), token(1)],
		});
		const pure = makeUtxo({ txHash: 'pure', amount: [lovelace(8_000_000)] });

		expect(selectCollateralUtxo([mixed, pure]).input.txHash).toBe('pure');
	});

	it('falls back to mixed-asset collateral when no pure-ADA candidate qualifies', () => {
		const largeMixed = makeUtxo({
			txHash: 'large-mixed',
			amount: [lovelace(12_000_000), token(1)],
		});
		const smallMixed = makeUtxo({
			txHash: 'small-mixed',
			amount: [lovelace(6_000_000), token(1)],
		});

		expect(selectCollateralUtxo([largeMixed, smallMixed]).input.txHash).toBe('small-mixed');
	});

	it('requires at least five ADA of collateral', () => {
		const dust = makeUtxo({ txHash: 'dust', amount: [lovelace(4_999_999)] });

		expect(() => selectCollateralUtxo([dust])).toThrow('Collateral UTxO not found with at least 5000000 lovelace');
	});
});

describe('getSpendableWalletUtxos', () => {
	it('keeps the collateral reserve out of the coin-selection candidates', () => {
		const collateral = makeUtxo({ txHash: 'collateral', amount: [lovelace(8_000_000)] });
		const utxos = [
			makeUtxo({ txHash: 'a', amount: [lovelace(10_000_000)] }),
			collateral,
			makeUtxo({ txHash: 'b', amount: [lovelace(20_000_000)] }),
		];

		expect(getSpendableWalletUtxos(utxos, collateral).map((utxo) => utxo.input.txHash)).toEqual(['a', 'b']);
	});

	it('matches the collateral on output index, not just tx hash', () => {
		const collateral = makeUtxo({ txHash: 'shared', outputIndex: 1, amount: [lovelace(8_000_000)] });
		const sibling = makeUtxo({ txHash: 'shared', outputIndex: 0, amount: [lovelace(9_000_000)] });

		expect(getSpendableWalletUtxos([sibling, collateral], collateral).map((utxo) => utxo.input.outputIndex)).toEqual([
			0,
		]);
	});

	it('falls back to the unfiltered set when the collateral is the only UTxO', () => {
		const collateral = makeUtxo({ txHash: 'collateral', amount: [lovelace(8_000_000)] });

		expect(getSpendableWalletUtxos([collateral], collateral)).toEqual([collateral]);
	});
});

describe('ADA-only fee inputs', () => {
	const tokenUtxo = makeUtxo({ txHash: 'agent-nft', amount: [lovelace(50_000_000), token(1)] });
	const adaUtxo = makeUtxo({ txHash: 'ada', amount: [lovelace(6_000_000)] });

	it('getSpendableWalletUtxos keeps a token UTxO out of the candidates when ADA-only ones exist', () => {
		const collateral = makeUtxo({ txHash: 'collateral', amount: [lovelace(8_000_000)] });

		expect(getSpendableWalletUtxos([collateral, tokenUtxo, adaUtxo], collateral)).toEqual([adaUtxo]);
	});

	it('getSpendableWalletUtxos still offers token UTxOs when no ADA-only UTxO is left', () => {
		const collateral = makeUtxo({ txHash: 'collateral', amount: [lovelace(8_000_000)] });

		expect(getSpendableWalletUtxos([collateral, tokenUtxo], collateral)).toEqual([tokenUtxo]);
	});

	it('preferAdaOnlyUtxos returns the same list when there is nothing to prefer', () => {
		const onlyTokens = [tokenUtxo];
		const onlyAda = [adaUtxo];

		expect(preferAdaOnlyUtxos(onlyTokens)).toBe(onlyTokens);
		expect(preferAdaOnlyUtxos(onlyAda)).toBe(onlyAda);
		expect(preferAdaOnlyUtxos([tokenUtxo, adaUtxo])).toEqual([adaUtxo]);
	});

	it('buildPreferringAdaOnlyInputs builds from the ADA-only UTxOs and does not retry on success', async () => {
		const build = jest.fn(async (utxos: UTxO[]) => `tx-${utxos.length}`);

		await expect(buildPreferringAdaOnlyInputs([tokenUtxo, adaUtxo], build)).resolves.toBe('tx-1');
		expect(build).toHaveBeenCalledTimes(1);
		expect(build).toHaveBeenCalledWith([adaUtxo]);
	});

	it('buildPreferringAdaOnlyInputs falls back to the whole wallet when ADA-only cannot build', async () => {
		const build = jest.fn(async (utxos: UTxO[]) => {
			if (utxos.length === 1) throw new Error('UTxO Balance Insufficient');
			return 'tx-all';
		});

		await expect(buildPreferringAdaOnlyInputs([tokenUtxo, adaUtxo], build)).resolves.toBe('tx-all');
		expect(build).toHaveBeenNthCalledWith(1, [adaUtxo]);
		expect(build).toHaveBeenNthCalledWith(2, [tokenUtxo, adaUtxo]);
	});

	it('buildPreferringAdaOnlyInputs builds once when the wallet has no token UTxO', async () => {
		const build = jest.fn(async () => {
			throw new Error('boom');
		});

		await expect(buildPreferringAdaOnlyInputs([adaUtxo], build)).rejects.toThrow('boom');
		expect(build).toHaveBeenCalledTimes(1);
	});

	it('buildPreferringAdaOnlyInputs surfaces the fallback attempt error when both attempts fail', async () => {
		const build = jest.fn(async (utxos: UTxO[]) => {
			throw new Error(utxos.length === 1 ? 'ada-only failed' : 'full wallet failed');
		});

		await expect(buildPreferringAdaOnlyInputs([tokenUtxo, adaUtxo], build)).rejects.toThrow('full wallet failed');
	});
});

describe('collateral selection determinism', () => {
	// Registry paths derive the MINTED ASSET NAME from the chosen UTxO, so an
	// unstable order across builds would change the asset name. These lock the
	// tie-breaks in place.
	it('sortUtxosByLovelaceDesc breaks equal-lovelace ties by txHash#index', () => {
		const a = makeUtxo({ txHash: 'aaaa', outputIndex: 1, amount: [lovelace(9_000_000)] });
		const b = makeUtxo({ txHash: 'bbbb', outputIndex: 0, amount: [lovelace(9_000_000)] });

		const forward = sortUtxosByLovelaceDesc([a, b]).map((u) => u.input.txHash);
		const reversed = sortUtxosByLovelaceDesc([b, a]).map((u) => u.input.txHash);

		expect(forward).toEqual(['aaaa', 'bbbb']);
		// Same result regardless of the order the provider returned them in.
		expect(reversed).toEqual(forward);
	});

	it('pickCollateralUtxo breaks equal-size ties deterministically', () => {
		const a = makeUtxo({ txHash: 'aaaa', outputIndex: 0, amount: [lovelace(6_000_000)] });
		const b = makeUtxo({ txHash: 'bbbb', outputIndex: 0, amount: [lovelace(6_000_000)] });

		expect(pickCollateralUtxo([a, b])?.input.txHash).toBe('aaaa');
		expect(pickCollateralUtxo([b, a])?.input.txHash).toBe('aaaa');
	});

	// Mixed collateral is VALID (Babbage/CIP-40 + collateral_return); pure ADA
	// is only preferred. A token-bearing UTxO must be selected, not rejected,
	// when it is the only qualifying candidate.
	it('selects a token-bearing UTxO when no pure-ADA candidate qualifies', () => {
		const mixed = makeUtxo({ txHash: 'mixed', amount: [lovelace(10_000_000), token(5)] });
		const dust = makeUtxo({ txHash: 'dust', amount: [lovelace(1_000_000)] });

		expect(pickCollateralUtxo([dust, mixed])?.input.txHash).toBe('mixed');
	});

	it('returns null instead of throwing when nothing qualifies', () => {
		const dust = makeUtxo({ txHash: 'dust', amount: [lovelace(1_000_000)] });

		expect(pickCollateralUtxo([dust])).toBeNull();
	});

	it('honours the exclusion list so a script input cannot become collateral', () => {
		const scriptInput = makeUtxo({ txHash: 'script', outputIndex: 2, amount: [lovelace(6_000_000)] });
		const wallet = makeUtxo({ txHash: 'wallet', outputIndex: 0, amount: [lovelace(7_000_000)] });

		const picked = pickCollateralUtxo([scriptInput, wallet], 5_000_000n, [scriptInput.input]);

		expect(picked?.input.txHash).toBe('wallet');
	});

	it('rankCollateralCandidates offers a usable second choice', () => {
		const first = makeUtxo({ txHash: 'first', amount: [lovelace(6_000_000)] });
		const second = makeUtxo({ txHash: 'second', amount: [lovelace(7_000_000)] });

		expect(rankCollateralCandidates([second, first]).map((u) => u.input.txHash)).toEqual(['first', 'second']);
	});

	it('treats a malformed lovelace quantity as zero rather than throwing', () => {
		const malformed = makeUtxo({ txHash: 'bad', amount: [{ unit: 'lovelace', quantity: 'not-a-number' }] });
		const good = makeUtxo({ txHash: 'good', amount: [lovelace(6_000_000)] });

		expect(() => pickCollateralUtxo([malformed, good])).not.toThrow();
		expect(pickCollateralUtxo([malformed, good])?.input.txHash).toBe('good');
	});
});
