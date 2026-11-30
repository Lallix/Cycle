-- Cycle v12: receipt scanning
--
-- Reading a till slip photo with Claude is logged in cycle_ai_usage like a
-- question or a statement, so it counts towards the monthly limit and shows
-- in what you've used. This lets the usage log accept kind = 'receipt'.

ALTER TABLE public.cycle_ai_usage DROP CONSTRAINT IF EXISTS cycle_ai_usage_kind_check;
ALTER TABLE public.cycle_ai_usage
  ADD CONSTRAINT cycle_ai_usage_kind_check CHECK (kind IN ('ask', 'statement', 'check', 'receipt'));
