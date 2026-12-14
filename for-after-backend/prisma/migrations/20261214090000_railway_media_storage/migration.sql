-- Railway Storage Bucket media provider, and the ImageKit migration ledger.
-- Additive only: existing rows, defaults and values are unchanged.
ALTER TYPE "MediaStorageProvider" ADD VALUE 'RAILWAY';

CREATE TABLE "MediaStorageMigration" (
    "id" UUID NOT NULL,
    "mediaTable" TEXT NOT NULL,
    "mediaId" UUID NOT NULL,
    "sourceProvider" "MediaStorageProvider" NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "sourceFileId" TEXT,
    "destProvider" "MediaStorageProvider" NOT NULL,
    "destKey" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "migratedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceDeletedAt" TIMESTAMP(3),

    CONSTRAINT "MediaStorageMigration_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MediaStorageMigration_mediaTable_mediaId_key" ON "MediaStorageMigration"("mediaTable", "mediaId");
