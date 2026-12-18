import { describe, expect, it, jest } from '@jest/globals';
import {
	concatHex,
	encodeAbiParameters,
	getAddress,
	hashTypedData,
	keccak256,
	recoverAddress,
	stringToHex,
	type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
	computeSafeMessageHash,
	cosignExchainX402Payment,
	deriveBatchIdFromTypedData,
	getExchainX402Fees,
	getExchainX402Signers,
	registerExchainX402Wallet,
	serializeTypedDataForExchain,
	settleExchainX402Fees,
	signSafeTypedData,
	type ExchainSignableTypedData,
	type ExchainX402Config,
} from './exchain-client';

const AGENT_PK = `0x${'11'.repeat(32)}` as Hex;
const AGENT_ACCOUNT = privateKeyToAccount(AGENT_PK);
const SAFE_ADDRESS = getAddress('0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe');
const USDC_ADDRESS = getAddress('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
const PAYEE_ADDRESS = getAddress('0x2222222222222222222222222222222222222222');
const WALLET_ID = 'wal_01M53M3ZNQQ4DDNPE4262QAZ28';
const DECISION_ID = 'dec_01M53M3ZR1088SNXVGAJ9SFR2V';
const COMBINED_SAFE_SIG = `0x${'aa'.repeat(64)}1b${'bb'.repeat(64)}1c` as Hex;

const SAMPLE_EIP3009: ExchainSignableTypedData = {
	domain: {
		name: 'USDC',
		version: '2',
		chainId: 84532,
		verifyingContract: USDC_ADDRESS,
	},
	types: {
		TransferWithAuthorization: [
			{ name: 'from', type: 'address' },
			{ name: 'to', type: 'address' },
			{ name: 'value', type: 'uint256' },
			{ name: 'validAfter', type: 'uint256' },
			{ name: 'validBefore', type: 'uint256' },
			{ name: 'nonce', type: 'bytes32' },
		],
	},
	primaryType: 'TransferWithAuthorization',
	message: {
		from: SAFE_ADDRESS,
		to: PAYEE_ADDRESS,
		value: 500_000n,
		validAfter: 0n,
		validBefore: 1_792_199_269n,
		nonce: `0x${'09'.repeat(32)}`,
	},
};

function makeJsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

describe('exchain-client Safe v1.4.1 cryptography', () => {
	it('computes the exact Safe v1.4.1 CompatibilityFallbackHandler SafeMessage hash', () => {
		const computed = computeSafeMessageHash(84532, SAFE_ADDRESS, SAMPLE_EIP3009);

		// Reference Safe v1.4.1 Solidity math:
		// DOMAIN_SEPARATOR_TYPEHASH = keccak256("EIP712Domain(uint256 chainId,address verifyingContract)")
		// SAFE_MSG_TYPEHASH = keccak256("SafeMessage(bytes message)")
		const domainSeparatorTypehash = keccak256(stringToHex('EIP712Domain(uint256 chainId,address verifyingContract)'));
		const safeMsgTypehash = keccak256(stringToHex('SafeMessage(bytes message)'));
		const domainSeparator = keccak256(
			encodeAbiParameters(
				[{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
				[domainSeparatorTypehash, 84532n, SAFE_ADDRESS],
			),
		);
		const innerDigest = hashTypedData({
			domain: SAMPLE_EIP3009.domain,
			types: SAMPLE_EIP3009.types,
			primaryType: SAMPLE_EIP3009.primaryType,
			message: SAMPLE_EIP3009.message,
		});
		const safeMessageStructHash = keccak256(
			encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [safeMsgTypehash, keccak256(innerDigest)]),
		);
		const expected = keccak256(concatHex(['0x1901', domainSeparator, safeMessageStructHash]));

		expect(computed).toBe(expected);
	});

	it('signs SafeMessage hash with raw ECDSA (v = 27/28) recovering the agent EOA', async () => {
		const { hash, signature } = await signSafeTypedData(AGENT_ACCOUNT, 84532, SAFE_ADDRESS, SAMPLE_EIP3009);
		expect(signature).toMatch(/^0x[0-9a-f]{130}$/);
		const vByte = parseInt(signature.slice(-2), 16);
		expect([27, 28]).toContain(vByte);
		const recovered = await recoverAddress({ hash, signature });
		expect(recovered.toLowerCase()).toBe(AGENT_ACCOUNT.address.toLowerCase());
	});

	it('signs SafeTx directly over its SafeTx EIP-712 hash (without SafeMessage wrapping)', async () => {
		const safeTx: ExchainSignableTypedData = {
			domain: {
				chainId: 1,
				verifyingContract: SAFE_ADDRESS,
			},
			types: {
				SafeTx: [
					{ name: 'to', type: 'address' },
					{ name: 'value', type: 'uint256' },
					{ name: 'data', type: 'bytes' },
					{ name: 'operation', type: 'uint8' },
					{ name: 'safeTxGas', type: 'uint256' },
					{ name: 'baseGas', type: 'uint256' },
					{ name: 'gasPrice', type: 'uint256' },
					{ name: 'gasToken', type: 'address' },
					{ name: 'refundReceiver', type: 'address' },
					{ name: 'nonce', type: 'uint256' },
				],
			},
			primaryType: 'SafeTx',
			message: {
				to: USDC_ADDRESS,
				value: '0',
				data: '0xa9059cbb',
				operation: 0,
				safeTxGas: '0',
				baseGas: '0',
				gasPrice: '0',
				gasToken: '0x0000000000000000000000000000000000000000',
				refundReceiver: '0x0000000000000000000000000000000000000000',
				nonce: '0',
			},
		};
		const expectedHash = hashTypedData({
			domain: safeTx.domain,
			types: safeTx.types,
			primaryType: 'SafeTx',
			message: safeTx.message,
		});
		const { hash, signature } = await signSafeTypedData(AGENT_ACCOUNT, 1, SAFE_ADDRESS, safeTx);
		expect(hash).toBe(expectedHash);
		const recovered = await recoverAddress({ hash, signature });
		expect(recovered.toLowerCase()).toBe(AGENT_ACCOUNT.address.toLowerCase());
	});

	it('derives batchId for EIP-3009 bytes32 and Permit2 uint256 big-endian nonces', () => {
		expect(deriveBatchIdFromTypedData(SAMPLE_EIP3009)).toBe(`0x${'09'.repeat(32)}`);

		const permit2: ExchainSignableTypedData = {
			domain: { name: 'Permit2', chainId: 84532, verifyingContract: '0x000000000022d473030f116ddee9f6b43ac78ba3' },
			types: { PermitWitnessTransferFrom: [] },
			primaryType: 'PermitWitnessTransferFrom',
			message: { nonce: 255n },
		};
		expect(deriveBatchIdFromTypedData(permit2)).toBe(`0x${'0'.repeat(62)}ff`);
	});

	it('serializes bigint values to decimal strings while preserving numeric chainId', () => {
		const serialized = serializeTypedDataForExchain(SAMPLE_EIP3009);
		expect(serialized.domain.chainId).toBe(84532);
		expect(serialized.message.value).toBe('500000');
		expect(serialized.message.validAfter).toBe('0');
		expect(serialized.message.validBefore).toBe('1792199269');
	});
});

describe('exchain-client HTTP operations', () => {
	function makeConfig(fetchMock: jest.Mock<typeof fetch>): ExchainX402Config {
		return {
			baseUrl: 'https://cosign.exchain.network',
			apiKey: 'secret-token',
			nodeId: 'node-1',
			orgId: 'org-1',
			fetchFn: fetchMock,
		};
	}

	it('sends Idempotency-Key = batchId and validates echoed safeMessageHash on 200 allow', async () => {
		const safeMessageHash = computeSafeMessageHash(84532, SAFE_ADDRESS, SAMPLE_EIP3009);
		const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(200, {
				decisionId: DECISION_ID,
				safeMessageHash,
				walletAddress: SAFE_ADDRESS.toLowerCase(),
				digest: `0x${'22'.repeat(32)}`,
				nonce: `0x${'09'.repeat(32)}`,
				signature: COMBINED_SAFE_SIG,
				receipt: 'header.payload.sig',
				members: [{ purchaseId: 'att-1', outputIndex: 0, verdict: 'allowed' }],
				journalRef: `https://cosign.exchain.network/v1/decisions/${DECISION_ID}`,
			}),
		);

		const allow = await cosignExchainX402Payment(
			makeConfig(fetchMock),
			{
				batchId: `0x${'09'.repeat(32)}`,
				walletId: WALLET_ID,
				typedData: serializeTypedDataForExchain(SAMPLE_EIP3009),
				agentSignature: `0x${'aa'.repeat(64)}1b`,
				intent: {
					purchaseId: 'att-1',
					counterparty: `eip155:84532:${PAYEE_ADDRESS.toLowerCase()}`,
					amount: '500000',
					asset: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`,
					agentIdentifier: 'key-1',
				},
			},
			{ walletAddress: SAFE_ADDRESS, safeMessageHash, shadow: false },
		);

		expect(allow.signature).toBe(COMBINED_SAFE_SIG);
		expect(allow.receipt).toBe('header.payload.sig');
		const [, init] = fetchMock.mock.calls[0];
		expect((init?.headers as Record<string, string>)['Idempotency-Key']).toBe(`0x${'09'.repeat(32)}`);
		expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer secret-token');
	});

	it('fails closed (502) when Exchain echoes a different safeMessageHash', async () => {
		const safeMessageHash = computeSafeMessageHash(84532, SAFE_ADDRESS, SAMPLE_EIP3009);
		const fetchMock = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(200, {
				decisionId: DECISION_ID,
				safeMessageHash: `0x${'ff'.repeat(32)}`,
				walletAddress: SAFE_ADDRESS.toLowerCase(),
				digest: `0x${'22'.repeat(32)}`,
				nonce: `0x${'09'.repeat(32)}`,
				signature: COMBINED_SAFE_SIG,
				members: [{ purchaseId: 'att-1', outputIndex: 0, verdict: 'allowed' }],
				journalRef: `https://cosign.exchain.network/v1/decisions/${DECISION_ID}`,
			}),
		);

		await expect(
			cosignExchainX402Payment(
				makeConfig(fetchMock),
				{
					batchId: `0x${'09'.repeat(32)}`,
					walletId: WALLET_ID,
					typedData: serializeTypedDataForExchain(SAMPLE_EIP3009),
					agentSignature: `0x${'aa'.repeat(64)}1b`,
					intent: {
						purchaseId: 'att-1',
						counterparty: `eip155:84532:${PAYEE_ADDRESS.toLowerCase()}`,
						amount: '500000',
						asset: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`,
						agentIdentifier: 'key-1',
					},
				},
				{ walletAddress: SAFE_ADDRESS, safeMessageHash, shadow: false },
			),
		).rejects.toMatchObject({ status: 502 });
	});

	it('maps 409 denial and 402 fee_due to typed HttpErrors', async () => {
		const denyFetch = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(409, {
				decisionId: DECISION_ID,
				safeMessageHash: `0x${'11'.repeat(32)}`,
				walletAddress: SAFE_ADDRESS.toLowerCase(),
				denied: 'member_denied',
				members: [
					{
						purchaseId: 'att-1',
						verdict: 'denied',
						denied: 'per_tx_cap',
						reasonEnglish: 'Exceeds per-payment cap of 1 USDC.',
					},
				],
				alarm: false,
				journalRef: `https://cosign.exchain.network/v1/decisions/${DECISION_ID}`,
			}),
		);
		await expect(
			cosignExchainX402Payment(
				makeConfig(denyFetch),
				{
					batchId: `0x${'09'.repeat(32)}`,
					walletId: WALLET_ID,
					typedData: serializeTypedDataForExchain(SAMPLE_EIP3009),
					agentSignature: `0x${'aa'.repeat(64)}1b`,
					intent: {
						purchaseId: 'att-1',
						counterparty: `eip155:84532:${PAYEE_ADDRESS.toLowerCase()}`,
						amount: '2000000',
						asset: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`,
						agentIdentifier: 'key-1',
					},
				},
				{ walletAddress: SAFE_ADDRESS, shadow: false },
			),
		).rejects.toMatchObject({ status: 409, exchainCode: 'per_tx_cap' });

		const feeFetch = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(402, {
				error: 'fee_due',
				detail: '1000005 minor units of fees are due',
				fee: {
					amount: '1000005',
					payTo: '0xfee0000000000000000000000000000000000fee',
					typedData: serializeTypedDataForExchain(SAMPLE_EIP3009),
				},
			}),
		);
		await expect(
			cosignExchainX402Payment(
				makeConfig(feeFetch),
				{
					batchId: `0x${'09'.repeat(32)}`,
					walletId: WALLET_ID,
					typedData: serializeTypedDataForExchain(SAMPLE_EIP3009),
					agentSignature: `0x${'aa'.repeat(64)}1b`,
					intent: {
						purchaseId: 'att-1',
						counterparty: `eip155:84532:${PAYEE_ADDRESS.toLowerCase()}`,
						amount: '500000',
						asset: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`,
						agentIdentifier: 'key-1',
					},
				},
				{ walletAddress: SAFE_ADDRESS, shadow: false },
			),
		).rejects.toMatchObject({ status: 402, exchainCode: 'fee_due' });
	});

	it('handles owner_signature_required, not_deployed, signers, and fee endpoints', async () => {
		const challengeFetch = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(400, {
				error: 'owner_signature_required',
				detail: 'I authorize Safe 0x5afe... on chain 84532',
			}),
		);
		const challenge = await registerExchainX402Wallet(makeConfig(challengeFetch), {
			nodeId: 'node-1',
			orgId: 'org-1',
			agentAddress: AGENT_ACCOUNT.address.toLowerCase(),
			ownerAddress: PAYEE_ADDRESS.toLowerCase(),
			governedAsset: { id: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`, decimals: 6 },
			constitution: {
				params: {
					perTxCap: '1000000',
					daily: '50000000',
					perSeller: '10000000',
					perAgent: '25000000',
					envelope: '100000000',
					burstPerMinute: 10,
				},
			},
		});
		expect(challenge).toEqual({
			status: 'owner_signature_required',
			detail: 'I authorize Safe 0x5afe... on chain 84532',
		});

		const unboundFetch = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(403, {
				error: 'owner_unbound',
				detail: 'bind the owner address to this account in the console first (POST /console/api/owners)',
			}),
		);
		await expect(
			registerExchainX402Wallet(makeConfig(unboundFetch), {
				nodeId: 'node-1',
				orgId: 'org-1',
				agentAddress: AGENT_ACCOUNT.address.toLowerCase(),
				ownerAddress: PAYEE_ADDRESS.toLowerCase(),
				governedAsset: { id: `eip155:84532/erc20:${USDC_ADDRESS.toLowerCase()}`, decimals: 6 },
				constitution: { source: 'mandate' },
			}),
		).rejects.toMatchObject({
			status: 403,
			message: expect.stringContaining('owner_unbound'),
		});

		const signersFetch = jest.fn<typeof fetch>().mockResolvedValue(
			makeJsonResponse(200, {
				network: 'preprod',
				chainId: 84532,
				chainIds: [84532, 11155111],
				signers: [{ address: '0x2059324c090f6903a3dea3d7076549929c09a536', member: 'software' }],
				safe: {
					version: '1.4.1',
					singleton: '0x29fcb43b46531bca003ddc8fcb67ffe91900c762',
					proxyFactory: '0x4e1dcf7ad4e460cfd30791ccc4f9c8a4f820ec67',
					fallbackHandler: '0xfd0732dc9e303f09fcef3a7388ad10a83459ec99',
					multiSendCallOnly: '0xa83c336b20401af773b6219ba5027174338d1836',
					permit2: '0x000000000022d473030f116ddee9f6b43ac78ba3',
				},
			}),
		);
		const signers = await getExchainX402Signers(makeConfig(signersFetch));
		expect(signers.safe.version).toBe('1.4.1');

		const feesPayload = {
			walletId: WALLET_ID,
			charged: true,
			bps: 50,
			settleAt: '1000000',
			payTo: '0xfee0000000000000000000000000000000000fee',
			accrued: '1000005',
			pending: '0',
			paid: '0',
			due: '1000005',
			settlements: [],
		};
		const feesFetch = jest.fn<typeof fetch>().mockImplementation(async () => makeJsonResponse(200, feesPayload));
		expect((await getExchainX402Fees(makeConfig(feesFetch), WALLET_ID)).due).toBe('1000005');
		expect(
			(
				await settleExchainX402Fees(makeConfig(feesFetch), {
					walletId: WALLET_ID,
					typedData: serializeTypedDataForExchain(SAMPLE_EIP3009),
					agentSignature: `0x${'aa'.repeat(64)}1b`,
				})
			).walletId,
		).toBe(WALLET_ID);
	});
});
