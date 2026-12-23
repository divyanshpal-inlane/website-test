-- Lets a customer switch between full and half payment after closing Razorpay without paying.
-- Additive only: a new archive table and one service-role function. The unpaid order is moved to the archive
-- (never deleted outright) so a late payment on it can still be recognised and refunded.

create table if not exists public.booking_gateway_order_archive (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null,
  order_id text,
  amount numeric,
  mode text,
  key_id text,
  original_row jsonb not null,
  reason text not null default 'plan_switched',
  superseded_at timestamptz not null default now(),
  late_payment_id text,
  late_captured_at timestamptz,
  resolved_at timestamptz,
  resolution text
);
create unique index if not exists booking_gateway_order_archive_order_id_key
  on public.booking_gateway_order_archive (order_id) where order_id is not null;
create index if not exists booking_gateway_order_archive_booking_idx
  on public.booking_gateway_order_archive (booking_id);
alter table public.booking_gateway_order_archive enable row level security;
revoke all on public.booking_gateway_order_archive from anon, authenticated;

create or replace function public.release_unpaid_booking_gateway_order(p_booking_id uuid)
returns jsonb
language plpgsql
set search_path to 'public'
as $$
declare
  b public.booking%rowtype;
  o public.booking_gateway_orders%rowtype;
begin
  select * into b from public.booking where id = p_booking_id for update;
  if not found then return jsonb_build_object('released', false, 'reason', 'booking_not_found'); end if;
  select * into o from public.booking_gateway_orders where booking_id = p_booking_id for update;
  if not found then return jsonb_build_object('released', false, 'reason', 'no_order'); end if;
  if b.status is distinct from 'created' then return jsonb_build_object('released', false, 'reason', 'booking_not_open'); end if;
  if o.status is distinct from 'ready' or o.order_id is null or o.gateway_payment_id is not null then
    return jsonb_build_object('released', false, 'reason', 'order_' || coalesce(o.status, 'unknown'));
  end if;
  insert into public.booking_gateway_order_archive (booking_id, order_id, amount, mode, key_id, original_row)
    values (o.booking_id, o.order_id, o.amount, o.mode, o.key_id, to_jsonb(o));
  delete from public.booking_gateway_orders where id = o.id;
  update public.booking set payment_plan_locked_at = null where id = b.id;
  return jsonb_build_object('released', true, 'order_id', o.order_id);
end;
$$;
revoke all on function public.release_unpaid_booking_gateway_order(uuid) from public, anon, authenticated;
grant execute on function public.release_unpaid_booking_gateway_order(uuid) to service_role;
