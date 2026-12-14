# Configuration

Configure the environment variables by copying the `.env.example` file to `.env`or `.env.local` and setup the
variables

If you run the service directly on your machine, the process reads `.env` through `dotenv`.

If you run the service with Docker:

- pass backend secrets at runtime with `docker run --env-file .env ...` or Compose `env_file`
- do not bake `.env` into the image
- pass only explicit `NEXT_PUBLIC_*` frontend values as Docker `--build-arg`
- treat every `NEXT_PUBLIC_*` variable as public client-side data

**TLDR;** Most of the variables can be left as the example values, if you want to just test the service. However you will need to set the following:

- **DATABASE_URL**: The endpoint for a PostgreSQL database to be used
- **ENCRYPTION_KEY**: The key for encrypting the wallets in the database (Please see the [Security](#security)
  section for more details and security considerations)

## Advanced Configuration

- **DATABASE_URL**: The endpoint for a PostgreSQL database to be used
- **PORT**: The port to run the server on (default is 3001)
- **ENCRYPTION_KEY**: The key for encrypting the wallets in the database (Please see the [Security](#security)
  section for more details and security considerations)
- **DATABASE_CA_CERT** _(optional)_: PEM-encoded CA certificate for database SSL connections (e.g. when using
  self-signed certificates). Use literal `\n` for newlines in the env var value. When set, the service
  automatically writes the certificate to `certs/ca-certificate.crt` at startup and appends
  `sslrootcert=<path>` to the database connection string.
- Migrations on container start (Docker image only, see
  [deployment.md](deployment.md#migrations-run-on-container-start)):
  - **MIGRATE_ON_START** _(optional)_: set `false` or `0` (any case) to start the app without applying migrations
    (default `true`)
  - **MIGRATE_DATABASE_URL** _(optional)_: direct Postgres URL for migrations, when `DATABASE_URL` goes through a
    pooler such as PgBouncer (default `DATABASE_URL`)
  - **MIGRATE_CONNECT_TIMEOUT_SECONDS** _(optional)_: how long to retry when the database is not reachable yet
    (default 60)
  - **MIGRATE_LOCK_TIMEOUT_SECONDS** _(optional)_: how long to wait while another container migrates (default 900)
- OPTIONAL: The services will run the following jobs whenever previous ones completed or after the provided
  time. (Defaults apply if not set)
  - **CHECK_WALLET_TRANSACTION_HASH_INTERVAL**: delay in seconds for checking wallet transaction hash. This also
    reruns potentially effected services by unlocking the wallet
  - **BATCH_PAYMENT_INTERVAL**: check interval in seconds for batching requests
  - **CHECK_COLLECTION_INTERVAL**: check interval in seconds for checking collection
  - **CHECK_TX_INTERVAL**: check interval in seconds for checking payment
  - **CHECK_COLLECT_REFUND_INTERVAL**: check interval in seconds for checking collection and refund
  - **CHECK_SET_REFUND_INTERVAL**: check interval in seconds for checking set refund
  - **CHECK_UNSET_REFUND_INTERVAL**: check interval in seconds for checking unset refund
  - **CHECK_AUTHORIZE_REFUND_INTERVAL**: check interval in seconds for checking authorize refund
  - **CHECK_SUBMIT_RESULT_INTERVAL**: check interval in seconds for checking submit result
  - **CHECK_REGISTRY_TRANSACTIONS_INTERVAL**: check interval in seconds for syncing registry transactions
  - **REGISTER_AGENT_INTERVAL**: check interval in seconds for registering agent
  - **DEREGISTER_AGENT_INTERVAL**: check interval in seconds for deregistering agent
  - **AUTO_DECISION_INTERVAL**: interval in seconds for automatic decision handling
  - **WEBHOOK_DELIVERY_INTERVAL**: interval in seconds for processing queued webhook deliveries
  - **WEBHOOK_CLEANUP_INTERVAL**: interval in seconds for deleting old webhook deliveries
  - **WEBHOOK_DELIVERY_RETENTION_DAYS**: days after creation before cleanup deletes a finished (Success, Failed, Cancelled) webhook delivery. The cleanup job skips Pending and Retrying deliveries. Set `0` to keep all history (whole days up to 36500, default 30)
  - **TX_SYNC_QUARANTINE_RETENTION_DAYS**: days after resolution before cleanup deletes a resolved tx-sync quarantine row. The cleanup job skips unresolved rows. Set `0` to keep all history (whole days up to 36500, default 30)
  - **LOW_BALANCE_CHECK_INTERVAL**: interval in seconds for monitored wallet low-balance checks
  - **CHECK_HYDRA_TX_INTERVAL**: interval in seconds for the Hydra L2 passes and deposit reconciliation (minimum 5, default 10)
  - **HYDRA_ESCROW_RECONCILE_INTERVAL**: minimum seconds between live-snapshot passes of the Hydra L2 escrow-state reconcile per head, the safety net behind live in-head confirmations; replay catch-up and finalized heads still run every CHECK_HYDRA_TX_INTERVAL (minimum 5, default 60)

### Cardano provider selection

Choose a provider for each network and restart the service. Existing sources keep their network-prefixed RPC keys. No database update is needed. The provider selector applies to every source on that network. Configure Hydra Host separately if it runs in another process.

For Iagon Insight's [Blockfrost-compatible API](https://insight.iagon.com/docs/api/openapi.json), set `BLOCKFROST_BASE_URL_PREPROD=https://preprod.insight.iagon.com/api/v0` and supply the Insight key in `BLOCKFROST_CUSTOM_KEY_PREPROD`. The client sends it as `project_id`. To switch back to Blockfrost, unset both variables and use a valid Blockfrost project ID.

For native Koios, set `CARDANO_PROVIDER_PREPROD=koios`. Optionally set `KOIOS_BASE_URL_PREPROD` to a full API root and `KOIOS_API_KEY_PREPROD` to a bearer token without the Bearer prefix. The default root is `https://preprod.koios.rest/api/v1`. Koios never receives the stored Blockfrost key. For a fresh Koios-only seed use `BLOCKFROST_API_KEY_PREPROD=preprod:koios` as a network marker. Keep the existing RPC provider enum in the API. Returning to Blockfrost requires replacing that marker with a project ID.

Use the same settings with the `_MAINNET` suffix for Mainnet. The default Koios root is `https://api.koios.rest/api/v1`. The Mainnet marker is `mainnet:koios`.

The Koios deployment must provide transaction CBOR, Ogmios evaluation and transaction submission. Check its request limits before enabling a busy indexer. A missing CBOR record for an indexed transaction counts as an incomplete read. Deposit reconciliation checks at most 120 candidate transactions per lookup and leaves the outcome unknown if it cannot prove the spend. Lucid swaps require a separate Blockfrost-compatible Mainnet URL and custom key. The external hydra-node chain follower uses its own configuration.

### Seeding a new database

The seed script reads **network-specific** Blockfrost keys — there is no generic `BLOCKFROST_API_KEY` variable.

| Network | Required for seed                                | Variable                       |
| ------- | ------------------------------------------------ | ------------------------------ |
| Preprod | Yes (default install path)                       | **BLOCKFROST_API_KEY_PREPROD** |
| Mainnet | Only when mainnet payment sources are configured | **BLOCKFROST_API_KEY_MAINNET** |

Obtain free API keys at [https://blockfrost.io/](https://blockfrost.io/) for the network you are using.

When seeding, you also need:

- **ADMIN_KEY**: The key of the admin user. This key has all permissions and can create new api_keys.
- OPTIONAL wallet data — used to configure payment and purchase hot wallets, or leave blank to generate new mnemonics during seed (see `prisma/seed.ts`):
  - **PURCHASE_WALLET_PREPROD_MNEMONIC** / **PURCHASE_WALLET_MAINNET_MNEMONIC**: Purchasing hot wallet mnemonics
  - **SELLING_WALLET_PREPROD_MNEMONIC** / **SELLING_WALLET_MAINNET_MNEMONIC**: Selling hot wallet mnemonics
  - **COLLECTION_WALLET_PREPROD_ADDRESS** / **COLLECTION_WALLET_MAINNET_ADDRESS**: Collection wallet addresses (strongly recommended via hardware wallet). If omitted, the selling wallet address is used.

## Frontend Build Variables

The admin frontend is statically built and any `NEXT_PUBLIC_*` value is embedded into the generated assets. Only pass
values that are safe to expose to the browser.

The Docker image supports these explicit frontend build arguments. If you do not pass
`NEXT_PUBLIC_PAYMENT_API_BASE_URL`, it defaults to `/api/v1`.

- **NEXT_PUBLIC_PAYMENT_API_BASE_URL**: Public base URL used by the admin UI to call the backend API
