import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Mock } from 'jest-mock';
import {
	AssetName,
	Assets,
	BigInt as CInt,
	BigNum,
	ConstrPlutusData,
	Credential,
	Ed25519KeyHashes,
	EnterpriseAddress,
	FixedTransaction,
	make_vkey_witness,
	MultiAsset,
	PlutusData,
	PlutusList,
	PrivateKey,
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
	Vkeywitnesses,
} from '@emurgo/cardano-serialization-lib-nodejs';
import { deserializeDatum, SLOT_CONFIG_NETWORK } from '@meshsdk/core';
import {
	HydraHeadStatus,
	Network,
	OnChainState,
	PaymentAction,
	PaymentSourceType,
	PurchasingAction,
	TransactionLayer,
	TransactionStatus,
} from '@/generated/prisma/client';

type AnyMock = Mock<(...args: any[]) => any>;
const purchaseFind = jest.fn() as AnyMock;
const paymentFind = jest.fn() as AnyMock;
const headFind = jest.fn() as AnyMock;
const currentOutput = jest.fn() as AnyMock;
const confirmedTransaction = jest.fn() as AnyMock;
const node = {
	hasVerifiedPinnedSessions: true,
	confirmedTransactionHistoryReady: true,
	verifiedSnapshotNumber: 3n,
	l2MintCheck: { unburnedUnits: new Set<string>(), verifiedOutputs: new Map<string, string>() },
	getVerifiedCurrentOutput: (reference: string, expected: bigint) =>
		expected === node.verifiedSnapshotNumber ? currentOutput(reference) : null,
	getConfirmedTransaction: confirmedTransaction,
};
jest.unstable_mockModule('@masumi/payment-core/db', () => ({
	prisma: {
		purchaseRequest: { findUnique: purchaseFind },
		paymentRequest: { findUnique: paymentFind },
		hydraHead: { findUnique: headFind },
	},
}));
jest.unstable_mockModule('@/services/hydra-connection-manager/hydra-connection-manager.service', () => ({
	getHydraConnectionManager: () => ({ flushHeadStatus: async () => {}, getNode: () => node }),
}));
const { decodeV2ContractDatum } = await import('@/utils/converter/string-datum-convert');
const { serializeCardanoTransactionOutput } = await import('@/lib/hydra/hydra/snapshot-verification');
const { validateHydraRepair } = await import('./hydra-validation');

function constr(alternative: number, fields: PlutusData[] = []) {
	const list = PlutusList.new();
	fields.forEach((field) => list.add(field));
	return PlutusData.new_constr_plutus_data(ConstrPlutusData.new(BigNum.from_str(String(alternative)), list));
}
const bytes = (hex: string) => PlutusData.new_bytes(Buffer.from(hex, 'hex'));
const int = (value: bigint) => PlutusData.new_integer(CInt.from_str(value.toString()));

