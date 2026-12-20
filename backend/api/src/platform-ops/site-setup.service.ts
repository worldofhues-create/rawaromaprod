/**
 * PLT-4 — "Open a new site": a second factory or organization joins RawProd.
 *
 * Before this the Platform console's Organizations screen only listed iam.org_master. Opening a
 * second site meant someone with database access inserting an organization and a location by hand,
 * and nothing said what else had to be in place before that site could take a job: a site with no
 * people, no operating rules and no paired label printer looks exactly like one that is ready.
 *
 * It reuses the tables that already exist, and adds none:
 *   iam.org_master            the organization (code, name). Opened as status SETUP, never ACTIVE:
 *                             the checklist below decides readiness, a person does not.
 *   location.location_master  the site, typed SITE in location.location_type_master (the "site
 *                             tables" of packages/data-location). Its location_code is the branch
 *                             code every per-site table already keys on: platform.operating_rule.site
 *                             and platform.device_master.site (siteOf() in factory-desk.service.ts).
 *
 * The checklist is computed from those tables on every read, never stored, so it cannot go stale:
 *   people         iam.user_master rows of this organization that are active
 *   rules          platform.operating_rule rows for this site's code
 *   label printer  platform.device_master: a label_printer at this site, paired and not revoked
 *   stations       NOT PER SITE: production.floor_station has no site; every station belongs to the
 *                  whole factory today
 *   sales link     NOT PER SITE: the RAW OS bridge (bridge.connector_config) is one link for the whole
 *                  system and names no site, so no order can be routed to this one
 * A "not per site" item is never shown as done, so the site cannot read as ready until the floor and
 * the bridge learn about sites. That is the honest answer, not a gap papered over.
 *
 * Who may open one: the routes need `platformops:console:read` AND `platform:flag:write`. The first is
 * held only by platform_super_admin and owner (PLATFORM_OPS_ROLES, checked at seed and at runtime);
 * both hold the second. No new permission, no grant changed.
 */
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Sql } from 'postgres';
import { PG_CLIENT, type AuthPrincipal } from '@core/backend-kernel';
import { uuidv7 } from '@core/data-kernel';

export type CheckState = 'done' | 'missing' | 'not_per_site';

export interface CheckItem {
  key: 'people' | 'rules' | 'label_printer' | 'stations' | 'sales_link';
  label: string;
  state: CheckState;
  count: number | null;
  detail: string;
}

export interface SiteRow {
  siteCode: string;
  siteName: string | null;
  openedAt: string;
  openedBy: string | null;
  ready: boolean;
  checklist: CheckItem[];
}

export interface OrgSites {
  organizationId: string;
  organizationCode: string | null;
  organizationName: string | null;
  status: string | null;
  sites: SiteRow[];
}

/** The organization status a newly opened one carries. Not ACTIVE: readiness is the checklist's. */
export const SETUP_STATUS = 'SETUP';
const SITE_TYPE = 'SITE';
/** A branch code, the same shape factory-desk.service.ts siteOf() accepts: what the per-site tables key on. */
const CODE_RE = /^[A-Z0-9-]{2,40}$/;

