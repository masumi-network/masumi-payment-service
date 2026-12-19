/**
 * Step 3 of the Hydra Host migration dialog: verify the upgraded Host version
 * and script catalogue, resume paused nodes, and re-enable head placement.
 */

import { Loader2, PlayCircle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { HydraHostMigrationReadiness } from '@/lib/hooks/useHydraHostMigrationReadiness';

type HydraHostVerifyResumeSectionProps = {
  host: HydraHostMigrationReadiness;
  expectedShort: string;
  busyAction: string | null;
  onCheckNow: () => void;
  onResumeHost: () => void;
  onUndrainHost: () => void;
};

export function HydraHostVerifyResumeSection({
  host,
  expectedShort,
  busyAction,
  onCheckNow,
  onResumeHost,
  onUndrainHost,
}: HydraHostVerifyResumeSectionProps) {
  return (
    <section className="space-y-2.5">
      <h3 className="text-sm font-semibold">3. Verify and resume</h3>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border px-3.5 py-3">
        <div className="space-y-0.5 text-xs">
          <p className="text-sm font-medium">
            {host.versionMatches && host.scriptCatalogueMatches
              ? `Host matches Hydra ${expectedShort}`
              : `Waiting for Host to report Hydra ${expectedShort}`}
          </p>
          <p className="text-muted-foreground">
            After the container restarts, press Check now to confirm the version and script
            catalogue match, then Resume.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={host.readyToRedeploy || host.neverProbed ? 'default' : 'outline'}
            disabled={busyAction !== null}
            onClick={onCheckNow}
          >
            {busyAction === 'check' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Check now
          </Button>

          {host.pausePhase !== 'Active' && (
            <Button
              type="button"
              size="sm"
              variant={host.canResume ? 'default' : 'outline'}
              disabled={!host.canResume || busyAction !== null}
              onClick={onResumeHost}
            >
              {busyAction === 'resume' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <PlayCircle className="h-3.5 w-3.5" />
              )}
              Resume host
            </Button>
          )}

          {!host.needsMigration && host.pausePhase === 'Active' && host.isDrainingNewHeads && (
            <Button type="button" size="sm" disabled={busyAction !== null} onClick={onUndrainHost}>
              {busyAction === 'undrain' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Take new heads again
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
