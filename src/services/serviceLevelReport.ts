import type { Sql } from '../store/database.js';
import type { TicketSlaStateEvent } from './operationsSla.js';
import { latestSlaByProject, loadWorkspaceSlas, type ProjectSlaVersion, type TicketTarget } from './projectSla.js';
import {
  atRiskTickets, availabilityRate, backlogAgeDays, breachedTickets, changeSuccessRate, complianceRate, gapToTarget,
  improvementStats, KPIS, meanFirstResponseMinutes, meanTimeToRestoreMinutes, measureTickets, milestoneOnTimeRate,
  overdueTasks, periodChange, POINT_IN_TIME, projectAttained, revisionRoundsPerProject, rollingPeriod, satisfaction,
  slaAttainmentRate, standardPolicies, taskOnTimeRate, uatFirstPassRate, weeklyPeriods,
  type DeploymentInput, type ImprovementStats, type ImprovementStatus, type IncidentInput, type KpiId, type KpiUnit,
  type MeasuredTicket, type MilestoneInput, type Period, type ProbeBucket, type RatingInput, type SlaSource,
  type StandardPolicy, type StandardPolicyVersion, type TaskInput, type TicketInput, type UatRoundInput,
} from './serviceLevelMetrics.js';

/**
 * The Operations Center's service-level report: every measurable metric for the
 * last 30 days, its weekly history, its target and gap, each project against
 * its own agreed SLA, and the improvement register's figures. It covers every
 * workspace the reader oversees; targets belong to the organisation.
 */

export const REPORT_DAYS = 30;
export const REPORT_WEEKS = 8;
/** Daily uptime totals reach back over the 8 weekly periods, plus the day the oldest one starts in. */
const PROBE_DAYS = REPORT_WEEKS * 7 + 1;

export interface KpiPoint { from: string; to: string; value: number | null }
export interface KpiValue {
  id: KpiId; code: string; label: string; unit: KpiUnit; direction: 'higher' | 'lower'; group: 'slm' | 'supporting';
  practice: string; formula: string; summary: string;
  value: number | null;
  /** How many items the value is measured over (tickets, checks, ratings…); null where it is not a ratio or mean. */
  sampleSize: number | null;
  target: number | null; targetSource: 'set' | 'agreed' | 'standard' | 'default' | null;
  gap: number | null; change: number | null;
  series: KpiPoint[] | null;
}
export type ProjectStage = 'unset' | 'poc' | 'contract' | 'development' | 'completed';
export interface ProjectServiceLevel {
  projectId: string; projectName: string; workspaceId: string; workspaceName: string;
  /** Where the project is with its client: the most recently changed client thread's stage; null without one. */
  stage: ProjectStage | null;
  slaSource: Exclude<SlaSource, 'none' | 'default'>; slaVersion: number | null;
  agreed: { availabilityTarget: number; ticketTargets: Record<string, TicketTarget> | null; acceptanceWindowDays: number | null };
  availability: number | null; responseCompliance: number | null; resolutionCompliance: number | null;
  breaches: number; firstResponseMinutes: number | null; attained: boolean | null;
  /** Requests not yet closed or marked done, and those of them close to a target now. */
  requests: { open: number; atRisk: number };
  /** Tasks finished on time in the period (rate and how many were judged), and tasks overdue now. */
  tasks: { onTime: number | null; completed: number; overdue: number };
}
export interface ImprovementView {
  id: string; title: string; description: string; kpi: KpiId; owner: string; status: ImprovementStatus;
  baselineValue: number | null; baselineAt: string; targetValue: number; currentValue: number | null;
  outcomeValue: number | null; achieved: boolean | null; reviewDate: string | null; completedAt: string | null;
  createdBy: string; createdAt: string; updatedAt: string;
}
export interface ServiceLevelReport {
  generatedAt: string; periodDays: number; weeks: number;
  kpis: KpiValue[];
  projects: ProjectServiceLevel[];
  /** Drill-downs: the tickets behind M4 and M5. */
  breachedTicketIds: string[]; atRiskTicketIds: string[];
  improvements: ImprovementView[]; improvementStats: ImprovementStats;
}

