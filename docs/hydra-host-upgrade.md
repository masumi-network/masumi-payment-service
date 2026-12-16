# Upgrading a Hydra Host to a new release

A release of this project is one git tag, for example `0.30.0`. The tag builds
two images with the same version: the payment service and the Hydra Host. An
upgrade replaces the whole Host image: the Host code, its dependencies, the Node
runtime, etcd and `hydra-node`. The data volume stays.

The admin UI shows which release each part runs and the newest published
release. This guide is the procedure behind its **Update available** badge.

## Release integrity

VERIFIED: `.github/workflows/ghcr.yml` contains a gate for release tags and
commits on `main`. It passes `--provenance=mode=max` and `--sbom=true` to Buildx,
and names the `hydra-host-release` GitHub Environment. It signs a manifest that
contains the pushed image digest, release tag and source commit, then attaches
the manifest and signature to the release. The job fails if its signing key is
missing. The local `test-verify-release-image` test checks a valid signature and
rejects changes to the signed manifest, image, tag and commit.

INFERRED: The workflow file alone cannot require a human review or protect a
tag. Before the first release through this job, configure
`hydra-host-release` with required reviewers and restrict it to release tags.
Configure a tag ruleset that limits who can create, update, or delete project
release tags. Record the settings in the release review. The present repository
settings are not determined here.

Create a dedicated signing key outside this repository. Store its private PEM
as the `HYDRA_HOST_IMAGE_SIGNING_KEY_PEM` secret in that protected Environment.
Store the public PEM in the deployment secret store. Check its fingerprint
through an independent channel before first use or rotation. A public key
downloaded from the same release cannot establish trust in that release.

INFERRED: When the release job succeeds, the signature covers the image index
digest and its BuildKit provenance and SBOM. The digest in the job summary is
for review; do not use it to select the deployed image without verification.
The job has not been exercised against a live GHCR release in this review.

Before replacing a Host, obtain `hydra-host-image.txt` and
`hydra-host-image.txt.sig` from that release. Use the approved full source
commit from the release review, not the commit claimed by the manifest. This
example uses the GitHub CLI to download the two assets. Run it from a checkout
of the approved commit, because the verifier path is relative to the repository
root. On a droplet without a checkout, copy `verify-release-image` from that
commit first and call it by its new path.

```bash
release=0.30.0
approved_commit=REPLACE_WITH_REVIEWED_COMMIT
asset_dir="/srv/hydra/release-assets/$release"
mkdir -p "$asset_dir"
gh release download "$release" -R masumi-network/masumi-payment-service \
  -p hydra-host-image.txt -p hydra-host-image.txt.sig \
  -D "$asset_dir"
HYDRA_HOST_IMAGE=$(packages/hydra-host/scripts/verify-release-image \
  /srv/hydra/release-public.pem \
  "$asset_dir/hydra-host-image.txt" \
  "$asset_dir/hydra-host-image.txt.sig" \
  ghcr.io/masumi-network/masumi-payment-service-hydra-host \
  "$release" "$approved_commit")
printf '%s\n' "$HYDRA_HOST_IMAGE"
```

VERIFIED (local `test-verify-release-image`): The verifier exits on an invalid
signature or any mismatch. It prints only an immutable `image@sha256:...`
reference on success. Use that exact value for
Docker, Compose or Railway. Do not switch it back to a tag after verification.

## How the version is shown

| Shown                          | Meaning                                                                     |
| ------------------------------ | --------------------------------------------------------------------------- |
| `0.29.0`                       | Built from the tag itself.                                                  |
| `0.29.0 + 5 commits (abc1234)` | Built 5 commits after the tag, at commit `abc1234`.                         |
| `abc1234`                      | The build reports a commit but no tag. It was built without the build args. |
| not reported                   | The image predates release reporting, or the Host was not checked yet.      |

The newest release comes from this repository's GitHub releases. The service
asks GitHub at most once every six hours. Pre-releases count, because every
release so far is a pre-release. If GitHub has never answered, the UI shows
**not checked**. It never reports a build as up to date without an answer.
If a later check fails, the UI keeps the last answer.

A Host shows the release from its last **Check**. Press **Check** after every
redeploy.

## Before you start

1. **Read the release notes.** If the new release changes the `hydra-node`
   version, close and fan out every head on the Host first. An upgraded node
   cannot use a head opened by the previous version, and both sides of a head
   must run the same version. See
   [hydra-host-deploy-droplet.md §9](hydra-host-deploy-droplet.md) and, for
   2.3.0 to 2.4.1, [hydra-2.4.1-upgrade-runbook.md](hydra-2.4.1-upgrade-runbook.md).
   When the `hydra-node` version stays the same, open heads can stay open.
