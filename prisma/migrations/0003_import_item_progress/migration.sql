-- Per-item import progress.
--
-- `stage` records how far an individual product got (PRODUCT → MEDIA → VARIANTS →
-- COLLECTIONS → DONE) so the SaaS status card can report real, incremental
-- progress instead of a single terminal result. `imagesExpected`/`imagesAttached`
-- come from verifying Shopify media after it settles, so a silently failed image
-- download is visible instead of being counted as a success.
ALTER TABLE "shopify"."ImportItem"
  ADD COLUMN IF NOT EXISTS "stage" TEXT,
  ADD COLUMN IF NOT EXISTS "imagesExpected" INTEGER,
  ADD COLUMN IF NOT EXISTS "imagesAttached" INTEGER;

-- Products that already existed in Shopify but were completed/backfilled during
-- this run. They are reported separately from products created from scratch.
ALTER TABLE "shopify"."ImportJob"
  ADD COLUMN IF NOT EXISTS "updated" INTEGER NOT NULL DEFAULT 0;
