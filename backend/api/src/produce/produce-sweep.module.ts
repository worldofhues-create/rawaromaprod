/** ProduceSweepModule (lane produce) — the worker's overdue-requirement sweep, BR-4's ready-date sweep toward
 *  RAC OS, and FA-15's away-mixer flags. Worker only. */
import { Module } from '@nestjs/common';
import { ProduceSweepService } from './produce-sweep.service.js';
import { EtaSignalSweepService } from './eta-signal-sweep.service.js';

@Module({ providers: [ProduceSweepService, EtaSignalSweepService] })
export class ProduceSweepModule {}
