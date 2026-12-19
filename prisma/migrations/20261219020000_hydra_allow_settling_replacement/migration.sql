-- Allow a HydraRelation to open a replacement head while an earlier head is
-- already settling on L1 (Closed, FanoutPossible, FanningOut), provided the
-- application verifies zero unsettled work/handoffs and independent L1 Close
-- confirmation. Postgres continues to enforce at most one pre-close head
-- (Disconnected, Connecting, Connected, Idle, Initializing, Open) per relation.
BEGIN;

DROP INDEX "HydraHead_one_live_per_relation_key";
CREATE UNIQUE INDEX "HydraHead_one_live_per_relation_key"
ON "HydraHead"("hydraRelationId")
WHERE "status" NOT IN ('Closed', 'FanoutPossible', 'FanningOut', 'Final') AND "retiredAt" IS NULL;

COMMIT;
