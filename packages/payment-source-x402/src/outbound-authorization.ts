import { logger } from '@masumi/payment-core/logger';
import type { buildPublicClient } from './balance';
import type { HexAddress } from './internal';

// Chain reads for the outbound settlement check: was a signed x402 authorization used, and by
// which tx. Two transfer methods exist. EIP-3009 (USDC transferWithAuthorization) keeps a used
// flag per (payer, bytes32 nonce) on the token. Permit2 keeps a bitmap per payer of used uint256
// nonces on the canonical Permit2 contract. Both refuse an authorization once its expiry passes.

export const AUTHORIZATION_METHOD_EIP3009 = 'eip3009';
export const AUTHORIZATION_METHOD_PERMIT2 = 'permit2';

// Canonical Permit2 (same address on every EVM chain). Kept local rather than imported from
// @x402/evm so this module does not load that package at runtime.
const PERMIT2_ADDRESS: HexAddress = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const UINT256_MAX = 2n ** 256n - 1n;

// The seller can only have used the authorization between the attempt's creation and its
// expiry, so the tx-hash search covers that window (plus slack for clock skew) and no more.
// Public RPCs refuse wide eth_getLogs ranges, so it runs in small chunks with a hard cap. The cap
// scans forward from creation only (about 13 minutes of Base blocks), so a seller that settles
// later records a null hash. The hash is a best-effort extra: the used-nonce read is the proof.
const LOG_WINDOW_SLACK_SECONDS = 60;
const LOG_CHUNK_BLOCKS = 200n;
const MAX_LOG_CHUNKS = 20;
// Blocks back from finalized used to measure the chain's average block time.
const BLOCK_TIME_SAMPLE_BLOCKS = 1_000n;

const AUTHORIZATION_STATE_ABI = [
	{
		type: 'function',
		name: 'authorizationState',
		stateMutability: 'view',
		inputs: [
			{ name: 'authorizer', type: 'address' },
			{ name: 'nonce', type: 'bytes32' },
		],
		outputs: [{ type: 'bool' }],
	},
] as const;
const NONCE_BITMAP_ABI = [
	{
		type: 'function',
		name: 'nonceBitmap',
		stateMutability: 'view',
		inputs: [
			{ name: 'owner', type: 'address' },
			{ name: 'wordPos', type: 'uint256' },
		],
		outputs: [{ type: 'uint256' }],
	},
] as const;
// Plain ABI objects, not viem's parseAbiItem: pay.ts imports this module, and its spec mocks viem.
const AUTHORIZATION_USED_EVENT = {
	type: 'event',
	name: 'AuthorizationUsed',
	inputs: [
		{ name: 'authorizer', type: 'address', indexed: true },
		{ name: 'nonce', type: 'bytes32', indexed: true },
	],
} as const;
const TRANSFER_EVENT = {
	type: 'event',
	name: 'Transfer',
	inputs: [
		{ name: 'from', type: 'address', indexed: true },
		{ name: 'to', type: 'address', indexed: true },
		{ name: 'value', type: 'uint256', indexed: false },
	],
} as const;

export type PublicClient = Awaited<ReturnType<typeof buildPublicClient>>;
export type FinalizedBlock = { number: bigint; timestamp: bigint };

export type OutboundAuthorization =
	| { method: typeof AUTHORIZATION_METHOD_EIP3009; from: HexAddress; nonce: HexAddress; validBefore: bigint }
	| { method: typeof AUTHORIZATION_METHOD_PERMIT2; from: HexAddress; nonce: bigint; validBefore: bigint };

export type OutboundTransfer = { asset: HexAddress; payTo: string | null; amount: bigint; createdAt: Date };

/** Parse the clear columns pay.ts recorded at signing. Null when they are missing or malformed. */
export function parseOutboundAuthorization(row: {
	authorizationMethod: string | null;
	authorizationNonce: string | null;
	authorizationValidBefore: Date | null;
	payerAddress: string | null;
}): OutboundAuthorization | null {
	const { authorizationMethod: method, authorizationNonce: nonce, payerAddress: from } = row;
	if (row.authorizationValidBefore == null || nonce == null || from == null) return null;
	if (!/^0x[0-9a-f]{40}$/i.test(from)) return null;
	const validBefore = BigInt(Math.floor(row.authorizationValidBefore.getTime() / 1000));
	if (method === AUTHORIZATION_METHOD_EIP3009 && /^0x[0-9a-f]{64}$/i.test(nonce)) {
		return { method, from: from as HexAddress, nonce: nonce as HexAddress, validBefore };
	}
	if (method === AUTHORIZATION_METHOD_PERMIT2 && /^\d{1,78}$/.test(nonce) && BigInt(nonce) <= UINT256_MAX) {
		return { method, from: from as HexAddress, nonce: BigInt(nonce), validBefore };
	}
	return null;
}

