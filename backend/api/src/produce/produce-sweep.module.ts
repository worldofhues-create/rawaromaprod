/** ProduceSweepModule (lane produce) — the worker's overdue-requirement sweep, BR-4's ready-date sweep toward
 *  RAC OS, FOUR-STATIONS' early-station times toward RAC OS, and FA-15's away-mixer flags. Worker only. */
import { Module } from '@nestjs/common';
import { ProduceSweepService } from './produce-sweep.service.js';
import { EtaSignalSweepService } from './eta-signal-sweep.service.js';
import { StationFactSweepService } from './station-fact-sweep.service.js';

@Module({ providers: [ProduceSweepService, EtaSignalSweepService, StationFactSweepService] })
export class ProduceSweepModule {}
