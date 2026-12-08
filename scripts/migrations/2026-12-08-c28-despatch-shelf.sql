-- Migration: 2026-12-08-c28-despatch-shelf (C28).
--
-- The owner's flow: packed -> the ready-for-despatch shelf -> documents -> ready for pickup -> courier.
-- A packed shipment had no place: Logistics was told "PACKED" and had to find the cartons by walking
-- the floor, and nothing showed a shipment that was packed but never put down anywhere.
--
--   sales.despatch_shelf_put   every put of a packed shipment onto a shelf location: the code
--                              (a rack or bin on file), SCAN or TYPED (typed carries a reason), who
--                              and when. Append-only: a move is a new row; the latest row is where
--                              the shipment is. Logistics refuses to check cartons of a shipment that
--                              was not put on the shelf after it was last packed.
--
-- ADDITIVE + IDEMPOTENT. Rollback: scripts/migrations/rollback/2026-12-08-c28-despatch-shelf.down.sql

-- @target: main

create table if not exists sales.despatch_shelf_put (
  despatch_shelf_put_id uuid primary key,
  shipment_id           uuid not null,          -- soft ref -> sales.shipment
  location_code         varchar(80) not null,
  method                varchar(5)  not null check (method in ('SCAN', 'TYPED')),
  reason                text,
  put_by                varchar(255) not null,
  put_at                timestamptz not null default clock_timestamp(),
  constraint despatch_shelf_put_typed_chk check (method = 'SCAN' or (reason is not null and btrim(reason) <> ''))
);
create index if not exists despatch_shelf_put_shipment_idx on sales.despatch_shelf_put (shipment_id, put_at desc);

drop trigger if exists despatch_shelf_put_append_only on sales.despatch_shelf_put;
create trigger despatch_shelf_put_append_only before update or delete on sales.despatch_shelf_put
  for each row execute function production.stk_append_only();

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'c28-despatch-shelf grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'c28-despatch-shelf grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant select, insert on sales.despatch_shelf_put to %I', app);
end $$;
