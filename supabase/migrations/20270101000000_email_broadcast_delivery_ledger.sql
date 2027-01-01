-- Durable email broadcast campaigns and recipient-level delivery ledger.
-- Internal server-side tables only. Access is restricted to the service_role key.
create table if not exists public.email_broadcast_campaigns (
  id uuid primary key default gen_random_uuid(),
  subject text not null,
  message text not null default '',
  image_urls jsonb not null default '[]'::jsonb,
  status text not null default 'queued' check (status in ('queued','sending','partial','completed','failed')),
  recipient_total integer not null default 0,
  sent_count integer not null default 0,
  failed_count integer not null default 0,
  unknown_count integer not null default 0,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.email_broadcast_recipients (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.email_broadcast_campaigns(id) on delete cascade,
  email text not null,
  email_normalized text not null,
  full_name text not null default '',
  status text not null default 'pending' check (status in ('pending','sending','sent','failed','unknown','unsubscribed')),
  provider text,
  provider_message_id text,
  error text,
  attempt_count integer not null default 0,
  last_attempt_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_id, email_normalized)
);
create index if not exists email_broadcast_recipients_campaign_status_idx
  on public.email_broadcast_recipients (campaign_id, status);
create index if not exists email_broadcast_campaigns_created_at_idx
  on public.email_broadcast_campaigns (created_at desc);
alter table public.email_broadcast_campaigns enable row level security;
alter table public.email_broadcast_recipients enable row level security;
revoke all on public.email_broadcast_campaigns from anon, authenticated;
revoke all on public.email_broadcast_recipients from anon, authenticated;
grant all on public.email_broadcast_campaigns to service_role;
grant all on public.email_broadcast_recipients to service_role;
