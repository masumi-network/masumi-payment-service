-- Outbound x402 attempts record the usage-credit reservation they took and the
-- signed authorization's method, nonce and expiry. The outbound settlement check
-- uses them to resolve an attempt once its authorization expires: Settled (with
-- the tx hash when found) when the nonce was used on-chain, else Failed with the
-- reservation given back.
-- Nullable: unlimited keys reserve nothing, and legacy rows have no record.
ALTER TABLE "X402PaymentAttempt" ADD COLUMN "reservedCreditUnit" TEXT,
ADD COLUMN "reservedCreditRowId" TEXT,
ADD COLUMN "authorizationMethod" TEXT,
ADD COLUMN "authorizationNonce" TEXT,
ADD COLUMN "authorizationValidBefore" TIMESTAMP(3),
ADD COLUMN "settlementTxHash" TEXT;

-- The check runs every minute and reads Verified rows by expiry.
CREATE INDEX "X402PaymentAttempt_status_authorizationValidBefore_idx" ON "X402PaymentAttempt"("status", "authorizationValidBefore");
