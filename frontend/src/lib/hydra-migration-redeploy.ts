/**
 * Pure formatting and in-place redeploy command helpers for Hydra Host
 * migration readiness. Kept free of React imports so node:test exercises them
 * directly.
 */

export type RedeployMethod = 'droplet' | 'compose' | 'railway';

export type RedeployInstructions = {
  dropletCommand: string;
  composeCommand: string;
  railwaySteps: string[];
};

const HYDRA_HOST_IMAGE_REPO = 'ghcr.io/masumi-network/masumi-payment-service-hydra-host';

export function shortHydraVersion(version: string | null | undefined): string {
  if (!version) return 'unknown';
  return version.split('-')[0] ?? version;
}

export function buildRedeployInstructions(
  host: { network: 'Preprod' | 'Mainnet'; clearsScriptsTxIdsOnPreprod: boolean },
  latestReleaseTag: string | null,
): RedeployInstructions {
  const releaseTag = latestReleaseTag ?? '<RELEASE_TAG>';
  const clearPreprodFlag = host.clearsScriptsTxIdsOnPreprod ? ' \\\n  --clear-scripts-tx-ids' : '';

  const dropletCommand = [
    '# Keeps your existing /mnt/hydra_data volume, tokens, keys, DNS, memory, and firewall.',
    `sudo /usr/local/sbin/hydra-host-upgrade \\`,
    `  --image "${HYDRA_HOST_IMAGE_REPO}@sha256:<VERIFIED_DIGEST>"${clearPreprodFlag} \\`,
    `  --backup-dir /srv/hydra/backups`,
    '',
    '# Or verify the signed release manifest automatically first:',
    `# release=${releaseTag} approved_commit=<REVIEWED_COMMIT_SHA>`,
    `# sudo /usr/local/sbin/hydra-host-upgrade \\`,
    `#   --verify-release /srv/hydra/release-public.pem "$release" "$approved_commit"${clearPreprodFlag} \\`,
    `#   --backup-dir /srv/hydra/backups`,
  ].join('\n');

  const composeEnvLine = host.clearsScriptsTxIdsOnPreprod
    ? `# Update HYDRA_HOST_IMAGE to the verified digest and clear HYDRA_HOST_SCRIPTS_TX_IDS in .env\n`
    : `# Update HYDRA_HOST_IMAGE to the verified digest in .env\n`;

  const composeCommand = [
    `${composeEnvLine}docker compose -f packages/hydra-host/docker-compose.yml pull hydra-host`,
    `docker compose -f packages/hydra-host/docker-compose.yml up -d --no-deps hydra-host`,
  ].join('\n');

  const railwaySteps = [
    `Open your Hydra Host service in Railway (${host.network}) and keep the attached volume mounted at /data.`,
    `Set the source image to the verified ${releaseTag} digest (${HYDRA_HOST_IMAGE_REPO}@sha256:...).`,
    ...(host.clearsScriptsTxIdsOnPreprod
      ? [
          'Clear HYDRA_HOST_SCRIPTS_TX_IDS so Hydra 2.5.0 uses --network preprod official scripts directly.',
        ]
      : []),
    'Confirm RAILWAY_DEPLOYMENT_DRAINING_SECONDS=250 is set, then click Deploy.',
  ];

  return { dropletCommand, composeCommand, railwaySteps };
}
