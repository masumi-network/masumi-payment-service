/**
 * The KZG accumulator a Hydra snapshot commits to.
 *
 * Split from snapshot-verification because it shares nothing with it but a
 * string: this side is field arithmetic over BLS12-381 — polynomial roots, an
 * NTT-backed multiply, and a multi-scalar multiplication against a bundled
 * trusted setup — while that side is about what a snapshot means. The boundary
 * is `computeHydraAccumulatorHash`, which takes serialized outputs and returns
 * a commitment; nothing else here escapes.
 *
 * The trusted setup is verified against its SHA-256 on first use and cached,
 * because a substituted setup would let a forged accumulator verify.
 */

import { bls12_381 } from 'ethereum-cryptography/bls.js';
import { blake2b } from 'ethereum-cryptography/blake2b.js';
import { createHash } from 'node:crypto';

import { HydraProtocolError } from './errors';
import { HYDRA_KZG_G1_0 } from './kzg/hydra-kzg-g1-0';
import { HYDRA_KZG_G1_1 } from './kzg/hydra-kzg-g1-1';
import { HYDRA_KZG_G1_2 } from './kzg/hydra-kzg-g1-2';
import { HYDRA_KZG_G1_3 } from './kzg/hydra-kzg-g1-3';
import { HYDRA_KZG_G1_4 } from './kzg/hydra-kzg-g1-4';
import { HYDRA_KZG_G1_5 } from './kzg/hydra-kzg-g1-5';
import { HYDRA_KZG_G1_6 } from './kzg/hydra-kzg-g1-6';
import { HYDRA_KZG_G1_7 } from './kzg/hydra-kzg-g1-7';
import { HYDRA_KZG_241_G1_BASE64 } from './kzg/hydra-kzg-241-g1';
import {
	MAX_HYDRA_241_SNAPSHOT_OUTPUTS,
	MAX_HYDRA_SNAPSHOT_OUTPUTS,
	type HydraSnapshotProtocol,
} from './snapshot-limits';

const BLS_SCALAR_ORDER = bls12_381.fields.Fr.ORDER;
const BLS_SCALAR_GENERATOR = 7n;
const TRUSTED_SETUP_POINT_COUNT = 32768;
const TRUSTED_SETUP_241_POINT_COUNT = 4096;
const TRUSTED_SETUP_POINT_BYTES = 48;
const TRUSTED_SETUP_SHA256 = 'e55607d39649fbec38c5c4e4df70b0c8316f77c84dd23c1fc92feb3580145752';
const TRUSTED_SETUP_241_SHA256 = '08797579f6cfd5788eddc1a215d64dcfabd04acbcaf2953fb2c1afb830f43315';
const TRUSTED_SETUP_G1_CHUNKS = [
	HYDRA_KZG_G1_0,
	HYDRA_KZG_G1_1,
	HYDRA_KZG_G1_2,
	HYDRA_KZG_G1_3,
	HYDRA_KZG_G1_4,
	HYDRA_KZG_G1_5,
	HYDRA_KZG_G1_6,
	HYDRA_KZG_G1_7,
] as const;

function mod(value: bigint): bigint {
	const reduced = value % BLS_SCALAR_ORDER;
	return reduced < 0n ? reduced + BLS_SCALAR_ORDER : reduced;
}

function modPow(base: bigint, exponent: bigint): bigint {
	let result = 1n;
	let factor = mod(base);
	let remaining = exponent;
	while (remaining > 0n) {
		if ((remaining & 1n) === 1n) result = mod(result * factor);
		factor = mod(factor * factor);
		remaining >>= 1n;
	}
	return result;
}

