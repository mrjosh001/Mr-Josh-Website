-- Atomic, idempotent wallet deposit and referral commission credits.
-- No existing customer balances or historical ledger rows are modified.

create unique index if not exists transactions_deposit_external_reference_uidx
  on public.transactions (external_reference)
  where external_reference is not null and lower(coalesce(type, '')) = 'deposit';

create or replace function public.mj_credit_wallet_deposit(
  p_user_id uuid,
  p_amount_ngn numeric,
  p_amount_usd numeric,
  p_wallet text,
  p_reference text,
  p_provider text,
  p_amount_label text,
  p_subtitle text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_wallet text := lower(coalesce(p_wallet, 'ngn'));
  v_tx public.transactions%rowtype;
  v_balance numeric;
  v_balance_usd numeric;
  v_customer_id text;
begin
  if p_user_id is null or nullif(btrim(p_reference), '') is null
     or coalesce(p_amount_ngn, 0) <= 0
     or v_wallet not in ('ngn', 'usd') then
    raise exception 'INVALID_DEPOSIT_CREDIT_ARGUMENTS';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('mj-wallet-deposit:' || p_reference, 0));

  select * into v_tx
    from public.transactions
   where external_reference = p_reference
     and lower(coalesce(type, '')) = 'deposit'
   order by id
   limit 1
   for update;

  if found then
    if v_tx.user_id <> p_user_id then
      raise exception 'DEPOSIT_REFERENCE_CUSTOMER_MISMATCH';
    end if;
    if lower(coalesce(v_tx.status, '')) in ('success', 'completed') then
      select balance, balance_usd into v_balance, v_balance_usd
        from public.profiles where id = p_user_id;
      return jsonb_build_object(
        'already', true, 'wallet', v_wallet,
        'balance', coalesce(v_balance, 0),
        'balance_usd', coalesce(v_balance_usd, 0)
      );
    end if;
  end if;

  if exists (
    select 1 from public.deposit_intents
     where external_id = p_reference
       and user_id is not null
       and user_id <> p_user_id
  ) then
    raise exception 'DEPOSIT_INTENT_CUSTOMER_MISMATCH';
  end if;

  if v_wallet = 'usd' then
    update public.profiles
       set balance_usd = coalesce(balance_usd, 0) + p_amount_usd,
           updated_at = now()
     where id = p_user_id
     returning balance, balance_usd, customer_id
          into v_balance, v_balance_usd, v_customer_id;
  else
    update public.profiles
       set balance = coalesce(balance, 0) + p_amount_ngn,
           updated_at = now()
     where id = p_user_id
     returning balance, balance_usd, customer_id
          into v_balance, v_balance_usd, v_customer_id;
  end if;

  if not found then
    raise exception 'DEPOSIT_PROFILE_NOT_FOUND';
  end if;

  if v_tx.id is not null then
    update public.transactions
       set status = 'success',
           title = 'Deposit',
           subtitle = p_subtitle,
           amount = p_amount_label,
           amount_ngn = p_amount_ngn,
           currency = case when v_wallet = 'usd' then 'USD' else 'NGN' end,
           type = 'deposit',
           category = 'Deposit',
           channel = 'Bank Transfer',
           payment_provider = coalesce(nullif(p_provider, ''), payment_provider)
     where id = v_tx.id;
  else
    insert into public.transactions (
      user_id, customer_id, status, title, subtitle, amount, amount_ngn,
      currency, type, category, channel, payment_provider, external_reference
    ) values (
      p_user_id, v_customer_id, 'success', 'Deposit', p_subtitle, p_amount_label,
      p_amount_ngn, case when v_wallet = 'usd' then 'USD' else 'NGN' end,
      'deposit', 'Deposit', 'Bank Transfer', coalesce(nullif(p_provider, ''), 'pocketfi'),
      p_reference
    );
  end if;

  update public.deposit_intents
     set status = 'success'
   where external_id = p_reference and user_id = p_user_id;

  return jsonb_build_object(
    'already', false, 'wallet', v_wallet,
    'balance', coalesce(v_balance, 0),
    'balance_usd', coalesce(v_balance_usd, 0),
    'amount_ngn', p_amount_ngn,
    'amount_usd', p_amount_usd
  );
end;
$$;

create or replace function public.mj_credit_referral_commission(
  p_referee_user_id uuid,
  p_deposit_amount_ngn numeric,
  p_deposit_reference text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_referrer_id uuid;
  v_customer_id text;
  v_commission numeric(14,2);
  v_balance numeric;
begin
  if p_referee_user_id is null or nullif(btrim(p_deposit_reference), '') is null
     or coalesce(p_deposit_amount_ngn, 0) < 1 then
    return jsonb_build_object('paid', false, 'reason', 'invalid_input');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('mj-referral:' || p_deposit_reference, 0));

  select referred_by into v_referrer_id
    from public.profiles
   where id = p_referee_user_id;
  if v_referrer_id is null then
    return jsonb_build_object('paid', false, 'reason', 'no_referrer');
  end if;

  v_commission := floor(p_deposit_amount_ngn * 0.03 * 100) / 100;
  if v_commission < 0.01 then
    return jsonb_build_object('paid', false, 'reason', 'too_small');
  end if;

  insert into public.referral_earnings (
    referrer_id, referee_id, deposit_reference, deposit_amount_ngn, commission_ngn
  ) values (
    v_referrer_id, p_referee_user_id, p_deposit_reference,
    p_deposit_amount_ngn, v_commission
  )
  on conflict (deposit_reference) where deposit_reference is not null do nothing;

  if not found then
    return jsonb_build_object('paid', false, 'reason', 'already_paid');
  end if;

  update public.profiles
     set balance = coalesce(balance, 0) + v_commission,
         updated_at = now()
   where id = v_referrer_id
   returning balance, customer_id into v_balance, v_customer_id;

  if not found then
    raise exception 'REFERRER_PROFILE_NOT_FOUND';
  end if;

  insert into public.transactions (
    user_id, customer_id, type, category, title, subtitle, amount,
    amount_ngn, status, channel, payment_provider
  ) values (
    v_referrer_id, v_customer_id, 'deposit', 'deposit', 'Referral bonus',
    '3% of friend''s deposit · ₦' || p_deposit_amount_ngn::text,
    '₦' || v_commission::text, v_commission, 'completed', 'Referral', 'Referral'
  );

  return jsonb_build_object(
    'paid', true, 'commission_ngn', v_commission,
    'referrer_id', v_referrer_id, 'new_balance', v_balance
  );
end;
$$;

revoke all on function public.mj_credit_wallet_deposit(uuid,numeric,numeric,text,text,text,text,text) from public, anon, authenticated;
revoke all on function public.mj_credit_referral_commission(uuid,numeric,text) from public, anon, authenticated;
grant execute on function public.mj_credit_wallet_deposit(uuid,numeric,numeric,text,text,text,text,text) to service_role;
grant execute on function public.mj_credit_referral_commission(uuid,numeric,text) to service_role;

-- Make the new RPC signatures visible to PostgREST immediately after migration.
notify pgrst, 'reload schema';
