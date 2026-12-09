/**
 * AutomationModule — G3: the factory-side deterministic automation layer. Composition root for
 * the five rules (backend/api/src/automation/*), each an idempotent, exactly-once consumer of
 * the existing outbox mechanism (or, for the alerts rule, a time/threshold scan) — no new
 * broker, reusing `<schema>.outbox` + the shared `PG_CLIENT`, the same pattern
 * ConsumptionService/EmailNotifierService/BridgeRelayService already establish. Runs in the
 * `worker` process alongside those services (see worker.module.ts).
 */
import { Module } from '@nestjs/common';
import { ProductionModule } from '@ra/cluster-production';
import { PolicyService } from '../policy/policy.service.js';
import { FloorCodeService } from '../floor/floor-code.service.js';
import { FloorStationService } from '../floor/floor-station.service.js';
import { AutoProduceService } from './auto-produce.service.js';
import { MaterialShortageService } from './material-shortage.service.js';
import { QuarantineIntakeService } from './quarantine-intake.service.js';
import { IncomingQcOutcomeService } from './incoming-qc-outcome.service.js';
import { PackagingReleaseService } from './packaging-release.service.js';
import { AutomationAlertsService } from './alerts.service.js';

@Module({
  // AUTO-PRODUCE: plans, picks and opens floor jobs through the production cluster's own services.
  // PolicyService and the two floor services are provided here rather than by importing PolicyModule /
  // FloorModule, which carry HTTP controllers and PolicyModule's start-up factory-rules emission: the
  // worker needs the services only (each takes the shared PG_CLIENT and production services).
  imports: [ProductionModule],
  providers: [
    AutoProduceService,
    PolicyService,
    FloorCodeService,
    FloorStationService,
    MaterialShortageService,
    QuarantineIntakeService,
    IncomingQcOutcomeService,
    PackagingReleaseService,
    AutomationAlertsService,
  ],
})
export class AutomationModule {}
