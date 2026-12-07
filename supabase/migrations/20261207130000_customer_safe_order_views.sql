-- Customer-facing, owner-scoped views for order history.
-- Internal supplier references, raw payloads, supplier prices and wallet debit IDs
-- remain available to service-role/admin code only.

CREATE OR REPLACE VIEW public.orders_customer
WITH (security_barrier = true)
AS
SELECT
  id, order_id, user_id, product_id, product_code, product_name, product_type,
  description, quantity, amount, status, guide_url, created_at,
  login_credentials, fulfilled_by, fulfilled_at
FROM public.orders
WHERE user_id = auth.uid();

CREATE OR REPLACE VIEW public.number_orders_customer
WITH (security_barrier = true)
AS
SELECT
  id, source, user_id, order_id, idempotency_key, country_id, country_name,
  service_id, service_name, phone_number, price, currency, status, code,
  time_left, refunded, created_at, updated_at, is_reusable
FROM public.number_orders
WHERE user_id = auth.uid();

CREATE OR REPLACE VIEW public.booster_orders_customer
WITH (security_barrier = true)
AS
SELECT
  id, user_id, service_name, link, quantity, price_ngn, status, start_count,
  remains, created_at, updated_at, refund_ngn, delivered, category, source
FROM public.booster_orders
WHERE user_id = auth.uid();

CREATE OR REPLACE VIEW public.esim_orders_customer
WITH (security_barrier = true)
AS
SELECT
  id, user_id, order_ref, plan_id, plan_name, amount_ngn, imei, customer_email,
  wallet_ngn_debited, wallet_usd_debited, status, customer_email_sent_at,
  created_at, phone_number, renewed_from_order_id, refill_completed_at,
  refill_completed_by, carrier, activated_at, carrier_label, data_label,
  plan_description, plan_days
FROM public.esim_orders
WHERE user_id = auth.uid();

CREATE OR REPLACE VIEW public.mj_mail_orders_customer
WITH (security_barrier = true)
AS
SELECT
  id, user_id, site, domain, email_address, retail_price_ngn, status,
  message, value, refunded, created_at, updated_at, reused_from_order_id,
  reuse_claimed_at
FROM public.mj_mail_orders
WHERE user_id = auth.uid();

GRANT SELECT ON public.orders_customer, public.number_orders_customer,
  public.booster_orders_customer, public.esim_orders_customer,
  public.mj_mail_orders_customer TO authenticated;
