-- Remove direct catalogue-table reads from browser roles.
-- The deployed storefront now reads through products_public, which omits
-- supplier prices, supplier names, supplier IDs and shared-inventory secrets.
DROP POLICY IF EXISTS products_select_authenticated ON public.products;
REVOKE SELECT ON TABLE public.products FROM anon, authenticated;
GRANT SELECT ON public.products_public TO anon, authenticated;
