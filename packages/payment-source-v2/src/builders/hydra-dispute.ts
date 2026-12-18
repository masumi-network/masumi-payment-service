import {
	DEFAULT_V1_COST_MODEL_LIST,
	DEFAULT_V2_COST_MODEL_LIST,
	MeshTxBuilder,
	type UTxO,
	type PlutusScript,
	type BlockfrostProvider,
} from '@meshsdk/core';
import { type Decision, decisionPayouts, payoutMap } from '@/services/dispute-disclosure/decision';

export { asV2Provider } from '../services/provider-cast';

// Zero-fee head spend. The sole ordinary input is the disputed escrow.
// The submitter supplies collateral only, and receives any signed residual.
export async function buildHydraDispute(args: {
	provider: BlockfrostProvider;
	costModels: { PlutusV1?: number[]; PlutusV2?: number[]; PlutusV3?: number[] };
	script: PlutusScript;
	escrow: UTxO;
	collateral: UTxO;
	decision: Decision;
	buyerAddress: string;
	sellerAddress: string;
	invalidBefore: number;
	invalidAfter: number;
}) {
	const { provider, escrow, collateral, decision, script } = args;
	const { txHash, outputIndex } = decision.ownRef;
	if (txHash !== escrow.input.txHash || outputIndex !== escrow.input.outputIndex)
		throw new Error('Stale dispute reference');
	const params = await provider.fetchProtocolParameters(Number.NaN);
	const builder = new MeshTxBuilder({ isHydra: true, fetcher: provider });
	const signatures = decision.adminSignatures.map((s) => ({
		alternative: 0,
		fields: [s.verificationKey, s.protectedHeaders, s.signature],
	}));
	const redeemer = {
		alternative: 4,
		fields: [payoutMap(decision.buyerValue), payoutMap(decision.sellerValue), signatures],
	};
	builder
		.protocolParams(params)
		.setFee('0')
		.spendingPlutusScript(script.version)
		.txIn(txHash, outputIndex, escrow.output.amount, escrow.output.address, 0)
		.txInScript(script.code)
		.txInRedeemerValue(redeemer, 'Mesh', { mem: Number(params.maxTxExMem), steps: Number(params.maxTxExSteps) })
		.txInInlineDatumPresent()
		.txInCollateral(
			collateral.input.txHash,
			collateral.input.outputIndex,
			collateral.output.amount,
			collateral.output.address,
		)
		.setTotalCollateral('0');
	const { PlutusV1, PlutusV2, PlutusV3 } = args.costModels;
	if (!PlutusV3?.length) throw new Error('Missing head Plutus V3 cost model');
	builder.setCostModels([PlutusV1 ?? DEFAULT_V1_COST_MODEL_LIST, PlutusV2 ?? DEFAULT_V2_COST_MODEL_LIST, PlutusV3]);
	const remaining = new Map(escrow.output.amount.map(({ unit, quantity }) => [unit || 'lovelace', BigInt(quantity)]));
	const payouts = decisionPayouts(decision);
	const outputs = [
		{ address: args.buyerAddress, values: payouts.buyer },
		{ address: args.sellerAddress, values: payouts.seller },
	];
	for (const { values } of outputs) {
		for (const value of values) {
			const unit = value.unit || 'lovelace';
			const left = (remaining.get(unit) ?? 0n) - value.amount;
			if (left < 0n) throw new Error('Signed payout exceeds escrow');
			remaining.set(unit, left);
		}
	}
	// Include any residual paid to a party in its tagged total. If the wallet
	// uses a separate return address, its relay reward is ordinary change.
	const relayer = outputs.find((o) => o.address === collateral.output.address);
	const change = [];
	for (const [unit, amount] of remaining) {
		if (!amount) continue;
		if (!relayer) {
			change.push({ unit, quantity: amount.toString() });
			continue;
		}
		const existing = relayer.values.find((v) => (v.unit || 'lovelace') === unit);
		if (existing) existing.amount += amount;
		else relayer.values.push({ unit, amount });
	}
	for (const { address, values } of outputs) {
		if (!values.length) continue;
		builder
			.txOut(
				address,
				values.map((v) => ({ unit: v.unit || 'lovelace', quantity: v.amount.toString() })),
			)
			.txOutInlineDatumValue({ alternative: 0, fields: [txHash, outputIndex] });
	}
	// Mesh's automatic selector requires a change input even for an exactly
	// balanced full refund. Account for every asset before serializing directly.
	if (change.length) builder.txOut(collateral.output.address, change);
	return builder
		.changeAddress(collateral.output.address)
		.invalidBefore(args.invalidBefore)
		.invalidHereafter(args.invalidAfter)
		.completeSync();
}
