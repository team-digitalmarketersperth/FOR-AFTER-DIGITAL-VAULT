-- Readiness S2-004: optimistic concurrency for owner editors. Each editable row
-- carries an integer edit token the server increments on every saved edit; a
-- save names the token it was based on and a stale one is refused (409).
-- Additive: a constant default makes each ADD COLUMN a metadata-only change on
-- PostgreSQL 11+ (no table rewrite). Existing rows start at the default.

-- AlterEnum
ALTER TYPE "CustomerActivityType" ADD VALUE 'MESSAGE_RECIPIENTS_CHANGED';

-- AlterTable
ALTER TABLE "Message" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Recipient" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "TrustedContact" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "MemoryVaultItem" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
-- 0 = no saved answer yet (an empty upload shell); the first save makes it 1.
ALTER TABLE "MyStoryResponse" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "MyWishResponse" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;
