/**
 * C25d — the blending station and the QC 1 rack.
 *   GET  /v1/floor/blend/queue                      batches off the mixer, not yet blended      production:floor_queue:read
 *   GET  /v1/floor/blend/check?batch=&machine=      may it go in that machine; was it cleaned; minutes  production:floor_queue:read
 *   POST /v1/floor/blend/start {code, source, reason?, station?, machine?, machineSource?, machineReason?, rpm?, cleaned?, minutes?}
 *                                                   read the MIXED label and the machine's, start  production:floor_mix:write
 *   POST /v1/floor/blend/:oilBatchId/end {note?, reason?}  end; prints READY FOR QC (early needs a reason)  production:floor_mix:write
 *   POST /v1/floor/blend/:oilBatchId/label {reason} READY FOR QC again (REPRINT)                production:floor_label:write
 *   POST /v1/floor/qc1/label-check {code, source, reason?}  QC reads READY FOR QC (C31 (b))     quality:qc_inspections:write
 *   POST /v1/floor/qc1/rack {batch, location, source, reason?, station?}  the QC 1 rack put     quality:qc_inspections:write
 *   GET  /v1/floor/qc1/rack                         where each batch stands                     production:maceration:read
 * A typed code (not scanned) always carries a reason.
 */
import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { CurrentUser, Permissions, RequiredFlag, type AuthPrincipal } from '@core/backend-kernel';
import { BlendService, QcRackService } from './blend.service.js';

@Controller('v1/floor')
export class BlendController {
  constructor(private readonly blend: BlendService, private readonly rack: QcRackService) {}

  @Permissions('production:floor_queue:read')
  @Get('blend/queue')
  queue() { return this.blend.station(); }

  @Permissions('production:floor_queue:read')
  @Get('blend/check')
  check(@Query('batch') batch: string, @Query('machine') machine: string) { return this.blend.check(batch, machine); }

  @Permissions('production:floor_mix:write')
  @RequiredFlag('floor.kiosk.writes') // FEATURE-SWITCHES: refused, in words, while the switch is off
  @Post('blend/start')
  start(@Body() b: Record<string, unknown>, @CurrentUser() p: AuthPrincipal) {
    return this.blend.start({ code: b?.code, source: b?.source, reason: b?.reason, station: b?.station,
      machine: b?.machine, machineSource: b?.machineSource, machineReason: b?.machineReason, rpm: b?.rpm, cleaned: b?.cleaned, minutes: b?.minutes }, p);
  }

  @Permissions('production:floor_mix:write')
  @RequiredFlag('floor.kiosk.writes') // FEATURE-SWITCHES: refused, in words, while the switch is off
  @Post('blend/:oilBatchId/end')
  end(@Param('oilBatchId', ParseUUIDPipe) id: string, @Body() b: Record<string, unknown>, @CurrentUser() p: AuthPrincipal) {
    return this.blend.end(id, { note: b?.note, reason: b?.reason }, p);
  }

  @Permissions('production:floor_label:write')
  @Post('blend/:oilBatchId/label')
  reprint(@Param('oilBatchId', ParseUUIDPipe) id: string, @Body() b: Record<string, unknown>, @CurrentUser() p: AuthPrincipal) {
    return this.blend.reprintReadyForQc(id, b?.reason, p);
  }

  @Permissions('quality:qc_inspections:write')
  @Post('qc1/label-check')
  labelCheck(@Body() b: Record<string, unknown>, @CurrentUser() p: AuthPrincipal) {
    return this.rack.readyForQcCheck({ code: b?.code, source: b?.source, reason: b?.reason }, p);
  }

  @Permissions('quality:qc_inspections:write')
  @Post('qc1/rack')
  put(@Body() b: Record<string, unknown>, @CurrentUser() p: AuthPrincipal) {
    return this.rack.put({ batch: b?.batch, location: b?.location, source: b?.source, reason: b?.reason, station: b?.station }, p);
  }

  @Permissions('production:maceration:read')
  @Get('qc1/rack')
  list() { return this.rack.rack().then((items) => ({ items })); }
}
