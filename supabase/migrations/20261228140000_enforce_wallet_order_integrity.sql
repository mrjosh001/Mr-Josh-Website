-- Enforce wallet/order integrity for all newly-created MJ HUB paid orders.
-- Legacy rows with NULL wallet_debit_id remain readable/updatable; new order rows
-- must carry the exact debit and every linked debit must belong to the payer,
-- match the customer charge, and not be reused by an unrelated order.
-- The one intentional cross-table mirror is bulkmail_proxy_orders <-> orders.

create or replace function public.mj_validate_wallet_order_integrity()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_debit public.wallet_debits%rowtype;
  v_expected_amount numeric;
  v_transfer_ok boolean := false;
  v_other_table text;
  v_duplicate boolean := false;
  v_allowed_mirror boolean := false;
  v_reactivation_parent boolean := false;
begin
  if tg_op = 'UPDATE'
     and old.wallet_debit_id is not null
     and new.wallet_debit_id is null then
    raise exception using errcode = '23514',
      message = 'WALLET_DEBIT_LINK_CANNOT_BE_REMOVED';
  end if;

  if new.wallet_debit_id is null then
    if tg_op = 'INSERT' then
      raise exception using errcode = '23514',
        message = 'WALLET_DEBIT_REQUIRED_FOR_NEW_ORDER';
    end if;
    return new;
  end if;

  -- Serialize checks for this debit across all six order tables. This closes
  -- the cross-table race that per-table unique indexes cannot prevent.
  perform pg_advisory_xact_lock(hashtextextended('mj-wallet-order:' || new.wallet_debit_id::text, 0));

  select *
    into v_debit
    from public.wallet_debits
   where id = new.wallet_debit_id
   for key share;

  if not found then
    raise exception using errcode = '23503',
      message = 'WALLET_DEBIT_NOT_FOUND';
  end if;

  case tg_table_name
    when 'number_orders' then v_expected_amount := new.price;
    when 'orders' then v_expected_amount := new.amount;
    when 'booster_orders' then v_expected_amount := new.price_ngn;
    when 'mj_mail_orders' then v_expected_amount := new.retail_price_ngn;
    when 'esim_orders' then v_expected_amount := new.amount_ngn;
    when 'bulkmail_proxy_orders' then v_expected_amount := new.total_ngn;
    else raise exception 'Unsupported wallet order table: %', tg_table_name;
  end case;

  if round(coalesce(v_expected_amount, 0), 2) <= 0
     or round(v_debit.total_ngn, 2) <> round(v_expected_amount, 2) then
    raise exception using errcode = '23514',
      message = 'WALLET_DEBIT_AMOUNT_MISMATCH';
  end if;

  if new.user_id is distinct from v_debit.user_id then
    if tg_table_name = 'number_orders' then
      if new.source = 'smsbus_rent' then
        select exists (
          select 1 from public.smsbus_rent_transfers t
           where t.rental_order_id = new.id
             and t.original_payer_user_id = v_debit.user_id
             and t.to_user_id = new.user_id
        ) into v_transfer_ok;
      end if;
    end if;
    if not v_transfer_ok then
      raise exception using errcode = '23514',
        message = 'WALLET_DEBIT_USER_MISMATCH';
    end if;
  end if;

  -- HeroSMS reactivation intentionally reuses the original activation debit.
  -- Permit only the exact parent-child relationship written by the reactivation RPC.
  if tg_table_name = 'number_orders' then
    select exists (
      select 1 from public.number_orders parent
       where parent.wallet_debit_id = new.wallet_debit_id
         and parent.user_id = new.user_id
         and parent.source = 'herosms'
         and new.source = 'herosms'
         and coalesce(new.idempotency_key, '') like 'herosms-reactivation-%'
         and coalesce(new.notes, '') = 'Reactivation of order ' || parent.order_id
         and round(parent.price, 2) = round(new.price, 2)
         and (tg_op = 'INSERT' or parent.id <> new.id)
    ) into v_reactivation_parent;

    if not v_reactivation_parent and exists (
      select 1 from public.number_orders existing
       where existing.wallet_debit_id = new.wallet_debit_id
         and (tg_op = 'INSERT' or existing.id <> new.id)
    ) then
      raise exception using errcode = '23514',
        message = 'WALLET_DEBIT_ALREADY_LINKED_TO_ANOTHER_ORDER';
    end if;
  end if;

  -- Prevent one debit from funding unrelated orders across services.
  -- Proxy purchases intentionally have a matching row in both tables.
  foreach v_other_table in array array[
    'number_orders','orders','booster_orders',
    'mj_mail_orders','esim_orders','bulkmail_proxy_orders'
  ] loop
    if v_other_table = tg_table_name then continue; end if;

    execute format(
      'select exists (select 1 from public.%I where wallet_debit_id = $1)',
      v_other_table
    ) into v_duplicate using new.wallet_debit_id;

    if not v_duplicate then continue; end if;

    v_allowed_mirror := false;

    if tg_table_name = 'orders' and v_other_table = 'bulkmail_proxy_orders' then
      select exists (
        select 1 from public.bulkmail_proxy_orders b
         where b.wallet_debit_id = new.wallet_debit_id
           and b.user_id = new.user_id
           and b.order_ref = new.order_id
           and round(b.total_ngn, 2) = round(new.amount, 2)
      ) into v_allowed_mirror;
    elsif tg_table_name = 'bulkmail_proxy_orders' and v_other_table = 'orders' then
      select exists (
        select 1 from public.orders o
         where o.wallet_debit_id = new.wallet_debit_id
           and o.user_id = new.user_id
           and o.order_id = new.order_ref
           and round(o.amount, 2) = round(new.total_ngn, 2)
      ) into v_allowed_mirror;
    end if;

    if not v_allowed_mirror then
      raise exception using errcode = '23514',
        message = 'WALLET_DEBIT_ALREADY_LINKED_TO_ANOTHER_ORDER';
    end if;
  end loop;

  return new;
