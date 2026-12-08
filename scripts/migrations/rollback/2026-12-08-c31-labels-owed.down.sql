-- Rollback of 2026-12-08-c31-labels-owed (C31 (a)). Drops the browser-print confirmations; labels owed is
-- derived, so after this every browser print without a print job reads as owed again (fail closed).
-- @target: main
drop trigger if exists label_confirm_append_only on platform.label_confirm;
drop table if exists platform.label_confirm;
delete from public.schema_migrations where id like '2026-12-08-c31-labels-owed%';