export interface ReportProject {
  id: string; name: string; status: string; workspaceId: string; workspaceName: string;
  milestones: Array<{ targetDate?: string | null; completedAt?: string | null }>;
}
/** Everything the report reads, loaded once. */
export interface ReportData {
  projects: ReportProject[];
  tickets: TicketInput[]; policies: StandardPolicy[]; slas: ProjectSlaVersion[];
  /** Every saved version of the organisation's request targets, so each request is measured against those in force when it started. */
  policyHistory?: StandardPolicyVersion[];
  probes: ProbeBucket[]; incidents: IncidentInput[]; deployments: DeploymentInput[];
  ratings: RatingInput[]; uatRounds: UatRoundInput[]; countedRevisionRounds: number; projectsInDelivery: number;
  tasks: TaskInput[]; stages: Map<string, ProjectStage>;
  workspaceAvailabilityTarget: number;
  targets: Map<KpiId, number>;
  improvements: Array<Omit<ImprovementView, 'currentValue' | 'achieved'>>;
}

const iso = (value: Date | string | null | undefined): string | null => (value ? new Date(value).toISOString() : null);
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/**
 * A request's measured end: when it was closed, or when it was ticked done in
 * the project conversation (unticking it reopens the clock).
 */
export const TICKET_ROWS_SQL = `select t.id,t.workspace_id,t.reference,t.title,t.status,t.priority,t.project_id,t.client_user_id,
    coalesce(t.closed_at,case when c.done then c.changed_at end) as closed_at, (t.closed_at is null and c.done is true) as done,
    coalesce(r.submitted_at,t.created_at) as started_at,
    (select min(m.created_at) from alpha_private.ticket_messages m where m.workspace_id=t.workspace_id and m.ticket_id=t.id
      and m.author_kind='pm' and m.audience='client') as first_response_at
  from alpha_private.tickets t
  left join alpha_private.ticket_requests r on r.workspace_id=t.workspace_id and r.ticket_id=t.id
  left join alpha_private.client_request_checks c on c.workspace_id=t.workspace_id and c.ticket_id=t.id
  where t.workspace_id=any($1::text[]) and t.status not in ('declined','cancelled') order by t.created_at desc limit 2000`;

/** The organisation's ticket targets, with the defaults for priorities it has not set. */
export async function loadStandardPolicies(sql: Sql): Promise<StandardPolicy[]> {
  const { rows } = await sql.query<any>('select priority,response_minutes,resolution_minutes from alpha_private.ops_org_sla_policies');
  return standardPolicies(rows.map(row => ({ priority: row.priority, responseMinutes: Number(row.response_minutes), resolutionMinutes: Number(row.resolution_minutes) })));
}

/** Every saved version of the organisation's request targets, oldest first. */
export async function loadStandardPolicyHistory(sql: Sql): Promise<StandardPolicyVersion[]> {
  const { rows } = await sql.query<any>(`select priority,response_minutes,resolution_minutes,removed,effective_from
    from alpha_private.ops_org_sla_policy_versions order by effective_from`);
  return rows.map(row => ({
    priority: row.priority, removed: Boolean(row.removed), effectiveFrom: iso(row.effective_from)!,
    responseMinutes: row.response_minutes == null ? null : Number(row.response_minutes),
    resolutionMinutes: row.resolution_minutes == null ? null : Number(row.resolution_minutes),
  }));
}

/**
 * Everything the report reads for the workspaces in scope. `excluded` holds the projects an admin left out of the
 * Operations Center (test and demo projects): their requests, checks, outages, releases, ratings, test rounds and tasks are not counted.
 */
