-- Verify PostgreSQL execution plans for CircleUp cursor pagination and balance aggregation indexes.
-- Run each section against its respective service database (media, expenses, events).

-- === Media database ===
-- Replace :group_id / :album_id with real UUIDs before running.
-- EXPLAIN (ANALYZE, BUFFERS)
SELECT id, "objectKey", "thumbnailKey", "previewKey", "processingStatus", "contentType", "createdAt"
FROM "MediaAsset"
WHERE "groupId" = :'group_id'
  AND "directPeerId" IS NULL
  AND "contentType" IN ('image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime')
ORDER BY "createdAt" DESC, id DESC
LIMIT 31;

-- Backfill scan index check:
-- EXPLAIN (ANALYZE, BUFFERS)
SELECT id, "createdAt"
FROM "MediaAsset"
WHERE "processingStatus" IN ('PENDING', 'FAILED')
  AND "contentType" IN ('image/jpeg', 'image/png', 'image/webp')
  AND "processingAttempts" < 5
ORDER BY "createdAt" ASC, id ASC
LIMIT 100;

-- === Expenses database ===
-- EXPLAIN (ANALYZE, BUFFERS)
SELECT "payerId", SUM("amountMinor")
FROM "Expense"
WHERE "groupId" = :'group_id'
  AND "currency" = 'INR'
  AND "deletedAt" IS NULL
GROUP BY "payerId";

-- EXPLAIN (ANALYZE, BUFFERS)
SELECT id, description, "payerId", "amountMinor", "createdAt"
FROM "Expense"
WHERE "groupId" = :'group_id'
  AND "currency" = 'INR'
  AND "deletedAt" IS NULL
ORDER BY "createdAt" DESC, id DESC
LIMIT 26;

-- === Events database ===
-- EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, "startsAt", status
FROM "Event"
WHERE "groupId" = :'group_id'
ORDER BY id ASC
LIMIT 51;
