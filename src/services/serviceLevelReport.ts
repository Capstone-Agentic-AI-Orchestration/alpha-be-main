import type { Sql } from '../store/database.js';
import type { TicketSlaStateEvent } from './operationsSla.js';
import { latestSlaByProject, loadWorkspaceSlas, type ProjectSlaVersion, type TicketTarget } from './projectSla.js';
import {
  atRiskTickets, availabilityRate, backlogAgeDays, breachedTickets, changeSuccessRate, complianceRate, gapToTarget,
  improvementStats, KPIS, meanFirstResponseMinutes, meanTimeToRestoreMinutes, measureTickets, milestoneOnTimeRate,
  periodChange, POINT_IN_TIME, projectAttained, revisionRoundsPerProject, rollingPeriod, satisfaction, slaAttainmentRate,
  uatFirstPassRate, weeklyPeriods,
  type DeploymentInput, type ImprovementStats, type ImprovementStatus, type IncidentInput, type KpiId, type KpiUnit,
  type MeasuredTicket, type MilestoneInput, type Period, type PolicyInput, type ProbeBucket, type RatingInput, type SlaSource,
  type TicketInput, type UatRoundInput,
} from './serviceLevelMetrics.js';

/**
 * The Operations Center's service-level report: every measurable metric for the
 * last 30 days, its weekly history, its target and gap, each project against
 * its own agreed SLA, and the improvement register's figures.
 */

export const REPORT_DAYS = 30;
export const REPORT_WEEKS = 8;

