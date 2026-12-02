-- Device-specific MJ HUB PIN unlock records.
-- PIN material is written only by the authenticated Edge Function using service_role.
create table if not exists public.mj_device_pin_unlocks (
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id uuid not null,
  pin_salt text not null,
  pin_hash text not null,
  failed_attempts integer not null default 0 check (failed_attempts >= 0),
  locked_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_verified_at timestamptz,
  constraint mj_device_pin_unlocks_pkey primary key (user_id, device_id)
);

alter table public.mj_device_pin_unlocks enable row level security;
revoke all on table public.mj_device_pin_unlocks from public, anon, authenticated;
grant all on table public.mj_device_pin_unlocks to service_role;

-- Atomic failed-attempt counter. Only the trusted Edge Function's service_role
-- can execute this SECURITY INVOKER function.
create or replace function public.mj_pin_record_failure(
  p_user_id uuid,
  p_device_id uuid
)
returns table(failed_attempts integer, locked_until timestamptz)
language sql
security invoker
set search_path = public
as $$
  update public.mj_device_pin_unlocks
     set failed_attempts = public.mj_device_pin_unlocks.failed_attempts + 1,
         locked_until = case
           when public.mj_device_pin_unlocks.failed_attempts + 1 >= 5
             then now() + interval '15 minutes'
           else public.mj_device_pin_unlocks.locked_until
         end,
         updated_at = now()
   where user_id = p_user_id
     and device_id = p_device_id
   returning public.mj_device_pin_unlocks.failed_attempts,
             public.mj_device_pin_unlocks.locked_until;
$$;

revoke all on function public.mj_pin_record_failure(uuid, uuid) from public, anon, authenticated;
grant execute on function public.mj_pin_record_failure(uuid, uuid) to service_role;
