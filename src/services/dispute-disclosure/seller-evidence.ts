import { PaymentSourceType, TransactionLayer, type Network } from '@masumi/payment-core/db';
import { z } from '@masumi/payment-core/zod';
import createHttpError from 'http-errors';
import { encrypt } from '@/utils/security/encryption';
import { generateHash } from '@/utils/crypto';
import { evidenceTargets } from './destination';

const plaintext = z
	.string()
	.min(1)
	.refine(
		(value) =>
			!value.includes('\0') && Buffer.byteLength(value) <= 2_000_000 && Buffer.from(value).toString() === value,
		'Expected UTF-8 text without NUL, up to 2,000,000 bytes',
	);

export const sellerEvidenceSchema = z
	.object({
		inputData: plaintext.describe('Original input string hashed for this payment'),
		resultData: plaintext.describe('Original output string hashed for this result'),
	})
	.strict()
	.describe(
		'Opt in to encrypted local storage and automatic delivery to the configured admin dashboard only on a confirmed V2 dispute.',
	);

export function prepareSellerEvidence(
	payment: {
		layer: TransactionLayer;
		inputHash: string;
		PaymentSource: { network: Network; smartContractAddress: string; paymentSourceType: PaymentSourceType };
	},
	expectedResultHash: string,
	evidence: z.infer<typeof sellerEvidenceSchema>,
) {
	const source = payment.PaymentSource;
	if (source.paymentSourceType !== PaymentSourceType.Web3CardanoV2)
		throw createHttpError(400, 'Automatic evidence delivery requires a V2 payment');
	if (
		!evidenceTargets().some(
			(t) => t.network === source.network && t.smartContractAddress === source.smartContractAddress,
		)
	)
		throw createHttpError(409, 'No admin evidence destination configured for this contract');
	const resultHash = generateHash(evidence.resultData);
	if (
		generateHash(evidence.inputData) !== payment.inputHash.toLowerCase() ||
		resultHash !== expectedResultHash.toLowerCase()
	)
		throw createHttpError(400, 'Evidence does not match the payment input and result hashes');
	return { resultHash, encryptedData: encrypt(JSON.stringify(evidence)) };
}
