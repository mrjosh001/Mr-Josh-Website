-- Add a second fulfilment mode to the existing Manual Products feature.
-- Stock-based manual products remain the default and retain their current flow.
alter table public.products
  add column if not exists fulfillment_mode text not null default 'stock';

alter table public.products
  drop constraint if exists products_fulfillment_mode_check;

alter table public.products
  add constraint products_fulfillment_mode_check
  check (fulfillment_mode in ('stock', 'admin'));

-- Audit who completed an admin-fulfilled order and when.
alter table public.orders
  add column if not exists fulfilled_by uuid references auth.users(id) on delete set null,
  add column if not exists fulfilled_at timestamptz;

create index if not exists orders_manual_processing_created_idx
  on public.orders (created_at desc)
  where status = 'processing';
