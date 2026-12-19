import type { UTxO } from '@meshsdk/core';
import { HydraHead } from './head';
import { HydraNode } from './node';
import type { HydraFanoutRemainingUtxo } from './fanout-head-state';
import { HydraTransaction, HydraHeadEvent, HydraNodeEvent, HydraNodeConfig, StatusChangeData } from './types';
import { HydraTransportError } from './errors';

export class CustomHydraHead extends HydraHead<HydraNode> {
	private readonly _isMutationAllowed: () => boolean;

	constructor(nodeConfigs: HydraNodeConfig[], options: { isMutationAllowed?: () => boolean } = {}) {
		super(nodeConfigs);
		this._isMutationAllowed = options.isMutationAllowed ?? (() => true);

		this.initializeNodes(nodeConfigs);
		this.setupStatusChangeHandler();
	}

	private assertMutationAllowed(): void {
		if (!this._isMutationAllowed()) {
			throw new HydraTransportError('Hydra head is no longer admitted for mutating commands');
		}
	}

	protected initializeNodes(nodeConfigs: HydraNodeConfig[]): void {
		for (const nodeConfig of nodeConfigs) {
			const node = new HydraNode({
				httpUrl: nodeConfig.httpUrl,
				wsUrl: nodeConfig.wsUrl,
				expectedHeadId: nodeConfig.expectedHeadId,
				reconciledHistoryCursor: nodeConfig.reconciledHistoryCursor,
				snapshotVerificationKeys: nodeConfig.snapshotVerificationKeys,
				expectedNodeVerificationKey: nodeConfig.expectedNodeVerificationKey,
				trustLocalNodeSnapshotMetadata: nodeConfig.trustLocalNodeSnapshotMetadata,
				// Without this the node's WebSockets are built unauthenticated, and a
				// node behind a Hydra Host refuses the upgrade with a 401 — while the
				// HTTP probe that ran moments earlier succeeded, because it builds its
				// headers separately. Copying the config field by field is what made
				// that possible; the omission is invisible at the call site.
				authToken: nodeConfig.authToken,
				guardHostDestination: nodeConfig.guardHostDestination,
				computeSnapshotAccumulator: nodeConfig.computeSnapshotAccumulator,
				snapshotProtocol: nodeConfig.snapshotProtocol,
				persistVerifiedSnapshot: nodeConfig.persistVerifiedSnapshot,
			});
			this._nodes[nodeConfig.walletId] = node;
			this._connected[nodeConfig.walletId] = false;
		}
	}

	protected setupStatusChangeHandler(): void {
		this.mainNode.on(HydraNodeEvent.StatusChange, (data: StatusChangeData) => {
			this._status = data.status;
			this.emit(HydraHeadEvent.StatusChange, data);
		});
	}

	async init(timeoutMs?: number, dispatch?: () => Promise<void>): Promise<void> {
		this.assertMutationAllowed();
		if (!this.mainNodeConnected) {
			throw new Error('Main node not connected');
		}
		await this.mainNode.init(timeoutMs, dispatch);
	}

	async commit(
		utxos: UTxO[],
		/** Blueprint transaction CBOR (hex) for a script commit; null for a plain commit. */
		blueprintTx?: string | null,
		participant?: string | null,
	): Promise<HydraTransaction> {
		this.assertMutationAllowed();
		if (!participant) {
			participant = this.mainNodeName;
		}

		const node = this.getHydraNode(participant);
		if (!node) {
			throw new Error(`Participant ${participant} not found in node`);
		}

		return await node.commit(utxos, blueprintTx);
	}

	async close(): Promise<void> {
		this.assertMutationAllowed();
		await this.mainNode.close();
	}

	async fanout(): Promise<void> {
		this.assertMutationAllowed();
		await this.mainNode.fanout();
	}

	async partialFanout(selection: HydraFanoutRemainingUtxo): Promise<void> {
		this.assertMutationAllowed();
		await this.mainNode.partialFanout(selection);
	}

	async cardanoTransaction(transaction: HydraTransaction, participant?: string | null): Promise<unknown> {
		this.assertMutationAllowed();
		if (!participant) {
			participant = this.mainNodeName;
		}

		const node = this.getHydraNode(participant);
		if (!node) {
			throw new Error(`Participant ${participant} not found`);
		}
		return await node.cardanoTransaction(transaction);
	}

	async decommit(transaction: HydraTransaction, participant?: string | null): Promise<unknown> {
		this.assertMutationAllowed();
		if (!participant) {
			participant = this.mainNodeName;
		}

		const node = this.getHydraNode(participant);
		if (!node) {
			throw new Error(`Participant ${participant} not found`);
		}
		return await node.decommit(transaction);
	}

	async newTx(transaction: HydraTransaction, participant?: string | null): Promise<string> {
		this.assertMutationAllowed();
		if (!participant) {
			participant = this.mainNodeName;
		}

		const node = this.getHydraNode(participant);
		if (!node) {
			throw new Error(`Participant ${participant} not found`);
		}
		return await node.newTx(transaction);
	}

	async awaitTx(txHash: string, participant?: string | null): Promise<boolean> {
		if (!participant) {
			participant = this.mainNodeName;
		}

		const node = this.getHydraNode(participant);
		if (!node) {
			throw new Error(`Participant ${participant} not found`);
		}
		return await node.awaitTx(txHash);
	}
}
