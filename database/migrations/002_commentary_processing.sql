-- Claim pending commentary jobs atomically so multiple API instances do not generate duplicates.
ALTER TYPE commentary_status ADD VALUE IF NOT EXISTS 'processing';
