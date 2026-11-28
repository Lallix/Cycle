-- ============================================================================
-- v9: Fixed bills, Budgeted vs Paid
--
--   1. cycle_fixed_paid.amount: what a ticked bill was paid this cycle, when it
--      differs from the budget. Empty = paid at the budget (every existing tick,
--      so today's figures don't change). Only used until that cycle's
--      statement lines arrive; after that the statement amount counts.
--   2. cycle_categories.shortfall_mode: for a fixed bill paid less than budgeted,
--      'catch_up'  = the gap is owed and adds up until it's caught up
--      'variance'  = just a difference (the default)
--   3. cycle_categories.shortfall_from: the cycle (key) a catch-up bill is
--      tracked from; empty = from its first cycle with a budget.
--
-- Additive only: new columns with safe defaults, no data changed. The existing
-- "own rows + Cycle access" policies on both tables cover the new columns.
-- ============================================================================

ALTER TABLE public.cycle_fixed_paid
  ADD COLUMN IF NOT EXISTS amount numeric(12,2) CHECK (amount IS NULL OR amount >= 0);

ALTER TABLE public.cycle_categories
  ADD COLUMN IF NOT EXISTS shortfall_mode text NOT NULL DEFAULT 'variance'
    CHECK (shortfall_mode IN ('catch_up', 'variance')),
  ADD COLUMN IF NOT EXISTS shortfall_from date;
