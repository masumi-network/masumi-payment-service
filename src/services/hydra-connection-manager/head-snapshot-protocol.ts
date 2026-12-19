import { prisma } from '@masumi/payment-core/db';
import { logger } from '@masumi/payment-core/logger';
import type { Network } from '@/generated/prisma/client';
import { HYDRA_241_HEAD_SCRIPT_HASH, observeHydraHeadScriptHashOnChain } from '@/lib/hydra/hydra/head-init-validation';
import type { HydraSnapshotProtocol } from '@/lib/hydra/hydra/snapshot-limits';
import { getBlockfrostInstance } from '@/utils/blockfrost';

const MAX_CACHED_HEAD_PROTOCOLS = 1024;
const verifiedHeadProtocolCache = new Map<string, HydraSnapshotProtocol>();

export function clearVerifiedHeadProtocolCache(): void {
	verifiedHeadProtocolCache.clear();
}

export function resolveHydraSnapshotProtocolFromScriptHash(
	scriptHash: string | null | undefined,
): HydraSnapshotProtocol {
	return scriptHash?.trim().toLowerCase() === HYDRA_241_HEAD_SCRIPT_HASH ? 'hydra-2.4.1' : 'hydra-2.5.0';
}

function cacheHeadProtocol(cacheKey: string, protocol: HydraSnapshotProtocol): void {
	if (verifiedHeadProtocolCache.size >= MAX_CACHED_HEAD_PROTOCOLS && !verifiedHeadProtocolCache.has(cacheKey)) {
		const oldest = verifiedHeadProtocolCache.keys().next().value;
		if (oldest !== undefined) verifiedHeadProtocolCache.delete(oldest);
	}
	verifiedHeadProtocolCache.set(cacheKey, protocol);
}

function protocolFromStoredIdentityJson(signedIdentityJson: string): HydraSnapshotProtocol | null {
	try {
		const parsed: unknown = JSON.parse(signedIdentityJson);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
		return 'appliedAccumulator' in parsed ? 'hydra-2.5.0' : 'hydra-2.4.1';
	} catch {
		return null;
	}
}

/**
 * Pin a head's snapshot verification protocol to its immutable on-chain `vHead`
 * script hash (and fall back to previously verified stored snapshots if L1 is
 * temporarily unreachable). Mutable `HydraHost.hydraVersion` is intentionally
 * never consulted here, so a misconfigured or compromised Host cannot switch a
 * 2.5.0 head to legacy 2.4.1 verification on reconnect or contest observation.
 */
export async function resolveHeadSnapshotProtocol(options: {
	hydraHeadId: string;
	headIdentifier: string | null;
	initTxHash: string | null;
	network: Network;
	rpcProviderApiKey?: string | null;
}): Promise<HydraSnapshotProtocol> {
	const { hydraHeadId, headIdentifier, initTxHash, network, rpcProviderApiKey } = options;
	if (!headIdentifier) return 'hydra-2.5.0';

	const cacheKey = `${network}:${headIdentifier.toLowerCase()}`;
	const cached = verifiedHeadProtocolCache.get(cacheKey);
	if (cached) return cached;

	if (rpcProviderApiKey) {
		try {
			const scriptHash = await observeHydraHeadScriptHashOnChain({
				observer: getBlockfrostInstance(network, rpcProviderApiKey),
				headId: headIdentifier,
				initTxHash,
			});
			if (scriptHash !== null) {
				const protocol = resolveHydraSnapshotProtocolFromScriptHash(scriptHash);
				cacheHeadProtocol(cacheKey, protocol);
				return protocol;
			}
		} catch (error) {
			logger.warn(
				'[HydraConnectionManager] Could not observe head InitTx script hash on L1; checking stored snapshots',
				{
					hydraHeadId,
					headIdentifier,
					error: error instanceof Error ? error.message : String(error),
				},
			);
		}
	}

	try {
		const stored = await prisma.hydraStoredSnapshot?.findFirst({
			where: { hydraHeadId, headIdentifier },
			orderBy: { snapshotNumber: 'desc' },
			select: { signedIdentityJson: true },
		});
		if (stored) {
			const storedProtocol = protocolFromStoredIdentityJson(stored.signedIdentityJson);
			if (storedProtocol) return storedProtocol;
		}
	} catch (error) {
		logger.warn('[HydraConnectionManager] Could not read stored snapshots for head protocol fallback', {
			hydraHeadId,
			headIdentifier,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	return 'hydra-2.5.0';
}
