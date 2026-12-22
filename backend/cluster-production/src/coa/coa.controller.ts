/**
 * CoaController — the factory QC screens behind the Certificate of Analysis (owner ruling
 * 2026-09-28, item 1): the per-product QC spec, the per-batch results/photos, and the release that
 * emits `qc.batch.released` to ALEMBIC. Specs and results are QC work (`qc` role); release has its
 * own permission so it can be granted separately from data entry.
 */
import { BadRequestException, Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { CurrentUser, Permissions, ZodValidationPipe, type AuthPrincipal, RequiredFlag } from '@core/backend-kernel';
import { CoaService } from './coa.service.js';
import {
  attachBatchGcmsQuery,
  type AttachBatchGcmsQuery,
  listCoaQuery,
  recordBatchCoa,
  rejectBatchCoa,
  type RejectBatchCoa,
  upsertProductQcSpec,
  type ListCoaQuery,
  type RecordBatchCoa,
  type UpsertProductQcSpec,
} from './coa.dtos.js';

@Controller()
export class CoaController {
  constructor(private readonly coa: CoaService) {}

  @Permissions('production:product_qc_spec:read')
  @Get('v1/product-qc-specs')
  listSpecs(@Query('code') code?: string) {
    return this.coa.listSpecs(200, code?.trim().slice(0, 50) || null);
  }

  @Permissions('production:product_qc_spec:read')
  @Get('v1/product-qc-specs/:productId')
  async getSpec(@Param('productId') productId: string) {
    const spec = await this.coa.getSpec(productId);
    if (!spec) throw new NotFoundException(`no QC spec for product ${productId}`);
    return spec;
  }

  @Permissions('production:product_qc_spec:write')
  @Put('v1/product-qc-specs/:productId')
  upsertSpec(
    @Param('productId') productId: string,
    @Body(new ZodValidationPipe(upsertProductQcSpec)) body: UpsertProductQcSpec,
    @CurrentUser() principal: AuthPrincipal,
  ) {
    return this.coa.upsertSpec(productId, body, principal);
  }

  @Permissions('production:batch_coa:read')
  @Get('v1/batch-coas')
  list(@Query(new ZodValidationPipe(listCoaQuery)) query: ListCoaQuery) {
    return this.coa.listCoas(query);
  }

  @Permissions('production:batch_coa:read')
  @Get('v1/batch-coas/:id')
  async get(@Param('id') id: string) {
    const coa = await this.coa.getCoa(id);
    if (!coa) throw new NotFoundException(`batch COA not found: ${id}`);
    return coa;
  }

  /** The products this oil batch's formula maps to — the batch screen's product picker. */
  @Permissions('production:batch_coa:read')
  @Get('v1/oil-batches/:id/coa-products')
  candidateProducts(@Param('id') id: string) {
    return this.coa.productsForBatch(id);
  }

  @Permissions('production:batch_coa:write')
  @Post('v1/batch-coas')
  record(@Body(new ZodValidationPipe(recordBatchCoa)) body: RecordBatchCoa, @CurrentUser() principal: AuthPrincipal) {
    return this.coa.recordCoa(body, principal);
  }

  @Permissions('production:batch_coa:release')
  @RequiredFlag('qc.release') // FEATURE-SWITCHES: refused, in words, while the switch is off
  @Post('v1/batch-coas/:id/release')
  release(@Param('id') id: string, @CurrentUser() principal: AuthPrincipal) {
    return this.coa.releaseCoa(id, principal);
  }

  /** Lane produce: QC's FAIL verdict. Same permission as release — both are the QC decision. */
  @Permissions('production:batch_coa:release')
  @Post('v1/batch-coas/:id/reject')
  reject(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(rejectBatchCoa)) body: RejectBatchCoa,
    @CurrentUser() principal: AuthPrincipal,
  ) {
    return this.coa.rejectCoa(id, body.reason, principal);
  }

  /** FACTORY-DOCS: the GC-MS reports attached to this batch (details only, never the file). */
  @Permissions('production:batch_coa:read')
  @Get('v1/batch-coas/:id/gcms')
  listGcms(@Param('id', ParseUUIDPipe) id: string) {
    return this.coa.listGcms(id);
  }

  /** FACTORY-DOCS: attach a lab's GC-MS PDF and send `qc.gcms.attached`. QC data entry, so the same
   *  permission as recording the batch's results. The body is the PDF itself (`application/pdf`),
   *  accepted larger than 1 MiB only after the bearer token verified (api upload-body-limits.ts). */
  @Permissions('production:batch_coa:write')
  @Post('v1/batch-coas/:id/gcms')
  attachGcms(
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodValidationPipe(attachBatchGcmsQuery)) query: AttachBatchGcmsQuery,
    @Body() body: unknown,
    @CurrentUser() principal: AuthPrincipal,
  ) {
    if (!Buffer.isBuffer(body)) {
      throw new BadRequestException('Send the GC-MS report as the PDF file itself (content-type application/pdf).');
    }
    return this.coa.attachGcms(id, { ...query, bytes: body }, principal);
  }
}
