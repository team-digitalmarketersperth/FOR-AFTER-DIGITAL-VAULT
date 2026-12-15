
-- AlterTable
ALTER TABLE "DeathVerificationEvidence" ALTER COLUMN "storageProvider" SET DEFAULT 'RAILWAY';

-- AlterTable
ALTER TABLE "MediaAsset" ALTER COLUMN "storageProvider" SET DEFAULT 'RAILWAY';

-- AlterTable
ALTER TABLE "MemoryVaultMediaAsset" ALTER COLUMN "storageProvider" SET DEFAULT 'RAILWAY';

-- AlterTable
ALTER TABLE "MyStoryMediaAsset" ALTER COLUMN "storageProvider" SET DEFAULT 'RAILWAY';

-- AlterTable
ALTER TABLE "MyWishMediaAsset" ALTER COLUMN "storageProvider" SET DEFAULT 'RAILWAY';

-- AlterTable
ALTER TABLE "RecipientPhoto" ALTER COLUMN "storageProvider" SET DEFAULT 'RAILWAY';
