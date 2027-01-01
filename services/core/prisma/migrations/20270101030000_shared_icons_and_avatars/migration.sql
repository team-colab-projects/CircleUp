-- AlterTable
ALTER TABLE "UserProfile" ADD COLUMN "avatarColor" TEXT;

-- AlterTable
ALTER TABLE "Group" ADD COLUMN "iconKey" TEXT,
ADD COLUMN "iconColor" TEXT;

-- CreateTable
CREATE TABLE "AvatarAsset" (
    "id" UUID NOT NULL,
    "contentType" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AvatarAsset_pkey" PRIMARY KEY ("id")
);
