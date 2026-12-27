ALTER TABLE "Call" ADD COLUMN "directRecipientId" UUID;
CREATE INDEX "Call_directRecipientId_status_idx" ON "Call"("directRecipientId", "status");
CREATE UNIQUE INDEX "Call_one_open_direct_call" ON "Call"("groupId")
  WHERE "directRecipientId" IS NOT NULL AND "status" IN ('PENDING', 'ACTIVE');
