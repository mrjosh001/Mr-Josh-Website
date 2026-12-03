create table if not exists public.esim_plan_catalog (
  plan_id text primary key,
  plan_name text not null,
  days integer not null check (days between 1 and 730),
  amount_ngn numeric(12,2) not null check (amount_ngn between 1000 and 5000000),
  is_active boolean not null default true,
  sort_order integer not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.esim_plan_catalog enable row level security;
revoke all on table public.esim_plan_catalog from anon, authenticated;
grant select, insert, update, delete on table public.esim_plan_catalog to service_role;

insert into public.esim_plan_catalog (plan_id, plan_name, days, amount_ngn, is_active, sort_order)
values
 ('1m', '1 month', 30, 29000, true, 1),
 ('3m', '3 months', 90, 50000, true, 2),
 ('6m', '6 months', 180, 71000, true, 3),
 ('12m', '1 year', 365, 93000, true, 4),
 ('boot_tmo_1m', 'Monthly Unlimited', 30, 25000, true, 5)
on conflict (plan_id) do nothing;

-- Keep legacy carrier rows aligned for compatibility; the catalogue remains authoritative.
update public.esim_carrier_plans p
set amount_ngn = c.amount_ngn, plan_name = c.plan_name, days = c.days, updated_at = now()
from public.esim_plan_catalog c
where c.plan_id = p.plan_id;

create or replace function public.admin_save_esim_plan_settings(p_catalog jsonb, p_carriers jsonb)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if jsonb_typeof(p_catalog) <> 'array' or jsonb_typeof(p_carriers) <> 'array' then
    raise exception 'Invalid eSIM settings payload';
  end if;

  insert into public.esim_plan_catalog
    (plan_id, plan_name, days, amount_ngn, is_active, sort_order, updated_at)
  select
    x.plan_id, x.plan_name, x.days, x.amount_ngn, x.is_active, x.sort_order, now()
  from jsonb_to_recordset(p_catalog) as x(
    plan_id text, plan_name text, days integer, amount_ngn numeric,
    is_active boolean, sort_order integer
  )
  on conflict (plan_id) do update set
    plan_name = excluded.plan_name,
    days = excluded.days,
    amount_ngn = excluded.amount_ngn,
    is_active = excluded.is_active,
    sort_order = excluded.sort_order,
    updated_at = now();

  insert into public.esim_carrier_plans
    (carrier_id, carrier_label, carrier_active, plan_id, plan_name, days,
     amount_ngn, supplier_cost_ngn, is_active, sort_order, data_label, plan_description, updated_at)
  select
    x.carrier_id, x.carrier_label, x.carrier_active, x.plan_id, x.plan_name, x.days,
    x.amount_ngn, x.supplier_cost_ngn, x.is_active, x.sort_order, x.data_label, x.plan_description, now()
  from jsonb_to_recordset(p_carriers) as x(
    carrier_id text, carrier_label text, carrier_active boolean, plan_id text,
    plan_name text, days integer, amount_ngn numeric, supplier_cost_ngn numeric,
    is_active boolean, sort_order integer, data_label text, plan_description text
  )
  on conflict (carrier_id, plan_id) do update set
    carrier_label = excluded.carrier_label,
    carrier_active = excluded.carrier_active,
    plan_name = excluded.plan_name,
    days = excluded.days,
    amount_ngn = excluded.amount_ngn,
    supplier_cost_ngn = excluded.supplier_cost_ngn,
    is_active = excluded.is_active,
    sort_order = excluded.sort_order,
    data_label = excluded.data_label,
    plan_description = excluded.plan_description,
    updated_at = now();
end;
$$;

revoke all on function public.admin_save_esim_plan_settings(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.admin_save_esim_plan_settings(jsonb, jsonb) to service_role;
