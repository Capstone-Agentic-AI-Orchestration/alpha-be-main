import { z } from 'zod';
import type { Sql } from '../store/database.js';
import { ticketSqlIso } from '../store/ticketPostgresCodec.js';

/**
 * The service levels agreed in a project's development contract
 * (supabase/migrations/20261202140000_client_project_slas.sql).
 *
 * The contract is signed in person. When the PM confirms the signing they
 * record these terms, so the Operations Center can measure each project
 * against what was promised. Every amendment is a new version; the version in
 * force when a ticket started is the one its clocks are measured against.
 */

export const SLA_PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export type SlaPriority = (typeof SLA_PRIORITIES)[number];

export interface TicketTarget { responseMinutes: number; resolutionMinutes: number }
export interface SupportHours { days: number[]; start: string; end: string; timezone: string }
export interface MaintenanceWindow { day: number; start: string; durationMinutes: number }
export interface SlaTerms {
  availabilityTarget: number;
  supportHours: SupportHours;
  maintenanceWindow: MaintenanceWindow | null;
  ticketTargets: Record<SlaPriority, TicketTarget>;
  acceptanceWindowDays: number;
  contractReference: string;
}
export interface ProjectSlaView extends SlaTerms {
  version: number; effectiveFrom: string; recordedAt: string;
}
/** One stored version, as the metrics read it. */
export interface ProjectSlaVersion extends SlaTerms {
  projectId: string; clientUserId: string; version: number; effectiveFrom: string;
}

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const minutes = z.number().int().min(1).max(525_600);
const ticketTarget = z.object({ responseMinutes: minutes, resolutionMinutes: minutes }).strict()
  .refine(target => target.resolutionMinutes >= target.responseMinutes);
const day = z.number().int().min(1).max(7);

function validTimezone(zone: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}

export const slaTermsSchema = z.object({
  availabilityTarget: z.number().min(90).max(100),
  supportHours: z.object({
    days: z.array(day).min(1).max(7),
    start: hhmm, end: hhmm,
    timezone: z.string().min(1).max(64).refine(validTimezone),
  }).strict().refine(hours => hours.start < hours.end && new Set(hours.days).size === hours.days.length),
  maintenanceWindow: z.object({ day, start: hhmm, durationMinutes: z.number().int().min(15).max(720) }).strict().nullable().default(null),
  ticketTargets: z.object({ urgent: ticketTarget, high: ticketTarget, medium: ticketTarget, low: ticketTarget }).strict(),
  acceptanceWindowDays: z.number().int().min(1).max(90),
  contractReference: z.string().trim().max(200).default(''),
}).strict().transform(terms => ({
  ...terms,
  availabilityTarget: Math.round(terms.availabilityTarget * 1000) / 1000,
  supportHours: { ...terms.supportHours, days: [...terms.supportHours.days].sort((a, b) => a - b) },
}));

/** Used when the workspace has no ticket policy for a priority yet. */
const FALLBACK_TARGETS: Record<SlaPriority, TicketTarget> = {
  urgent: { responseMinutes: 60, resolutionMinutes: 480 },
  high: { responseMinutes: 240, resolutionMinutes: 1440 },
  medium: { responseMinutes: 480, resolutionMinutes: 2880 },
  low: { responseMinutes: 1440, resolutionMinutes: 7200 },
};

/**
 * What the Start development form starts from: the workspace's standard
 * service levels (Operations Center), with sensible values where none are set.
 */
export async function loadSlaDefaults(sql: Sql, workspaceId: string): Promise<SlaTerms> {
  const { rows: settings } = await sql.query<{ production_availability_target: string | number | null }>(
    `select production_availability_target from alpha_private.ops_workspace_settings where workspace_id=$1`, [workspaceId]);
  const { rows: policies } = await sql.query<{ priority: string; response_minutes: number; resolution_minutes: number }>(
    `select priority,response_minutes,resolution_minutes from alpha_private.ops_ticket_sla_policies where workspace_id=$1`, [workspaceId]);
  const ticketTargets = { ...FALLBACK_TARGETS };
  for (const policy of policies) {
    if ((SLA_PRIORITIES as readonly string[]).includes(policy.priority)) {
      ticketTargets[policy.priority as SlaPriority] = {
        responseMinutes: Number(policy.response_minutes), resolutionMinutes: Math.max(Number(policy.response_minutes), Number(policy.resolution_minutes)),
      };
    }
  }
  return {
    availabilityTarget: Number(settings[0]?.production_availability_target ?? 99.9),
    supportHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', timezone: 'Asia/Manila' },
    maintenanceWindow: null,
    ticketTargets,
    acceptanceWindowDays: 7,
    contractReference: '',
  };
}