function code(raw: unknown, what: string): string {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!CODE_RE.test(s)) throw new BadRequestException(`${what}: 2 to 40 letters, digits or hyphens, like PUNE.`);
  return s;
}
function name(raw: unknown, what: string): string {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (s.length < 2 || s.length > 200) throw new BadRequestException(`${what}: 2 to 200 characters.`);
  return s;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

@Injectable()
export class SiteSetupService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  /** Every organization, with the sites opened under it and each site's checklist. */
  async list(): Promise<OrgSites[]> {
    const orgs = await this.sql<{ id: string; code: string | null; name: string | null; status: string | null }[]>`
      select organization_id::text as id, organization_code as code, organization_name as name, status
        from iam.org_master order by created_dt, organization_code limit 200`;
    const sites = await this.sql<{ org: string; code: string; name: string | null; at: Date; by: string | null }[]>`
      select l.organization_id::text as org, l.location_code as code, l.location_name as name, l.created_dt as at, l.created_by as by
        from location.location_master l
        join location.location_type_master t on t.location_type_id = l.location_type_id and t.type_code = ${SITE_TYPE}
       where l.organization_id is not null
       order by l.created_dt`;
    const out: OrgSites[] = [];
    for (const o of orgs) {
      const mine: SiteRow[] = [];
      for (const s of sites.filter((x) => x.org === o.id)) mine.push(await this.siteRow(o.id, s));
      out.push({ organizationId: o.id, organizationCode: o.code, organizationName: o.name, status: o.status, sites: mine });
    }
    return out;
  }

  /** One site's checklist, by its code. */
  async checklistFor(siteRaw: unknown): Promise<SiteRow & { organizationId: string }> {
    const siteCode = code(siteRaw, 'Site code');
    const [s] = await this.sql<{ org: string; code: string; name: string | null; at: Date; by: string | null }[]>`
      select l.organization_id::text as org, l.location_code as code, l.location_name as name, l.created_dt as at, l.created_by as by
        from location.location_master l
        join location.location_type_master t on t.location_type_id = l.location_type_id and t.type_code = ${SITE_TYPE}
       where upper(l.location_code) = ${siteCode} and l.organization_id is not null`;
    if (!s) throw new NotFoundException(`No site ${siteCode} has been opened.`);
    return { organizationId: s.org, ...(await this.siteRow(s.org, s)) };
  }

  /**
   * Open a site: the organization and its first site, in one transaction. Both codes are refused when
   * already taken, in any letter case, so a retried click answers "already open" instead of making two.
   */
  async open(body: Record<string, unknown> | null | undefined, p: AuthPrincipal): Promise<OrgSites> {
    const organizationCode = code(body?.organizationCode, 'Organization code');
    const organizationName = name(body?.organizationName, 'Organization name');
    const siteCode = code(body?.siteCode, 'Site code');
    const siteName = name(body?.siteName, 'Site name');
    const actor = p.userId;

    const orgId = await this.sql.begin(async (tx) => {
      // One opening at a time, so two people opening the same code cannot both pass the checks below.
      await tx`select pg_advisory_xact_lock(hashtext('plt4.open-site'))`;
      const [takenOrg] = await tx`select 1 from iam.org_master where upper(organization_code) = ${organizationCode}`;
      if (takenOrg) throw new ConflictException(`An organization with the code ${organizationCode} already exists.`);
      const [takenSite] = await tx`select 1 from location.location_master where upper(location_code) = ${siteCode}`;
      if (takenSite) throw new ConflictException(`The code ${siteCode} is already used by another site or location.`);

      const id = uuidv7();
      await tx`insert into iam.org_master (organization_id, organization_code, organization_name, status, created_by, updated_by)
               values (${id}::uuid, ${organizationCode}, ${organizationName}, ${SETUP_STATUS}, ${actor}, ${actor})`;
      let [type] = await tx<{ id: string }[]>`select location_type_id::text as id from location.location_type_master where type_code = ${SITE_TYPE}`;
      if (!type) {
        [type] = await tx<{ id: string }[]>`
          insert into location.location_type_master (location_type_id, type_code, type_name, status, created_by, updated_by)
          values (${uuidv7()}::uuid, ${SITE_TYPE}, 'Site', 'ACTIVE', ${actor}, ${actor}) returning location_type_id::text as id`;
      }
      await tx`insert into location.location_master (location_id, organization_id, location_type_id, location_code, location_name, status, created_by, updated_by)
               values (${uuidv7()}::uuid, ${id}::uuid, ${type!.id}::uuid, ${siteCode}, ${siteName}, 'ACTIVE', ${actor}, ${actor})`;
      return id;
    });
    const all = await this.list();
    return all.find((o) => o.organizationId === orgId)!;
  }

  private async siteRow(orgId: string, s: { code: string; name: string | null; at: Date; by: string | null }): Promise<SiteRow> {
    const checklist = await this.checklist(orgId, s.code);
    return {
      siteCode: s.code,
      siteName: s.name,
      openedAt: new Date(s.at).toISOString(),
      openedBy: s.by,
      ready: checklist.every((c) => c.state === 'done'),
      checklist,
    };
  }

  private async checklist(orgId: string, siteCode: string): Promise<CheckItem[]> {
    const site = siteCode.toUpperCase();
    const [people] = await this.sql<{ n: number }[]>`
      select count(*)::int as n from iam.user_master where organization_id = ${orgId}::uuid and coalesce(is_active, true)`;
    const [rules] = await this.sql<{ n: number }[]>`
      select count(distinct rule_key)::int as n from platform.operating_rule where upper(site) = ${site}`;
    const [printers] = await this.sql<{ paired: number; waiting: number }[]>`
      select count(*) filter (where paired_at is not null and revoked_at is null)::int as paired,
             count(*) filter (where paired_at is null and revoked_at is null)::int as waiting
        from platform.device_master where kind = 'label_printer' and upper(site) = ${site}`;
    const nPeople = people?.n ?? 0;
    const nRules = rules?.n ?? 0;
    const nPaired = printers?.paired ?? 0;
    const nWaiting = printers?.waiting ?? 0;
    return [
      {
        key: 'people', label: 'People', count: nPeople, state: nPeople > 0 ? 'done' : 'missing',
        detail: nPeople > 0 ? `${plural(nPeople, 'person belongs', 'people belong')} to this organization.` : 'No one belongs to this organization yet. Add its people with this organization chosen.',
      },
      {
        key: 'rules', label: 'Operating rules', count: nRules, state: nRules > 0 ? 'done' : 'missing',
        detail: nRules > 0 ? `${plural(nRules, 'rule is', 'rules are')} set for ${site}.` : `No operating rule is set for ${site} yet. Set them for branch ${site}.`,
      },
      {
        key: 'label_printer', label: 'Label printer', count: nPaired, state: nPaired > 0 ? 'done' : 'missing',
        detail: nPaired > 0
          ? `${plural(nPaired, 'label printer is', 'label printers are')} paired at ${site}.`
          : nWaiting > 0
            ? `${plural(nWaiting, 'label printer is', 'label printers are')} registered at ${site} but not paired yet.`
            : `No label printer is registered at ${site} yet.`,
      },
      {
        key: 'stations', label: 'Stations', count: null, state: 'not_per_site',
        detail: 'Stations belong to the whole factory today. A station cannot be placed at this site yet.',
      },
      {
        key: 'sales_link', label: 'Sales system link', count: null, state: 'not_per_site',
        detail: 'The link with the sales system (RAW OS) does not name sites yet, so no order can be sent to this site.',
      },
    ];
  }
}