function ntt(values: bigint[], inverse: boolean): void {
	const size = values.length;
	for (let index = 1, reversed = 0; index < size; index++) {
		let bit = size >> 1;
		for (; (reversed & bit) !== 0; bit >>= 1) reversed ^= bit;
		reversed ^= bit;
		if (index < reversed) [values[index], values[reversed]] = [values[reversed], values[index]];
	}
	for (let length = 2; length <= size; length <<= 1) {
		let root = modPow(BLS_SCALAR_GENERATOR, (BLS_SCALAR_ORDER - 1n) / BigInt(length));
		if (inverse) root = modPow(root, BLS_SCALAR_ORDER - 2n);
		for (let offset = 0; offset < size; offset += length) {
			let factor = 1n;
			for (let index = 0; index < length / 2; index++) {
				const even = values[offset + index];
				const odd = mod(values[offset + index + length / 2] * factor);
				values[offset + index] = mod(even + odd);
				values[offset + index + length / 2] = mod(even - odd);
				factor = mod(factor * root);
			}
		}
	}
	if (inverse) {
		const inverseSize = modPow(BigInt(size), BLS_SCALAR_ORDER - 2n);
		for (let index = 0; index < size; index++) values[index] = mod(values[index] * inverseSize);
	}
}

function multiplyPolynomials(left: bigint[], right: bigint[]): bigint[] {
	const resultLength = left.length + right.length - 1;
	if (Math.min(left.length, right.length) <= 32) {
		const result = Array<bigint>(resultLength).fill(0n);
		for (let leftIndex = 0; leftIndex < left.length; leftIndex++) {
			for (let rightIndex = 0; rightIndex < right.length; rightIndex++) {
				result[leftIndex + rightIndex] = mod(result[leftIndex + rightIndex] + left[leftIndex] * right[rightIndex]);
			}
		}
		return result;
	}
	let size = 1;
	while (size < resultLength) size <<= 1;
	const transformedLeft = [...left, ...Array<bigint>(size - left.length).fill(0n)];
	const transformedRight = [...right, ...Array<bigint>(size - right.length).fill(0n)];
	ntt(transformedLeft, false);
	ntt(transformedRight, false);
	for (let index = 0; index < size; index++) {
		transformedLeft[index] = mod(transformedLeft[index] * transformedRight[index]);
	}
	ntt(transformedLeft, true);
	return transformedLeft.slice(0, resultLength);
}

function polynomialFromRoots(roots: bigint[]): bigint[] {
	if (roots.length === 0) return [1n];
	let polynomials = roots.map((root) => [root, 1n]);
	while (polynomials.length > 1) {
		const next: bigint[][] = [];
		for (let index = 0; index < polynomials.length; index += 2) {
			const right = polynomials[index + 1];
			next.push(right ? multiplyPolynomials(polynomials[index], right) : polynomials[index]);
		}
		polynomials = next;
	}
	return polynomials[0];
}

type TrustedSetupCache = {
	bytes: Buffer | null;
	points: Array<ReturnType<typeof bls12_381.G1.ProjectivePoint.fromHex>>;
};

const setupCaches: Record<HydraSnapshotProtocol, TrustedSetupCache> = {
	'hydra-2.5.0': { bytes: null, points: [] },
	'hydra-2.4.1': { bytes: null, points: [] },
};

function getTrustedSetupPoints(count: number, protocol: HydraSnapshotProtocol = 'hydra-2.5.0') {
	const cache = setupCaches[protocol];
	if (cache.bytes === null) {
		const isLegacy = protocol === 'hydra-2.4.1';
		const setupBytes = isLegacy
			? Buffer.from(HYDRA_KZG_241_G1_BASE64, 'base64')
			: Buffer.concat(TRUSTED_SETUP_G1_CHUNKS.map((chunk) => Buffer.from(chunk, 'base64')));
		const expectedCount = isLegacy ? TRUSTED_SETUP_241_POINT_COUNT : TRUSTED_SETUP_POINT_COUNT;
		const expectedSha = isLegacy ? TRUSTED_SETUP_241_SHA256 : TRUSTED_SETUP_SHA256;
		if (
			setupBytes.length !== expectedCount * TRUSTED_SETUP_POINT_BYTES ||
			createHash('sha256').update(setupBytes).digest('hex') !== expectedSha
		) {
			throw new HydraProtocolError('Bundled Hydra KZG trusted setup failed its integrity check');
		}
		cache.bytes = setupBytes;
	}
	while (cache.points.length < count) {
		const index = cache.points.length;
		const pointBytes = cache.bytes.subarray(index * TRUSTED_SETUP_POINT_BYTES, (index + 1) * TRUSTED_SETUP_POINT_BYTES);
		cache.points.push(bls12_381.G1.ProjectivePoint.fromHex(pointBytes));
	}
	return cache.points.slice(0, count);
}