function fixture() {
	const buyerKey = PrivateKey.from_normal_bytes(new Uint8Array(32).fill(1));
	const sellerKey = PrivateKey.from_normal_bytes(new Uint8Array(32).fill(2));
	const buyerHash = buyerKey.to_public().hash();
	const sellerHash = sellerKey.to_public().hash();
	const address = (hash: typeof buyerHash) =>
		EnterpriseAddress.new(1, Credential.from_keyhash(hash)).to_address().to_bech32();
	const buyer = { walletVkey: buyerHash.to_hex(), walletAddress: address(buyerHash), paymentSourceId: 'source' };
	const seller = { walletVkey: sellerHash.to_hex(), walletAddress: address(sellerHash), paymentSourceId: 'source' };
	const addressDatum = (hash: typeof buyerHash) => constr(0, [constr(0, [bytes(hash.to_hex())]), constr(1)]);
	const zeroTime = BigInt(SLOT_CONFIG_NETWORK.mainnet.zeroTime);
	const zeroSlot = SLOT_CONFIG_NETWORK.mainnet.zeroSlot;
	const cooldownTime = 10_000;
	const payBy = zeroTime + 200_000n;
	const submitResultTime = payBy + 100_000n;
	const unlockTime = payBy + 200_000n;
	const externalDisputeUnlockTime = payBy + 300_000n;

	const makeDatum = (opts: {
		state: number;
		resultHashHex?: string;
		buyerCooldownTime?: bigint;
		sellerCooldownTime?: bigint;
	}) =>
		constr(0, [
			addressDatum(buyerHash),
			constr(1),
			addressDatum(sellerHash),
			constr(1),
			bytes('aa'),
			bytes('bb'),
			bytes('cc'),
			bytes('dd'),
			bytes('ee'),
			int(4460850n),
			bytes('ff'),
			bytes(opts.resultHashHex ?? ''),
			int(payBy),
			int(submitResultTime),
			int(unlockTime),
			int(externalDisputeUnlockTime),
			int(opts.sellerCooldownTime ?? 0n),
			int(opts.buyerCooldownTime ?? 0n),
			constr(opts.state),
		]);

	const policy = ScriptHash.from_bytes(new Uint8Array(28).fill(3));
	const asset = AssetName.new(Buffer.from('0014df105553444d', 'hex'));
	const escrow = EnterpriseAddress.new(
		1,
		Credential.from_scripthash(ScriptHash.from_bytes(new Uint8Array(28).fill(4))),
	).to_address();

	const makeEscrowValue = (tokenQuantity = '900000', lovelace = '4460850') => {
		const assets = Assets.new();
		assets.insert(asset, BigNum.from_str(tokenQuantity));
		const multiasset = MultiAsset.new();
		multiasset.insert(policy, assets);
		return Value.new_with_assets(BigNum.from_str(lovelace), multiasset);
	};

	const buildSignedTx = (opts: {
		input?: { txHash: string; outputIndex: number };
		datum: PlutusData;
		value?: Value;
		validityStartSlot?: number;
		ttlSlot: number;
		signerKey?: PrivateKey;
		requiredSignerHash?: typeof buyerHash;
	}) => {
		const inputs = TransactionInputs.new();
		if (opts.input) {
			inputs.add(TransactionInput.new(TransactionHash.from_hex(opts.input.txHash), opts.input.outputIndex));
		}
		const output = TransactionOutput.new(escrow, opts.value ?? makeEscrowValue());
		output.set_plutus_data(opts.datum);
		const outputs = TransactionOutputs.new();
		outputs.add(output);
		const body = TransactionBody.new(inputs, outputs, BigNum.from_str('0'));
		if (opts.validityStartSlot != null) {
			body.set_validity_start_interval_bignum(BigNum.from_str(String(opts.validityStartSlot)));
		}
		body.set_ttl(BigNum.from_str(String(opts.ttlSlot)));
		if (opts.requiredSignerHash) {
			const required = Ed25519KeyHashes.new();
			required.add(opts.requiredSignerHash);
			body.set_required_signers(required);
		}
		const txHash = FixedTransaction.new_from_body_bytes(body.to_bytes()).transaction_hash();
		const witnesses = TransactionWitnessSet.new();
		if (opts.signerKey) {
			const vkeys = Vkeywitnesses.new();
			vkeys.add(make_vkey_witness(txHash, opts.signerKey));
			witnesses.set_vkeys(vkeys);
		}
		const transaction = Transaction.new(body, witnesses);
		return { txHash: txHash.to_hex(), output, cborHex: transaction.to_hex() };
	};

	// Step 1: Buyer initial lock (FundsLocked)
	const lockDatum = makeDatum({ state: 0 });
	const lockTx = buildSignedTx({
		datum: lockDatum,
		ttlSlot: zeroSlot + 100,
		signerKey: buyerKey,
	});

	// Step 2: Seller submits result (ResultSubmitted)
	const resultSlotUpper = zeroSlot + 250;
	const resultUpperTimeMs = zeroTime + 251_000n;
	const resultDatum = makeDatum({
		state: 1,
		resultHashHex: 'deadbeef'.repeat(8),
		sellerCooldownTime: resultUpperTimeMs + BigInt(cooldownTime),
	});
	const resultTx = buildSignedTx({
		input: { txHash: lockTx.txHash, outputIndex: 0 },
		datum: resultDatum,
		validityStartSlot: zeroSlot + 210,
		ttlSlot: resultSlotUpper,
		signerKey: sellerKey,
		requiredSignerHash: sellerHash,
	});

	// Step 3: Buyer requests refund on ResultSubmitted -> Disputed
	const disputeSlotUpper = zeroSlot + 350;
	const disputeUpperTimeMs = zeroTime + 351_000n;
	const disputeDatum = makeDatum({
		state: 3,
		resultHashHex: 'deadbeef'.repeat(8),
		buyerCooldownTime: disputeUpperTimeMs + BigInt(cooldownTime),
		sellerCooldownTime: 0n,
	});
	const disputeTx = buildSignedTx({
		input: { txHash: resultTx.txHash, outputIndex: 0 },
		datum: disputeDatum,
		validityStartSlot: zeroSlot + 310,
		ttlSlot: disputeSlotUpper,
		signerKey: buyerKey,
		requiredSignerHash: buyerHash,
	});

	const decoded = decodeV2ContractDatum(deserializeDatum(lockDatum.to_hex()), 'mainnet', escrow.to_bech32())!;
	const common = {
		id: 'request',
		updatedAt: new Date(0),
		paymentSourceId: 'source',
		blockchainIdentifier: decoded.blockchainIdentifier,
		onChainState: OnChainState.FundsOrDatumInvalid as OnChainState,
		layer: TransactionLayer.L2,
		currentHydraUtxoTxHash: lockTx.txHash,
		currentHydraUtxoOutputIndex: 0,
		unresolvedHydraTerminalTxHash: null,
		hydraFanoutHandoffHeadId: null,
		CurrentTransaction: {
			id: 'transaction',
			txHash: lockTx.txHash,
			layer: TransactionLayer.L2,
			status: TransactionStatus.Confirmed,
			hydraHeadId: 'head',
		},
		TransactionHistory: [],
		PaymentSource: {
			network: Network.Mainnet,
			paymentSourceType: PaymentSourceType.Web3CardanoV2,
			smartContractAddress: escrow.to_bech32(),
			cooldownTime,
		},
		inputHash: decoded.inputHash,
		payByTime: decoded.payByTime,
		submitResultTime: decoded.resultTime,
		unlockTime: decoded.unlockTime,
		externalDisputeUnlockTime: decoded.externalDisputeUnlockTime,
		collateralReturnLovelace: decoded.collateralReturnLovelace,
		buyerReturnAddress: null,
		sellerReturnAddress: null,
	};
	const funds = [{ unit: policy.to_hex() + '0014df105553444d', amount: 900000n }];
	const purchaseRow = {
		...common,
		NextAction: { requestedAction: PurchasingAction.WaitingForManualAction },
		SmartContractWallet: buyer,
		SellerWallet: seller,
		PaidFunds: funds,
	};
	const paymentRow = {
		...common,
		NextAction: { requestedAction: PaymentAction.WithdrawRequested },
		SmartContractWallet: seller,
		BuyerWallet: null,
		RequestedFunds: funds,
	};
	purchaseFind.mockResolvedValue(purchaseRow);
	paymentFind.mockResolvedValue(paymentRow);
	headFind.mockResolvedValue({
		isEnabled: true,
		isClosing: false,
		initTxHash: 'init',
		headIdentifier: 'head-identifier',
		reconciliationCompletedAt: null,
		status: HydraHeadStatus.Open,
		ownerEpoch: 3n,
		latestSnapshotNumber: 0n,
		HydraRelation: { LocalHotWallet: buyer, RemoteWallet: seller },
	});

	const confirmedMap = new Map<string, { cborHex: string; confirmedAtMs: number }>([
		[lockTx.txHash, { cborHex: lockTx.cborHex, confirmedAtMs: Number(zeroTime + 100_000n) }],
		[resultTx.txHash, { cborHex: resultTx.cborHex, confirmedAtMs: Number(zeroTime + 220_000n) }],
		[disputeTx.txHash, { cborHex: disputeTx.cborHex, confirmedAtMs: Number(zeroTime + 320_000n) }],
	]);
	const liveOutputs = new Map<string, string>([
		[`${lockTx.txHash}#0`, serializeCardanoTransactionOutput(lockTx.output)],
	]);
	currentOutput.mockImplementation((ref: string) => liveOutputs.get(ref) ?? null);
	confirmedTransaction.mockImplementation((txHash: string) => confirmedMap.get(txHash) ?? null);

	return {
		txHash: lockTx.txHash,
		lockTx,
		resultTx,
		disputeTx,
		funds,
		buyer,
		seller,
		buyerKey,
		sellerKey,
		sellerHash,
		zeroSlot,
		resultDatum,
		buildSignedTx,
		makeEscrowValue,
		confirmedMap,
		liveOutputs,
		purchaseRow,
		paymentRow,
		serializeCardanoTransactionOutput,
	};
}

