# Deployment Guide

You can deploy it to any cloud service which can handle docker images.

Popular services are [AWS](https://aws.amazon.com/), [GCP](https://cloud.google.com/), [Azure](https://azure.microsoft.com/) or
[Digital Ocean](https://www.digitalocean.com/)

We recommend also using a PostgreSQL database service and do backups of the database and especially wallet data.

## Run with Docker

The Docker image no longer copies `.env` files into the build context or runtime image. Backend secrets must be
provided at container runtime, and frontend `NEXT_PUBLIC_*` values must be passed explicitly as build arguments.

1. Create the `.env` file with the correct backend runtime values or inject the values directly into Docker.
2. Build the image. The default frontend API base URL is `/api/v1`, so a plain build works:

   ```
   docker build -t masumi-payment-service .
   ```

   If you need to override public frontend values, pass them explicitly as `--build-arg`:

   ```
   docker build \
     --build-arg NEXT_PUBLIC_PAYMENT_API_BASE_URL=https://example.com/api/v1 \
     -t masumi-payment-service .
   ```

   Optional public frontend build arguments supported by the image:
   - `NEXT_PUBLIC_PAYMENT_API_BASE_URL`

   Do not pass backend secrets such as `DATABASE_URL`, `ENCRYPTION_KEY`, `ADMIN_KEY`, or Blockfrost server keys as
   build arguments.

3. The container applies pending migrations each time it starts. See
   [Migrations run on container start](#migrations-run-on-container-start).

   On a new database only, migrate and seed it once before you start the container:

   ```
   docker run --rm --env-file .env masumi-payment-service sh scripts/migrate.sh
   ```

   Then run the seed. The release image cannot run the seed, because it does not contain the workspace packages
   that `prisma/seed.ts` imports. Run the seed from a checkout of the same tag or commit as the image, with the same
   `DATABASE_URL` and the seed variables listed under Getting Started in the [README](../README.md):

   ```
   pnpm run prisma:seed
   ```

4. Run the container with runtime env injection:

   ```
   docker run --env-file .env -d -p 127.0.0.1:3001:3001 masumi-payment-service
   ```

   Replacing `masumi-payment-service` with the image name, and `3001:3001` with the `host:container` ports to
   publish.

   The service serves plain HTTP and sends no HSTS header. Without TLS in front, API keys cross the network
   unencrypted. The `127.0.0.1` prefix publishes the port on the host loopback only. Put a TLS-terminating reverse
   proxy in front of it before other hosts can reach it, and do not publish the port on all interfaces without one.

5. If you use Docker Compose, keep the same split between public build args and runtime secrets:

   ```yaml
   services:
     payment-service:
       build:
         context: .
         args:
           NEXT_PUBLIC_PAYMENT_API_BASE_URL: /api/v1
       env_file:
         - .env
       ports:
         - '127.0.0.1:3001:3001'
   ```

   The same TLS requirement applies. Keep the loopback binding unless a TLS-terminating proxy is in front.

6. Verify `.env` and `frontend/.env` are excluded from the image build context via `.dockerignore`. Only
   `.env.example` files should remain available for reference.

Otherwise you can run the project locally by following the Quickstart guide in the [README](../README.md)

## Migrations run on container start

The image starts with `scripts/start.sh`. It applies all pending migrations with `scripts/migrate.sh`, then starts
the app. You do not need a separate migrate step.

- A failed migration stops the container, so the new version never serves a schema it does not know. The container
  does not retry a failed migration. See [When a migration deploy fails](#when-a-migration-deploy-fails).
- `scripts/migrate.sh` also stops with an error when the image contains no migration files.
- Several containers can start at the same time. Before it migrates, each container takes a Postgres advisory lock
  (`scripts/migrate-locked.mjs`). One container migrates. The others wait, then find nothing to apply and start.
  The waiting containers poll the lock with short statements and stay idle in between, so they do not block a
  `CREATE INDEX CONCURRENTLY` migration.
- When the database is not reachable yet, the container tries again every 2 seconds for up to
  `MIGRATE_CONNECT_TIMEOUT_SECONDS` (default 60, plus up to 10 seconds for the last attempt), then stops with an error. A wrong password, an unknown user, or an
  unknown database stops it at once.
- A container waits for the lock for up to `MIGRATE_LOCK_TIMEOUT_SECONDS` (default 900, 15 minutes), then stops with
  an error. Increase it when a release contains a migration that runs longer.
- `docker stop` during the migration step stops the migration and the container at once. The interrupted migration
  stays unfinished, so the next start stops with `P3009`. Resolve it as described in
  [When a migration deploy fails](#when-a-migration-deploy-fails). For a `CREATE INDEX CONCURRENTLY` migration, drop
  the invalid index first.

To turn this off, set `MIGRATE_ON_START=false` (`0` also works; the case does not matter). The container then starts
the app without migrating. Use it when a separate release step runs `scripts/migrate.sh` once before the containers
start, for example a pre-deploy job.

To migrate without starting the app, run the script on its own:

```
docker run --rm --env-file .env masumi-payment-service sh scripts/migrate.sh
```

`scripts/migrate.sh` reads `DATABASE_URL` only. When you run it on its own with a pooled `DATABASE_URL`, pass the
direct URL as `DATABASE_URL`, for example with `-e DATABASE_URL=<direct URL>`. It also does not take the advisory
lock, so do not run it while containers migrate on start.

### Use the direct database URL

Migrations need a direct connection to Postgres. A pooled (PgBouncer) URL does not work for them. When the app's
`DATABASE_URL` is a pooled URL, set `MIGRATE_DATABASE_URL` to the direct URL. `scripts/start.sh` uses it for the
migrations and the advisory lock only. The lock is a session lock, so it also needs the direct URL.

### Keep each migration compatible with the running version

In a rolling deploy, the new container migrates while the old version still serves traffic. It also applies all
pending migrations in one step, so you cannot stop between two migrations of the same release. Write each migration so that the old version
continues to work after it is applied:

- Add tables, columns, and indexes in one release.
- Drop or rename a column only in a later release, after no deployed version reads or writes it.

This rule applies to new migrations. Many migrations that are already in `prisma/migrations` do not follow it. For
example, `20260527010000_drop_transaction_history_scalars` drops two `Transaction` columns, and
`20261027000300_drop_hydra_head_signed_snapshot` drops a table. If your database is several releases behind, the
pending set can contain such a migration. Then the old version fails on queries that use the dropped schema, from
the moment the new container applies it until the old version stops. To prevent this, stop the old version before
you start the new one. For such a release, plan a maintenance window, or accept errors from the old version during
the deploy.

[docs/migrations/web3-cardano-v2.md](migrations/web3-cardano-v2.md) is the most important case. Its Migration A
and Migration B are already in the same release, so one run of `scripts/migrate.sh` applies both, and the old
version loses the `RegistryRequest.paymentType` column while it still uses it. If your database does not have
Migration A yet, stop the old version before you start the new one. The runbook's way to apply Migration A
alone needs `psql` and a checkout of this repository, and the release image has neither.

## When a migration deploy fails

`prisma migrate deploy` records a failed migration and then refuses to apply
anything else, including the fix. Every subsequent deploy exits with:

```
P3009 migrate found failed migrations in the target database
```

Prisma will not clear that row on its own, by design: it cannot know whether the
failed migration left the database half-changed. You decide, and you tell it.

1. Read what actually failed. The name and the Postgres error are in the output
   of the deploy that first broke, and in `_prisma_migrations`:

   ```bash
   psql "$DATABASE_URL" -c "select migration_name, started_at, finished_at, logs from \"_prisma_migrations\" where finished_at is null and rolled_back_at is null"
   ```

2. Decide which of the two it was.
   - **It changed nothing** — it failed on its first statement, or every
     statement is guarded and the objects already existed. Mark it rolled back
     so the corrected version applies on the next deploy:

     ```bash
     pnpm exec prisma migrate resolve --config prisma/prisma.config.ts --rolled-back <migration_name>
     ```

   - **It changed something and the change is what you wanted** — a partial
     apply you have since completed by hand. Mark it applied:

     ```bash
     pnpm exec prisma migrate resolve --config prisma/prisma.config.ts --applied <migration_name>
     ```

   If it changed something and you do not want it, undo that by hand first, then
   use `--rolled-back`.

3. Deploy again, and check for drift:

   ```bash
   pnpm run prisma:migrate
   ```

   ```bash
   pnpm exec prisma migrate diff --config prisma/prisma.config.ts --from-config-datasource --to-schema prisma/schema.prisma
   ```

   "No difference detected" means the database matches the schema.

Both commands take the migration's directory name, not its path — for example
`20260630105329_hydra_tmp`. Neither runs any SQL; they only write the row that
`deploy` reads.

The commands above run from a checkout of this repository. Inside the release
image, use `node_modules/.bin/prisma` in place of `pnpm exec prisma`, and
`sh scripts/migrate.sh` in place of `pnpm run prisma:migrate`. For example:

```bash
docker run --rm --env-file .env masumi-payment-service node_modules/.bin/prisma migrate resolve --config prisma/prisma.config.ts --rolled-back <migration_name>
```
