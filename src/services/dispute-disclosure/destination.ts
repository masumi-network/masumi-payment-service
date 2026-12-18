import { Network } from '@masumi/payment-core/db';
import { z } from '@masumi/payment-core/zod';

const targetSchema = z
	.object({
		network: z.nativeEnum(Network),
		smartContractAddress: z.string().min(1),
		origin: z.string().refine((value) => {
			const url = new URL(value);
			return url.protocol === 'https:' && url.origin === value;
		}),
		token: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
	})
	.strict();

export type EvidenceTarget = z.infer<typeof targetSchema>;

export function evidenceTargets(raw = process.env.DISPUTE_EVIDENCE_TARGETS): EvidenceTarget[] {
	try {
		const targets = z.array(targetSchema).parse(JSON.parse(raw || '[]'));
		const keys = new Set(targets.map((t) => [t.network, t.smartContractAddress].join(':')));
		if (keys.size === targets.length && new Set(targets.map((t) => t.token)).size === targets.length) return targets;
	} catch {
		// JSON and schema errors may contain the credentials.
	}
	throw new Error('Invalid DISPUTE_EVIDENCE_TARGETS');
}

export async function sendEvidence(
	target: EvidenceTarget,
	evidence: {
		blockchainIdentifier: string;
		disputeTxHash: string;
		headIdentifier?: string;
		disputeOutputIndex?: number;
		inputData: string;
		resultData: string;
	},
): Promise<boolean> {
	const response = await fetch(target.origin + '/api/v1/disputed-payment/evidence', {
		method: 'POST',
		redirect: 'error',
		signal: AbortSignal.timeout(10_000),
		headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + target.token },
		body: JSON.stringify({
			network: target.network,
			smartContractAddress: target.smartContractAddress,
			blockchainIdentifier: evidence.blockchainIdentifier,
			disputeTxHash: evidence.disputeTxHash,
			headIdentifier: evidence.headIdentifier,
			disputeOutputIndex: evidence.disputeOutputIndex,
			inputData: evidence.inputData,
			resultData: evidence.resultData,
		}),
	});
	if (response.status !== 200) {
		await response.body?.cancel();
		return false;
	}
	const receipt = z.object({ stored: z.literal(true), disputeTxHash: z.literal(evidence.disputeTxHash) });
	return receipt.safeParse(await response.json()).success;
}
