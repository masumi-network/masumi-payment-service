# Automatic seller evidence for Cardano V2 disputes

A seller can supply the original input and output when submitting a result. The payment service verifies both SHA-256 commitments and encrypts the strings locally. Only a confirmed V2 dispute on Cardano L1 or in a verified open Hydra head triggers delivery. V1, purchases and ordinary refund requests do not trigger it. The signed disclosure API cannot read these staged records.

## Configure the destination

1. Have the network admins set up the [evidence receiver](https://github.com/masumi-network/masumi-admin) for their V2 contract. Confirm the dashboard origin and contract address with the admins. The script commits to the ordered admin keys, threshold and cooldown. It supplies no URL.
2. Apply the seller evidence and `20261218193000_hydra_escrow_transactions` migrations through the normal service migration process. Configure both payment nodes before locking funds. Replace the contract placeholder and restart each API and scheduler.

```dotenv
DISPUTE_EVIDENCE_TARGETS='[{"network":"Preprod","smartContractAddress":"<contract>","origin":"https://disputes.masumi.network"}]'
SELLER_EVIDENCE_RETENTION_DAYS=30
```

Use a single HTTPS origin per network and contract, without path, trailing slash or credentials. The local payment wallet signs requests, including the hashes of both strings for an evidence upload. No dashboard API key is needed. A legacy L1 receiver can still use an optional `token` of 32 to 128 URL-safe letters, digits, underscores or hyphens, unique per target. This retains bearer authentication for L1 uploads and still requires both wallet bindings before a new Hydra lock. Hydra disputes and fanouts still require signatures. An empty array disables delivery. Removing a destination pauses pending deliveries. Reconfiguring it can send already staged evidence to the new origin.

The dashboard is a trusted recipient. Its database stores the plaintext in the same fields as manual submissions. Dashboard users with read access to that network can see it. Only stage data that may be shared with those users. Keep request bodies and authorization headers out of proxy logs.

## Supply the evidence

Use the seller's existing pay key, network and wallet scope. Include the optional `disputeEvidence` object in `POST /api/v1/payment/submit-result`. For example, if the input was `question` and the output was `answer`, send the following body with the real payment identifier.

```json
{
	"network": "Preprod",
	"blockchainIdentifier": "<payment identifier>",
	"submitResultHash": "0db52f4076c082518412afd3dd3576e2cb0c63703fd7fed5e23ade60efef31d9",
	"disputeEvidence": {
		"inputData": "question",
		"resultData": "answer"
	}
}
```

Use the exact original UTF-8 strings, including whitespace. Each must be nonempty, free of NUL characters and at most 2,000,000 bytes. A hash mismatch or missing destination rejects the whole submission. Omitting the object preserves the usual hash-only flow. A hash cannot recover the original data.

For a result already on chain in `ResultSubmitted` or `Disputed`, send the same body without `submitResultHash` to `POST /api/v1/dispute-disclosure/seller`. This stages both strings without submitting another transaction. The existing individual input and result routes remain separate manual disclosures.

## Delivery and retention

Each minute the worker checks up to ten eligible payments per destination. It derives the contract address from the V2 admin slots, verifies the current hashes and transaction, then posts to `/api/v1/disputed-payment/evidence`. It refuses redirects. If indexing lags or the dashboard does not acknowledge the transaction, retries back off from one to 32 minutes while the dispute is active. The dashboard checks L1 cases against its own index. For Hydra, the dashboard verifies the head, signed snapshot and escrow transactions sent by the payment node. Uploading data grants no payout rights.

Supply fresh evidence with each changed result. A previous result stays eligible only while its hash is still current. The worker records the acknowledged dispute transaction separately for each result hash. Delivery failures log the local payment ID and attempt count.

The daily retention job removes seller evidence 30 days after a terminal withdrawal by default. Zero disables removal. Deleting a payment also removes its staged evidence. Dashboard retention is independent.

## Request evidence and settle

Use the pay key that owns the purchase or sale, with the appropriate network and wallet scope. The node signs requests to the configured dashboard with the party wallet. No dashboard signing key is needed. The buyer can request evidence even if the seller has staged nothing.

1. Once the payment is confirmed as disputed, the buyer calls `POST /api/v1/dispute-disclosure/request` with `{"network":"Preprod","blockchainIdentifier":"<payment identifier>"}`. The first accepted request fixes the deadline. The default is 72 hours after the later of that request and the contract's external dispute unlock time. Repeating the request cannot extend it.
2. Either party calls `POST /api/v1/dispute-disclosure/decision` with the same fields and `"party":"buyer"` or `"party":"seller"`. While disputed, the response data contains `evidenceDueAt`, `evidenceReceivedAt` and `decision`. The decision is null until admins have signed a valid settlement with the configured quorum. The response excludes the original input and output.
3. For an open Hydra head, either party can send the same query fields and the entire returned `decision` object to `POST /api/v1/dispute-disclosure/relay`. The node verifies the signatures and current output before signing a zero-fee escrow spend. Its wallet needs an eligible in-head collateral output of at least 5 ADA. A relay returns the transaction hash. Wait for confirmation before accounting for payment.
4. After settlement, query `/decision` again. Both parties can read `status: "settled"`, `resolvedTxHash`, `buyerValue` and `sellerValue` from their local payment history. Amounts are decimal strings.

Once requested, missing evidence blocks new payouts during the window. Timely evidence restores normal review. After a missed deadline, admins may sign only a full refund of every escrow asset to the buyer. A late upload does not reopen the window. The dashboard enforces this policy. V2 still requires admin quorum and cannot revoke a signature package already released for the same unspent output.

## Hydra 2.5 operator setup

Use the same destination on both nodes. Use heads opened on Hydra 2.5.0. Older heads must close and fan out before switching versions. The dashboard needs independent L1 access to verify the head. It needs no read token or inbound connection to a payment node.

1. For each enabled open head, each node checks the pinned session, the L1 Init transaction and the V2 contract. Its payment wallet signs a binding between its buyer or seller role, the head ID, its Hydra verification key and the Cardano key hash of its Hydra node. Those node keys can differ from the payment wallet. The scheduler retries registration each minute and refreshes successful registrations every six hours.
2. Before a new L2 lock, the buyer checks that the dashboard has both wallets registered for that contract and head. A successful answer is cached for two minutes per head and wallet pair. Failed checks retry after ten seconds. Automatic routing can fall back to L1 after the usual two-minute wait. Forced Hydra purchases wait for readiness subject to their payment deadline.
3. After a confirmed dispute, either party can send proof without further cooperation. The node sends both snapshot signatures, an escrow membership witness for each distinct accumulator, and the producing transactions from the buyer-signed lock through the disputed output. The wallet signature covers the proof. A signed snapshot proves a state existed. It cannot prove that no newer snapshot exists. A settlement signature applies only to the exact disputed output reference, and the relay verifies it against the current head.
4. Only a verified in-head settlement queues a signed receipt. Each party can query the result locally. The dashboard waits for matching receipts from both nodes before marking the in-head case settled.

The node stores verified escrow transactions encrypted for the lifetime of the local head record while a destination is configured. These records have separate retention from seller evidence. The proof omits the full head UTxO set. Complete producer transactions can still contain change outputs, other payments and metadata. The limit is 64 transactions of up to 256 KiB each and 4 MiB for the serialized proof. A node missing older transactions cannot produce a complete proof. Configure both nodes before the first lock.

If the head closes before payout, wait for confirmed fanout. A party can then send a signed request identifying the head and the L1 transaction. The dashboard checks the L1 output. The original deadline and matching evidence carry over. Admins must sign the new L1 reference.
