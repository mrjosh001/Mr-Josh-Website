begin;

alter table public.esim_orders
  add column if not exists carrier_label text,
  add column if not exists data_label text,
  add column if not exists plan_description text,
  add column if not exists plan_days integer;

-- Backfill stable customer-facing carrier labels for existing orders.
update public.esim_orders
set carrier_label = case lower(regexp_replace(coalesce(carrier, ''), '[^a-z0-9]+', '', 'g'))
  when 'tmobile' then 'T-Mobile'
  when 'tmo' then 'T-Mobile'
  when 'att' then 'AT&T'
  when 'atandt' then 'AT&T'
  when 'lyca' then 'Lyca Mobile'
  when 'lycamobile' then 'Lyca Mobile'
  when 'boottmo' then 'Boot by T-Mobile'
  when 'boot' then 'Boot by T-Mobile'
  else carrier_label
end
where carrier_label is null;

-- Snapshot the selected carrier-specific plan details on historical orders
-- without changing their amount, status, wallet debit, or original plan name.
update public.esim_orders o
set
  carrier_label = coalesce(o.carrier_label, p.carrier_label),
  data_label = coalesce(o.data_label, p.data_label),
  plan_description = coalesce(o.plan_description, p.plan_description),
  plan_days = coalesce(o.plan_days, p.days)
from public.esim_carrier_plans p
where o.carrier = p.carrier_id
  and o.plan_id = p.plan_id
  and (
    o.carrier_label is null
    or o.data_label is null
    or o.plan_description is null
    or o.plan_days is null
  );

update public.esim_orders
set plan_days = case
  when plan_id in ('1m', 'boot_tmo_1m') then 30
  when plan_id = '3m' then 90
  when plan_id = '6m' then 180
  when plan_id = '12m' then 365
  else plan_days
end
where plan_days is null;

commit;