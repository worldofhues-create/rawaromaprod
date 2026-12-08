/**
 * C25f — customer returns at the factory.
 *   GET  /v1/returns                                 returns RAC OS authorised, with their lines   inventory:grn_master:read
 *   GET  /v1/returns/:id                             one return                                   inventory:grn_master:read
 *   POST /v1/returns/receive {code, source, reason?, station?}   the parcel, by scan               inventory:grn_master:write
 *   POST /v1/returns/lines/:id/inspect {outcome, lot?, source?, reason?, station?}  RESTOCK | QUARANTINE | SCRAP  quality:qc_inspections:write
 */
import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { CurrentUser, Permissions, type AuthPrincipal } from '@core/backend-kernel';
import { FactoryReturnsService } from './factory-returns.service.js';

@Controller('v1/returns')
export class FactoryReturnsController {
  constructor(private readonly returns: FactoryReturnsService) {}

  @Permissions('inventory:grn_master:read')
  @Get()
  list() { return this.returns.list().then((items) => ({ items })); }

  @Permissions('inventory:grn_master:read')
  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) { return this.returns.get(id); }

  @Permissions('inventory:grn_master:write')
  @Post('receive')
  receive(@Body() b: Record<string, unknown>, @CurrentUser() p: AuthPrincipal) {
    return this.returns.receive({ code: b?.code, source: b?.source, reason: b?.reason, station: b?.station }, p);
  }

  @Permissions('quality:qc_inspections:write')
  @Post('lines/:id/inspect')
  inspect(@Param('id', ParseUUIDPipe) id: string, @Body() b: Record<string, unknown>, @CurrentUser() p: AuthPrincipal) {
    return this.returns.inspect(id, { outcome: b?.outcome, lot: b?.lot, source: b?.source, reason: b?.reason, station: b?.station }, p);
  }
}
