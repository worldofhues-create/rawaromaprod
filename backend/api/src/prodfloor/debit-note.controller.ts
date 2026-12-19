/**
 * NEW-RP-1 -- REST for supplier debit notes (debit-note.service.ts). The supplier-payment permissions:
 * the people who pay a vendor are the ones who recover from them.
 */
import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { CurrentUser, Permissions, type AuthPrincipal } from '@core/backend-kernel';
import { DebitNoteService } from './debit-note.service.js';

type B = Record<string, unknown>;

@Controller()
export class DebitNoteController {
  constructor(private readonly notes: DebitNoteService) {}

  /** A cursor page (`{ items, nextCursor }` -> data + meta.cursor), open first; `?status=OPEN|RAISED|SENT|SETTLED|ALL`. */
  @Permissions('procurement:po_payment_release:read')
  @Get('v1/prodfloor/debit-notes')
  list(@Query('status') status?: string, @Query('purchaseOrderId') po?: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.notes.list({ status, purchaseOrderId: po || undefined, limit: limit ? Number(limit) : undefined, cursor: cursor || undefined });
  }

  @Permissions('procurement:po_payment_release:read')
  @Get('v1/prodfloor/debit-notes/summary')
  summary() { return this.notes.summary(); }

  @Permissions('procurement:po_payment_release:write')
  @Post('v1/prodfloor/debit-notes/:id/sent')
  sent(@Param('id') id: string, @Body() b: B, @CurrentUser() p: AuthPrincipal) { return this.notes.markSent(id, b ?? {}, p); }

  @Permissions('procurement:po_payment_release:write')
  @Post('v1/prodfloor/debit-notes/:id/settle')
  settle(@Param('id') id: string, @Body() b: B, @CurrentUser() p: AuthPrincipal) { return this.notes.settle(id, b ?? {}, p); }
}