export async function loadReportData(sql: Sql, workspaceIds: readonly string[], projects: ReportData['projects'],
  excluded: ReadonlySet<string> = new Set()): Promise<ReportData> {
  const scope = [workspaceIds];
  const withoutExcluded = [workspaceIds, [...excluded]];
  const counted = (row: { project_id?: string | null }) => !row.project_id || !excluded.has(row.project_id);
  const [tickets, events, policies, policyHistory, settings, probes, incidents, deployments, ratings, uat, revisions, delivery, targets, improvements, stages, tasks] = await Promise.all([
    sql.query<any>(TICKET_ROWS_SQL, scope),
    sql.query<any>(`select ticket_id,status,action_owner,occurred_at from alpha_private.ops_ticket_sla_events
      where workspace_id=any($1::text[]) order by ticket_id,occurred_at,id`, scope),
    loadStandardPolicies(sql),
    loadStandardPolicyHistory(sql),
    sql.query<any>('select production_availability_target from alpha_private.ops_org_settings'),
    sql.query<any>(`select t.project_id,date_trunc('day',s.checked_at) as day,count(*)::int as total,(count(*) filter (where s.ok))::int as ok
      from alpha_private.ops_probe_samples s join alpha_private.ops_monitored_targets t on t.id=s.target_id and t.workspace_id=s.workspace_id
      where s.workspace_id=any($1::text[]) and t.environment='production' and s.checked_at >= date_trunc('day',now()) - make_interval(days => $2)
      group by 1,2`, [workspaceIds, PROBE_DAYS]),
    sql.query<any>(`select t.project_id,i.started_at,i.resolved_at from alpha_private.ops_incidents i
      join alpha_private.ops_monitored_targets t on t.id=i.target_id and t.workspace_id=i.workspace_id
      where i.workspace_id=any($1::text[]) and t.environment='production' and i.started_at >= now()-interval '90 days'`, scope),
    sql.query<any>(`select project_id,status,started_at,finished_at from alpha_private.ops_deployments
      where workspace_id=any($1::text[]) and environment='production' and started_at >= now()-interval '90 days'`, scope),
    sql.query<any>(`select project_id,final_rating,final_accepted_at from alpha_private.client_project_stages
      where workspace_id=any($1::text[]) and final_rating is not null and final_accepted_at is not null`, scope),
    sql.query<any>(`select project_id,number,outcome,reviewed_at from alpha_private.client_uat_rounds
      where workspace_id=any($1::text[]) and number=1 and outcome is not null`, scope),
    sql.query<any>(`select count(*)::int as counted from alpha_private.client_project_revision_rounds
      where workspace_id=any($1::text[]) and status='classified' and counts and not (project_id = any($2::text[]))`, withoutExcluded),
    sql.query<any>(`select count(*)::int as projects from alpha_private.client_project_stages
      where workspace_id=any($1::text[]) and stage in ('development','completed') and not (project_id = any($2::text[]))`, withoutExcluded),
    sql.query<any>('select kpi,target_value from alpha_private.ops_org_kpi_targets'),
    sql.query<any>(`select * from alpha_private.ops_improvements where workspace_id is null or workspace_id=any($1::text[])
      order by created_at desc`, scope),
    sql.query<any>(`select distinct on (project_id) project_id,stage from alpha_private.client_project_stages
      where workspace_id=any($1::text[]) order by project_id,stage_changed_at desc`, scope),
    sql.query<any>(`select project_id,to_char(due_date,'YYYY-MM-DD') as due_date,status,completed_at from public.issues
      where workspace_id=any($1::text[]) and archived_at is null`, scope),
  ]);
  const slas = await loadWorkspaceSlas(sql, workspaceIds);
  const eventsById = new Map<string, TicketSlaStateEvent[]>();
  for (const row of events.rows) {
    const list = eventsById.get(row.ticket_id) ?? [];
    list.push({ status: row.status, actionOwner: row.action_owner, occurredAt: row.occurred_at });
    eventsById.set(row.ticket_id, list);
  }
  return {
    projects, slas, policies, policyHistory,
    tickets: tickets.rows.filter(counted).map(row => ticketInput(row, eventsById.get(row.id) ?? [])),
    probes: probes.rows.filter(counted).map(row => ({ projectId: row.project_id, start: iso(row.day)!, total: Number(row.total), ok: Number(row.ok) })),
    incidents: incidents.rows.filter(counted).map(row => ({ projectId: row.project_id, startedAt: iso(row.started_at)!, resolvedAt: iso(row.resolved_at) })),
    deployments: deployments.rows.filter(counted).map(row => ({ status: String(row.status), startedAt: iso(row.started_at)!, finishedAt: iso(row.finished_at) })),
    ratings: ratings.rows.filter(counted).map(row => ({ projectId: row.project_id, rating: Number(row.final_rating), ratedAt: iso(row.final_accepted_at)! })),
    uatRounds: uat.rows.filter(counted).map(row => ({ projectId: row.project_id, number: Number(row.number), outcome: row.outcome, reviewedAt: iso(row.reviewed_at) })),
    countedRevisionRounds: Number(revisions.rows[0]?.counted ?? 0),
    projectsInDelivery: Number(delivery.rows[0]?.projects ?? 0),
    tasks: tasks.rows.filter(counted).map(row => ({ projectId: row.project_id, dueDate: row.due_date ?? null, status: String(row.status), completedAt: iso(row.completed_at) })),
    stages: new Map(stages.rows.filter(counted).map(row => [row.project_id as string, row.stage as ProjectStage])),
    workspaceAvailabilityTarget: Number(settings.rows[0]?.production_availability_target ?? 99.9),
    targets: new Map(targets.rows.map(row => [row.kpi as KpiId, Number(row.target_value)])),
    improvements: improvements.rows.map(improvementRow),
  };
}

