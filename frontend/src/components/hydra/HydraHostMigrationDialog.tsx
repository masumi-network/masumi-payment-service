/**
 * Guided 3-step Hydra Host migration readiness and in-place redeploy dialog:
 *   1. Automated readiness checks (blocking heads with direct Close / Fanout,
 *      in-flight work, open invites, admin key, drain + pause).
 *   2. Copyable in-place redeploy commands (Droplet, Docker Compose, Railway)
 *      that keep the existing /data volume, keys, tokens, and firewall.
 *   3. Post-redeploy verification (Check now -> Resume -> Take new heads again).
 */

import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  PauseCircle,
  PlayCircle,
  Server,
  XCircle,
} from 'lucide-react';
import { toast } from 'react-toastify';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ConnectHydraNodeDialog } from '@/components/hydra/ConnectHydraNodeDialog';
import { HydraHeadWithdrawButton } from '@/components/hydra/HydraHeadWithdrawButton';
import { HydraHostParallelCutoverPanel } from '@/components/hydra/HydraHostParallelCutoverPanel';
import { HydraHostRedeployPanel } from '@/components/hydra/HydraHostRedeployPanel';
import { HydraHostVerifyResumeSection } from '@/components/hydra/HydraHostVerifyResumeSection';
import { HydraMigrationBlockingHeadsList } from '@/components/hydra/HydraMigrationBlockingHeadsList';
import { HydraNotice } from '@/components/hydra/HydraNotice';
import { getApiErrorToastMessage } from '@/lib/api-error';
import { useAppContext } from '@/lib/contexts/AppContext';
import { closeHydraHead, fanoutHydraHead, useHydraHeadReadiness } from '@/lib/hooks/useHydraHeads';
import {
  shortHydraVersion,
  useHydraHostMigrationReadiness,
  type HydraHostMigrationReadiness,
  type HydraMigrationBlockingHead,
} from '@/lib/hooks/useHydraHostMigrationReadiness';
import { pauseHydraHost, resumeHydraHost } from '@/lib/hooks/useHydraHostPause';
import { checkHydraHost, updateHydraHost } from '@/lib/hooks/useHydraHosts';
import { useReleaseStatus } from '@/lib/hooks/useReleaseStatus';
import { useResync } from '@/lib/hooks/useResync';
import { cn, shortenAddress } from '@/lib/utils';

type HydraHostMigrationDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  network?: 'Preprod' | 'Mainnet';
  initialHostId?: string | null;
};

type PendingHeadAction = {
  head: HydraMigrationBlockingHead;
  action: 'close' | 'fanout';
};

const POLL_INTERVAL_MS = 5_000;

const STAGE_LABEL: Record<HydraHostMigrationReadiness['stage'], string> = {
  up_to_date: 'Up to date',
  needs_probe: 'Not checked yet',
  blocked_by_heads: 'Settle active heads first',
  blocked_by_work: 'Waiting on in-flight work',
  ready_to_pause: 'Ready to pause',
  pausing: 'Pausing head processes',
  ready_to_redeploy: 'Ready to redeploy in place',
  verify_after_redeploy: 'Verified, ready to resume',
};

