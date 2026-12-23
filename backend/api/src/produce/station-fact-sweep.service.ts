/**
 * FOUR-STATIONS: the worker's round that queues the early-station times (backend-kernel events/station-facts.ts)
 * once a minute. Does no work until RAWPROD_BRIDGE_SEND turns `production.station.reached` on.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';
import { PG_CLIENT, bridgeSendOn, emitStationFacts } from '@core/backend-kernel';
import { bridge } from '@core/contracts';

export const STATION_SWEEP_MS = 60_000;

@Injectable()
export class StationFactSweepService {
  private readonly logger = new Logger(StationFactSweepService.name);
  private running = false;

  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  @Interval('bridge-station-sweep', STATION_SWEEP_MS)
  async tick(): Promise<void> {
    if (this.running || !bridgeSendOn(bridge.STATION_REACHED)) return;
    this.running = true;
    try {
      const sent = await this.sweep();
      if (sent) this.logger.log(`station times queued for RAW OS: ${sent}`);
    } catch (err) {
      this.logger.warn(`station sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** One round. Returns how many facts were queued. */
  async sweep(requirementId?: string): Promise<number> {
    return drizzle(this.sql).transaction((tx) => emitStationFacts(tx, { requirementId }));
  }
}