/** One request row as the metrics read it. */
export function ticketInput(row: any, events: TicketSlaStateEvent[]): TicketInput {
  return {
    id: row.id, reference: row.reference, title: row.title, status: row.status, priority: row.priority,
    projectId: row.project_id, clientUserId: row.client_user_id, startedAt: iso(row.started_at)!,
    firstResponseAt: iso(row.first_response_at), closedAt: iso(row.closed_at), events,
  };
}

function improvementRow(row: any): Omit<ImprovementView, 'currentValue' | 'achieved'> {
  return {
    id: row.id, title: row.title, description: row.description, kpi: row.kpi, owner: row.owner, status: row.status,
    baselineValue: num(row.baseline_value), baselineAt: iso(row.baseline_at)!, targetValue: Number(row.target_value),
    outcomeValue: num(row.outcome_value), reviewDate: row.review_date ? String(row.review_date instanceof Date ? row.review_date.toISOString() : row.review_date).slice(0, 10) : null,
    completedAt: iso(row.completed_at), createdBy: row.created_by, createdAt: iso(row.created_at)!, updatedAt: iso(row.updated_at)!,
  };
}

/** The milestones of every project, flattened, with project ids. */
function milestonesOf(projects: ReportData['projects']): MilestoneInput[] {
  return projects.flatMap(project => (project.milestones ?? []).map(milestone => ({
    projectId: project.id, targetDate: milestone.targetDate ?? null, completedAt: milestone.completedAt ?? null,
  })));
}

interface Context {
  data: ReportData; tickets: MeasuredTicket[]; milestones: MilestoneInput[]; now: number;
  contractProjects: Map<string, ProjectSlaVersion>;
}

/** The agreed or organisation availability target for a project. */
function availabilityTargetFor(context: Context, projectId: string): number {
  return context.contractProjects.get(projectId)?.availabilityTarget ?? context.data.workspaceAvailabilityTarget;
}

function targetFor(context: Context, kpi: KpiId): { target: number | null; source: KpiValue['targetSource'] } {
  // Availability has one target: the company uptime target (a project's contract can agree its own).
  if (kpi === 'availability') return { target: context.data.workspaceAvailabilityTarget, source: 'standard' };
  const set = context.data.targets.get(kpi);
  if (set !== undefined) return { target: set, source: 'set' };
  const fallback = KPIS.find(definition => definition.id === kpi)!.defaultTarget;
  return fallback === null ? { target: null, source: null } : { target: fallback, source: 'default' };
}

