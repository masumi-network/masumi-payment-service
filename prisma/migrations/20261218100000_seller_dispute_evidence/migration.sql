CREATE TABLE "SellerDisputeEvidence" (
    "paymentRequestId" TEXT NOT NULL,
    "resultHash" TEXT NOT NULL,
    "encryptedData" TEXT NOT NULL,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "deliveredTxHash" TEXT,
    CONSTRAINT "SellerDisputeEvidence_pkey" PRIMARY KEY ("paymentRequestId", "resultHash"),
    CONSTRAINT "SellerDisputeEvidence_paymentRequestId_fkey" FOREIGN KEY ("paymentRequestId")
        REFERENCES "PaymentRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "SellerDisputeEvidence_nextAttemptAt_idx" ON "SellerDisputeEvidence"("nextAttemptAt");
