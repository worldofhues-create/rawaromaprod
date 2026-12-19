-- Migration: 2026-12-19-fa4-raw-lot-retest (FA-4). A raw lot past its expiry can be retested and re-dated.
--
-- Put-away refuses a lot past its expiry ("QC must retest and re-date it first"), and nothing could
-- re-date one: good stock was stranded. QC proposes a new expiry with the evidence; a second person
-- approves it (or refuses it with a reason); only then does rm_batch_master.expiry_date change, audited.
--
-- ADDITIVE. One new table; one open (PROPOSED) retest per lot, enforced by a partial unique index.
-- The checks make an approved or refused row carry its second person and time, and that person differ
-- from the one who proposed. Rollback: scripts/migrations/rollback/2026-12-19-fa4-raw-lot-retest.down.sql

-- @target: main

create table if not exists inventory.rm_lot_retest (
  rm_lot_retest_id uuid primary key default gen_random_uuid(),
  rm_batch_id      uuid not null,
  old_expiry       date,
  new_expiry       date not null,
  evidence         text not null check (length(btrim(evidence)) > 0),
  status           varchar(10) not null default 'PROPOSED' check (status in ('PROPOSED', 'APPROVED', 'REFUSED')),
  proposed_by      varchar(255) not null,
  proposed_dt      timestamptz not null default now(),
  decided_by       varchar(255),
  decided_dt       timestamptz,
  refuse_reason    text,
  constraint rm_lot_retest_decided_chk check (
    status = 'PROPOSED' or (decided_by is not null and decided_dt is not null and decided_by <> proposed_by)),
  constraint rm_lot_retest_refused_chk check (status <> 'REFUSED' or length(btrim(coalesce(refuse_reason, ''))) > 0)
);
create unique index if not exists rm_lot_retest_open_uq on inventory.rm_lot_retest (rm_batch_id) where status = 'PROPOSED';
create index if not exists rm_lot_retest_lot_idx on inventory.rm_lot_retest (rm_batch_id, proposed_dt desc);
