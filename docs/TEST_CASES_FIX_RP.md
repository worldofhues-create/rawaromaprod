# Test_Cases: the RawProd rows (FIX-RP, 2026-12-01)

The 44 Test_Cases rows whose behaviour lives in RawProd. The case text is in the Alembic repository at
`docs/RAW Test Cases and Audit.md/Test_Cases`, and the earlier gap notes are in
`qa/autonomy/REGISTER.md` on the Alembic branch `origin/st8/golive`.

- **RawProd branch:** `st8/fix-rp`, cut from `751fb84`, the commit production runs
  (`origin/release/2026-11-26-b09`). It is committed locally and not pushed.
- **Alembic branch:** `st8/fix-rp-bridge`, cut from `origin/st8/golive`. It holds the contract tests
  and U12's use of the new facts.

Every test named below has a title that starts with its row ID. All were run against a real
Postgres 14 database named `relgate_rp_*`, one test file at a time, with
`node --import @swc-node/register/esm-register --test <file>`.

**Status key**
- **PASS:** the behaviour is proven by a test that passed.
- **PARTIAL:** part of the row is still missing; the row says which part.
- **PARTIAL-PROVIDER:** the software is done, and the rest waits on the named device or provider.

## Rows

| Row | Test file (`backend/api/src/__tests__/`) | Built or proven | Status |
|---|---|---|---|
| P09 | tc-bridge-requirements: "P09: a requirement is transmitted in, acknowledged out, and reconciled by ALEMBIC…" | proven | PASS |
| E068 | tc-bridge-requirements: "E068: a signed requirement is accepted and acknowledged…", "E068 contract: …golden envelope" | proven | PASS |
| E069 | tc-bridge-requirements: "E069: ALEMBIC re-sending a requirement whose response was lost creates no second requirement…" | proven | PASS |
| E204 | tc-bridge-requirements: "E204: two tenants' requirements share the factory…" | proven | PASS. ALEMBIC now refuses an event naming another tenant (QA-D-840, alembic st8/fix-rp-2 @ af822c080) |
| E259 | tc-bridge-requirements: "E259: an event stamped by a clock far from the factory's…" | built: `bridge.clock_skew` audit, ordering by version | PASS |
| E260 | tc-bridge-requirements: "E260: ALEMBIC unreachable: the factory's work commits, acknowledgements queue…" | proven | PASS |
| E250 | tc-platform-kiosk-revoke: "E250: a kiosk revoked from the desk is refused on its next protected action…" | proven | PASS |
| E113 | tc-qc-rounds: "E113: a batch that reaches QC is on the QC queue as an open task…" | proven | PASS |
| E114 | tc-qc-rounds: "E114: entered results are judged by the server against the batch's pinned limits" | proven for typed results | PARTIAL-PROVIDER: there is no feed from a QC instrument (GC, density meter, refractometer). A checkpoint only names the instrument it is read on |
| E115 | tc-qc-rounds: "E115: a result out of specification on a critical checkpoint holds the batch, opens a CAPA…" | proven | PASS |
| E117 | tc-qc-rounds: "E117: a permitted rework carries the instruction to the mixer…" | proven | PASS |
| E118 | tc-qc-rounds: "E118 + E119: a retest keeps the failed result as recorded…" | proven | PASS |
| E119 | tc-qc-rounds: "E118 + E119: …", "E119: no recommendation where nothing is held…" | built: `releaseRecommendation`; the hold is never lifted by itself | PASS |
| E120 | tc-qc-rounds: "E120: the finished lot is created with the quantity actually filled…" | proven | PASS |
| P33 | tc-qc-rounds: "P33: the same checkpoint failing on one product across batches…", "P33: the detector is pure…" | built: `GET v1/prodfloor/qc/recurring` | PASS |
| P26 | tc-procurement-shortage: three "P26: …" tests | built: quantity on order, quantity to order, vendor, lead time, order-by date | PASS |
| E023 | tc-procurement-shortage: "E023: a shortage carries its procurement and production dependencies…" | proven | PASS |
| E073 | tc-procurement-shortage: "E073: the shortfall is the resolved line less the unreserved lots on hand…" | proven | PASS |
| E074 | tc-procurement-shortage: four "E074: …" tests | fixed: open POs were not counted, so materials were ordered twice | PASS |
| E075 | tc-procurement-suppliers: three "E075: …" tests | built: `GET v1/supplier-options?materialId=` | PASS |
| E076 | tc-procurement-shortage: "E076: the shortfall is prepared as a requirement, a DRAFT PR and a DRAFT RFQ…" | proven | PASS |
| E077 | tc-procurement-po: "E077: a PO over the configured threshold names its independent approvers…" | built: `GET v1/purchase-orders/:id/approval-route` | PASS |
| E078 | tc-procurement-po: two "E078: …" tests | fixed: a PO at `PENDING_L2_APPROVAL` was never chased | PASS |
| E079 | tc-procurement-po: two "E079: …" tests | fixed: the PO went to our own staff only, never to the supplier | PARTIAL-PROVIDER (Resend, the real send) |
| E080 | tc-procurement-po: "E080: a supplier date change is recorded beside the old promise…" | built: `POST v1/purchase-orders/:id/delivery-date` | PASS. Sent to ALEMBIC as `procurement.po.delivery_date_changed` (QA-D-852, alembic st8/fix-rp-2 @ 6b063ebf8) |
| E081 | tc-procurement-po: "E081: goods arriving against an open PO open a receiving task…" | proven | PASS |
| E082 | tc-procurement-po: "E082: a quantity mismatch is held, not absorbed…" | proven | PASS |
| E083 | tc-procurement-po: "E083: a new lot is born with its own identity in QUARANTINE…" | proven | PASS |
| E232 | tc-procurement-suppliers: five "E232: …" tests | built: `GET v1/supplier-performance` and the signed fact `supplier_performance` | PASS (Alembic side: QA-D-851) |
| E024 | tc-production-capacity: two "E024: …" tests | built: the signed fact `ready_date` | PASS. ALEMBIC's late-deliveries answer reads it (QA-D-853, alembic st8/fix-rp-2 @ 6b063ebf8) |
| E231 | tc-production-capacity: two "E231: …" tests | built: the signed fact `manufacture_next` | PASS (Alembic side: QA-D-850) |
| E085 | tc-production-formula: "E085: an accepted requirement resolves to the product's approved formula version…" | proven | PASS |
| E086 | tc-production-formula and tc-vault-versions: "E086: …" | proven | PASS |
| E087 | tc-production-formula: "E087: no approved formula prepares the Vault exception…" | proven | PASS |
| E091 | tc-production-formula and tc-vault-versions: "E091: …" | proven | PASS |
| E088 | tc-production-floor: "E088: released materials become exact mg quantities, each with its tolerance…" | proven | PASS |
| P12 | tc-production-floor: "P12: each station sees only what its step needs…" | proven | PASS |
| E094 | tc-production-floor: "E094: a floor user asking for the unrestricted formula is refused, and the refusal is recorded" | proven | PASS |
| E283 | tc-production-floor: "E283: two active batches on the same material each get their own lot stock…"; tc-station-queue: "E283: ten batches put on the floor at once, each three times, then picked, verified and mixed at once…" | fixed: two plans naming the same materials in a different order deadlocked on their lots, so of ten batches handed over at once only two reached the floor; a repeated open answered 500. Built: stations per stage | PASS |
| E089 | tc-production-floor: "E089 / P27: competing batches get a feasible sequence…" | proven | PASS |
| P27 | same test as E089 | proven | PASS |
| P28 | tc-production-floor: "P28 / E095: the system assigns the batch to an available, qualified mixer…" | built: `POST v1/floor/jobs/:id/mix/auto-assign` | PASS |
| E095 | same test as P28 | built | PASS. Auto-assign is a route a person or Ruh calls; it does not fire when verification ends, because the STK-38 tests expect a supervisor to act |
| E090 | tc-production-floor: "E090: the assigned mixer becomes unavailable mid-batch…"; tc-station-queue: three "E090: …" tests | built: handover mid-mix (employee); stations within a stage, `POST v1/floor/stations/:id/unavailable` replans (station) | PASS |

