/** PlanningController — M04 reorder suggestions. Gated by the procurement stock-requirement read perm. */
import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { Permissions } from '@core/backend-kernel';
import { PlanningService } from './planning.service.js';

@Controller()
export class PlanningController {
  constructor(private readonly svc: PlanningService) {}

  @Permissions('procurement:stock_requirement:read')
  @Get('v1/reorder-suggestions')
  reorderSuggestions(@Query('limit') limit?: string) {
    return this.svc.reorderSuggestions(limit ? Number(limit) : 200);
  }

  /** Test_Cases E075: the suppliers for one material, approved ones ranked on delivery and quality
   *  records, price and lead time; the rest listed with why. Prepares the choice, never makes it. */
  @Permissions('procurement:vendor_details:read')
  @Get('v1/supplier-options')
  supplierOptions(@Query('materialId') materialId?: string) {
    if (!materialId || !/^[0-9a-f-]{36}$/i.test(materialId)) throw new BadRequestException('Name the material (materialId).');
    return this.svc.supplierOptions(materialId);
  }

  /** Test_Cases E232: every supplier's delivery and quality record, worst first. */
  @Permissions('procurement:vendor_details:read')
  @Get('v1/supplier-performance')
  supplierPerformance() {
    return this.svc.supplierPerformance();
  }
}
