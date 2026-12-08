-- Migration: 2026-12-08-compliance-documents-inbound (COMPLIANCE-DOCS-IN).
--
-- RAC OS issues the customer's compliance documents (COA, IFRA conformity certificate, allergen statement,
-- SDS, GC-MS report: packages/domain/src/compliance/documents.ts there). The factory packs the consignment
-- they travel with, and until now it could not see whether they existed: Logistics printed an invoice, a
-- packing list and a challan, and nobody at the despatch bench could say "the COA for this lot is not
-- issued yet" before the courier left.
--
--   sales.compliance_document_fact  append-only, one row per bridge event compliance.documents.available:
--                                   the RAC OS document id, its number (COA-2026-000042) and version, the
--                                   kind, ISSUED or WITHDRAWN, what it is for (a lot, a SKU, an order), the
--                                   sha256 of the file RAC OS holds and the link it gave. RawProd stores the
--                                   FACT that a document exists; it never fetches, edits or numbers one.
--
-- Reading: the newest version of each document number wins; a WITHDRAWN newest version means not held.
-- Nothing here is a regulatory value: no limit, no allergen, no classification crosses this event.
--
-- ADDITIVE + IDEMPOTENT. Rollback: scripts/migrations/rollback/2026-12-08-compliance-documents-inbound.down.sql

-- @target: main

create table if not exists sales.compliance_document_fact (
  compliance_document_fact_id uuid primary key,
  document_id      uuid not null,               -- RAC OS compliance document id (the bridge aggregate id)
  document_number  varchar(20) not null check (document_number ~ '^[A-Z]{2,6}-[0-9]{4}-[0-9]{6}$'),
  kind             varchar(10) not null check (kind in ('coa', 'ifra', 'allergen', 'msds', 'gcms')),
  version          integer not null check (version >= 1),
  status           varchar(10) not null check (status in ('ISSUED', 'WITHDRAWN')),
  issued_at        timestamptz not null,
  batch_number     varchar(100),
  sku              varchar(100),
  order_ref        varchar(100),
  sha256           char(64) not null check (sha256 ~ '^[0-9a-f]{64}$'),
  url              varchar(1000),
  inbound_event_id uuid not null unique,
  received_at      timestamptz not null default clock_timestamp(),
  constraint compliance_document_fact_subject_chk check (batch_number is not null or sku is not null or order_ref is not null),
  constraint compliance_document_fact_batch_kind_chk check (kind not in ('coa', 'gcms') or batch_number is not null)
);
create index if not exists compliance_document_fact_batch_idx on sales.compliance_document_fact (batch_number) where batch_number is not null;
create index if not exists compliance_document_fact_sku_idx on sales.compliance_document_fact (sku) where sku is not null;
create index if not exists compliance_document_fact_order_idx on sales.compliance_document_fact (order_ref) where order_ref is not null;

drop trigger if exists compliance_document_fact_append_only on sales.compliance_document_fact;
create trigger compliance_document_fact_append_only before update or delete on sales.compliance_document_fact
  for each row execute function production.stk_append_only();

do $$
declare
  app text := nullif(current_setting('rawprod.app_role', true), '');
begin
  if app is null then
    raise notice 'compliance-documents-inbound grants: DB_APP_ROLE is not set, so no application role was granted';
    return;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'compliance-documents-inbound grants: DB_APP_ROLE "%" is not a role in this cluster', app;
  end if;
  execute format('grant select, insert on sales.compliance_document_fact to %I', app);
end $$;
