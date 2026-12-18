import { type MeshWallet, SLOT_CONFIG_NETWORK, unixTimeToEnclosingSlot } from '@meshsdk/core';
import { type Network } from '@masumi/payment-core/db';
import { type getPaymentScriptFromPaymentSourceV2 } from '@masumi/payment-source-v2';
import { asV2Provider, buildHydraDispute } from '@masumi/payment-source-v2/builders/hydra-dispute';
import createHttpError from 'http-errors';
import { getHydraConnectionManager } from '@/services/hydra-connection-manager/hydra-connection-manager.service';
import { createTxWindow } from '@/services/shared/tx-window';
import { convertNetwork } from '@/utils/converter/network-convert';
import { type HydraL2WindowOptions, resolveHydraL2WindowOptions } from '@/utils/hydra/l2-slot-context';
import { pickCollateralUtxo } from '@/utils/utxo';
import { type Decision } from './decision';
import { type confirmedDispute } from './observation';

export function disputeWindow(network: 'preprod' | 'mainnet', options: HydraL2WindowOptions, unlock: bigint) {
	if (options.nowMs == null) throw createHttpError(409, 'Waiting for the Hydra head clock');
	const window = createTxWindow(network, { ...options, constrainBeforeMs: unlock });
	// The contract requires a finite lower bound. The first valid slot starts
	// after the slot containing unlock, even when the head has reached unlock in ms.
	const current = unixTimeToEnclosingSlot(options.nowMs, options.slotConfig ?? SLOT_CONFIG_NETWORK[network]);
	if (window.invalidBefore < 1 || current < window.invalidBefore)
		throw createHttpError(409, 'Waiting for the first valid Hydra settlement slot');
	return window;
}

export async function relayDecision(args: {
	network: Network;
	wallet: MeshWallet;
	walletAddress: string;
	script: Awaited<ReturnType<typeof getPaymentScriptFromPaymentSourceV2>>['script'];
	observed: Awaited<ReturnType<typeof confirmedDispute>>;
	decision: Decision;
}) {
	const {
		wallet,
		walletAddress,
		decision,
		script,
		observed: { headId, decoded, utxo },
	} = args;
	const provider = getHydraConnectionManager().getProvider(headId);
	if (!provider) throw createHttpError(409, 'Hydra provider unavailable');
	const network = convertNetwork(args.network);
	const { invalidBefore, invalidAfter } = disputeWindow(
		network,
		resolveHydraL2WindowOptions(provider),
		decoded.externalDisputeUnlockTime,
	);
	const available = provider.spendableUTxOs(await provider.fetchAddressUTxOs(walletAddress));
	const collateral = pickCollateralUtxo(
		available.filter((u) => u.output.address === walletAddress),
		5_000_000n,
	);
	if (!collateral) throw createHttpError(409, 'Relayer needs a collateral UTxO of at least 5 ADA in this head');
	const models = await provider.fetchRawCostModels();

	const unsigned = await buildHydraDispute({
		provider: asV2Provider(provider),
		script,
		costModels: models,
		collateral,
		decision,
		escrow: {
			input: { txHash: utxo.txHash, outputIndex: utxo.outputIndex },
			output: { address: utxo.address, amount: utxo.amount, plutusData: utxo.inlineDatum },
		},
		buyerAddress: decoded.buyerReturnAddress ?? decoded.buyerAddress,
		sellerAddress: decoded.sellerReturnAddress ?? decoded.sellerAddress,
		invalidBefore,
		invalidAfter,
	});
	const signed = await wallet.signTx(unsigned);
	// No local state transition or ordinary wallet inputs to reserve. Only the
	// independently verified head observation can mark this request settled.
	return await provider.submitTx(signed);
}