2. **Upgrade one Host at a time.** A Host serves its heads alone. While it is
   down, those heads stop, and the counterparty sees them stop too.
3. **Plan a short window.** See [How long a pause can last](#how-long-a-pause-can-last).

## The procedure

### 1. Pause the Host

In the admin UI, open the Host and press **Pause**. The pause moves through
these phases:

| Phase    | What happens                                                                                              |
| -------- | --------------------------------------------------------------------------------------------------------- |
| Draining | No new work starts on the Host's heads. Work already in flight (L2 locks, top-ups, withdrawals) finishes. |
| Stopping | The service asked the Host to stop the nodes. Each node first finishes its snapshot round.                |
| Paused   | Every node reports `Stopped`. No transaction can happen on these heads until Resume.                      |

The service moves the pause forward every 30 seconds. You can close the
browser. The pause survives restarts of the service and of the Host.

Wait for **Paused**. The panel reads the phase every 5 seconds and shows the
time of the last read. If a read fails, it shows a warning: do not take the
backup until a fresh read shows **Paused**. **Pause now** skips the wait for
in-flight work. That work then waits for Resume. Use it only when the
in-flight work is stuck.

The API is `POST /hydra/host/pause`, `GET /hydra/host/pause` and
`POST /hydra/host/resume`.

### 2. Back up the volume

Take a snapshot of the Host's data volume while the nodes are stopped. A
snapshot of stopped nodes is a clean copy. A new `hydra-node` version can
migrate `hydra.db` on its first start, with no way back.

What a snapshot does and does not cover is in
[hydra-host-deploy-droplet.md §8](hydra-host-deploy-droplet.md).

### 3. Give the container time to stop

The Host waits for each node's snapshot round before it exits. That can take up
to 240 seconds (`SHUTDOWN_GRACE_MS`). The platform must not kill the container
before that.

| Platform       | Setting                                                                       |
| -------------- | ----------------------------------------------------------------------------- |
| Docker         | `--stop-timeout 250` on `docker create` or `docker run`.                      |
| Docker Compose | `stop_grace_period: 250s` on the service.                                     |
| Railway        | Service variable `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=250`. The default is 0. |
| Other          | The time between SIGTERM and SIGKILL. Set it to 250 seconds or more.          |

With the nodes already paused, the stop is fast. The setting protects you when
a node did not stop.

### 4. Redeploy the Host image

Set `HYDRA_HOST_IMAGE` through the signed release verification above. Keep
every flag, variable and the same volume.

**Docker on a droplet**, from
[hydra-host-deploy-droplet.md §9](hydra-host-deploy-droplet.md):

When upgrading from a build without the private firewall socket, stop the
refresh timer and the Host. Install the new `hydra-peer-firewall` helper and
set `HYDRA_CONTROL_SOCKET=/mnt/hydra_data/peer-firewall.sock` and
`HYDRA_CONTROL_SOCKET_UID=10001` in `/etc/default/hydra-peer-firewall`.
Remove any `HYDRA_CONTROL_URL` setting. Recreate the container with
`HYDRA_HOST_CONTROL_SOCKET=/data/peer-firewall.sock`. The old helper still
sends its admin token over TCP, so upgrading the image alone leaves the
original issue open.

```bash
systemctl stop hydra-peer-firewall.timer hydra-peer-firewall.service
systemctl stop hydra-host
# Install the new helper and update /etc/default/hydra-peer-firewall here.
docker rm hydra-host
docker create --name hydra-host -e HYDRA_HOST_CONTROL_SOCKET=/data/peer-firewall.sock ... "$HYDRA_HOST_IMAGE"
systemctl start hydra-host
systemctl start hydra-peer-firewall.timer
systemctl start hydra-peer-firewall.service
hydra-peer-firewall verify
```

The new helper does not send the admin token over TCP. Check that the refresh
succeeded before Resume. A failed refresh keeps the peer range at baseline.
See [the deployment steps](hydra-host-deploy-droplet.md#4-the-firewall) for
the full script configuration.

**Railway.** In the Host service settings, change the source image to the
verified digest. Then deploy. The volume stays attached. A
service with a volume cannot run two deployments at once, so expect a short
downtime while the old deployment stops.

A Host built by Railway from this repository's Dockerfile needs the build args
from [packages/hydra-host/Dockerfile](../packages/hydra-host/Dockerfile) to
report its version. Without them it reports only its commit.

**Other platforms.** Replace the image, keep the volume mounted at `/data`, and
keep the environment.

After the redeploy, the nodes stay stopped. The pause stopped them, and the
Host remembers that on its volume.

### 5. Check the Host

Press **Check** on the Host. Confirm that the release shows the new version and
that the Host status is `Active`. If the `hydra-node` version changed, record
the reviewed binary version and full script catalogue in
`src/services/hydra-host/reviewed-catalogue.ts` before using the Host. Its
hash must match the parsed catalogue from the reviewed binary. Do not copy a
fingerprint from the Host to make a failed compatibility check pass. See
[hydra-operations.md](hydra-operations.md).

### 6. Resume

Press **Resume**. The service starts exactly the nodes the pause stopped, then
accepts new work again. If a node does not start, the Host stays paused and you
can press **Resume** again.

Nodes that were already stopped before the pause are started too, because the
pause recorded every node that had a head.

The pause also stops each node that is reserved for an open invite. While that
node is stopped, the Host refuses a redemption of the invite with `503` and
`Retry-After: 60`. The invite stays open, and the redeemer can retry after
Resume. Resume gives a reserved node that is still unredeemed its reservation
back. The node does not boot until a redemption gives it peers.

A Host image from before this change cannot start a reserved node that has no
peers. On such a Host, Resume fails with `peers must be configured before
starting`, and the Host stays paused. Redeploy the new Host image, then press
**Resume** again. If you must pause an older Host without an upgrade, revoke
its open invites first.

## How long a pause can last

Keep the pause as short as you can. Three limits apply:

- **The dispute window.** While the nodes are stopped, this side cannot contest
  a close. The window is 12 hours on preprod and 5 days on mainnet
  ([hydra-operations.md](hydra-operations.md)). A pause must stay well inside
  it.
- **Parked L2 actions.** An L2 action that cannot reserve its head stands down
  and tries again on a doubling schedule. After 12 attempts, a little over
  three hours, it is parked for manual action (`MAX_L2_ATTEMPTS` in
  `packages/payment-source-v2/src/services/l2-queue-rotation.ts`). A longer
  pause sends these requests to the manual-action queue.
- **The out-of-sync limit.** A node may fall 30 minutes behind the chain before
  it refuses to keep transacting. This guide does not verify how a node behaves
  after a longer stop. Aim to resume within 30 minutes.

## Upgrade the payment service too

The payment service image comes from the same tag:
`ghcr.io/masumi-network/masumi-payment-service:<tag>`. Its version shows on the
main page of the admin UI. Upgrade it the same way you deploy it today. The
container applies its database migrations when it starts. See
[deployment.md](deployment.md#migrations-run-on-container-start).

## Rotate Host tokens

The Host reads its admin and user tokens at startup. The payment service saves
new tokens through `PATCH /hydra/host`. If the Host owns any node, the service
refuses a user token update until every paused node reports `Stopped`.
The update then drops the old Head sessions. The
session sweep connects them with the new token after Resume.

1. Pause the Host and wait until its phase is **Paused**. Keep this window short:
   a stopped node cannot contest a Close.
2. Replace the tokens in the Host's protected environment file. Then recreate
   the container: `docker rm` it and run `docker create` again with the same
   flags, the same verified image digest, the same data volume, and the same
   shutdown grace period. A plain restart is not enough, because `docker start`
   and `systemctl restart` keep the environment from the original
   `docker create`. On Railway, update the variables and redeploy.
3. Send `PATCH /hydra/host` with the Host `id` and each changed `userToken` or
   `adminToken`. Do this before Resume, since Resume uses the saved admin token.
   The service checks that each node is stopped with the new user token, then
   drops old Head sessions while the Host is paused. The ordinary pause status
   may show `Stopping` between steps 2 and 3 because it still uses the old token.
4. Resume the Host. Check that each node starts and each enabled Head reconnects.
   If a session stays down, send the same `userToken` again to retry the refresh.

VERIFIED (`src/services/hydra-host/registry.ts:445`,
`src/services/hydra-invite/provisioning.ts:365`,
`src/services/hydra-invite/redemption-ports.ts:227`): A user token update, node
provisioning, and redemption starts share the Host pause lease. A concurrent
request gets `409` and can be retried after the user token update finishes. A
PATCH without `userToken`, such as an admin token or status change, takes no
lease and is not fenced against them. Head
adoption is refused with `409` while the Host is paused; retry it after Resume
(`src/routes/api/hydra/head/create-head.ts:166-167`).

An admin-only change does not restart node sessions. If you rotate both tokens,
send both in the same PATCH request. Do not put token values in logs or shell
history.
