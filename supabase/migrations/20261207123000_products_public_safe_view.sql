-- Customer-safe product catalogue. Supplier identifiers, supplier pricing,
-- external IDs and shared-inventory credentials stay on the base table.
CREATE OR REPLACE VIEW public.products_public
WITH (security_barrier = true)
AS
SELECT
  id,
  product_key,
  name,
  description,
  price,
  stock_quantity,
  is_available,
  updated_at,
  category,
  display_description,
  fulfillment_mode
FROM public.products
WHERE is_available IS TRUE
  AND COALESCE(admin_hidden, false) IS FALSE;

GRANT SELECT ON public.products_public TO anon, authenticated;
