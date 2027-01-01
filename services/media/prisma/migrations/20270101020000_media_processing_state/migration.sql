-- CreateEnum
CREATE TYPE "MediaProcessingStatus" AS ENUM ('PENDING', 'PROCESSING', 'READY', 'FAILED', 'NOT_APPLICABLE');

-- AlterTable
ALTER TABLE "MediaAsset"
  ADD COLUMN "variantBytes" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "previewKey" TEXT,
  ADD COLUMN "processingStatus" "MediaProcessingStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "processingAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "processingError" TEXT,
  ADD COLUMN "processedAt" TIMESTAMPTZ(3);

-- Backfill existing records cleanly
UPDATE "MediaAsset"
SET
  "processingStatus" = 'NOT_APPLICABLE',
  "processedAt" = "updatedAt"
WHERE "contentType" NOT IN ('image/jpeg', 'image/png', 'image/webp');

UPDATE "MediaAsset"
SET
  "processingStatus" = 'READY',
  "previewKey" = "objectKey" || '.preview.webp',
  "processedAt" = "updatedAt"
WHERE "contentType" IN ('image/jpeg', 'image/png', 'image/webp')
  AND "thumbnailKey" LIKE '%.thumb.webp';

-- CreateIndex
CREATE INDEX "MediaAsset_processingStatus_contentType_createdAt_id_idx"
  ON "MediaAsset"("processingStatus", "contentType", "createdAt", "id");