/** A request still open: not closed, cancelled, declined or ticked done. */
const isOpen = (ticket: MeasuredTicket) => !ticket.closedAt && !['closed', 'declined', 'cancelled'].includes(ticket.status);

/** Every project in scope, measured for a period against its agreed or the organisation's service levels. */
function projectLevels(context: Context, period: Period): ProjectServiceLevel[] {
  const responseTarget = targetFor(context, 'response_compliance').target;
  const resolutionTarget = targetFor(context, 'resolution_compliance').target;
  return context.data.projects.map(project => {
    const contract = context.contractProjects.get(project.id) ?? null;
    const tickets = context.tickets.filter(ticket => ticket.projectId === project.id);
    const levels = {
      availability: availabilityRate(context.data.probes, period, project.id),
      availabilityTarget: availabilityTargetFor(context, project.id),
      responseCompliance: complianceRate(tickets, 'response', period),
      resolutionCompliance: complianceRate(tickets, 'resolution', period),
    };
    const delivered = taskOnTimeRate(context.data.tasks, period, project.id);
    return {
      projectId: project.id, projectName: project.name, workspaceId: project.workspaceId, workspaceName: project.workspaceName,
      stage: context.data.stages.get(project.id) ?? null,
      slaSource: contract ? 'contract' : 'standard', slaVersion: contract?.version ?? null,
      agreed: {
        availabilityTarget: levels.availabilityTarget,
        ticketTargets: contract?.ticketTargets ?? null,
        acceptanceWindowDays: contract?.acceptanceWindowDays ?? null,
      },
      ...levels,
      breaches: breachedTickets(tickets, period, context.now).length,
      firstResponseMinutes: meanFirstResponseMinutes(tickets, period),
      attained: projectAttained(levels, responseTarget, resolutionTarget),
      requests: { open: tickets.filter(isOpen).length, atRisk: atRiskTickets(tickets).length },
      tasks: { onTime: delivered.value, completed: delivered.count, overdue: overdueTasks(context.data.tasks, context.now, project.id) },
    };
  });
}

/** Breach and at-risk counts mean nothing until at least one request has a target. */
const anyMeasured = (tickets: readonly MeasuredTicket[]) => tickets.some(ticket => ticket.slaSource !== 'none');

/** One KPI's value over a period, and how many items it was measured over. */
function measure(context: Context, kpi: KpiId, period: Period): { value: number | null; sampleSize: number | null } {
  const { data, tickets, milestones, now } = context;
  const stopped = (clock: 'response' | 'resolution') => tickets.filter(ticket =>
    (ticket[clock].state === 'met' || ticket[clock].state === 'breached') && ticket[clock].stoppedAt
    && Date.parse(ticket[clock].stoppedAt!) >= period.from && Date.parse(ticket[clock].stoppedAt!) < period.to).length;
  switch (kpi) {
    case 'availability': {
      const total = data.probes.filter(bucket => Date.parse(bucket.start) >= period.from && Date.parse(bucket.start) < period.to)
        .reduce((sum, bucket) => sum + bucket.total, 0);
      return { value: availabilityRate(data.probes, period), sampleSize: total };
    }
    case 'response_compliance': return { value: complianceRate(tickets, 'response', period), sampleSize: stopped('response') };
    case 'resolution_compliance': return { value: complianceRate(tickets, 'resolution', period), sampleSize: stopped('resolution') };
    case 'sla_breaches': return { value: anyMeasured(tickets) ? breachedTickets(tickets, period, now).length : null, sampleSize: null };
    case 'at_risk_tickets': return { value: anyMeasured(tickets) ? atRiskTickets(tickets).length : null, sampleSize: null };
    case 'first_response_minutes': {
      const answered = tickets.filter(ticket => ticket.responseMinutes !== null && ticket.firstResponseAt
        && Date.parse(ticket.firstResponseAt) >= period.from && Date.parse(ticket.firstResponseAt) < period.to).length;
      return { value: meanFirstResponseMinutes(tickets, period), sampleSize: answered };
    }
    case 'milestone_on_time': {
      const done = milestones.filter(milestone => milestone.targetDate && milestone.completedAt
        && Date.parse(milestone.completedAt) >= period.from && Date.parse(milestone.completedAt) < period.to).length;
      return { value: milestoneOnTimeRate(milestones, period), sampleSize: done };
    }
    case 'sla_attainment': {
      const contracted = projectLevels(context, period).filter(project => project.slaSource === 'contract');
      const attained = contracted.map(project => project.attained);
      return { value: slaAttainmentRate(attained), sampleSize: attained.filter(value => value !== null).length };
    }
    case 'csat': {
      const result = satisfaction(data.ratings, period);
      return { value: result.value, sampleSize: result.count };
    }
    case 'mtrs_minutes': return { value: meanTimeToRestoreMinutes(data.incidents, period), sampleSize: null };
    case 'change_success': return { value: changeSuccessRate(data.deployments, period), sampleSize: null };
    case 'uat_first_pass': return { value: uatFirstPassRate(data.uatRounds, period), sampleSize: null };
    case 'revision_rounds': return { value: revisionRoundsPerProject(data.countedRevisionRounds, data.projectsInDelivery), sampleSize: data.projectsInDelivery };
    case 'backlog_age_days': return { value: backlogAgeDays(tickets, now), sampleSize: null };
    case 'task_on_time': {
      const result = taskOnTimeRate(data.tasks, period);
      return { value: result.value, sampleSize: result.count };
    }
  }
}

