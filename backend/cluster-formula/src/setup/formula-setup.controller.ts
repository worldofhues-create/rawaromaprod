/**
 * FormulaSetupController — the Vault box's formula-setup routes (lane vaultsetup). Mounted only
 * with VAULT_MODE=true (formula.module.ts), like every other formula route.
 *
 *   POST /v1/formula-shells                 draft one shell per product        formula_master/version/ingredients:write
 *   GET  /v1/formula-setup/recipes          every shell and its state          formula:formula_version:read
 *   POST /v1/formula-recipes/import         recipe CSV preview / seal          formula:formula_ingredients:write
 *   GET  /v1/formula-review-queue           versions waiting for a decision    formula:formula_approval:read
 *   POST /v1/formula-versions/approve-batch approve many, one fresh sign-in    formula:formula_approval:write + @FreshAuth
 *
 * The shell route demands all three drafting permissions (a formulator holds them; the Ruh
 * service principal holds them once two owners have granted it `formulator`). The batch approval
 * keeps @FreshAuth's semantics exactly: the guard runs once for the request, against the caller's
 * own credential time, before any version is touched — one step-up covers one batch, never a
 * window the client can stretch.
 */
import { Body, Controller, Get, Post } from '@nestjs/common';
import { CurrentUser, DomainError, FreshAuth, NoStoredReply, Permissions, ZodValidationPipe, type AuthPrincipal, NoRelay } from '@core/backend-kernel';
import { ComplianceService } from '../compliance/compliance.service.js';
import {
  approveBatchBody,
  formulaShellsBody,
  recipeImportBody,
  type ApproveBatchBody,
  type FormulaShellsBody,
  type RecipeImportBody,
} from '../formula.dtos.js';
import { FormulaSetupService } from './formula-setup.service.js';
import { RUH_VAULT_BULK_ACTION, RuhVaultService } from './ruh-vault.service.js';

/** A typed reason to continue past a Ruh warning is at least this long (contract C4). */
const RUH_REASON_MIN = 8;

@Controller()
export class FormulaSetupController {
  constructor(
    private readonly setup: FormulaSetupService,
    private readonly compliance: ComplianceService,
    private readonly ruh: RuhVaultService,
  ) {}

  @Permissions('formula:formula_master:write', 'formula:formula_version:write', 'formula:formula_ingredients:write')
  @Post('v1/formula-shells')
  shells(@Body(new ZodValidationPipe(formulaShellsBody)) body: FormulaShellsBody, @CurrentUser() principal: AuthPrincipal) {
    return this.setup.ensureShells(body, principal);
  }

  @Permissions('formula:formula_version:read')
  @Get('v1/formula-setup/recipes')
  recipes() {
    return this.setup.recipes();
  }

  // IMPORT-RP (the formula rule): this answer is the uploader's own recipe lines, material and
  // percentage, and every console write carries an Idempotency-Key, so the interceptor was storing
  // each preview in formula.idempotency_key in plain text. It is shown to the uploader and kept
  // nowhere. A re-sent commit runs again and is refused by the seal ("already has sealed ingredients").
  @NoStoredReply()
  @Permissions('formula:formula_ingredients:write')
  @NoRelay() // RP-BE-1 (LD-261): recipe lines never pass through the RAC OS relay
  @Post('v1/formula-recipes/import')
  importRecipes(@Body(new ZodValidationPipe(recipeImportBody)) body: RecipeImportBody, @CurrentUser() principal: AuthPrincipal) {
    return this.setup.importRecipes(body, principal);
  }

  @Permissions('formula:formula_approval:read')
  @Get('v1/formula-review-queue')
  reviewQueue(@CurrentUser() principal: AuthPrincipal) {
    return this.setup.reviewQueue(principal);
  }

  @Permissions('formula:formula_approval:write')
  @FreshAuth()
  @Post('v1/formula-versions/approve-batch')
  async approveBatch(@Body(new ZodValidationPipe(approveBatchBody)) body: ApproveBatchBody, @CurrentUser() principal: AuthPrincipal) {
    // Ruh (owner rulings 2026-10-06): many at once while the IFRA/allergen calculation shows
    // warnings → a warning with the risks; with a typed reason it proceeds and the admins are told.
    // Every existing rule below (author ≠ approver, fresh sign-in, submitted-only) is unchanged.
    const risks = await this.ruh.bulkApproveRisks(body.versionIds).catch(() => []);
    const reason = body.ruhOverride?.reason?.trim() ?? '';
    if (risks.length > 0 && reason.length < RUH_REASON_MIN) {
      throw new DomainError('RUH_CONFIRM_REQUIRED',
        reason ? `Type a reason of at least ${RUH_REASON_MIN} characters to continue.` : 'Rooh has a warning about this approval. Read it, then type why you are going ahead.',
        409, { risks, action: RUH_VAULT_BULK_ACTION, actionLabel: `approve ${body.versionIds.length} recipes at once` });
    }
    const results = await this.setup.approveMany(body.versionIds, body.remarks, principal);
    // Same as the single approve route: each newly approved formula's certificates are
    // recalculated off the request path (a calculation failure never fails an approval).
    for (const r of results) {
      if (r.approved && r.formulaId) this.compliance.recalculateFormulaInBackground(r.formulaId, 'version_approved', principal.userId);
    }
    const approved = results.filter((r) => r.approved).length;
    const refused = results.length - approved;
    if (risks.length > 0) await this.ruh.recordOverride({ principal, action: RUH_VAULT_BULK_ACTION, reason, risks, approved, refused });
    return { results, approved, refused };
  }
}
