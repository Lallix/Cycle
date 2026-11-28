-- ============================================================================
-- v11: Split transactions
--
-- One bank line can cover more than one thing: a Pick n Pay slip with
-- groceries, a few extras and cash drawn at the till, or one payment that
-- covers several bills. A split moves part of the line's amount to another
-- category; the rest stays in the line's own category.
--
--   cycle_transaction_splits  the parts moved out of a line
--     needs_review            true until you've said where it went (shown in
--                             "Needs a look"); e.g. cash drawn at a till
--     source                  'manual' (you split it) or 'cashback' (found
--                             automatically from the bank's description)
--
--   cycle_split_cashback()    finds card purchases with cash drawn at the till
--                             ("Card Purchase & Cashback (R150.00): …") that
--                             have no cashback split yet and splits the cash
--                             into Cash withdrawals, to be checked. Runs as the
--                             signed-in person (own rows only). Returns how
--                             many lines it split.
--
-- Additive only: a new table and function; no existing rows change.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.cycle_transaction_splits (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  transaction_id uuid NOT NULL REFERENCES public.cycle_transactions(id) ON DELETE CASCADE,
  category_id    uuid REFERENCES public.cycle_categories(id) ON DELETE SET NULL,
  amount         numeric(12,2) NOT NULL CHECK (amount > 0),
  note           text,
  source         text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'cashback')),
  needs_review   boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cycle_transaction_splits_tx_idx ON public.cycle_transaction_splits (transaction_id);
CREATE INDEX IF NOT EXISTS cycle_transaction_splits_review_idx ON public.cycle_transaction_splits (user_id) WHERE needs_review;

ALTER TABLE public.cycle_transaction_splits ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "own splits" ON public.cycle_transaction_splits;
CREATE POLICY "own splits" ON public.cycle_transaction_splits
  USING (auth.uid() = user_id AND public.has_app('cycle'))
  WITH CHECK (auth.uid() = user_id AND public.has_app('cycle'));

CREATE OR REPLACE FUNCTION public.cycle_split_cashback()
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_uid  uuid := auth.uid();
  v_cash uuid;
  v_n    integer;
BEGIN
  IF v_uid IS NULL THEN RETURN 0; END IF;
  SELECT id INTO v_cash FROM cycle_categories
   WHERE user_id = v_uid AND name ILIKE 'cash withdrawal%'
   ORDER BY is_active DESC, sort_order LIMIT 1;

  WITH found AS (
    SELECT t.id, t.amount,
           replace(replace(substring(t.description FROM '[Cc]ashback \(R([0-9 ,]+\.[0-9]{2})\)'), ',', ''), ' ', '')::numeric AS cash
      FROM cycle_transactions t
     WHERE t.user_id = v_uid
       AND t.direction = 'out'
       AND t.description ~* '^card purchase & cashback \(R'
       AND NOT EXISTS (SELECT 1 FROM cycle_transaction_splits s
                        WHERE s.transaction_id = t.id AND s.source = 'cashback')
  )
  INSERT INTO cycle_transaction_splits (user_id, transaction_id, category_id, amount, source, needs_review, note)
  SELECT v_uid, f.id, v_cash, f.cash, 'cashback', true, 'Cash drawn at the till'
    FROM found f
   WHERE f.cash > 0 AND f.cash < f.amount;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;
GRANT EXECUTE ON FUNCTION public.cycle_split_cashback() TO authenticated;