end;
$$;

-- Current data has no duplicate debit IDs within any one service table.
create unique index if not exists orders_wallet_debit_unique
  on public.orders(wallet_debit_id) where wallet_debit_id is not null;
create unique index if not exists booster_orders_wallet_debit_unique
  on public.booster_orders(wallet_debit_id) where wallet_debit_id is not null;
create unique index if not exists mj_mail_orders_wallet_debit_unique
  on public.mj_mail_orders(wallet_debit_id) where wallet_debit_id is not null;
create unique index if not exists esim_orders_wallet_debit_unique
  on public.esim_orders(wallet_debit_id) where wallet_debit_id is not null;
create unique index if not exists bulkmail_proxy_orders_wallet_debit_unique
  on public.bulkmail_proxy_orders(wallet_debit_id) where wallet_debit_id is not null;

drop trigger if exists mj_wallet_order_integrity on public.number_orders;
create trigger mj_wallet_order_integrity before insert or update on public.number_orders
for each row execute function public.mj_validate_wallet_order_integrity();

drop trigger if exists mj_wallet_order_integrity on public.orders;
create trigger mj_wallet_order_integrity before insert or update on public.orders
for each row execute function public.mj_validate_wallet_order_integrity();

drop trigger if exists mj_wallet_order_integrity on public.booster_orders;
create trigger mj_wallet_order_integrity before insert or update on public.booster_orders
for each row execute function public.mj_validate_wallet_order_integrity();

drop trigger if exists mj_wallet_order_integrity on public.mj_mail_orders;
create trigger mj_wallet_order_integrity before insert or update on public.mj_mail_orders
for each row execute function public.mj_validate_wallet_order_integrity();

drop trigger if exists mj_wallet_order_integrity on public.esim_orders;
create trigger mj_wallet_order_integrity before insert or update on public.esim_orders
for each row execute function public.mj_validate_wallet_order_integrity();

drop trigger if exists mj_wallet_order_integrity on public.bulkmail_proxy_orders;
create trigger mj_wallet_order_integrity before insert or update on public.bulkmail_proxy_orders
for each row execute function public.mj_validate_wallet_order_integrity();

revoke all on function public.mj_validate_wallet_order_integrity() from public, anon, authenticated;
