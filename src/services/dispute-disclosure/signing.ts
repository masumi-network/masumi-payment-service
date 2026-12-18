import type { Network } from '@masumi/payment-core/db';
import { generateHash } from '@/utils/crypto';
import { generateOfflineWallet } from '@/utils/generator/wallet-generator';
import { decrypt } from '@/utils/security/encryption';
import type { HydraDisputeProof } from './hydra-proof';

export async function signWithLocalWallet(
	network: Network,
	walletAddress: string,
	encryptedMnemonic: string,
	digest: string,
) {
	const wallet = generateOfflineWallet(network, decrypt(encryptedMnemonic).split(' '));
	if ((await wallet.getUnusedAddresses())[0] !== walletAddress) throw new Error('Dispute signing wallet mismatch');
	return await wallet.signData(digest, walletAddress);
}

// The only nested objects are history entries. Include their keys in
// the sorted JSON property list so body field order cannot change the digest.
function proofDigest(proof: HydraDisputeProof) {
	const keys = [...Object.keys(proof), 'cborHex', 'outputIndex'].sort();
	return generateHash(JSON.stringify(proof, keys));
}

type Case = {
	network: Network;
	smartContractAddress: string;
	blockchainIdentifier: string;
	disputeTxHash: string;
	headIdentifier?: string;
	disputeOutputIndex?: number;
	validUntil: number;
	hydraProof?: HydraDisputeProof;
};

export function disputeMessageHash(
	request: Case & ({ action: 'query' | 'request' } | { action: 'evidence'; inputData: string; resultData: string }),
) {
	return generateHash(
		JSON.stringify([
			'masumi-dispute-v1',
			request.action,
			request.network,
			request.smartContractAddress,
			request.blockchainIdentifier,
			request.disputeTxHash,
			request.headIdentifier ?? null,
			request.disputeOutputIndex ?? null,
			request.validUntil,
			...(request.action === 'evidence' ? [generateHash(request.inputData), generateHash(request.resultData)] : []),
			...(request.hydraProof ? [proofDigest(request.hydraProof)] : []),
		]),
	);
}
