CREATE TABLE "ChatNotificationEvent" (
    "id" UUID NOT NULL,
    "body" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ChatNotificationEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ChatNotificationEvent_createdAt_idx" ON "ChatNotificationEvent"("createdAt");