function CheckRow({
  status,
  label,
  detail,
  action,
}: {
  status: 'ok' | 'warn' | 'block' | 'pending';
  label: string;
  detail: string;
  action?: React.ReactNode;
}) {
  const icon =
    status === 'ok' ? (
      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600 dark:text-green-400" />
    ) : status === 'block' ? (
      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
    ) : status === 'pending' ? (
      <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
    ) : (
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
    );

  return (
    <div className="flex flex-wrap items-start justify-between gap-2 py-2.5">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        {icon}
        <div className="min-w-0">
          <p className="text-sm font-medium leading-5">{label}</p>
          <p className="text-xs leading-5 text-muted-foreground">{detail}</p>
        </div>
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

function inFlightSummary(inFlight: HydraHostMigrationReadiness['inFlight']): string {
  const parts = [
    inFlight.l2Transactions > 0 ? `${inFlight.l2Transactions} L2 tx` : null,
    inFlight.topups > 0 ? `${inFlight.topups} top-up${inFlight.topups === 1 ? '' : 's'}` : null,
    inFlight.withdrawals > 0
      ? `${inFlight.withdrawals} withdrawal${inFlight.withdrawals === 1 ? '' : 's'}`
      : null,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? 'None in flight.' : `${parts.join(', ')} still settling.`;
}

export function HydraHostMigrationDialog({
  open,
  onOpenChange,
  network,
  initialHostId = null,
}: HydraHostMigrationDialogProps) {
  const { apiClient } = useAppContext();
  const resync = useResync();
  const { releaseStatus } = useReleaseStatus();
  const { summary, hosts, isLoading, error, refetch } = useHydraHostMigrationReadiness({
    network,
    enabled: open,
    pollMs: open ? POLL_INTERVAL_MS : undefined,
  });

  const [selectedHostId, setSelectedHostId] = useState<string | null>(initialHostId);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmPause, setConfirmPause] = useState(false);
  const [pendingHeadAction, setPendingHeadAction] = useState<PendingHeadAction | null>(null);
  const [withdrawHead, setWithdrawHead] = useState<HydraMigrationBlockingHead | null>(null);
  const [connectHostOpen, setConnectHostOpen] = useState(false);
  const [upgradePathOverride, setUpgradePathOverride] = useState<'in_place' | 'parallel' | null>(
    null,
  );

  useEffect(() => {
    if (open && initialHostId) {
      setSelectedHostId(initialHostId);
    }
    if (!open) {
      setUpgradePathOverride(null);
      setWithdrawHead(null);
      setConnectHostOpen(false);
    }
  }, [open, initialHostId]);

  const activeHost =
    hosts.find((host) => host.hostId === selectedHostId) ??
    hosts.find((host) => host.needsMigration || host.stage === 'verify_after_redeploy') ??
    hosts[0] ??
    null;

  const activeTargetHosts = activeHost
    ? hosts.filter(
        (host) =>
          host.hostId !== activeHost.hostId &&
          host.network === activeHost.network &&
          !host.needsMigration &&
          !host.neverProbed &&
          host.hostStatus === 'Active' &&
          host.pausePhase === 'Active',
      )
    : [];

  const defaultUpgradePath: 'in_place' | 'parallel' =
    activeHost &&
    (activeTargetHosts.length > 0 ||
      (activeHost.network === 'Mainnet' && activeHost.blockingHeads.length > 0) ||
      (activeHost.isDrainingNewHeads && activeHost.blockingHeads.length > 0))
      ? 'parallel'
      : 'in_place';
  const upgradePath = upgradePathOverride ?? defaultUpgradePath;

  const { connection: closingHeadConnection, refetch: refetchClosingHeadConnection } =
    useHydraHeadReadiness(
      pendingHeadAction?.action === 'close' ? pendingHeadAction.head.id : null,
      open && pendingHeadAction?.action === 'close',
    );
  const closeWithActiveWork =
    pendingHeadAction?.action === 'close'
      ? (closingHeadConnection?.closeWithActiveWork ?? null)
      : null;

  async function runHostAction(key: string, fn: () => Promise<void>, successMessage: string) {
    setBusyAction(key);
    try {
      await fn();
      toast.success(successMessage);
      await resync('hydra');
      await refetch();
    } catch (err) {
      toast.error(getApiErrorToastMessage(err, 'Action failed'));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleConfirmHeadAction() {
    if (!pendingHeadAction) return;
    const { head, action } = pendingHeadAction;
    setBusyAction(`head:${head.id}`);
    let keepConfirmOpen = false;
    try {
      if (action === 'close') {
        try {
          await closeHydraHead(apiClient, {
            headId: head.id,
            acknowledgeActiveEscrows: closeWithActiveWork !== null,
          });
        } catch (err) {
          toast.error(getApiErrorToastMessage(err, 'Failed to close Hydra head'));
          keepConfirmOpen = true;
          void refetchClosingHeadConnection();
          return;
        }
        toast.success('Hydra head close started');
      } else {
        await fanoutHydraHead(apiClient, { headId: head.id });
        toast.success('Hydra head fanout started');
      }
      setPendingHeadAction(null);
      await resync('hydra');
      await refetch();
    } catch (err) {
      toast.error(getApiErrorToastMessage(err, `Failed to ${action} Hydra head`));
      await refetch();
    } finally {
      setBusyAction(null);
      if (!keepConfirmOpen) {
        setPendingHeadAction(null);
      }
    }
  }

  const currentShort = shortHydraVersion(activeHost?.currentHydraVersion);
  const expectedShort = shortHydraVersion(
    activeHost?.expectedHydraVersion ?? summary?.expectedHydraVersion,
  );
  const staleEnvPins = summary?.staleEnvPins ?? [];
  const pendingHeadLabel = pendingHeadAction
    ? pendingHeadAction.head.headIdentifier
      ? shortenAddress(pendingHeadAction.head.headIdentifier, 10)
      : shortenAddress(pendingHeadAction.head.id, 10)
    : '';

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <Server className="h-4 w-4" />
              Hydra Host migration readiness
              {activeHost && (
                <Badge variant="outline" className="font-mono text-xs">
                  {activeHost.neverProbed
                    ? `expects ${expectedShort}`
                    : activeHost.needsMigration
                      ? `${currentShort} -> ${expectedShort}`
                      : `${expectedShort} verified`}
                </Badge>
              )}
            </DialogTitle>
            <DialogDescription>
              Settle open heads, pause the Host, and redeploy in place while keeping your existing
              data volume, keys, tokens, and firewall.
            </DialogDescription>
          </DialogHeader>

          {staleEnvPins.length > 0 && (
            <HydraNotice tone="warn">
              <p>
                Unset <span className="font-mono">{staleEnvPins.join(', ')}</span> in the payment
                service environment so placement uses Hydra {expectedShort}.
              </p>
            </HydraNotice>
          )}

          {isLoading ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Checking connected Hydra Hosts...
            </div>
          ) : error ? (
            <HydraNotice tone="error">
              <p>Could not load migration readiness. Try refreshing.</p>
            </HydraNotice>
          ) : !activeHost ? (
            <p className="py-6 text-sm text-muted-foreground">
              No Hydra Hosts are connected on this network.
            </p>
          ) : (
            <div className="space-y-5">
              {hosts.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {hosts.map((host) => {
                    const isSelected = host.hostId === activeHost.hostId;
                    return (
                      <Button
                        key={host.hostId}
                        type="button"
                        size="sm"
                        variant={isSelected ? 'secondary' : 'outline'}
                        className="h-7 gap-1.5 text-xs"
                        onClick={() => setSelectedHostId(host.hostId)}
                      >
                        <span>{host.hostName}</span>
                        {host.needsMigration && (
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden />
                        )}
                      </Button>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{activeHost.hostName}</span>
                  <Badge variant="outline">{activeHost.network}</Badge>
                  <Badge
                    variant="outline"
                    className={cn(
                      activeHost.stage === 'up_to_date' ||
                        activeHost.stage === 'verify_after_redeploy'
                        ? 'border-green-500/50 text-green-700 dark:text-green-400'
                        : activeHost.stage === 'ready_to_redeploy'
                          ? 'border-blue-500/50 text-blue-700 dark:text-blue-400'
                          : 'border-amber-500/50 text-amber-700 dark:text-amber-400',
                    )}
                  >
                    {STAGE_LABEL[activeHost.stage]}
                  </Badge>
                </div>
                <span className="text-xs text-muted-foreground">Auto-refreshes every 5s</span>
              </div>

              {/* Step 1: Automated readiness */}
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">1. Readiness checks</h3>
                  {activeHost.needsMigration && !activeHost.isDrainingNewHeads && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runHostAction(
                          'drain',
                          async () => {
                            await updateHydraHost(apiClient, {
                              id: activeHost.hostId,
                              status: 'Draining',
                            });
                          },
                          `${activeHost.hostName} stopped taking new heads`,
                        )
                      }
                    >
                      {busyAction === 'drain' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      Stop taking new heads
                    </Button>
                  )}
                </div>

                <div className="divide-y rounded-md border px-3.5">
                  <CheckRow
                    status={activeHost.blockingHeads.length === 0 ? 'ok' : 'block'}
                    label={`Active heads (${activeHost.blockingHeads.length})`}
                    detail={
                      activeHost.blockingHeads.length === 0
                        ? 'Every head on this Host is Idle or Final.'
                        : 'Open or settling heads cannot be continued after upgrading hydra-node. Close and settle each one to L1 first.'
                    }
                  />

                  {activeHost.blockingHeads.length > 0 && activeHost.pausePhase !== 'Active' && (
                    <div className="py-2.5">
                      <HydraNotice tone="warn">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p>
                            This Host is currently paused ({activeHost.pausePhase}), so its head
                            processes cannot submit Close or Fanout transactions yet. Resume it to
                            settle the remaining heads first.
                          </p>
                          {activeHost.hasAdminToken && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busyAction !== null}
                              onClick={() =>
                                void runHostAction(
                                  'resume-to-settle',
                                  async () => {
                                    await resumeHydraHost(apiClient, activeHost.hostId);
                                  },
                                  `${activeHost.hostName} resumed so heads can settle`,
                                )
                              }
                            >
                              {busyAction === 'resume-to-settle' ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <PlayCircle className="h-3.5 w-3.5" />
                              )}
                              Resume to settle heads
                            </Button>
                          )}
                        </div>
                      </HydraNotice>
                    </div>
                  )}

                  {activeHost.blockingHeads.length > 0 && (
                    <HydraMigrationBlockingHeadsList
                      heads={activeHost.blockingHeads}
                      busyAction={busyAction}
                      isHostPaused={activeHost.pausePhase !== 'Active'}
                      onWithdrawHead={(head) => setWithdrawHead(head)}
                      onCloseHead={(head) => setPendingHeadAction({ head, action: 'close' })}
                      onFanoutHead={(head) => setPendingHeadAction({ head, action: 'fanout' })}
                      onNavigateToHeads={() => onOpenChange(false)}
                    />
                  )}

                  <CheckRow
                    status={
                      activeHost.inFlight.l2Transactions === 0 &&
                      activeHost.inFlight.topups === 0 &&
                      activeHost.inFlight.withdrawals === 0
                        ? 'ok'
                        : 'block'
                    }
                    label="In-flight L2 work and deposits"
                    detail={inFlightSummary(activeHost.inFlight)}
                  />

                  <CheckRow
                    status={activeHost.openInvites === 0 ? 'ok' : 'warn'}
                    label={`Open invites (${activeHost.openInvites})`}
                    detail={
                      activeHost.openInvites === 0
                        ? 'No pending invites on this Host.'
                        : 'Open invites are paused automatically when you pause the Host and stay paused until Resume.'
                    }
                  />

                  <CheckRow
                    status={activeHost.hasAdminToken ? 'ok' : 'warn'}
                    label="Admin key"
                    detail={
                      activeHost.hasAdminToken
                        ? 'Stored on the payment service. Pause and Resume are available.'
                        : 'Missing. Add the admin key in Edit connection to Pause and Resume from here.'
                    }
                  />

                  <CheckRow
                    status={
                      activeHost.pausePhase === 'Paused'
                        ? 'ok'
                        : activeHost.pausePhase === 'Active'
                          ? activeHost.needsMigration
                            ? 'pending'
                            : 'ok'
                          : 'pending'
                    }
                    label={`Host pause state (${activeHost.pausePhase})`}
                    detail={
                      activeHost.pausePhase === 'Paused'
                        ? 'All supervised hydra-node processes are stopped. Safe to back up the volume and swap the image.'
                        : activeHost.pausePhase === 'Active'
                          ? activeHost.readyToPause
                            ? 'All blockers are cleared. Pause the Host before replacing the container image.'
                            : activeHost.needsMigration
                              ? 'Clear active heads and in-flight work above before pausing.'
                              : 'Running normally.'
                          : 'Waiting for the Host to finish stopping its head processes.'
                    }
                    action={
                      activeHost.needsMigration && activeHost.pausePhase === 'Active' ? (
                        <Button
                          type="button"
                          size="sm"
                          variant={activeHost.readyToPause ? 'default' : 'outline'}
                          disabled={!activeHost.readyToPause || busyAction !== null}
                          onClick={() => setConfirmPause(true)}
                        >
                          {busyAction === 'pause' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <PauseCircle className="h-3.5 w-3.5" />
                          )}
                          Pause for upgrade
                        </Button>
                      ) : null
                    }
                  />
                </div>
              </section>

              {/* Step 2: Upgrade path (In-place redeploy vs Parallel Host cutover) */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">Upgrade path</span>
                  <div
                    role="tablist"
                    aria-label="Hydra Host upgrade path"
                    className="inline-flex rounded-md border bg-muted/40 p-0.5"
                  >
                    {(
                      [
                        ['in_place', 'In-place redeploy'],
                        ['parallel', 'Parallel Host cutover'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-selected={upgradePath === id}
                        onClick={() => setUpgradePathOverride(id)}
                        className={cn(
                          'rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                          upgradePath === id
                            ? 'bg-background text-foreground shadow-xs'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {upgradePath === 'in_place' ? (
                  <HydraHostRedeployPanel
                    host={activeHost}
                    latestReleaseTag={releaseStatus?.latest?.version ?? null}
                  />
                ) : (
                  <section className="space-y-2.5">
                    <h3 className="text-sm font-semibold">2. Cut over to a parallel Host</h3>
                    <HydraHostParallelCutoverPanel
                      host={activeHost}
                      activeTargetHosts={activeTargetHosts}
                      busyAction={busyAction}
                      onDrainHost={() =>
                        void runHostAction(
                          'drain',
                          async () => {
                            await updateHydraHost(apiClient, {
                              id: activeHost.hostId,
                              status: 'Draining',
                            });
                          },
                          `${activeHost.hostName} stopped taking new heads`,
                        )
                      }
                      onConnectNewHost={() => setConnectHostOpen(true)}
                      onNavigateToHeads={() => onOpenChange(false)}
                    />
                  </section>
                )}
              </div>

              {/* Step 3: Verify & Resume */}
              <HydraHostVerifyResumeSection
                host={activeHost}
                expectedShort={expectedShort}
                busyAction={busyAction}
                onCheckNow={() =>
                  void runHostAction(
                    'check',
                    async () => {
                      await checkHydraHost(apiClient, activeHost.hostId);
                    },
                    `Checked ${activeHost.hostName}`,
                  )
                }
                onResumeHost={() =>
                  void runHostAction(
                    'resume',
                    async () => {
                      await resumeHydraHost(apiClient, activeHost.hostId);
                    },
                    `${activeHost.hostName} resumed`,
                  )
                }
                onUndrainHost={() =>
                  void runHostAction(
                    'undrain',
                    async () => {
                      await updateHydraHost(apiClient, {
                        id: activeHost.hostId,
                        status: 'Active',
                      });
                    },
                    `${activeHost.hostName} takes new heads again`,
                  )
                }
              />
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={withdrawHead !== null} onOpenChange={(next) => !next && setWithdrawHead(null)}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Withdraw funds before closing</DialogTitle>
            <DialogDescription>
              Incremental decommit moves funds back to Layer 1 in about one block while the head is
              open, so they are not locked during the contestation window.
            </DialogDescription>
          </DialogHeader>
          {withdrawHead && <HydraHeadWithdrawButton headId={withdrawHead.id} isOpen />}
        </DialogContent>
      </Dialog>

      <ConnectHydraNodeDialog
        open={connectHostOpen}
        onOpenChange={setConnectHostOpen}
        onConnected={() => {
          void resync('hydra');
          void refetch();
        }}
      />

      <ConfirmDialog
        elevatedChildStack
        open={confirmPause}
        onClose={() => setConfirmPause(false)}
        title={`Pause ${activeHost?.hostName ?? 'Hydra Host'} for upgrade?`}
        confirmLabel="Pause for upgrade"
        isLoading={busyAction === 'pause'}
        description="New work stops on this Host at once and its supervised hydra-node processes stop cleanly so you can back up the volume and swap the image in place."
        onConfirm={() => {
          if (!activeHost) return;
          setConfirmPause(false);
          void runHostAction(
            'pause',
            async () => {
              await pauseHydraHost(apiClient, activeHost.hostId, false);
            },
            `${activeHost.hostName} is pausing for upgrade`,
          );
        }}
      />

      <ConfirmDialog
        elevatedChildStack
        open={pendingHeadAction !== null}
        onClose={() => setPendingHeadAction(null)}
        title={
          pendingHeadAction?.action === 'close' && closeWithActiveWork !== null
            ? 'Closing now will take a while'
            : pendingHeadAction?.action === 'close'
              ? 'Confirm head close'
              : 'Confirm head settlement'
        }
        description={
          pendingHeadAction?.action === 'close'
            ? [
                `Close Hydra head ${pendingHeadLabel}. This stops new in-head transactions and starts the L1 dispute window before fanout.`,
                closeWithActiveWork,
              ]
                .filter((part): part is string => Boolean(part))
                .join('\n\n')
            : `Submit the L1 fanout transaction for Hydra head ${pendingHeadLabel} so all remaining funds return to Layer 1.`
        }
        acknowledgementLabel={
          pendingHeadAction?.action === 'close' && closeWithActiveWork !== null
            ? 'I understand what is still in the head will settle on L1 instead'
            : undefined
        }
        confirmLabel={
          pendingHeadAction?.action === 'close'
            ? closeWithActiveWork !== null
              ? 'Close anyway'
              : 'Close head'
            : 'Settle on chain'
        }
        isLoading={pendingHeadAction !== null && busyAction === `head:${pendingHeadAction.head.id}`}
        loadingNote="Posted to the node. This carries on without the window, and the head updates on its own."
        onConfirm={() => void handleConfirmHeadAction()}
      />
    </>
  );
}
