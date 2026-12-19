/**
 * Blocking head rows rendered inside Step 1 of the Hydra Host migration dialog.
 *
 * Open heads offer Withdraw (incremental decommit back to L1 in ~1 block) next
 * to Close head; settling heads show whether a replacement head can already be
 * opened on a newer Host while L1 contestation and fanout complete.
 */

import Link from 'next/link';
import { ArrowRight, ArrowUpFromLine, CheckCircle2, Flag, Loader2, XCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatDateTime } from '@/lib/format-date';
import type { HydraMigrationBlockingHead } from '@/lib/hooks/useHydraHostMigrationReadiness';
import { shortenAddress } from '@/lib/utils';

type HydraMigrationBlockingHeadsListProps = {
  heads: HydraMigrationBlockingHead[];
  busyAction: string | null;
  isHostPaused: boolean;
  onWithdrawHead: (head: HydraMigrationBlockingHead) => void;
  onCloseHead: (head: HydraMigrationBlockingHead) => void;
  onFanoutHead: (head: HydraMigrationBlockingHead) => void;
  onNavigateToHeads: () => void;
};

export function HydraMigrationBlockingHeadsList({
  heads,
  busyAction,
  isHostPaused,
  onWithdrawHead,
  onCloseHead,
  onFanoutHead,
  onNavigateToHeads,
}: HydraMigrationBlockingHeadsListProps) {
  return (
    <ul className="space-y-2 py-2.5">
      {heads.map((head) => {
        const headLabel = head.headIdentifier
          ? shortenAddress(head.headIdentifier, 8)
          : shortenAddress(head.id, 8);
        const isHeadBusy = busyAction === `head:${head.id}`;
        const isSettling =
          head.status === 'Closed' ||
          head.status === 'FanoutPossible' ||
          head.status === 'FanningOut';

        return (
          <li
            key={head.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background px-3 py-2 text-xs"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-medium">{headLabel}</span>
                <Badge variant="outline" className="text-[11px]">
                  {head.isClosing && head.status === 'Open' ? 'Closing' : head.status}
                </Badge>
                {isSettling && head.hasReplacementHead && (
                  <Badge
                    variant="outline"
                    className="gap-1 border-green-500/50 text-[11px] text-green-700 dark:text-green-400"
                  >
                    <CheckCircle2 className="h-3 w-3" />
                    Replacement active
                  </Badge>
                )}
                {isSettling && !head.hasReplacementHead && head.canOpenReplacementHead && (
                  <Badge
                    variant="outline"
                    className="gap-1 border-green-500/50 text-[11px] text-green-700 dark:text-green-400"
                  >
                    <CheckCircle2 className="h-3 w-3" />
                    Replacement ready
                  </Badge>
                )}
              </div>
              <p className="text-muted-foreground">
                {head.walletAddress ? shortenAddress(head.walletAddress, 10) : 'Local wallet'}
                {head.contestationDeadline
                  ? ` · dispute ends ${formatDateTime(head.contestationDeadline)}`
                  : ''}
              </p>
              {isSettling &&
                !head.hasReplacementHead &&
                !head.canOpenReplacementHead &&
                head.replacementHeadBlockerReason && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-400">
                    Replacement blocked: {head.replacementHeadBlockerReason}.
                  </p>
                )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {head.recommendedAction === 'close' && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs"
                    disabled={busyAction !== null || isHostPaused}
                    title={
                      isHostPaused
                        ? 'Resume the Host first to withdraw funds'
                        : 'Withdraw funds to L1 (~1 block) before closing'
                    }
                    onClick={() => onWithdrawHead(head)}
                  >
                    <ArrowUpFromLine className="h-3.5 w-3.5" />
                    Withdraw
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={busyAction !== null || isHostPaused}
                    title={
                      isHostPaused
                        ? 'Resume the Host first so the node can submit Close'
                        : undefined
                    }
                    onClick={() => onCloseHead(head)}
                  >
                    {isHeadBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5" />
                    )}
                    Close head
                  </Button>
                </>
              )}
              {head.recommendedAction === 'fanout' && (
                <Button
                  type="button"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={busyAction !== null || isHostPaused}
                  title={
                    isHostPaused ? 'Resume the Host first so the node can submit Fanout' : undefined
                  }
                  onClick={() => onFanoutHead(head)}
                >
                  {isHeadBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Flag className="h-3.5 w-3.5" />
                  )}
                  Settle on chain
                </Button>
              )}
              {head.recommendedAction === 'wait' && (
                <span className="text-muted-foreground">Waiting on L1 settlement</span>
              )}
              {head.recommendedAction === 'inspect' && (
                <Button asChild type="button" size="sm" variant="ghost" className="h-7 text-xs">
                  <Link href="/hydra-heads" onClick={onNavigateToHeads}>
                    Inspect
                    <ArrowRight className="h-3 w-3" />
                  </Link>
                </Button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
