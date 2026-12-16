import { randomUUID } from 'node:crypto';
import { GuardedHydraTransferDirection } from '@/generated/prisma/client';
import { logger } from '@masumi/payment-core/logger';
// V2 mesh line: the guarded builder and its signer must never mix with the root (V1) provider or wallet.
import { MeshWallet, resolveTxHash } from '@meshsdk/core';
import { convertNetwork, convertNetworkToId } from '@/utils/converter/network-convert';
import { decrypt } from '@/utils/security/encryption';
import { getCachedBlockfrostProvider, withMeshCostModelLock } from '@/utils/mesh-cost-model-sync';
import { asV2Provider } from '../../provider-cast';
import {
	CosignTransportError,
	mergeCosignWitnesses,
	requestCosign,
	type CosignIntent,
} from '../../../smart-wallet/cosign-client';
import {
	buildGuardedLockTx,
	GuardedContinuingOutputTooSmallError,
	GuardedTxTooLargeError,
	type GuardedLockBuild,
	type GuardedLockOutput,
} from '../../../smart-wallet/guarded-lock-builder';
import { cosignerKeyHashes } from '../../../smart-wallet/wallet';
import {
	fetchWalletUtxo,
	GuardedWalletNotOnL1Error,
	loadSmartWalletScript,
	readWalletDatum,
} from '../../../smart-wallet/wallet-lifecycle';
import {
	batchLockDatum,
	recordBatchPresubmit,
	submitBatchTx,
	type BatchedRequest,
	type BatchPairingOutcome,
	type PaymentSourceWithWallets,
	type WalletPairing,
} from './execute-batch';
import { classifyCosignResult, type CosignDisposition, type CosignOutcome } from './cosign-disposition';
import { cosignIntentFor, guardedLockValue, recordCosignDispositionsFor } from './guarded-cosign-purchase';
import { cosignConfigOrNull } from './cosign-config';
import { hasOpenGuardedMove } from './guarded-open-move';

/** One rebuild with the admitted set per tick; a second denial goes back to the queue. */
const MAX_COSIGN_REBUILDS = 1;

function lockOutputOf(walletPairing: WalletPairing, request: BatchedRequest, governedAsset: string): GuardedLockOutput {
	return {
		address: walletPairing.scriptAddress,
		amount: guardedLockValue(request.paymentRequest, governedAsset).amount,
		datum: batchLockDatum(walletPairing, request).value,
	};
}

function intentOf(request: BatchedRequest, outputIndex: number, governedAsset: string): CosignIntent {
	const { governedAmount } = guardedLockValue(request.paymentRequest, governedAsset);
	return cosignIntentFor(request.paymentRequest, outputIndex, governedAsset, governedAmount);
}

async function recordCosignDispositions(requests: BatchedRequest[], refused: Map<string, CosignDisposition>) {
	await recordCosignDispositionsFor(
		requests.map((request) => request.paymentRequest),
		refused,
	);
}

/**
 * Lock a batch from a guarded smart wallet: build the AgentSpend, ask the
 * Exchain quorum to co-sign, then submit through the same pre-submit and
 * submit steps as a plain batch.
 *
 * The quorum is asked BEFORE the purchases move to the shared Transaction row.
 * A refusal therefore leaves them untouched, and each gets its own disposition.
 * Without the quorum's witnesses the transaction cannot land on chain, so
 * there is never an unguarded fallback.
 */
