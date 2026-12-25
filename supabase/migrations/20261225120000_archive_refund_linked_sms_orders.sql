-- Keep financial refund/transfer audit references intact while hiding
-- terminal, unused SMS rentals from customer and admin order history.
ALTER TABLE public.number_orders
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE OR REPLACE VIEW public.number_orders_customer
WITH (security_barrier = true)
AS
SELECT
  id, source, user_id, order_id, idempotency_key, country_id, country_name,
  service_id, service_name, phone_number, price, currency, status, code,
  time_left, refunded, created_at, updated_at, is_reusable
FROM public.number_orders
WHERE user_id = auth.uid()
  AND archived_at IS NULL;

GRANT SELECT ON public.number_orders_customer TO authenticated;

UPDATE public.number_orders
SET archived_at = now()
WHERE order_id IN ('2694866433030000353', '2694779743030000353')
  AND status = 'refunded'
  AND archived_at IS NULL;
