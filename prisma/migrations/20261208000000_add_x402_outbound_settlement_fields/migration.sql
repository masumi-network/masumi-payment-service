-- Outbound x402 attempts record the usage-credit reservation they took and the
-- signed EIP-3009 authorization's nonce and expiry. The outbound settlement check
-- uses them to resolve an attempt once its authorization expires: Settled when the
-- nonce was used on-chain, else Failed with the reservation given back.
-- Nullable: unlimited keys reserve nothing, Permit2 payloads carry no EIP-3009
-- nonce, and legacy rows have no record.
ALTER TABLE "X402PaymentAttempt" ADD COLUMN "reservedCreditUnit" TEXT,
ADD COLUMN "reservedCreditRowId" TEXT,
ADD COLUMN "authorizationNonce" TEXT,
ADD COLUMN "authorizationValidBefore" TIMESTAMP(3);