export async function executeGuardedBatch(
	walletPairing: WalletPairing,
	paymentContract: PaymentSourceWithWallets,
): Promise<BatchPairingOutcome> {
	const walletId = walletPairing.walletId;
	const sharedTxId = walletPairing.placeholderTransactionId;
	const guarded = walletPairing.guarded;
	const refuseAll = async (disposition: CosignDisposition): Promise<BatchPairingOutcome> => {
		const requestIds = walletPairing.batchedRequests.map((request) => request.paymentRequest.id);
		await recordCosignDispositions(
			walletPairing.batchedRequests,
			new Map(requestIds.map((requestId) => [requestId, disposition])),
		);
		walletPairing.batchedRequests = [];
		return { status: 'cosign-refused', walletId, sharedTxId, requestIds };
	};
	const preSubmitFailed = (error: unknown): BatchPairingOutcome => ({
		status: 'pre-submit-failed',
		walletId,
		sharedTxId,
		requestIds: walletPairing.batchedRequests.map((request) => request.paymentRequest.id),
		error,
	});

	if (guarded == null) return preSubmitFailed(new Error('executeGuardedBatch called for a plain wallet'));
	const cosignConfig = cosignConfigOrNull();
	if (cosignConfig == null) {
		return refuseAll({ kind: 'retry', note: 'Exchain co-signing is not configured on this node; retrying' });
	}
	const network = convertNetwork(paymentContract.network);
	const script = loadSmartWalletScript({
		ownerAddress: guarded.ownerAddress,
		quorumVkhs: guarded.quorumVkhs,
		threshold: guarded.threshold,
		network,
	});
	if (script.address !== guarded.scriptAddress || script.policyId !== guarded.policyId) {
		return refuseAll({
			kind: 'manual',
			policy: false,
			note: 'The guarded wallet script no longer matches its attach record; detach and attach it again',
		});
	}
	// The owner may be signing a deposit of the current wallet UTxO; spending it now would void that deposit.
	if (await hasOpenGuardedMove({ id: guarded.id }, GuardedHydraTransferDirection.Deposit)) {
		return refuseAll({
			kind: 'retry',
			note: 'A deposit of the guarded wallet into a Hydra head is in flight; retrying',
		});
	}
	const cosignerVkhs = cosignerKeyHashes(guarded, script.owner);
	const rpcApiKey = paymentContract.PaymentSourceConfig.rpcProviderApiKey;
	const hotWallet = paymentContract.HotWallets.find((candidate) => candidate.id === walletId);
	if (hotWallet == null) return preSubmitFailed(new Error(`hot wallet ${walletId} is not in this payment source`));
	const provider = asV2Provider(getCachedBlockfrostProvider(rpcApiKey));
	const agent = new MeshWallet({
		networkId: convertNetworkToId(paymentContract.network),
		fetcher: provider,
		submitter: provider,
		key: { type: 'mnemonic', words: decrypt(hotWallet.Secret.encryptedMnemonic).split(' ') },
	});
	const batchId = randomUUID();
	let rebuilds = 0;

	for (;;) {
		const batched = walletPairing.batchedRequests;
		if (batched.length === 0) return { status: 'cosign-refused', walletId, sharedTxId, requestIds: [] };
		const requestIds = batched.map((request) => request.paymentRequest.id);

		let built: GuardedLockBuild;
		let walletUtxoRef: string;
		try {
			const walletUtxo = await fetchWalletUtxo(provider, script, guarded.stateTokenName);
			const agentUtxos = await agent.getUtxos();
			walletUtxoRef = `${walletUtxo.input.txHash}#${walletUtxo.input.outputIndex}`;
			const minPayByTime = batched.reduce<bigint>(
				(min, request) => (request.paymentRequest.payByTime! < min ? request.paymentRequest.payByTime! : min),
				batched[0].paymentRequest.payByTime!,
			);
			// Same lock as the plain path: the builder syncs mesh's process-global cost models.
			built = await withMeshCostModelLock(rpcApiKey, () =>
				buildGuardedLockTx({
					provider,
					rpcApiKey,
					network,
					wallet: { scriptCode: script.scriptCode, address: script.address },
					walletUtxo,
					walletDatum: readWalletDatum(walletUtxo),
					agentAddress: walletPairing.changeAddress,
					agentUtxos,
					cosignerVkhs,
					locks: batched.map((request) => lockOutputOf(walletPairing, request, guarded.governedAsset)),
					constrainAfterMs: minPayByTime,
				}),
			);
		} catch (error) {
			// In a Hydra head or moving there: the L2 pass serves these purchases, so they wait in the queue.
			if (error instanceof GuardedWalletNotOnL1Error) {
				return refuseAll({
					kind: 'retry',
					note: 'The guarded wallet is not on L1 (in a Hydra head or moving); retrying',
				});
			}
			// Both shrink with the batch: fewer locks mean a smaller body and more left in the wallet.
			const shrinkNote =
				error instanceof GuardedTxTooLargeError
					? 'Guarded batch too large; retrying'
					: error instanceof GuardedContinuingOutputTooSmallError
						? 'Guarded batch would leave the smart wallet below min-UTxO; retrying'
						: null;
			if (shrinkNote != null && batched.length > 1) {
				const dropped = batched[batched.length - 1];
				await recordCosignDispositions(
					[dropped],
					new Map([[dropped.paymentRequest.id, { kind: 'retry', note: shrinkNote }]]),
				);
				walletPairing.batchedRequests = batched.slice(0, -1);
				continue;
			}
			logger.warn('guarded batch build failed pre-broadcast', { walletId, requestIds, error });
			return preSubmitFailed(error);
		}

		let outcome: CosignOutcome;
		try {
			outcome = await requestCosign(cosignConfig, {
				unsignedTx: built.unsignedTx,
				batchId,
				walletUtxoRef,
				intents: batched.map((request, position) =>
					intentOf(request, built.lockOutputIndexes[position], guarded.governedAsset),
				),
				context: {
					nodeId: cosignConfig.nodeId,
					orgId: cosignConfig.orgId,
					submittedAt: new Date().toISOString(),
					walletAddress: script.address,
				},
			});
		} catch (error) {
			if (!(error instanceof CosignTransportError)) return preSubmitFailed(error);
			outcome = { transportError: error.message };
		}

		if ('httpStatus' in outcome && outcome.httpStatus === 409 && outcome.denied.alarm) {
			logger.error('Exchain raised an alarm on a guarded batch', {
				walletId,
				code: outcome.denied.denied,
				journalRef: outcome.denied.journalRef,
			});
		}
		const classification = classifyCosignResult(outcome, requestIds, rebuilds < MAX_COSIGN_REBUILDS);
		if (classification.kind === 'refused') {
			await recordCosignDispositions(batched, classification.refused);
			walletPairing.batchedRequests = [];
			logger.info('guarded batch not co-signed; purchases requeued or parked', { walletId, requestIds });
			return { status: 'cosign-refused', walletId, sharedTxId, requestIds };
		}
		if (classification.kind === 'rebuild') {
			await recordCosignDispositions(batched, classification.refused);
			const keep = new Set(classification.keep);
			walletPairing.batchedRequests = batched.filter((request) => keep.has(request.paymentRequest.id));
			rebuilds++;
			continue;
		}
		if (!('httpStatus' in outcome) || outcome.httpStatus !== 200) {
			return preSubmitFailed(new Error('co-sign classified as approved without an approval'));
		}

		let signedTx: string;
		try {
			const merged = mergeCosignWitnesses(
				built.unsignedTx,
				{ txHash: built.txHash, signerVkhs: cosignerVkhs },
				outcome.approved.witnessSetHex,
			);
			signedTx = await agent.signTx(merged, true);
			if (resolveTxHash(signedTx) !== built.txHash) throw new Error('the agent signature changed the frozen body');
		} catch (error) {
			return preSubmitFailed(error);
		}

		// The owner may have prepared a deposit of this UTxO while the quorum signed.
		if (await hasOpenGuardedMove({ id: guarded.id }, GuardedHydraTransferDirection.Deposit)) {
			return refuseAll({
				kind: 'retry',
				note: 'A deposit of the guarded wallet into a Hydra head is in flight; retrying',
			});
		}
		const presubmitTxId = await recordBatchPresubmit(walletPairing);
		return submitBatchTx({
			walletPairing,
			sharedTxId: presubmitTxId,
			signedTx,
			completeTx: built.unsignedTx,
			invalidAfter: built.validity.invalidAfter,
			requestIds,
		});
	}
}