interface SlaRow {
  project_id: string; client_user_id: string; version: number; availability_target: string | number;
  support_hours: SupportHours; maintenance_window: MaintenanceWindow | null; ticket_targets: Record<SlaPriority, TicketTarget>;
  acceptance_window_days: number; contract_reference: string; effective_from: string | Date; recorded_at: string | Date;
}
const COLUMNS = `project_id,client_user_id,version,availability_target,support_hours,maintenance_window,ticket_targets,
  acceptance_window_days,contract_reference,effective_from,recorded_at`;

function terms(row: SlaRow): SlaTerms {
  return {
    availabilityTarget: Number(row.availability_target), supportHours: row.support_hours, maintenanceWindow: row.maintenance_window,
    ticketTargets: row.ticket_targets, acceptanceWindowDays: row.acceptance_window_days, contractReference: row.contract_reference,
  };
}

interface Thread { workspaceId: string; projectId: string; clientId: string }

/** Record the next version of a project's SLA, in force from now. Returns its version number. */
export async function insertSlaVersion(sql: Sql, thread: Thread, value: SlaTerms, recordedBy: string): Promise<number> {
  const { rows } = await sql.query<{ version: number }>(`insert into alpha_private.client_project_slas
      (workspace_id,project_id,client_user_id,version,availability_target,support_hours,maintenance_window,ticket_targets,
       acceptance_window_days,contract_reference,recorded_by)
    select $1,$2,$3,coalesce(max(version),0)+1,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9,$10
    from alpha_private.client_project_slas where workspace_id=$1 and project_id=$2 and client_user_id=$3
    returning version`,
  [thread.workspaceId, thread.projectId, thread.clientId, value.availabilityTarget, JSON.stringify(value.supportHours),
    value.maintenanceWindow ? JSON.stringify(value.maintenanceWindow) : null, JSON.stringify(value.ticketTargets),
    value.acceptanceWindowDays, value.contractReference, recordedBy]);
  return rows[0]!.version;
}

/** The SLA currently in force for a project conversation, or null when none was recorded. */
export async function loadCurrentSla(sql: Sql, thread: Thread): Promise<ProjectSlaView | null> {
  const { rows } = await sql.query<SlaRow>(`select ${COLUMNS} from alpha_private.client_project_slas
    where workspace_id=$1 and project_id=$2 and client_user_id=$3 order by version desc limit 1`,
  [thread.workspaceId, thread.projectId, thread.clientId]);
  const row = rows[0];
  if (!row) return null;
  return { ...terms(row), version: row.version, effectiveFrom: ticketSqlIso(row.effective_from), recordedAt: ticketSqlIso(row.recorded_at) };
}

/** Every SLA version in a workspace, oldest first, for the metrics. */
export async function loadWorkspaceSlas(sql: Sql, workspaceId: string): Promise<ProjectSlaVersion[]> {
  const { rows } = await sql.query<SlaRow>(`select ${COLUMNS} from alpha_private.client_project_slas
    where workspace_id=$1 order by project_id,client_user_id,version`, [workspaceId]);
  return rows.map(row => ({
    ...terms(row), projectId: row.project_id, clientUserId: row.client_user_id, version: row.version,
    effectiveFrom: ticketSqlIso(row.effective_from),
  }));
}

/** The version in force at `at` for one project and client, or null. */
export function slaInForce(versions: readonly ProjectSlaVersion[], projectId: string | null, clientUserId: string | null,
  at: string | Date): ProjectSlaVersion | null {
  if (!projectId) return null;
  const time = new Date(at).getTime();
  let found: ProjectSlaVersion | null = null;
  for (const version of versions) {
    if (version.projectId !== projectId) continue;
    if (clientUserId && version.clientUserId !== clientUserId) continue;
    if (Date.parse(version.effectiveFrom) > time) continue;
    if (!found || version.version > found.version || Date.parse(version.effectiveFrom) > Date.parse(found.effectiveFrom)) found = version;
  }
  return found;
}

/** The latest version for each project (any client), for the per-project scorecard. */
export function latestSlaByProject(versions: readonly ProjectSlaVersion[]): Map<string, ProjectSlaVersion> {
  const latest = new Map<string, ProjectSlaVersion>();
  for (const version of versions) {
    const current = latest.get(version.projectId);
    if (!current || Date.parse(version.effectiveFrom) >= Date.parse(current.effectiveFrom)) latest.set(version.projectId, version);
  }
  return latest;
}
