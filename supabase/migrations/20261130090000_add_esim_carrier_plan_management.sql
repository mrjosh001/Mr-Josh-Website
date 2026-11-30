-- Carrier-specific eSIM catalogue and admin-controlled availability/pricing.
-- Service-role only: all reads/writes are performed by the authenticated /api/esim
-- handler, which checks the user's profiles.is_admin flag before admin actions.

create table if not exists public.esim_carrier_plans (
  carrier_id text not null,
  carrier_label text not null,
  carrier_active boolean not null default true,
  plan_id text not null,
  plan_name text not null,
  days integer not null check (days > 0),
  amount_ngn numeric(12,2) not null check (amount_ngn >= 1000 and amount_ngn <= 5000000),
  supplier_cost_ngn numeric(12,2),
  is_active boolean not null default true,
  sort_order integer not null default 0,
  data_label text,
  plan_description text,
  updated_at timestamptz not null default now(),
  primary key (carrier_id, plan_id)
);

alter table public.esim_carrier_plans enable row level security;
revoke all on public.esim_carrier_plans from anon, authenticated;
grant all on public.esim_carrier_plans to service_role;

insert into public.esim_carrier_plans
(carrier_id, carrier_label, carrier_active, plan_id, plan_name, days, amount_ngn, supplier_cost_ngn, is_active, sort_order, data_label, plan_description)
values
('tmobile','T-Mobile',true,'1m','1 month',30,29000,20000,true,1,'1GB',null),
('tmobile','T-Mobile',true,'3m','3 months',90,50000,40000,true,2,'2.5GB',null),
('tmobile','T-Mobile',true,'6m','6 months',180,71000,60000,true,3,'6GB',null),
('tmobile','T-Mobile',true,'12m','1 year',365,93000,80000,true,4,'10GB',null),
('att','AT&T',true,'1m','1 month',30,31000,20000,true,1,'1GB',null),
('att','AT&T',true,'3m','3 months',90,53000,40000,true,2,'2.5GB',null),
('att','AT&T',true,'6m','6 months',180,73000,60000,true,3,'6GB',null),
('att','AT&T',true,'12m','1 year',365,95000,80000,true,4,'10GB',null),
('lyca','Lyca Mobile',true,'1m','1 month',30,27000,17000,true,1,'1GB',null),
('lyca','Lyca Mobile',true,'3m','3 months',90,46000,36000,true,2,'2.5GB',null),
('lyca','Lyca Mobile',true,'6m','6 months',180,71000,60000,true,3,'6GB',null),
('lyca','Lyca Mobile',true,'12m','1 year',365,93000,80000,true,4,'10GB',null),
('boot_tmo','Boot by T-Mobile',true,'boot_tmo_1m','Monthly Unlimited',30,25000,null,true,1,'30GB premium 5G/4G LTE','Unlimited talk, text and data. Includes 30GB of premium 5G/4G LTE data; after 30GB, data continues at reduced speeds. No contract required.')
on conflict (carrier_id, plan_id) do nothing;
