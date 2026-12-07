-- Fix eSIM admin refund guard: invoice email is sent at checkout and is not proof of delivery.
-- Only a completed delivery, activation, or completed refill blocks a refund.
CREATE OR REPLACE FUNCTION public.refund_esim_order_admin(
  p_order_id uuid,
  p_reason text DEFAULT 'admin_refund_before_delivery'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_order public.esim_orders%rowtype;
  v_debit public.wallet_debits%rowtype;
  v_balance numeric;
  v_balance_usd numeric;
  v_tx_count integer := 0;
  v_already_refunded boolean := false;
BEGIN
  SELECT * INTO v_order FROM public.esim_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ESIM_ORDER_NOT_FOUND'; END IF;
  IF lower(coalesce(v_order.status, '')) = 'completed'
     OR v_order.refill_completed_at IS NOT NULL
     OR v_order.activated_at IS NOT NULL THEN
    RAISE EXCEPTION 'ESIM_ALREADY_DELIVERED';
  END IF;
  IF v_order.wallet_debit_id IS NULL THEN RAISE EXCEPTION 'ESIM_DEBIT_MISSING'; END IF;

  SELECT * INTO v_debit FROM public.wallet_debits
  WHERE id = v_order.wallet_debit_id
    AND user_id = v_order.user_id
    AND round(total_ngn, 2) = round(v_order.amount_ngn, 2)
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ESIM_DEBIT_MISMATCH'; END IF;

  v_already_refunded := v_debit.refunded IS TRUE;
  IF NOT v_already_refunded THEN
    UPDATE public.wallet_debits SET refunded = true
    WHERE id = v_debit.id AND user_id = v_order.user_id AND refunded = false;
    IF NOT FOUND THEN RAISE EXCEPTION 'ESIM_REFUND_RACE'; END IF;

    UPDATE public.profiles
    SET balance = coalesce(balance, 0) + coalesce(v_debit.ngn_amt, 0),
        balance_usd = coalesce(balance_usd, 0) + coalesce(v_debit.usd_amt, 0),
        updated_at = now()
    WHERE id = v_order.user_id
    RETURNING balance, balance_usd INTO v_balance, v_balance_usd;
    IF NOT FOUND THEN RAISE EXCEPTION 'PROFILE_NOT_FOUND'; END IF;
  ELSE
    SELECT balance, balance_usd INTO v_balance, v_balance_usd
    FROM public.profiles WHERE id = v_order.user_id;
  END IF;

  UPDATE public.esim_orders
  SET status = 'refunded', phone_number = NULL, carrier = NULL, carrier_label = NULL,
      activated_at = NULL, data_label = NULL, plan_description = NULL, plan_days = NULL,
      reminder_5d_sent_at = NULL, reminder_1d_sent_at = NULL, reminder_expiry_sent_at = NULL,
      reminder_5d_claimed_at = NULL, reminder_1d_claimed_at = NULL,
      reminder_expiry_claimed_at = NULL, reminder_error = NULL, email_error = NULL
  WHERE id = v_order.id AND user_id = v_order.user_id;

  UPDATE public.transactions
  SET status = 'refunded', subtitle = 'eSIM order refunded before delivery',
      notes = concat_ws(' | ', nullif(notes, ''),
        'wallet_debit_id:' || v_debit.id::text, 'esim_order_id:' || v_order.id::text)
  WHERE user_id = v_order.user_id AND type = 'esim'
    AND (external_reference = v_order.order_ref OR meta->>'wallet_debit_id' = v_debit.id::text);
  GET DIAGNOSTICS v_tx_count = ROW_COUNT;

  IF v_tx_count = 0 AND NOT EXISTS (
    SELECT 1 FROM public.transactions
    WHERE user_id = v_order.user_id
      AND external_reference = 'esim-refund:' || v_order.id::text
  ) THEN
    INSERT INTO public.transactions(
      user_id, type, category, title, subtitle, amount, status,
      amount_ngn, amount_usd, external_reference, meta
    ) VALUES (
      v_order.user_id, 'refund', 'eSIM', 'eSIM order refund',
      left(coalesce(p_reason, 'Admin refund before delivery'), 180),
      '₦' || to_char(coalesce(v_debit.ngn_amt, 0), 'FM999,999,999,990.00'),
      'completed', coalesce(v_debit.ngn_amt, 0), coalesce(v_debit.usd_amt, 0),
      'esim-refund:' || v_order.id::text,
      jsonb_build_object('source', 'esim', 'esim_order_id', v_order.id,
        'order_ref', v_order.order_ref, 'wallet_debit_id', v_debit.id)
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'already_refunded', v_already_refunded,
    'amount_ngn', coalesce(v_debit.ngn_amt, 0),
    'amount_usd', coalesce(v_debit.usd_amt, 0),
    'balance', coalesce(v_balance, 0), 'balance_usd', coalesce(v_balance_usd, 0),
    'wallet_debit_id', v_debit.id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.refund_esim_order_admin(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_esim_order_admin(uuid, text) TO service_role;

-- Keep the order for admin audit, but mask eSIM details from customer reads after refund.
CREATE OR REPLACE VIEW public.esim_orders_customer
WITH (security_barrier = true)
AS
SELECT
  id, user_id, order_ref,
  CASE WHEN lower(status) = 'refunded' THEN 'refunded' ELSE plan_id END AS plan_id,
  CASE WHEN lower(status) = 'refunded' THEN 'Refunded eSIM order' ELSE plan_name END AS plan_name,
  amount_ngn,
  CASE WHEN lower(status) = 'refunded' THEN NULL::text ELSE imei END AS imei,
  CASE WHEN lower(status) = 'refunded' THEN NULL::text ELSE customer_email END AS customer_email,
  wallet_ngn_debited, wallet_usd_debited, status, customer_email_sent_at, created_at,
  CASE WHEN lower(status) = 'refunded' THEN NULL::text ELSE phone_number END AS phone_number,
  renewed_from_order_id, refill_completed_at, refill_completed_by,
  CASE WHEN lower(status) = 'refunded' THEN NULL::text ELSE carrier END AS carrier,
  CASE WHEN lower(status) = 'refunded' THEN NULL::timestamptz ELSE activated_at END AS activated_at,
  CASE WHEN lower(status) = 'refunded' THEN NULL::text ELSE carrier_label END AS carrier_label,
  CASE WHEN lower(status) = 'refunded' THEN NULL::text ELSE data_label END AS data_label,
  CASE WHEN lower(status) = 'refunded' THEN NULL::text ELSE plan_description END AS plan_description,
  CASE WHEN lower(status) = 'refunded' THEN NULL::integer ELSE plan_days END AS plan_days
FROM public.esim_orders
WHERE user_id = auth.uid();

GRANT SELECT ON public.esim_orders_customer TO authenticated;
