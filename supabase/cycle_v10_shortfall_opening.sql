-- Cycle v10: what a catch-up bill already owed when tracking started.
-- Used by src/lib/fixedBills.js (catch_up bills only; ignored for variance).
ALTER TABLE public.cycle_categories
  ADD COLUMN IF NOT EXISTS shortfall_opening numeric(12,2) NOT NULL DEFAULT 0
    CHECK (shortfall_opening >= 0);
