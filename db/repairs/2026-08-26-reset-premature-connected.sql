-- Repairs rows incorrectly flipped to CONNECTED by the earlier auto-flip bug
-- (app load used to activate any PENDING project for the shop).
--
-- Only touches rows that are CONNECTED but have NO channelSecret — i.e.,
-- channels that cannot actually authenticate imports. Rows with a real
-- secret are left alone.
--
-- Review, then run against the shared Neon database.

UPDATE migration_connections
SET destination_status = 'PENDING',
    updated_at = NOW()
WHERE destination_platform = 'Shopify'
  AND destination_status = 'CONNECTED'
  AND (destination_credentials->>'channelSecret' IS NULL
       OR destination_credentials IS NULL);