/** The current 30-day value of one KPI (used for improvement baselines and outcomes). */
export function currentKpiValue(data: ReportData, kpi: KpiId, now = Date.now()): number | null {
  return measure(contextFor(data, now), kpi, rollingPeriod(now, REPORT_DAYS)).value;
}

function contextFor(data: ReportData, now: number): Context {
  return {
    data, now, milestones: milestonesOf(data.projects),
    tickets: measureTickets(data.tickets, data.policies, data.slas, now, data.policyHistory),
    contractProjects: latestSlaByProject(data.slas),
  };
}

export function buildServiceLevelReport(data: ReportData, now = Date.now()): ServiceLevelReport {
  const context = contextFor(data, now);
  const period = rollingPeriod(now, REPORT_DAYS);
  const weeks = weeklyPeriods(now, REPORT_WEEKS);
  const kpis: KpiValue[] = KPIS.map(definition => {
    const { value, sampleSize } = measure(context, definition.id, period);
    const series = POINT_IN_TIME.has(definition.id) ? null : weeks.map(week => ({
      from: new Date(week.from).toISOString(), to: new Date(week.to).toISOString(),
      value: measure(context, definition.id, week).value,
    }));
    const { target, source } = targetFor(context, definition.id);
    return {
      id: definition.id, code: definition.code, label: definition.label, unit: definition.unit, direction: definition.direction,
      group: definition.group, practice: definition.practice, formula: definition.formula, summary: definition.summary,
      value, sampleSize, target, targetSource: source, gap: gapToTarget(definition.id, value, target),
      change: series ? periodChange(series.map(point => point.value)) : null, series,
    };
  });
  const values = new Map(kpis.map(kpi => [kpi.id, kpi.value]));
  const improvements = data.improvements.map(improvement => {
    const currentValue = values.get(improvement.kpi) ?? null;
    const judged = improvement.status === 'completed' ? improvement.outcomeValue : currentValue;
    const gap = gapToTarget(improvement.kpi, judged, improvement.targetValue);
    return { ...improvement, currentValue, achieved: gap === null ? null : gap <= 0 };
  });
  return {
    generatedAt: new Date(now).toISOString(), periodDays: REPORT_DAYS, weeks: REPORT_WEEKS,
    kpis, projects: projectLevels(context, period),
    breachedTicketIds: breachedTickets(context.tickets, period, now).map(ticket => ticket.id),
    atRiskTicketIds: atRiskTickets(context.tickets).map(ticket => ticket.id),
    improvements, improvementStats: improvementStats(improvements),
  };
}
