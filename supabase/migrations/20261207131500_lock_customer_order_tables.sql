-- Browser roles read customer order data only through owner-scoped safe views.
-- Service-role APIs and admin workflows retain access to the underlying tables.
REVOKE SELECT ON TABLE public.orders FROM anon, authenticated;
REVOKE SELECT ON TABLE public.number_orders FROM anon, authenticated;
REVOKE SELECT ON TABLE public.booster_orders FROM anon, authenticated;
REVOKE SELECT ON TABLE public.esim_orders FROM anon, authenticated;
REVOKE SELECT ON TABLE public.mj_mail_orders FROM anon, authenticated;

GRANT SELECT ON public.orders_customer, public.number_orders_customer,
  public.booster_orders_customer, public.esim_orders_customer,
  public.mj_mail_orders_customer TO authenticated;
