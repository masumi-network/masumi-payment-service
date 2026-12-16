-- CreateTable
CREATE TABLE "X402GuardedWallet" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "evmWalletId" TEXT NOT NULL,
    "exchainWalletId" TEXT NOT NULL,
    "safeAddress" TEXT NOT NULL,
    "ownerAddress" TEXT NOT NULL,
    "owners" TEXT[],
    "shadow" BOOLEAN NOT NULL DEFAULT false,
    "governedAssets" TEXT[],
    "constitutionId" TEXT NOT NULL,
    "mandateEnglish" TEXT NOT NULL,
    "saltNonce" TEXT,

    CONSTRAINT "X402GuardedWallet_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "X402PaymentAttempt" ADD COLUMN "payerAddress" TEXT;

-- Backfill existing outbound attempts with their owning EOA address before guarded Safes existed
UPDATE "X402PaymentAttempt" AS a
SET "payerAddress" = LOWER(w."address")
FROM "X402EvmWallet" AS w
WHERE a."evmWalletId" = w."id"
  AND a."direction" = 'OutboundPayment'
  AND a."payerAddress" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "X402GuardedWallet_evmWalletId_key" ON "X402GuardedWallet"("evmWalletId");

-- CreateIndex
CREATE INDEX "X402GuardedWallet_safeAddress_idx" ON "X402GuardedWallet"("safeAddress");

-- CreateIndex
CREATE INDEX "X402GuardedWallet_exchainWalletId_idx" ON "X402GuardedWallet"("exchainWalletId");

-- AddForeignKey
ALTER TABLE "X402GuardedWallet" ADD CONSTRAINT "X402GuardedWallet_evmWalletId_fkey" FOREIGN KEY ("evmWalletId") REFERENCES "X402EvmWallet"("id") ON DELETE CASCADE ON UPDATE CASCADE;
