/**
 * Guided parallel Hydra Host cutover panel for zero-downtime upgrades across
 * long L1 contestation windows (e.g. 5 days on Mainnet).
 *
 * Lets operators drain the old Host, withdraw and close its heads, connect a
 * fresh Host on the target release in parallel, and open replacement heads once
 * old heads are empty and L1-confirmed Closed — without waiting days for fanout.
 */

import Link from 'next/link';
import { ArrowRight, CheckCircle2, Clock, Loader2, PlusCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { HydraNotice } from '@/components/hydra/HydraNotice';
import {
  shortHydraVersion,
  type HydraHostMigrationReadiness,
} from '@/lib/hooks/useHydraHostMigrationReadiness';

type HydraHostParallelCutoverPanelProps = {
  host: HydraHostMigrationReadiness;
  activeTargetHosts: HydraHostMigrationReadiness[];
  busyAction: string | null;
  onDrainHost: () => void;
  onConnectNewHost: () => void;
  onNavigateToHeads: () => void;
};

function StepItem({
  done,
  title,
  detail,
  action,
}: {
  done: boolean;
  title: string;
  detail: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2 py-2.5">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        {done ? (
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600 dark:text-green-400" />
        ) : (
          <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        )}
        <div className="min-w-0">
          <p className="text-sm font-medium leading-5">{title}</p>
          <p className="text-xs leading-5 text-muted-foreground">{detail}</p>
        </div>
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

export function HydraHostParallelCutoverPanel({
  host,
  activeTargetHosts,
  busyAction,
  onDrainHost,
  onConnectNewHost,
  onNavigateToHeads,
}: HydraHostParallelCutoverPanelProps) {
  const expectedShort = shortHydraVersion(host.expectedHydraVersion);
  const currentShort = shortHydraVersion(host.currentHydraVersion);
  const hasReplacementHost = activeTargetHosts.length > 0;
  const openHeadCount = host.blockingHeads.filter((head) => head.status === 'Open').length;
  const allHeadsReplacementReady =
    host.blockingHeads.length === 0 ||
    host.blockingHeads.every(
      (head) => head.canOpenReplacementHead === true || head.hasReplacementHead === true,
    );

  return (
    <div className="space-y-3">
      <HydraNotice tone="info">
        <p>
          Keep <span className="font-medium">{host.hostName}</span> on Hydra {currentShort} while
          its heads finish L1 settlement, and connect a fresh Hydra {expectedShort} Host in
          parallel. Both counterparties must update their payment service before opening a
          replacement head while an earlier head settles.
        </p>
      </HydraNotice>

      <div className="divide-y rounded-md border px-3.5">
        <StepItem
          done={host.isDrainingNewHeads}
          title={`Stop new heads on ${host.hostName}`}
          detail={
            host.isDrainingNewHeads
              ? 'Draining. Existing heads keep running for withdraw, close, and fanout while new heads route to an active target Host.'
              : 'Set this Host to Draining so new heads automatically place on the new Host.'
          }
          action={
            !host.isDrainingNewHeads ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyAction !== null}
                onClick={onDrainHost}
              >
                {busyAction === 'drain' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Stop taking new heads
              </Button>
            ) : null
          }
        />

        <StepItem
          done={allHeadsReplacementReady}
          title="Withdraw funds and close old heads"
          detail={
            host.blockingHeads.length === 0
              ? 'No active heads remain on this Host.'
              : allHeadsReplacementReady
                ? 'Every settling head is empty and clear of active escrows. Once L1 confirms the close, you can open replacement heads for the same wallet pairs.'
                : openHeadCount > 0
                  ? `Use Withdraw in Step 1 to return funds to L1 (~1 block), then Close head on the ${openHeadCount} open ${openHeadCount === 1 ? 'head' : 'heads'}.`
                  : 'Clear any remaining escrows, deposits, or contest-watch issues shown in Step 1.'
          }
        />

        <StepItem
          done={hasReplacementHost}
          title={`Connect a new Hydra ${expectedShort} Host`}
          detail={
            hasReplacementHost
              ? `${activeTargetHosts.map((item) => item.hostName).join(', ')} ${activeTargetHosts.length === 1 ? 'is' : 'are'} active on Hydra ${expectedShort} and ready for new heads.`
              : `Deploy a fresh Hydra ${expectedShort} Host on ${host.network}, then connect it here. New invites will place on it automatically.`
          }
          action={
            hasReplacementHost ? (
              <Button asChild type="button" size="sm" variant="outline">
                <Link href="/hydra-heads" onClick={onNavigateToHeads}>
                  Open replacement head
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={busyAction !== null}
                onClick={onConnectNewHost}
              >
                <PlusCircle className="h-3.5 w-3.5" />
                Connect new Host
              </Button>
            )
          }
        />

        <StepItem
          done={host.blockingHeads.length === 0}
          title="Settle old heads when contestation ends"
          detail={
            host.blockingHeads.length === 0
              ? `All heads on ${host.hostName} are Final. You can pause and upgrade it in place or remove it.`
              : `Leave ${host.hostName} running on Hydra ${currentShort} until each closing head reaches FanoutPossible, then click Settle on chain in Step 1.`
          }
        />
      </div>
    </div>
  );
}
