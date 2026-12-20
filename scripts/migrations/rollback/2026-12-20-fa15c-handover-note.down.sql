-- Rollback for 2026-12-20-fa15c-handover-note (FA-15c). Drops the supervisors' handover notes, and with
-- them every note written: export them first if they are to be kept (select * from
-- production.shift_handover_note). The handover's read then fails until the code is rolled back too.

-- @target: main

drop table if exists production.shift_handover_note;
drop function if exists production.shift_handover_note_append_only();

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-20-fa15c-handover-note%';
