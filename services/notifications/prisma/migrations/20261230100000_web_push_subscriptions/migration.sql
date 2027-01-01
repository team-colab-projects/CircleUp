ALTER TABLE "DeviceToken" ADD COLUMN "webPushPublicKey" TEXT,
ADD COLUMN "webPushAuthSecret" TEXT;

UPDATE "DeviceToken" SET "revokedAt" = CURRENT_TIMESTAMP
WHERE "revokedAt" IS NULL;
