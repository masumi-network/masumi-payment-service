/**
 * Step 2 of the Hydra Host migration dialog: copyable in-place redeploy
 * commands for Droplet (Docker + systemd), Docker Compose, and Railway.
 */

import { useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { CopyButton } from '@/components/ui/copy-button';
import { HydraNotice } from '@/components/hydra/HydraNotice';
import { buildRedeployInstructions, type RedeployMethod } from '@/lib/hydra-migration-redeploy';
import type { HydraHostMigrationReadiness } from '@/lib/hooks/useHydraHostMigrationReadiness';
import { UPGRADE_GUIDE_URL } from '@/lib/release';
import { cn } from '@/lib/utils';

type HydraHostRedeployPanelProps = {
  host: Pick<
    HydraHostMigrationReadiness,
    'network' | 'needsMigration' | 'readyToRedeploy' | 'clearsScriptsTxIdsOnPreprod'
  >;
  latestReleaseTag: string | null;
};

export function HydraHostRedeployPanel({ host, latestReleaseTag }: HydraHostRedeployPanelProps) {
  const [redeployMethod, setRedeployMethod] = useState<RedeployMethod>('droplet');
  const instructions = buildRedeployInstructions(host, latestReleaseTag);

  return (
    <section className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">2. Redeploy Host in place</h3>
        <a
          href={UPGRADE_GUIDE_URL}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          Upgrade guide
          <ExternalLink className="h-3 w-3" />
        </a>
      </div>

      {host.needsMigration && !host.readyToRedeploy && (
        <HydraNotice tone="info">
          <p>
            Wait until Step 1 reaches <strong>Paused</strong> before running the redeploy command
            below. Your existing data volume, keys, tokens, and firewall stay intact.
          </p>
        </HydraNotice>
      )}

      <div
        role="tablist"
        aria-label="Host deployment method"
        className="inline-flex rounded-md border bg-muted/40 p-0.5"
      >
        {(
          [
            ['droplet', 'Droplet (Docker)'],
            ['compose', 'Docker Compose'],
            ['railway', 'Railway'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={redeployMethod === id}
            onClick={() => setRedeployMethod(id)}
            className={cn(
              'rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
              redeployMethod === id
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {redeployMethod === 'droplet' && (
        <div className="relative rounded-md border bg-muted/30 p-3">
          <div className="absolute top-2 right-2">
            <CopyButton value={instructions.dropletCommand} label="Copy droplet upgrade command" />
          </div>
          <pre className="overflow-x-auto pr-9 font-mono text-xs leading-relaxed">
            {instructions.dropletCommand}
          </pre>
        </div>
      )}

      {redeployMethod === 'compose' && (
        <div className="relative rounded-md border bg-muted/30 p-3">
          <div className="absolute top-2 right-2">
            <CopyButton
              value={instructions.composeCommand}
              label="Copy Docker Compose upgrade command"
            />
          </div>
          <pre className="overflow-x-auto pr-9 font-mono text-xs leading-relaxed">
            {instructions.composeCommand}
          </pre>
        </div>
      )}

      {redeployMethod === 'railway' && (
        <ol className="list-decimal space-y-1.5 rounded-md border bg-muted/30 py-3 pl-8 pr-4 text-xs leading-relaxed text-foreground">
          {instructions.railwaySteps.map((step, index) => (
            <li key={index}>{step}</li>
          ))}
        </ol>
      )}

      {host.clearsScriptsTxIdsOnPreprod && (
        <p className="text-xs text-muted-foreground">
          Preprod tip: Hydra 2.5.0 reads official preprod scripts via{' '}
          <span className="font-mono">--network preprod</span> directly, so you can clear{' '}
          <span className="font-mono">HYDRA_HOST_SCRIPTS_TX_IDS</span>.
        </p>
      )}
    </section>
  );
}
