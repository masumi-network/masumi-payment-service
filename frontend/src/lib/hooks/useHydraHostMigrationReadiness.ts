/**
 * Automated Hydra Host migration readiness state and copyable in-place redeploy
 * commands (keeping the existing volume, keys, tokens, and firewall intact).
 */

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAppContext } from '@/lib/contexts/AppContext';
import { handleApiCall } from '@/lib/utils';
import type { HydraHostPausePhase } from '@/lib/hooks/useHydraHostPause';
import type { HydraHostStatus } from '@/lib/hooks/useHydraHosts';
export {
  buildRedeployInstructions,
  shortHydraVersion,
  type RedeployInstructions,
  type RedeployMethod,
} from '@/lib/hydra-migration-redeploy';

export type HydraHostMigrationStage =
  | 'up_to_date'
  | 'needs_probe'
  | 'blocked_by_heads'
  | 'blocked_by_work'
  | 'ready_to_pause'
  | 'pausing'
  | 'ready_to_redeploy'
  | 'verify_after_redeploy';

export type HydraBlockingHeadAction = 'close' | 'fanout' | 'wait' | 'inspect';

export type HydraMigrationBlockingHead = {
  id: string;
  headIdentifier: string | null;
  status: string;
  isEnabled: boolean;
  isClosing: boolean;
  initTxHash: string | null;
  contestationDeadline: string | null;
  walletAddress: string | null;
  recommendedAction: HydraBlockingHeadAction;
  hasReplacementHead?: boolean;
  canOpenReplacementHead?: boolean;
  replacementHeadBlockerReason?: string | null;
};

export type HydraHostMigrationReadiness = {
  hostId: string;
  hostName: string;
  network: 'Preprod' | 'Mainnet';
  hostStatus: HydraHostStatus;
  hasAdminToken: boolean;
  isDrainingNewHeads: boolean;
  currentHydraVersion: string | null;
  expectedHydraVersion: string;
  currentScriptCatalogueHash: string | null;
  expectedScriptCatalogueHash: string;
  versionMatches: boolean;
  scriptCatalogueMatches: boolean;
  neverProbed: boolean;
  needsMigration: boolean;
  stage: HydraHostMigrationStage;
  pausePhase: HydraHostPausePhase;
  pausedAt: string | null;
  inFlight: {
    l2Transactions: number;
    topups: number;
    withdrawals: number;
    closingHeads: number;
  };
  blockingHeads: HydraMigrationBlockingHead[];
  openInvites: number;
  readyToPause: boolean;
  readyToRedeploy: boolean;
  canResume: boolean;
  clearsScriptsTxIdsOnPreprod: boolean;
};

export type HydraHostMigrationSummary = {
  expectedHydraVersion: string;
  expectedScriptCatalogueHash: string;
  staleEnvPins?: string[];
  hostsNeedingMigration: number;
  hosts: HydraHostMigrationReadiness[];
};

type MigrationReadinessResponse = {
  200: { status: string; data: HydraHostMigrationSummary };
};

export function useHydraHostMigrationReadiness(options?: {
  network?: 'Preprod' | 'Mainnet';
  hostId?: string | null;
  enabled?: boolean;
  pollMs?: number;
}) {
  const { apiClient, capabilities } = useAppContext();
  const network = options?.network;
  const hostId = options?.hostId ?? undefined;
  const isEnabled = (options?.enabled ?? true) && !!apiClient && capabilities.canAdmin;

  const query = useQuery<HydraHostMigrationSummary>({
    queryKey: ['hydra-host-migration-readiness', hostId ?? 'all', network ?? 'all'],
    queryFn: async () => {
      const params: Record<string, string> = {};
      if (hostId) params.id = hostId;
      if (network) params.network = network;

      const response = await handleApiCall(
        () =>
          apiClient.get<MigrationReadinessResponse>({
            responseType: 'json',
            url: '/hydra/host/migration-readiness',
            query: params,
          }),
        { onError: () => undefined },
      );
      const data = response?.data?.data;
      if (!data) {
        throw new Error('Failed to load Hydra Host migration readiness');
      }
      return data;
    },
    enabled: isEnabled,
    staleTime: options?.pollMs ? 0 : 30_000,
    refetchInterval: options?.pollMs ?? false,
    networkMode: 'always',
  });

  const hosts = useMemo(() => query.data?.hosts ?? [], [query.data]);

  return {
    summary: query.data ?? null,
    hosts,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    refetch: query.refetch,
  };
}