export interface KpiPoint { from: string; to: string; value: number | null }
export interface KpiValue {
  id: KpiId; code: string; label: string; unit: KpiUnit; direction: 'higher' | 'lower'; group: 'slm' | 'supporting';
  practice: string; formula: string;
  value: number | null;
  /** How many items the value is measured over (tickets, checks, ratings…); null where it is not a ratio or mean. */
  sampleSize: number | null;
  target: number | null; targetSource: 'set' | 'agreed' | 'default' | null;
  gap: number | null; change: number | null;
  series: KpiPoint[] | null;
}
export interface ProjectServiceLevel {
  projectId: string; projectName: string; slaSource: Exclude<SlaSource, 'none'>; slaVersion: number | null;
  agreed: { availabilityTarget: number; ticketTargets: Record<string, TicketTarget> | null; acceptanceWindowDays: number | null };
  availability: number | null; responseCompliance: number | null; resolutionCompliance: number | null;
  breaches: number; firstResponseMinutes: number | null; attained: boolean | null;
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

/** Everything the report reads, loaded once. */
export interface ReportData {
  projects: Array<{ id: string; name: string; status: string; milestones: Array<{ targetDate?: string | null; completedAt?: string | null }> }>;
  tickets: TicketInput[]; policies: PolicyInput[]; slas: ProjectSlaVersion[];
  probes: ProbeBucket[]; incidents: IncidentInput[]; deployments: DeploymentInput[];
  ratings: RatingInput[]; uatRounds: UatRoundInput[]; countedRevisionRounds: number; projectsInDelivery: number;
  workspaceAvailabilityTarget: number;
  targets: Map<KpiId, number>;
  improvements: Array<Omit<ImprovementView, 'currentValue' | 'achieved'>>;
}

const iso = (value: Date | string | null | undefined): string | null => (value ? new Date(value).toISOString() : null);
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

export async function loadReportData(sql: Sql, workspaceId: string, projects: ReportData['projects']): Promise<ReportData> {
  const [tickets, events, policies, settings, probes, incidents, deployments, ratings, uat, revisions, delivery, targets, improvements] = await Promise.all([
    sql.query<any>(`select t.id,t.reference,t.title,t.status,t.priority,t.project_id,t.client_user_id,t.closed_at,
        coalesce(r.submitted_at,t.created_at) as started_at,
        (select min(m.created_at) from alpha_private.ticket_messages m where m.workspace_id=t.workspace_id and m.ticket_id=t.id
          and m.author_kind='pm' and m.audience='client') as first_response_at
      from alpha_private.tickets t left join alpha_private.ticket_requests r on r.workspace_id=t.workspace_id and r.ticket_id=t.id
      where t.workspace_id=$1 and t.status not in ('declined','cancelled') order by t.created_at desc limit 2000`, [workspaceId]),
    sql.query<any>(`select ticket_id,status,action_owner,occurred_at from alpha_private.ops_ticket_sla_events
      where workspace_id=$1 order by ticket_id,occurred_at,id`, [workspaceId]),
    sql.query<any>(`select priority,response_minutes,resolution_minutes from alpha_private.ops_ticket_sla_policies where workspace_id=$1`, [workspaceId]),
    sql.query<any>(`select production_availability_target from alpha_private.ops_workspace_settings where workspace_id=$1`, [workspaceId]),
    sql.query<any>(`select t.project_id,date_trunc('hour',s.checked_at) as hour,count(*)::int as total,(count(*) filter (where s.ok))::int as ok
      from alpha_private.ops_probe_samples s join alpha_private.ops_monitored_targets t on t.id=s.target_id and t.workspace_id=s.workspace_id
      where s.workspace_id=$1 and t.environment='production' and s.checked_at >= now()-interval '60 days'
      group by 1,2`, [workspaceId]),
    sql.query<any>(`select t.project_id,i.started_at,i.resolved_at from alpha_private.ops_incidents i
      join alpha_private.ops_monitored_targets t on t.id=i.target_id and t.workspace_id=i.workspace_id
      where i.workspace_id=$1 and t.environment='production' and i.started_at >= now()-interval '90 days'`, [workspaceId]),
    sql.query<any>(`select status,started_at,finished_at from alpha_private.ops_deployments
      where workspace_id=$1 and environment='production' and started_at >= now()-interval '90 days'`, [workspaceId]),
    sql.query<any>(`select project_id,final_rating,final_accepted_at from alpha_private.client_project_stages
      where workspace_id=$1 and final_rating is not null and final_accepted_at is not null`, [workspaceId]),
    sql.query<any>(`select project_id,number,outcome,reviewed_at from alpha_private.client_uat_rounds
      where workspace_id=$1 and number=1 and outcome is not null`, [workspaceId]),
    sql.query<any>(`select count(*)::int as counted from alpha_private.client_project_revision_rounds
      where workspace_id=$1 and status='classified' and counts`, [workspaceId]),
    sql.query<any>(`select count(*)::int as projects from alpha_private.client_project_stages
      where workspace_id=$1 and stage in ('development','completed')`, [workspaceId]),
    sql.query<any>(`select kpi,target_value from alpha_private.ops_kpi_targets where workspace_id=$1`, [workspaceId]),
    sql.query<any>(`select * from alpha_private.ops_improvements where workspace_id=$1 order by created_at desc`, [workspaceId]),
  ]);
  const slas = await loadWorkspaceSlas(sql, workspaceId);
  const eventsById = new Map<string, TicketSlaStateEvent[]>();
  for (const row of events.rows) {
    const list = eventsById.get(row.ticket_id) ?? [];
    list.push({ status: row.status, actionOwner: row.action_owner, occurredAt: row.occurred_at });
    eventsById.set(row.ticket_id, list);
  }
  return {
    projects, slas,
    tickets: tickets.rows.map(row => ({
      id: row.id, reference: row.reference, title: row.title, status: row.status, priority: row.priority,
      projectId: row.project_id, clientUserId: row.client_user_id, startedAt: iso(row.started_at)!,
      firstResponseAt: iso(row.first_response_at), closedAt: iso(row.closed_at), events: eventsById.get(row.id) ?? [],
    })),
    policies: policies.rows.map(row => ({ priority: row.priority, responseMinutes: Number(row.response_minutes), resolutionMinutes: Number(row.resolution_minutes) })),
    probes: probes.rows.map(row => ({ projectId: row.project_id, hour: iso(row.hour)!, total: Number(row.total), ok: Number(row.ok) })),
    incidents: incidents.rows.map(row => ({ projectId: row.project_id, startedAt: iso(row.started_at)!, resolvedAt: iso(row.resolved_at) })),
    deployments: deployments.rows.map(row => ({ status: String(row.status), startedAt: iso(row.started_at)!, finishedAt: iso(row.finished_at) })),
    ratings: ratings.rows.map(row => ({ projectId: row.project_id, rating: Number(row.final_rating), ratedAt: iso(row.final_accepted_at)! })),
    uatRounds: uat.rows.map(row => ({ projectId: row.project_id, number: Number(row.number), outcome: row.outcome, reviewedAt: iso(row.reviewed_at) })),
    countedRevisionRounds: Number(revisions.rows[0]?.counted ?? 0),
    projectsInDelivery: Number(delivery.rows[0]?.projects ?? 0),
    workspaceAvailabilityTarget: Number(settings.rows[0]?.production_availability_target ?? 99.9),
    targets: new Map(targets.rows.map(row => [row.kpi as KpiId, Number(row.target_value)])),
    improvements: improvements.rows.map(row => ({
      id: row.id, title: row.title, description: row.description, kpi: row.kpi, owner: row.owner, status: row.status,
      baselineValue: num(row.baseline_value), baselineAt: iso(row.baseline_at)!, targetValue: Number(row.target_value),
      outcomeValue: num(row.outcome_value), reviewDate: row.review_date ? String(row.review_date instanceof Date ? row.review_date.toISOString() : row.review_date).slice(0, 10) : null,
      completedAt: iso(row.completed_at), createdBy: row.created_by, createdAt: iso(row.created_at)!, updatedAt: iso(row.updated_at)!,
    })),
  };
}

/** The workspace's milestones, flattened, with project ids. */
function milestonesOf(projects: ReportData['projects']): MilestoneInput[] {
  return projects.flatMap(project => (project.milestones ?? []).map(milestone => ({
    projectId: project.id, targetDate: milestone.targetDate ?? null, completedAt: milestone.completedAt ?? null,
  })));
}

interface Context {
  data: ReportData; tickets: MeasuredTicket[]; milestones: MilestoneInput[]; now: number;
  contractProjects: Map<string, ProjectSlaVersion>;
}

/** The agreed or workspace availability target for a project. */
function availabilityTargetFor(context: Context, projectId: string): number {
  return context.contractProjects.get(projectId)?.availabilityTarget ?? context.data.workspaceAvailabilityTarget;
}

function targetFor(context: Context, kpi: KpiId): { target: number | null; source: KpiValue['targetSource'] } {
  const set = context.data.targets.get(kpi);
  if (set !== undefined) return { target: set, source: 'set' };
  if (kpi === 'availability') return { target: context.data.workspaceAvailabilityTarget, source: 'agreed' };
  const fallback = KPIS.find(definition => definition.id === kpi)!.defaultTarget;
  return fallback === null ? { target: null, source: null } : { target: fallback, source: 'default' };
}

/** Per-project levels for a period, for every project with a contract SLA or anything measured. */
function projectLevels(context: Context, period: Period): ProjectServiceLevel[] {
  const responseTarget = targetFor(context, 'response_compliance').target;
  const resolutionTarget = targetFor(context, 'resolution_compliance').target;
  const measuredProjects = new Set<string>([
    ...context.contractProjects.keys(),
    ...context.tickets.filter(ticket => ticket.projectId && ticket.slaSource !== 'none').map(ticket => ticket.projectId!),
    ...context.data.probes.map(bucket => bucket.projectId),
  ]);
  return context.data.projects.filter(project => measuredProjects.has(project.id)).map(project => {
    const contract = context.contractProjects.get(project.id) ?? null;
    const tickets = context.tickets.filter(ticket => ticket.projectId === project.id);
    const levels = {
      availability: availabilityRate(context.data.probes, period, project.id),
      availabilityTarget: availabilityTargetFor(context, project.id),
      responseCompliance: complianceRate(tickets, 'response', period),
      resolutionCompliance: complianceRate(tickets, 'resolution', period),
    };
    return {
      projectId: project.id, projectName: project.name,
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
    };
  });
}

/** One KPI's value over a period, and how many items it was measured over. */
function measure(context: Context, kpi: KpiId, period: Period): { value: number | null; sampleSize: number | null } {
  const { data, tickets, milestones, now } = context;
  const stopped = (clock: 'response' | 'resolution') => tickets.filter(ticket =>
    (ticket[clock].state === 'met' || ticket[clock].state === 'breached') && ticket[clock].stoppedAt
    && Date.parse(ticket[clock].stoppedAt!) >= period.from && Date.parse(ticket[clock].stoppedAt!) < period.to).length;
  switch (kpi) {
    case 'availability': {
      const total = data.probes.filter(bucket => Date.parse(bucket.hour) >= period.from && Date.parse(bucket.hour) < period.to)
        .reduce((sum, bucket) => sum + bucket.total, 0);
      return { value: availabilityRate(data.probes, period), sampleSize: total };
    }
    case 'response_compliance': return { value: complianceRate(tickets, 'response', period), sampleSize: stopped('response') };
    case 'resolution_compliance': return { value: complianceRate(tickets, 'resolution', period), sampleSize: stopped('resolution') };
    case 'sla_breaches': return { value: breachedTickets(tickets, period, now).length, sampleSize: null };
    case 'at_risk_tickets': return { value: atRiskTickets(tickets).length, sampleSize: null };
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
  }
}

/** The current 30-day value of one KPI (used for improvement baselines and outcomes). */
export function currentKpiValue(data: ReportData, kpi: KpiId, now = Date.now()): number | null {
  return measure(contextFor(data, now), kpi, rollingPeriod(now, REPORT_DAYS)).value;
}

function contextFor(data: ReportData, now: number): Context {
  return {
    data, now, milestones: milestonesOf(data.projects),
    tickets: measureTickets(data.tickets, data.policies, data.slas, now),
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
      group: definition.group, practice: definition.practice, formula: definition.formula,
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
