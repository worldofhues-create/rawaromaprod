/**
 * C31 (a) — labels owed, for every station screen.
 *   GET  /v1/floor/labels-owed?station=          labels that did not print: the code to write by hand
 *   POST /v1/floor/labels-owed/confirm {labelKind, code}   "it printed" for a browser print
 * Open to every signed-in person: the picker, verifier and mixer who printed the label hold no Print
 * queue rights, and the list carries codes and job numbers only (no material, no weight). The confirm
 * refuses a label that is not owed, and every confirm is a row with the person's id.
 */
import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { AnyAuthenticated, CurrentUser, type AuthPrincipal } from '@core/backend-kernel';
import { LabelsOwedService } from './labels-owed.service.js';

@Controller('v1/floor/labels-owed')
export class LabelsOwedController {
  constructor(private readonly owed: LabelsOwedService) {}

  @AnyAuthenticated('C31 (a): every station lists the labels it still owes; codes and job numbers only, no material or weight')
  @Get()
  list(@Query('station') station?: string) {
    return this.owed.list({ station: station ? station.slice(0, 80) : null }).then((items) => ({ items }));
  }

  @AnyAuthenticated('C31 (a): the person who printed a label in the browser says it came out; only an owed label, logged with their id')
  @Post('confirm')
  confirm(@Body() b: Record<string, unknown>, @CurrentUser() p: AuthPrincipal) {
    return this.owed.confirm({ labelKind: b?.labelKind, code: b?.code }, p);
  }
}
