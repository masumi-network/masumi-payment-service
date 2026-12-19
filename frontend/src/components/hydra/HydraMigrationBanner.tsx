/**
 * Compact admin nudge shown when one or more Hydra Hosts run a different
 * hydra-node protocol version than the payment service expects.
 *
 * Quiet by default: renders nothing when every active Host is up to date, and
 * opens the guided migration readiness dialog directly on click.
 */

import { useState } from 'react';
import { AlertTriangle, ArrowRight, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAppContext } from '@/lib/contexts/AppContext';
import {
  shortHydraVersion,
  useHydraHostMigrationReadiness,
  type HydraHostMigrationReadiness,
} from '@/lib/hooks/useHydraHostMigrationReadiness';
import { HydraHostMigrationDialog } from '@/components/hydra/HydraHostMigrationDialog';

function summarizeReadiness(hosts: HydraHostMigrationReadiness[]): string {
  const target = shortHydraVersion(hosts[0]?.expectedHydraVersion);
  const totalBlockingHeads = hosts.reduce((acc, host) => acc + host.blockingHeads.length, 0);
  const readyCount = hosts.filter((host) => host.readyToRedeploy).length;

  if (hosts.length === 1) {
    const host = hosts[0];
    const current = shortHydraVersion(host.currentHydraVersion);
    if (host.readyToRedeploy) {
      return `"${host.hostName}" runs Hydra ${current} (service expects ${target}) and is paused, ready to redeploy in place.`;
    }
    if (host.blockingHeads.length > 0) {
      const noun = host.blockingHeads.length === 1 ? 'head' : 'heads';
      return `"${host.hostName}" runs Hydra ${current} (service expects ${target}). ${host.blockingHeads.length} active ${noun} must settle before redeploy.`;
    }
    if (host.readyToPause) {
      return `"${host.hostName}" runs Hydra ${current} (service expects ${target}). No blocking heads remain; ready to pause and redeploy.`;
    }
    return `"${host.hostName}" runs Hydra ${current} (service expects ${target}). Open migration readiness to finish upgrade prep.`;
  }

  if (readyCount === hosts.length) {
    return `${hosts.length} Hydra Hosts need Hydra ${target} and are paused, ready to redeploy in place.`;
  }
  if (totalBlockingHeads > 0) {
    const noun = totalBlockingHeads === 1 ? 'head' : 'heads';
    return `${hosts.length} Hydra Hosts need Hydra ${target}. ${totalBlockingHeads} active ${noun} must settle before redeploy.`;
  }
  return `${hosts.length} Hydra Hosts need Hydra ${target}. Ready to pause and redeploy in place.`;
}

export function HydraMigrationBanner({
  network,
  initialHostId,
}: {
  network?: 'Preprod' | 'Mainnet';
  initialHostId?: string | null;
}) {
  const { capabilities } = useAppContext();
  const { summary, hosts } = useHydraHostMigrationReadiness({
    network,
    enabled: capabilities.canAdmin,
  });
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const actionableHosts = hosts.filter(
    (host) =>
      (host.needsMigration || host.stage === 'verify_after_redeploy') &&
      host.hostStatus !== 'Disabled',
  );
  const staleEnvPins = summary?.staleEnvPins ?? [];

  const bannerKey = summary
    ? `${network ?? 'all'}:${summary.expectedHydraVersion}:${actionableHosts.map((h) => h.hostId).join(',')}:${staleEnvPins.join(',')}`
    : null;

  if (!capabilities.canAdmin || (actionableHosts.length === 0 && staleEnvPins.length === 0)) {
    return null;
  }

  const isDismissed = bannerKey !== null && dismissedKey === bannerKey;
  const targetShort = shortHydraVersion(summary?.expectedHydraVersion);
  const stalePinNote =
    staleEnvPins.length > 0
      ? ` Unset ${staleEnvPins.join(' and ')} in the payment service env so it uses Hydra ${targetShort}.`
      : '';
  const heading =
    actionableHosts.length > 0 ? 'Hydra Host upgrade needed' : 'Stale Hydra env pins configured';
  const body =
    actionableHosts.length > 0
      ? `${summarizeReadiness(actionableHosts)}${stalePinNote}`
      : stalePinNote.trim();

  return (
    <>
      {!isDismissed && (
        <div
          role="region"
          aria-label="Hydra Host upgrade readiness"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm dark:border-amber-900/50 dark:bg-amber-950/20"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5 text-amber-950 dark:text-amber-100">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-300" />
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium leading-5">{heading}</p>
              <p className="text-xs leading-5 text-amber-950/80 dark:text-amber-100/80">{body}</p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="sm" onClick={() => setDialogOpen(true)}>
              Migration readiness
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Dismiss Hydra upgrade notice"
              className="h-8 w-8 text-amber-950/70 hover:bg-amber-100 hover:text-amber-950 dark:text-amber-100/70 dark:hover:bg-amber-900/30 dark:hover:text-amber-100"
              onClick={() => setDismissedKey(bannerKey)}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      <HydraHostMigrationDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        network={network}
        initialHostId={initialHostId ?? actionableHosts[0]?.hostId ?? null}
      />
    </>
  );
}
