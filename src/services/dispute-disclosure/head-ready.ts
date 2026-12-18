import type { Network } from '@masumi/payment-core/db';
import { generateHash } from '@/utils/crypto';
import { disputeHeaders, evidenceTargets } from './destination';
import { signWithLocalWallet } from './signing';

// A new escrow must not depend on cooperation from the seller once it is
// disputed. Check both registrations before the first reservation, and share
// one answer across queued purchases for the exact same wallet pair and head.
const readiness = new Map<string, { ready: boolean; expires: number }>();

export async function disputeHeadReady(
	source: { network: Network; smartContractAddress: string },
	headIdentifier: string | null,
	buyer: { walletAddress: string; Secret: { encryptedMnemonic: string } },
	sellerAddress: string,
): Promise<boolean> {
	const { network, smartContractAddress } = source;
	const target = evidenceTargets().find(
		(t) => t.network === network && t.smartContractAddress === smartContractAddress,
	);
	if (!target) return true;
	const { walletAddress } = buyer;
	if (!headIdentifier || !sellerAddress || !walletAddress) return false;
	const key = JSON.stringify([
		target.origin,
		network,
		smartContractAddress,
		headIdentifier,
		walletAddress,
		sellerAddress,
	]);
	const prior = readiness.get(key);
	if (prior && prior.expires > Date.now()) return prior.ready;
	const validUntil = Date.now() + 120000;
	const hash = generateHash(
		JSON.stringify([
			'masumi-head-ready-v1',
			network,
			smartContractAddress,
			headIdentifier,
			walletAddress,
			sellerAddress,
			validUntil,
		]),
	);
	let ready = false;
	try {
		const proof = await signWithLocalWallet(network, walletAddress, buyer.Secret.encryptedMnemonic, hash);
		const response = await fetch(target.origin + '/api/v1/disputed-payment/decision', {
			method: 'POST',
			redirect: 'error',
			headers: disputeHeaders(target),
			signal: AbortSignal.timeout(3000),
			body: JSON.stringify({
				action: 'ready',
				network,
				smartContractAddress,
				headIdentifier,
				walletAddress,
				sellerAddress,
				validUntil,
				proof,
			}),
		});
		if (response.status === 200) {
			const answer: unknown = await response.json();
			ready = answer != null && typeof answer === 'object' && 'ready' in answer && answer.ready === true;
		} else await response.body?.cancel();
	} catch {
		// Treat timeouts and malformed responses as temporary unavailability.
	}
	if (readiness.size >= 2048) readiness.clear();
	readiness.set(key, { ready, expires: Date.now() + (ready ? 120000 : 10000) });
	return ready;
}
