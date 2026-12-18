# Upgrading Hydra from 2.4.1 to 2.5.0

This runbook covers the move of every Hydra Host, payment service and Exchain co-signer integration from `hydra-node` 2.4.1 to 2.5.0. Read the first section before touching a Host. The upgrade is not reversible, and any head open when its node upgrades cannot be verified or used by 2.5.0.

Provenance tags: VERIFIED = executed and observed in this repo or against the 2.5.0 binary / preprod network. REPORTED = from upstream release notes (`cardano-scaling/hydra` tags 2.4.2 and 2.5.0).

## Why upgrade

Hydra 2.4.2 fixed a critical security vulnerability (**GHSA-f825-9gwc-h5xq**): a closing snapshot with pending commits or decommits could expose funds or lock a head during partial fanout (REPORTED). The fix splits the snapshot commitment into two accumulators (`accumulator` over `utxo ∪ utxoToDecommit`, and `appliedAccumulator` over `utxo ∪ utxoToCommit`) and signs both in a 7-component CBOR payload (VERIFIED in `Hydra/Tx/Snapshot.hs` at tag 2.5.0).

Hydra 2.5.0 builds on 2.4.2 with (REPORTED & VERIFIED):
1. A larger KZG trusted setup (`32,768` G1 powers -> `32,767` max outputs per snapshot, up from `4,095`, `#2932`).
2. Fix for the Blockfrost `AssetNameMissing` crash when reading upstream pre-published scripts (`#2926`), so `--network preprod` works directly without self-publishing scripts.
3. `--monitoring-host IP` flag (default `127.0.0.1`, `#2972`), allowing the Host supervisor to pin Prometheus metrics explicitly to loopback.
4. Deposit, decrement and `AckSn` stall fixes from 2.4.2 and 2.5.0.

## Before upgrading: automated readiness check in the admin dashboard

When the payment service expects Hydra 2.5.0 and a connected Hydra Host is still on 2.4.1, the admin dashboard shows a **Hydra Host upgrade needed** nudge with **Migration readiness** (`GET /hydra/host/migration-readiness`). Open it to:

1. See every blocking open/settling head, in-flight L2 transaction, top-up, withdrawal, and open invite automatically.
2. Stop taking new heads (`Draining`), close open heads, and settle `FanoutPossible` heads to L1 directly from the readiness checklist.
3. Pause the Host cleanly once all blockers are zero and wait for phase **Paused** (all `hydra-node` processes `Stopped`).
4. Both counterparties of a head must upgrade together: script hashes, trusted setup and snapshot signature payloads all changed.

## Upgrade the Hydra Host in place (no reconfigure)

`packages/hydra-host/Dockerfile` pins the multi-arch OCI index digest:

- `HYDRA_VERSION=2.5.0`
- `HYDRA_IMAGE_DIGEST=sha256:efa208bcefdc4dfcb786af50829db0cbbb138ff0127811eebc37494ce345d1be` (VERIFIED via `docker buildx imagetools inspect ghcr.io/cardano-scaling/hydra-node:2.5.0`).

On an existing Docker + systemd droplet, use `packages/hydra-host/scripts/hydra-host-upgrade` to redeploy in place while preserving your `/mnt/hydra_data` volume, tokens, keys, DNS, memory limit, stop timeout, and firewall:

```bash
sudo /usr/local/sbin/hydra-host-upgrade \
  --image "ghcr.io/masumi-network/masumi-payment-service-hydra-host@sha256:<VERIFIED_DIGEST>" \
  --clear-scripts-tx-ids \
  --backup-dir /srv/hydra/backups
```

Use `--dry-run` first to inspect the reconstructed container flags (secrets are redacted). Omit `--clear-scripts-tx-ids` on mainnet; on preprod, clearing `HYDRA_HOST_SCRIPTS_TX_IDS` lets 2.5.0 resolve upstream's official scripts via `--network preprod` directly.

After the container restarts, press **Check now** and **Resume host** in Step 3 of the Migration readiness dialog (and **Take new heads again** if draining).

## Re-pin the payment service

Update any explicit Hydra pins in `.env` (or leave `HYDRA_HEAD_SCRIPT_HASH` / `HYDRA_DEPOSIT_SCRIPT_HASH` unset to use the updated code defaults):

| Variable | 2.5.0 value |
| --- | --- |
| `HYDRA_EXPECTED_VERSION` | `2.5.0-d72a30e6445006ad50510fc2a1a9358dc9cb163e` |
| `HYDRA_EXPECTED_SCRIPT_CATALOGUE_HASH` | `sha256:b4d1c416d631d9375ad9590963d9269206f0373574837ab58fc1fcd3a460163f` |
| `HYDRA_HEAD_SCRIPT_HASH` | `89b3a80b70c0978c01c6123c6b685cda7adb4540e3693e58c207480b` |
| `HYDRA_DEPOSIT_SCRIPT_HASH` | `85653fecc2d185c67b90ad223021df0c5c170f20b91628c09e42be83` |

`1d511733200df551c8cd8cddb3160ed39087af815638be37a1b80ffd` (2.4.1 `vHead`) remains in `LEGACY_HYDRA_HEAD_SCRIPT_HASHES` so L1 re-observation of historical 2.4.1 heads keeps working.

## Coordinate with Exchain co-signer

In-head guarded smart wallet co-signing (`POST /v1/cosign` with `context.hydraSnapshot`) requires Exchain to adopt the Hydra 2.5.0 snapshot format and KZG trusted setup before opening 2.5.0 heads with guarded wallets. See [docs/plans/2026-10-12-exchain-cosign-hydra-head-id.md](plans/2026-10-12-exchain-cosign-hydra-head-id.md) for the full contract:

1. Accept `appliedAccumulator` (`^[0-9a-f]{64}$`) in `context.hydraSnapshot`.
2. Build the 7-field CBOR snapshot signable bytes (`headId || version || number || accumulator || appliedAccumulator || decommitOutputsHash || commitOutputsHash`).
3. Verify `blake2b_256(commitment) == appliedAccumulator` (instead of `accumulator`) and check KZG pairing using Hydra 2.5.0's `[τ]₂` G2 constant (`a78b94342f7d47a92f8618d0cf60cd3f8c77279ffafb2f0d71e4be074979f1b2f536007e9dcd236abaabcac3769930791224556839c0c3b5bf3f3bad9727dfc5c3326539883a6b798bef5302776ede7b939374a236e96658b269c3f4a2ea859e`).
