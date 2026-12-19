/**
 * ConfigAdminService — self-service admin config for the bridge connector, the mirror of
 * ALEMBIC's `rawprod_bridge` connector. Sets the outbound webhook URL (non-secret) and
 * seals a new HMAC secret at rest (`secret-box.ts`). Never returns the secret back —
 * same "value never leaves" rule ALEMBIC's integration registry documents.
 *
 * BRIDGE-SCREEN: `status()` is what the Platform console's Connection card reads (whether a secret
 * is held, never the secret), and every save is written to bridge.audit_events in the same
 * transaction -- what changed and who did it, with "secret replaced" as a yes/no and never the value,
 * sealed or plain. Before, the URL and secret could be changed by an API call that left no trace.
 */
import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { BRIDGE_DB, bridgeSchema, type BridgeDb } from './bridge.tokens.js';
import { sealSecret } from './secret-box.js';

const { connectorConfig, auditEvents } = bridgeSchema;

export interface ConfigureInput {
  readonly enabled?: boolean;
  readonly webhookUrl?: string;
  readonly hmacSecret?: string;
}

export interface ConfigStatus {
  readonly enabled: boolean;
  readonly webhookUrl: string | null;
  readonly hasSecret: boolean;
  readonly configuredAt: string | null;
  readonly configuredBy?: string | null;
}

@Injectable()
export class ConfigAdminService {
  constructor(@Inject(BRIDGE_DB) private readonly db: BridgeDb) {}

  /** The connection as the Platform console shows it. No secret, sealed or not. */
  async status(): Promise<ConfigStatus> {
    const c = (await this.db.select().from(connectorConfig).where(eq(connectorConfig.id, 'default')).limit(1))[0];
    return {
      enabled: c?.enabled ?? false,
      webhookUrl: c?.webhookUrl ?? null,
      hasSecret: Boolean(c?.hmacSecretSealed),
      configuredAt: c?.configuredAt ? new Date(c.configuredAt).toISOString() : null,
      configuredBy: c?.configuredBy ?? null,
    };
  }

  async configure(input: ConfigureInput, actorId: string): Promise<ConfigStatus> {
    return this.db.transaction(async (tx) => {
      const existing = (await tx.select().from(connectorConfig)
        .where(eq(connectorConfig.id, 'default')).limit(1))[0];

      const next = {
        enabled: input.enabled ?? existing?.enabled ?? false,
        webhookUrl: input.webhookUrl ?? existing?.webhookUrl ?? null,
        hmacSecretSealed: input.hmacSecret ? sealSecret(input.hmacSecret) : (existing?.hmacSecretSealed ?? null),
        configuredAt: new Date(),
        configuredBy: actorId,
      };

      if (existing) {
        await tx.update(connectorConfig).set(next).where(eq(connectorConfig.id, 'default'));
      } else {
        await tx.insert(connectorConfig).values({ id: 'default', ...next });
      }

      await tx.insert(auditEvents).values({
        actorId, action: 'bridge.config_changed', entityType: 'bridge_connector', entityId: null,
        before: existing
          ? { enabled: existing.enabled, webhookUrl: existing.webhookUrl ?? null, hasSecret: Boolean(existing.hmacSecretSealed) }
          : null,
        after: { enabled: next.enabled, webhookUrl: next.webhookUrl, hasSecret: Boolean(next.hmacSecretSealed), secretReplaced: Boolean(input.hmacSecret) },
        occurredAt: next.configuredAt,
      });

      return {
        enabled: next.enabled,
        webhookUrl: next.webhookUrl,
        hasSecret: Boolean(next.hmacSecretSealed),
        configuredAt: next.configuredAt.toISOString(),
        configuredBy: actorId,
      };
    });
  }
}
