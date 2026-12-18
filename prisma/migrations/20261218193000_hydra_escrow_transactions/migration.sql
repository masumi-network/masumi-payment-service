CREATE TABLE "HydraEscrowTransaction" (
    "hydraHeadId" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "encryptedCbor" TEXT NOT NULL,
    CONSTRAINT "HydraEscrowTransaction_pkey" PRIMARY KEY ("hydraHeadId", "txHash"),
    CONSTRAINT "HydraEscrowTransaction_hydraHeadId_fkey"
      FOREIGN KEY ("hydraHeadId") REFERENCES "HydraHead"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "HydraDisputeReceipt" (
    "hydraHeadId" TEXT NOT NULL,
    "blockchainIdentifier" TEXT NOT NULL,
    "resolvedTxHash" TEXT NOT NULL,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" TIMESTAMP(3),
    CONSTRAINT "HydraDisputeReceipt_pkey" PRIMARY KEY ("hydraHeadId", "blockchainIdentifier"),
    CONSTRAINT "HydraDisputeReceipt_hydraHeadId_fkey"
      FOREIGN KEY ("hydraHeadId") REFERENCES "HydraHead"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "HydraDisputeReceipt_deliveredAt_nextAttemptAt_idx"
    ON "HydraDisputeReceipt"("deliveredAt", "nextAttemptAt");