## Formula boundary

`manufacture_next`, `ready_date` and `supplier_performance` carry counts, statuses and dates only.
They hold no material, floor code, share, ingredient quantity or formula version, and each one's test
asserts this. The supplier email (E079) carries no line and no material. The cover engine's own prose,
which names short materials by their floor code, is not passed on.

## Run on the final tree

All 10 `tc-*.test.ts` files and the touched regression files were run in one invocation against
`relgate_rp_fx`. That was 3,377 tests: 3,373 passed and 4 failed. Exit code 1.

- **The 4 failures** are all in `automation/__tests__/auto-draft-list-order.test.ts`. They are a hook
  failure: "localhost:5432 has no PostGIS, which the real migrations need". That file needs the Docker
  PostGIS database, and this machine has no Docker. It is **not verified here** and must be run where
  PostGIS exists. `material-shortage.service.ts` changed for E074, and that file exercises it.
- **Typecheck:** `tsc --noEmit` passed, with exit code 0, in both `backend/api` and
  `backend/cluster-procurement`.

## E211 (ALEMBIC QA-D-806), 2026-12-01

`production.batch.issued` is written to the bridge outbox in the material-issue debit's own transaction (`consumption.service.ts` "emitBatchIssued"). It carries the batch's totals only: issue and order ids, the order number, the line count, total integer mg and the cost at the PO rates of the lots taken (rounded once to the paisa; null with `not_on_file` when a lot has no rupee PO rate). No lot, material, line quantity or share is sent, because a batch's issue line by line is its formula. ALEMBIC accepts it on st8/fix-rp-3 and posts raw -> WIP. Test: `tc-production-batch-issued.test.ts` 3/3. `bridge-poison.test.ts` now sets aside outbox rows other files left unsent before it starts, because a single drain sends only the 50 oldest.

