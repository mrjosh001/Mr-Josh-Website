-- Track real eSIM activation and idempotent renewal reminder delivery.
-- Apply this migration before deploying the scheduled reminder endpoint.
ALTER TABLE public.esim_orders
  ADD COLUMN IF NOT EXISTS activated_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_5d_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_1d_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_expiry_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_5d_claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_1d_claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_expiry_claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reminder_error text;

CREATE INDEX IF NOT EXISTS esim_orders_renewal_reminder_due_idx
  ON public.esim_orders (activated_at)
  WHERE status = 'completed'
    AND renewed_from_order_id IS NULL
    AND activated_at IS NOT NULL;