/** An output's root in the accumulator polynomial: blake2b-224(sha256(Plutus TxOut bytes)) as an integer. */
export function hydraAccumulatorRoot(serializedOutput: string): bigint {
	const outputHash = createHash('sha256').update(Buffer.from(serializedOutput, 'hex')).digest();
	return BigInt(`0x${Buffer.from(blake2b(outputHash, 28)).toString('hex')}`);
}

/** The signed accumulator field: blake2b-256 of the compressed G1 commitment. */
export function hydraAccumulatorHashOfCommitment(commitment: Uint8Array): string {
	return Buffer.from(blake2b(commitment, 32)).toString('hex');
}

function rootsOf(serializedOutputs: Iterable<string>, protocol: HydraSnapshotProtocol = 'hydra-2.5.0'): bigint[] {
	const outputs = [...serializedOutputs];
	const limit = protocol === 'hydra-2.4.1' ? MAX_HYDRA_241_SNAPSHOT_OUTPUTS : MAX_HYDRA_SNAPSHOT_OUTPUTS;
	if (outputs.length > limit) {
		throw new HydraProtocolError(`Hydra snapshot exceeded the ${limit}-output KZG limit`);
	}
	return outputs.map(hydraAccumulatorRoot);
}

/** [p(τ)]₁ for coefficients lowest first. */
function commitPolynomial(coefficients: bigint[], protocol: HydraSnapshotProtocol = 'hydra-2.5.0'): Uint8Array {
	const points = getTrustedSetupPoints(coefficients.length, protocol);
	const nonzeroPoints = [];
	const nonzeroScalars = [];
	for (let index = 0; index < coefficients.length; index++) {
		if (coefficients[index] === 0n) continue;
		nonzeroPoints.push(points[index]);
		nonzeroScalars.push(coefficients[index]);
	}
	return bls12_381.G1.ProjectivePoint.msm(nonzeroPoints, nonzeroScalars).toRawBytes(true);
}

export function computeHydraAccumulatorHash(
	serializedOutputs: Iterable<string>,
	protocol: HydraSnapshotProtocol = 'hydra-2.5.0',
): string {
	return hydraAccumulatorHashOfCommitment(
		commitPolynomial(polynomialFromRoots(rootsOf(serializedOutputs, protocol)), protocol),
	);
}

/**
 * The commitment C = [P(τ)]₁ with P(x) = ∏(x + rᵢ) over every output, and the
 * KZG witness π = [P(x) / (x + r)]₁ that one output is among them. The same
 * check Hydra's head contract runs for a partial fanout (Hydra 2.4.1
 * `hydra-plutus/src/Hydra/Contract/CRS.hs` `checkMembershipPairing`), so a
 * verifier needs C, π and the one output instead of the whole UTxO set.
 * Throws when `serializedMember` is not among `serializedOutputs`.
 */
export function computeHydraMembershipWitness(
	serializedOutputs: Iterable<string>,
	serializedMember: string,
	protocol: HydraSnapshotProtocol = 'hydra-2.5.0',
): { commitment: string; witness: string } {
	const coefficients = polynomialFromRoots(rootsOf(serializedOutputs, protocol));
	const root = hydraAccumulatorRoot(serializedMember);
	// Synthetic division by (x + r), highest coefficient first.
	const degree = coefficients.length - 1;
	const quotient = Array<bigint>(Math.max(degree, 0)).fill(0n);
	let carry = 0n;
	for (let index = degree; index >= 1; index--) {
		carry = mod(coefficients[index] - root * carry);
		quotient[index - 1] = carry;
	}
	if (mod(coefficients[0] - root * carry) !== 0n) {
		throw new HydraProtocolError('The member output is not in the accumulated UTxO set');
	}
	return {
		commitment: Buffer.from(commitPolynomial(coefficients, protocol)).toString('hex'),
		witness: Buffer.from(commitPolynomial(quotient, protocol)).toString('hex'),
	};
}
