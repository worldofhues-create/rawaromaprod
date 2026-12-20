-- Rollback for 2026-12-21-plt4-site-setup-grants (PLT-4).
--
-- It revokes NOTHING, on purpose. Every grant in the migration is on a table that existed long before
-- PLT-4 (0001_iam, 0003_location, the floor migrations), and the application role may have held the same
-- privileges from provisioning: POST /v1/orgs, POST /v1/locations, the operating rules and the device
-- screens all use them. A revoke here could not tell PLT-4's grant from the one those routes run on, and
-- would take the older routes down with it. Rolling the code back removes the routes that use the grants;
-- the grants themselves are harmless without them.
--
-- A site already opened stays: its iam.org_master row (status SETUP) and location.location_master row are
-- data, and deleting them is the owner's decision.

-- @target: main

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-21-plt4-site-setup-grants%';
