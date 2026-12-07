-- Restore product-table reads for authenticated administrators only.
-- The products table has FORCE ROW LEVEL SECURITY enabled and its existing
-- products_admin_write policy applies to ALL commands with mj_is_admin().
-- Granting SELECT lets Postgres evaluate that policy; non-admin customers
-- still see no rows, and anon remains without table access.
GRANT SELECT ON TABLE public.products TO authenticated;