/** Whether the authorization's nonce is consumed, read at the given (finalized) block. */
export async function isAuthorizationUsed(
	client: PublicClient,
	asset: HexAddress,
	authorization: OutboundAuthorization,
	blockNumber: bigint,
): Promise<boolean> {
	if (authorization.method === AUTHORIZATION_METHOD_EIP3009) {
		return client.readContract({
			address: asset,
			abi: AUTHORIZATION_STATE_ABI,
			functionName: 'authorizationState',
			args: [authorization.from, authorization.nonce],
			blockNumber,
		});
	}
	// Permit2 unordered nonces: word = nonce >> 8, bit = nonce & 0xff.
	const word = await client.readContract({
		address: PERMIT2_ADDRESS,
		abi: NONCE_BITMAP_ABI,
		functionName: 'nonceBitmap',
		args: [authorization.from, authorization.nonce >> 8n],
		blockNumber,
	});
	return ((word >> (authorization.nonce & 0xffn)) & 1n) === 1n;
}

/** Average seconds per block over the last BLOCK_TIME_SAMPLE_BLOCKS. Null when not measurable. */
export async function measureSecondsPerBlock(client: PublicClient, finalized: FinalizedBlock): Promise<number | null> {
	if (finalized.number <= BLOCK_TIME_SAMPLE_BLOCKS) return null;
	try {
		const sample = await client.getBlock({ blockNumber: finalized.number - BLOCK_TIME_SAMPLE_BLOCKS });
		const seconds = Number(finalized.timestamp - sample.timestamp) / Number(BLOCK_TIME_SAMPLE_BLOCKS);
		return seconds > 0 ? seconds : null;
	} catch {
		return null;
	}
}

function blockAt(finalized: FinalizedBlock, secondsPerBlock: number, unixSeconds: number): bigint {
	const back = Math.ceil((Number(finalized.timestamp) - unixSeconds) / secondsPerBlock);
	const block = finalized.number - BigInt(Math.max(back, 0));
	return block < 0n ? 0n : block;
}

async function findLogInRange(
	client: PublicClient,
	transfer: OutboundTransfer,
	authorization: OutboundAuthorization,
	fromBlock: bigint,
	toBlock: bigint,
): Promise<string | null> {
	if (authorization.method === AUTHORIZATION_METHOD_EIP3009) {
		const logs = await client.getLogs({
			address: transfer.asset,
			event: AUTHORIZATION_USED_EVENT,
			args: { authorizer: authorization.from, nonce: authorization.nonce },
			fromBlock,
			toBlock,
		});
		return logs[0]?.transactionHash ?? null;
	}
	// Permit2 emits no per-nonce event on a signature transfer. A Transfer from the payer to the
	// payee for the exact amount narrows the candidates, but a buyer that pays one seller the same
	// price twice produces several, so a candidate counts only when its calldata carries the nonce.
	if (transfer.payTo == null) return null;
	const logs = await client.getLogs({
		address: transfer.asset,
		event: TRANSFER_EVENT,
		args: { from: authorization.from, to: transfer.payTo as HexAddress },
		fromBlock,
		toBlock,
	});
	const nonceWord = authorization.nonce.toString(16).padStart(64, '0');
	for (const log of logs) {
		if (log.args.value !== transfer.amount || log.transactionHash == null) continue;
		// One unreadable candidate must not hide the matching one behind it.
		const tx = await client.getTransaction({ hash: log.transactionHash }).catch(() => null);
		if (typeof tx?.input === 'string' && calldataHasWord(tx.input, nonceWord)) return log.transactionHash;
	}
	return null;
}

// ABI arguments are 32-byte words after the 4-byte selector; compare whole words only.
function calldataHasWord(input: string, word: string): boolean {
	const data = input.toLowerCase();
	for (let offset = 10; offset + 64 <= data.length; offset += 64) {
		if (data.slice(offset, offset + 64) === word) return true;
	}
	return false;
}

/** Best-effort lookup of the tx that used the authorization. Null when not found or on RPC error. */
export async function findSettlementTxHash(
	client: PublicClient,
	transfer: OutboundTransfer,
	authorization: OutboundAuthorization,
	finalized: FinalizedBlock,
	secondsPerBlock: number | null,
): Promise<string | null> {
	if (secondsPerBlock == null) return null;
	const createdAtSeconds = Math.floor(transfer.createdAt.getTime() / 1000);
	const fromBlock = blockAt(finalized, secondsPerBlock, createdAtSeconds - LOG_WINDOW_SLACK_SECONDS);
	const toBlock = blockAt(finalized, secondsPerBlock, Number(authorization.validBefore) + LOG_WINDOW_SLACK_SECONDS);
	try {
		let chunkStart = fromBlock;
		for (let chunk = 0; chunk < MAX_LOG_CHUNKS && chunkStart <= toBlock; chunk++) {
			const chunkEnd = chunkStart + LOG_CHUNK_BLOCKS - 1n < toBlock ? chunkStart + LOG_CHUNK_BLOCKS - 1n : toBlock;
			const txHash = await findLogInRange(client, transfer, authorization, chunkStart, chunkEnd);
			if (txHash != null) return txHash;
			chunkStart = chunkEnd + 1n;
		}
	} catch (error) {
		logger.warn('x402 outbound settlement check could not find the settlement tx hash', {
			error: error instanceof Error ? error.message : 'Unknown error',
		});
	}
	return null;
}
