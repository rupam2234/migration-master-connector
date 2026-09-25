-- Add a separate count for products intentionally left unchanged.
ALTER TABLE "shopify"."ImportJob"
  ADD COLUMN IF NOT EXISTS "skipped" INTEGER NOT NULL DEFAULT 0;