## PostGIS-only tests (run 2026-12-01)

`auto-draft-list-order.test.ts` 4/4 and `automation-app-role-grants.test.ts` 5/5, against a throwaway Postgres 17 + PostGIS on port 5030. Nothing to fix.

## E090 and E283: stations within a stage (branch `fd/station-queue`, 2026-12-02)

Cut from `origin/fd/vf-fix` @ `b4563ba`. Migration `scripts/migrations/2026-12-02-floor-station-queue.sql`, rollback
`rollback/2026-12-02-floor-station-queue.down.sql`.

- **Stations.** `production.floor_station`: one stage (PICK, VERIFY, MIX), what it can do (`capabilities`), and
  AVAILABLE or UNAVAILABLE. Unavailable always has a reason. A job says what it needs of a station per stage
  (`floor_job.station_needs`, for example `{"MIX": ["heated"]}`, given when the job is opened or through
  `PUT v1/floor/jobs/:id/station-needs`). A stage with no station set up queues by stage, as before.
- **The system gives the next step.** Opening a job, finishing the pick and finishing the verify each queue the job at
  the eligible station of its new stage with the fewest open jobs (then by code). Eligible means available, the job's
  stage, and every capability it needs. The answer says why (`station-queue.ts` "chooseStation").
- **A station goes down.** `POST v1/floor/stations/:id/unavailable` needs a reason. The station is marked first. Then
  each job queued there is replanned in its own transaction: it moves to an eligible station of the same stage, or it
  is held. A move changes the station only, so the lines, readings and mixing steps already done stay done. Marking it
  again re-runs the replan for anything still there. A held job is at no station and has `station_held_reason` in plain
  words. It is never dropped. It is placed when a station is added or `POST …/available` brings one back.
- **A person overrides.** `POST v1/floor/jobs/:id/station` needs a reason, and only to an available station of the
  job's stage that can do what it needs. The system's own choice is recorded beside it. A later needs change that the
  chosen station still meets keeps it there.
- **Audit.** `production.floor_station_event` (append-only) records every placement, move, hold, override, needs
  change and status change: who, or "system", from where to where, and why. The write audit interceptor also records
  each route call.
- **Station by station.** `GET v1/floor/stations/board` lists each stage's stations with status, reason, capabilities,
  the next job and the queue in the floor queue's own order, then the held jobs with their reasons. The RawProd web
  shell's new **Stations** screen (production and superadmin) draws it and holds the supervisor's actions.
- **E283, material.** `reserveOrderTx` (`cluster-production/src/planning/reserve.ts`) now locks every lot the order may
  draw on in one statement, in lot-id order, before counting. Before, each line locked its own material's lots in the
  order's line order, so two orders naming A then B, and B then A, deadlocked. Postgres failed one plan, and only 2 of 10
  concurrent batches reached the floor (first run of the test: "deadlock detected" x 26). The same order opened twice
  at once is now refused in words ("put on the floor a moment ago by another request"). Before, it was a raw unique
  violation.
- **The concurrency test.** Ten batches over three shared materials, named in rotating line orders. Each lot holds
  exactly five batches' worth, so a gram promised twice would leave a batch short. Each batch is opened three times at
  once, then picked, verified and mixed at once, with every finishing step sent three times. The test asserts these:
  one job per order; every line reserved once, on one lot; each lot promised exactly what it holds; an eleventh batch
  refused as short; one placement per job per stage, spread across the stations; exactly one of three finishing calls
  goes through; after the debit every lot is empty; and each finished batch holds exactly its lines' weights, naming
  the lots they came from.
- **Contract with ALEMBIC:** unchanged. No bridge fact, envelope or route ALEMBIC calls was touched.

## Left

- **E114:** a feed from a QC instrument, which needs a documented device contract.
- **E079:** a live send through Resend.
- **QA-D-840, QA-D-852, QA-D-853:** fixed on alembic `st8/fix-rp-2`. Before deploy, confirm RawProd production's `ALEMBIC_ASSERTION_TENANT_ID`, when set, is ALEMBIC's tenant id: `fallbackOrgId` stamps it on facts with no requirement, and ALEMBIC now refuses any other.
- **Web screens:** none exist yet for supplier options, supplier performance, the approval route, the
  delivery-date change or the recurring-failures route.
- **A superseded version and the instruction route:** once a new formula version is approved,
  `manufacturing-instruction` refuses for a run still in progress on the old one. The floor is
  unaffected, because it runs on lines pinned at planning.
- **Old rows with no reservation:** legacy ingredient rows with no `required_mg` get no reservation, so
  two jobs can be sent to one lot. The second debit is refused, so nothing is consumed twice, but that
  picker is stuck.
