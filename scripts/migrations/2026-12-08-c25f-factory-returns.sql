-- Migration: 2026-12-08-c25f-factory-returns (C25f).
--
-- The owner's flow runs in reverse for a customer return: RAC OS authorises it, the parcel comes back to
-- the factory, it is received by scan, each line is inspected and goes to RESTOCK, QUARANTINE or SCRAP,
-- each with a label and an audit row, and the stock ledger moves. RawProd had no return at all: the
-- bridge carried none, and a returned carton could only be booked in as if it were new production.
--
--   sales.factory_return        one per return RAC OS authorised (event customer.return.authorised):
--                               its RAC OS id and number, the order, the return waybill if any.
--   sales.factory_return_line   what is coming back: RAC OS's line, SKU, the lot RAC OS shipped (or
--                               null: then the lot is read from the container's label at inspection),
--                               quantity and unit as RAC OS sent them.
--   sales.factory_return_event  append-only, the steps: RECEIVED (the parcel, by scan) and one outcome
--                               per line (RESTOCK, QUARANTINE, SCRAP) with the lot label read, SCAN or
--                               TYPED (typed carries a reason), the reason for a quarantine or a scrap,
--                               who and when. One RECEIVED per return and one outcome per line.
--
-- The stock ledger: a RESTOCK writes a contra row (negative consumed_qty, status RETURN_RESTOCK) to
-- packaging.finished_goods_batch_consumption, so every reader of FG availability, which sums that table,
-- sees the goods back without a second formula. QUARANTINE and SCRAP leave availability as it is (the
-- goods left it when they shipped) and stand in this event log.
--
-- ADDITIVE + IDEMPOTENT. Rollback: scripts/migrations/rollback/2026-12-08-c25f-factory-returns.down.sql

-- @target: main

create table if not exists sales.factory_return (
  return_id        uuid primary key,          -- RAC OS goods_return.id (the bridge aggregate id)
  return_number    varchar(60)  not null unique,
  order_ref        varchar(100),
  awb              varchar(80),
  carrier          varchar(80),
  authorised_at    timestamptz,
  inbound_event_id uuid not null,
  created_at       timestamptz not null default clock_timestamp()
);

create table if not exists sales.factory_return_line (
  return_line_id uuid primary key,
  return_id      uuid not null references sales.factory_return(return_id),
  seq            integer not null check (seq > 0),
  line_ref       varchar(100) not null,
  sku            varchar(100),
  lot_ref        varchar(100),
  qty            numeric(18,4) not null check (qty > 0),
  uom            varchar(20) not null,
  unique (return_id, line_ref),
  unique (return_id, seq)
);

create table if not exists sales.factory_return_event (
  factory_return_event_id uuid primary key,
  return_id               uuid not null references sales.factory_return(return_id),
  return_line_id          uuid references sales.factory_return_line(return_line_id),
  kind                    varchar(12) not null check (kind in ('RECEIVED', 'RESTOCK', 'QUARANTINE', 'SCRAP')),
  code                    varchar(120) not null,
  method                  varchar(5)  not null check (method in ('SCAN', 'TYPED')),
  reason                  text,
  finished_good_batch_id  uuid,
  qty                     numeric(18,4),
  at_by                   varchar(255) not null,
  at                      timestamptz not null default clock_timestamp(),
  constraint factory_return_event_line_chk check ((kind = 'RECEIVED') = (return_line_id is null)),
  constraint factory_return_event_typed_chk check (method = 'SCAN' or (reason is not null and btrim(reason) <> '')),
  constraint factory_return_event_reason_chk check (kind not in ('QUARANTINE', 'SCRAP') or (reason is not null and btrim(reason) <> '')),
  constraint factory_return_event_restock_chk check (kind <> 'RESTOCK' or (finished_good_batch_id is not null and qty > 0))
);
create unique index if not exists factory_return_received_uq on sales.factory_return_event (return_id) where kind = 'RECEIVED';
create unique index if not exists factory_return_outcome_uq on sales.factory_return_event (return_line_id) where kind <> 'RECEIVED';

drop trigger if exists factory_return_event_append_only on sales.factory_return_event;
create trigger factory_return_event_append_only before update or delete on sales.factory_return_event
  for each row execute function production.stk_append_only();

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'c25f-factory-returns grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'c25f-factory-returns grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant select, insert on sales.factory_return to %I', app);
  execute format('grant select, insert on sales.factory_return_line to %I', app);
  execute format('grant select, insert on sales.factory_return_event to %I', app);
end $$;