beforeEach(() => {
	jest.clearAllMocks();
	node.l2MintCheck = { unburnedUnits: new Set(), verifiedOutputs: new Map() };
});

describe('Hydra repair with signed CBOR and real validators', () => {
	it('accepts the purchase using exact token and collateral quantities', async () => {
		const data = fixture();
		const result = await validateHydraRepair({ kind: 'purchase', requestId: 'request', txHash: data.txHash });
		expect(result.derivedOnChainState).toBe(OnChainState.FundsLocked);
		expect(result.buyerWallet).toEqual({ walletVkey: data.buyer.walletVkey, walletAddress: data.buyer.walletAddress });
	});

	it('accepts seller-side repair before BuyerWallet is attached', async () => {
		const data = fixture();
		const head = await headFind();
		head.HydraRelation = { LocalHotWallet: data.seller, RemoteWallet: data.buyer };
		await expect(
			validateHydraRepair({ kind: 'payment', requestId: 'request', txHash: data.txHash }),
		).resolves.toMatchObject({ derivedOnChainState: OnChainState.FundsLocked });
	});

	it('repairs a rewound seller payment to a live signed ResultSubmitted continuation', async () => {
		const data = fixture();
		const head = await headFind();
		head.HydraRelation = { LocalHotWallet: data.seller, RemoteWallet: data.buyer };
		data.paymentRow.onChainState = OnChainState.ResultSubmitted;
		data.liveOutputs.clear();
		data.liveOutputs.set(`${data.resultTx.txHash}#0`, data.serializeCardanoTransactionOutput(data.resultTx.output));

		const result = await validateHydraRepair({
			kind: 'payment',
			requestId: 'request',
			txHash: data.resultTx.txHash,
		});
		expect(result.derivedOnChainState).toBe(OnChainState.ResultSubmitted);
		expect(result.resultHash).toBe('deadbeef'.repeat(8));
		expect(result.sellerCooldownTime).toBeGreaterThan(0n);
		expect(result.buyerCooldownTime).toBe(0n);
	});

	it('walks a multi-step signed chain (FundsLocked -> ResultSubmitted -> Disputed)', async () => {
		const data = fixture();
		data.purchaseRow.onChainState = OnChainState.FundsLocked;
		data.liveOutputs.clear();
		data.liveOutputs.set(`${data.disputeTx.txHash}#0`, data.serializeCardanoTransactionOutput(data.disputeTx.output));

		const result = await validateHydraRepair({
			kind: 'purchase',
			requestId: 'request',
			txHash: data.disputeTx.txHash,
		});
		expect(result.derivedOnChainState).toBe(OnChainState.Disputed);
		expect(result.resultHash).toBe('deadbeef'.repeat(8));
		expect(result.buyerCooldownTime).toBeGreaterThan(0n);
		expect(result.sellerCooldownTime).toBe(0n);
	});

	it('rejects a continuation signed by the wrong actor or missing required_signers', async () => {
		const data = fixture();
		const forgedResult = data.buildSignedTx({
			input: { txHash: data.lockTx.txHash, outputIndex: 0 },
			datum: data.resultDatum,
			validityStartSlot: data.zeroSlot + 210,
			ttlSlot: data.zeroSlot + 250,
			signerKey: data.sellerKey,
			// Missing requiredSignerHash!
		});
		data.confirmedMap.set(forgedResult.txHash, { cborHex: forgedResult.cborHex, confirmedAtMs: 1 });
		data.liveOutputs.clear();
		data.liveOutputs.set(`${forgedResult.txHash}#0`, data.serializeCardanoTransactionOutput(forgedResult.output));

		await expect(
			validateHydraRepair({ kind: 'purchase', requestId: 'request', txHash: forgedResult.txHash }),
		).rejects.toThrow('authorized actor');
	});

	it('rejects a continuation that drops escrow value', async () => {
		const data = fixture();
		const shortedResult = data.buildSignedTx({
			input: { txHash: data.lockTx.txHash, outputIndex: 0 },
			datum: data.resultDatum,
			value: data.makeEscrowValue('899999'),
			validityStartSlot: data.zeroSlot + 210,
			ttlSlot: data.zeroSlot + 250,
			signerKey: data.sellerKey,
			requiredSignerHash: data.sellerHash,
		});
		data.confirmedMap.set(shortedResult.txHash, { cborHex: shortedResult.cborHex, confirmedAtMs: 1 });
		data.liveOutputs.clear();
		data.liveOutputs.set(`${shortedResult.txHash}#0`, data.serializeCardanoTransactionOutput(shortedResult.output));

		await expect(
			validateHydraRepair({ kind: 'purchase', requestId: 'request', txHash: shortedResult.txHash }),
		).rejects.toThrow('authorized actor');
	});

	it('rejects a genuine signed output whose token amount differs from the request', async () => {
		const data = fixture();
		data.funds[0].amount = 900001n;
		await expect(validateHydraRepair({ kind: 'purchase', requestId: 'request', txHash: data.txHash })).rejects.toThrow(
			'Payment amounts do not match',
		);
	});
});
