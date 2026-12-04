import { elapsedTicketMinutes, ticketSlaMetric, type TicketSlaMetric, type TicketSlaStateEvent } from './operationsSla.js';
import { DEFAULT_TICKET_TARGETS, SLA_PRIORITIES, slaInForce, type ProjectSlaVersion, type SlaPriority } from './projectSla.js';

/**
 * The measurable service-level metrics of the Operations Center, as pure
 * functions over timestamped rows (ITIL 4 Service Level Management and
 * Continual Improvement). Every metric has a formula, a unit, a period and a
 * target; see plans/admin-service-performance-dashboard-implementation.md.
 *
 * Nothing here reads the database or the clock: callers pass `now`, so a week
 * in the past is measured exactly as it was.
 */

export type KpiId =
  | 'availability' | 'response_compliance' | 'resolution_compliance' | 'sla_breaches' | 'at_risk_tickets'
  | 'first_response_minutes' | 'milestone_on_time' | 'sla_attainment' | 'csat'
  | 'mtrs_minutes' | 'change_success' | 'uat_first_pass' | 'revision_rounds' | 'backlog_age_days' | 'task_on_time';
export type KpiUnit = '%' | 'count' | 'minutes' | 'score' | 'rounds' | 'days';
export interface KpiDefinition {
  id: KpiId; code: string; label: string; unit: KpiUnit; direction: 'higher' | 'lower';
  group: 'slm' | 'supporting'; practice: string; defaultTarget: number | null; formula: string;
  /** What the metric means, in one plain sentence for someone seeing the dashboard for the first time. */
  summary: string;
}

export const KPIS: readonly KpiDefinition[] = [
  // Labels are everyday words for the screen; each formula starts with the ITIL term it measures.
  { id: 'availability', code: 'M1', label: 'Live sites up', unit: '%', direction: 'higher', group: 'slm', practice: 'Service level management',
    defaultTarget: null, formula: 'Availability: passed health checks ÷ all health checks × 100 (live sites)',
    summary: 'How often the live sites answered their health checks.' },
  { id: 'response_compliance', code: 'M2', label: 'Replied on time', unit: '%', direction: 'higher', group: 'slm', practice: 'Service level management',
    defaultTarget: 95, formula: 'Response SLA compliance: requests answered within target ÷ requests answered × 100',
    summary: 'Client requests that got a first reply within their target time.' },
  { id: 'resolution_compliance', code: 'M3', label: 'Finished on time', unit: '%', direction: 'higher', group: 'slm', practice: 'Service level management',
    defaultTarget: 90, formula: 'Resolution SLA compliance: requests finished within target ÷ requests finished × 100',
    summary: 'Client requests finished (closed or marked done) within their target time.' },
  { id: 'sla_breaches', code: 'M4', label: 'Late in the last 30 days', unit: 'count', direction: 'lower', group: 'slm', practice: 'Service level management',
    defaultTarget: 0, formula: 'SLA breaches: requests whose reply or finish time went past its target',
    summary: 'Client requests that missed their reply or finish target.' },
  { id: 'at_risk_tickets', code: 'M5', label: 'Requests due soon', unit: 'count', direction: 'lower', group: 'slm', practice: 'Service level management',
    defaultTarget: 0, formula: 'At-risk requests: open requests that have used ≥ 80% of a target (now)',
    summary: 'Open client requests that have used at least 80% of a target.' },
  { id: 'first_response_minutes', code: 'M6', label: 'Average first reply', unit: 'minutes', direction: 'lower', group: 'slm', practice: 'Service level management',
    defaultTarget: null, formula: 'Mean first-response time: Σ reply minutes (not counting time waiting on the client) ÷ requests answered',
    summary: 'Average time to the first reply on a request, not counting time waiting on the client.' },
  { id: 'milestone_on_time', code: 'M7', label: 'Milestones on time', unit: '%', direction: 'higher', group: 'slm', practice: 'Service level management',
    defaultTarget: 90, formula: 'On-time milestone delivery: milestones completed by their target date ÷ milestones completed × 100',
    summary: 'Project milestones finished by their target date.' },
  { id: 'sla_attainment', code: 'M8', label: 'Contracts met', unit: '%', direction: 'higher', group: 'slm', practice: 'Service level management',
    defaultTarget: 100, formula: 'SLA attainment: projects meeting all agreed targets ÷ projects with a contract SLA × 100',
    summary: 'Projects with a contract SLA that met every target agreed in it.' },
  { id: 'csat', code: 'M9', label: 'Client rating', unit: 'score', direction: 'higher', group: 'slm', practice: 'Service level management',
    defaultTarget: 4, formula: 'Customer satisfaction (CSAT): Σ final ratings ÷ number of ratings (1–5)',
    summary: 'Average client rating of final deliveries, from 1 to 5.' },
  { id: 'mtrs_minutes', code: 'S1', label: 'Average outage length', unit: 'minutes', direction: 'lower', group: 'supporting', practice: 'Incident management',
    defaultTarget: null, formula: 'Mean time to restore service (MTRS): Σ (restored − started) ÷ restored outages',
    summary: 'Average time to bring a live site back after an outage.' },
  { id: 'change_success', code: 'S2', label: 'Successful releases', unit: '%', direction: 'higher', group: 'supporting', practice: 'Change enablement',
    defaultTarget: 90, formula: 'Change success rate: successful releases ÷ finished releases × 100 (live sites)',
    summary: 'Releases to the live sites that succeeded.' },
  { id: 'uat_first_pass', code: 'S3', label: 'Passed first client test', unit: '%', direction: 'higher', group: 'supporting', practice: 'Service validation and testing',
    defaultTarget: null, formula: 'UAT first-pass rate: first UAT rounds that passed ÷ first UAT rounds reviewed × 100',
    summary: 'Projects whose first client test round (UAT) passed.' },
  { id: 'revision_rounds', code: 'S4', label: 'Revision rounds', unit: 'rounds', direction: 'lower', group: 'supporting', practice: 'Release management',
    defaultTarget: 3, formula: 'Revision rounds per project: Σ counted revision rounds ÷ projects in development or completed',
    summary: 'Average counted revision rounds per project in development or completed.' },
  { id: 'backlog_age_days', code: 'S5', label: 'Open request wait', unit: 'days', direction: 'lower', group: 'supporting', practice: 'Service desk',
    defaultTarget: null, formula: 'Ticket backlog age: median days open, across open requests (now)',
    summary: 'How long open client requests have been waiting (median).' },
  { id: 'task_on_time', code: 'S6', label: 'Tasks on time', unit: '%', direction: 'higher', group: 'supporting', practice: 'Project management',
    defaultTarget: 90, formula: 'On-time task delivery: tasks completed by their due date ÷ tasks completed with a due date × 100',
    summary: 'Project tasks finished by their due date.' },
];
export const KPI_BY_ID = new Map(KPIS.map(kpi => [kpi.id, kpi]));
export const isKpiId = (value: unknown): value is KpiId => typeof value === 'string' && KPI_BY_ID.has(value as KpiId);
/** Metrics that describe "now" rather than a period: they have no weekly history. */
export const POINT_IN_TIME: ReadonlySet<KpiId> = new Set(['at_risk_tickets', 'backlog_age_days', 'revision_rounds']);

export interface Period { from: number; to: number }
const DAY = 86_400_000;
const inPeriod = (value: string | null | undefined, period: Period) => {
  if (!value) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && time >= period.from && time < period.to;
};
const round1 = (value: number) => Math.round(value * 10) / 10;
const round3 = (value: number) => Math.round(value * 1000) / 1000;
const percent = (part: number, whole: number) => (whole ? round1(part * 100 / whole) : null);
const mean = (values: number[]) => (values.length ? round1(values.reduce((sum, value) => sum + value, 0) / values.length) : null);

/** The last `days` days up to `now`. */
export function rollingPeriod(now: number, days = 30): Period { return { from: now - days * DAY, to: now }; }
/** `weeks` rolling seven-day buckets ending at `now`, oldest first. */
export function weeklyPeriods(now: number, weeks = 8): Period[] {
  return Array.from({ length: weeks }, (_, index) => {
    const to = now - (weeks - 1 - index) * 7 * DAY;
    return { from: to - 7 * DAY, to };
  });
}

// ---- tickets ----------------------------------------------------------------

export interface TicketInput {
  id: string; reference: string; title: string; status: string; priority: string;
  projectId: string | null; clientUserId: string | null;
  startedAt: string; firstResponseAt: string | null; closedAt: string | null;
  events: TicketSlaStateEvent[];
}
export interface PolicyInput { priority: string; responseMinutes: number; resolutionMinutes: number }
/** A ticket's targets: its project's contract SLA, the organisation standard, the default targets, or none (priority unset). */
export type SlaSource = 'contract' | 'standard' | 'default' | 'none';
/** A standard target; `isDefault` when the organisation has not saved one for that priority. */
export interface StandardPolicy extends PolicyInput { isDefault?: boolean }

/** The organisation's saved targets per priority, plus the default targets for every priority it has not saved. */
export function standardPolicies(saved: readonly PolicyInput[]): StandardPolicy[] {
  const savedPriorities = new Set(saved.map(policy => policy.priority));
  const defaults = SLA_PRIORITIES.filter(priority => !savedPriorities.has(priority))
    .map(priority => ({ priority, ...DEFAULT_TICKET_TARGETS[priority], isDefault: true }));
  return [...saved.map(policy => ({ ...policy, isDefault: false })), ...defaults];
}

/** One saved change to the organisation's targets for a priority; `removed` returns it to the default targets. */
export interface StandardPolicyVersion {
  priority: string; responseMinutes: number | null; resolutionMinutes: number | null; removed: boolean; effectiveFrom: string;
}

/**
 * The organisation's targets for a priority as they stood at `at`: the latest
 * version saved by then, else the default targets (none for an unset priority).
 * Editing a target later never changes how an earlier request is measured.
 */
export function standardPolicyAt(history: readonly StandardPolicyVersion[], priority: string, at: string): StandardPolicy | undefined {
  const time = Date.parse(at);
  let found: StandardPolicyVersion | undefined;
  for (const version of history) {
    if (version.priority !== priority || Date.parse(version.effectiveFrom) > time) continue;
    if (!found || Date.parse(version.effectiveFrom) >= Date.parse(found.effectiveFrom)) found = version;
  }
  if (found && !found.removed && found.responseMinutes !== null && found.resolutionMinutes !== null) {
    return { priority, responseMinutes: found.responseMinutes, resolutionMinutes: found.resolutionMinutes, isDefault: false };
  }
  const fallback = (DEFAULT_TICKET_TARGETS as Record<string, { responseMinutes: number; resolutionMinutes: number } | undefined>)[priority];
  return fallback ? { priority, ...fallback, isDefault: true } : undefined;
}
export interface MeasuredTicket extends TicketInput {
  slaSource: SlaSource; slaVersion: number | null;
  response: TicketSlaMetric; resolution: TicketSlaMetric;
  /** Minutes to the first reply, excluding time waiting on the client; null until answered. */
  responseMinutes: number | null;
}

/**
 * Each ticket's clocks, measured against the SLA in force when it started: the
 * project's contract SLA when one was recorded by then, otherwise the
 * organisation standard. A priority the contract does not cover uses the standard.
 */
export function measureTickets(tickets: readonly TicketInput[], policies: readonly StandardPolicy[],
  slas: readonly ProjectSlaVersion[], now: number, history?: readonly StandardPolicyVersion[]): MeasuredTicket[] {
  const standard = new Map(policies.map(policy => [policy.priority, policy]));
  // A priority with saved versions is measured by version; one without any keeps today's targets.
  const versioned = new Set((history ?? []).map(version => version.priority));
  return tickets.map(ticket => {
    const contract = slaInForce(slas, ticket.projectId, ticket.clientUserId, ticket.startedAt);
    const agreed = contract?.ticketTargets[ticket.priority as SlaPriority];
    // With the targets' history, the version in force when the request started; otherwise today's targets.
    const standardPolicy = history && versioned.has(ticket.priority) ? standardPolicyAt(history, ticket.priority, ticket.startedAt) : standard.get(ticket.priority);
    const policy = agreed ?? standardPolicy;
    const slaSource: SlaSource = agreed ? 'contract' : standardPolicy ? (standardPolicy.isDefault ? 'default' : 'standard') : 'none';
    const at = new Date(now).toISOString();
    return {
      ...ticket, slaSource, slaVersion: agreed ? contract!.version : null,
      // A ticket closed without a client-visible reply is answered by its closing.
      response: ticketSlaMetric({ startAt: ticket.startedAt, now: at, stoppedAt: ticket.firstResponseAt ?? ticket.closedAt, targetMinutes: policy?.responseMinutes, events: ticket.events }),
      resolution: ticketSlaMetric({ startAt: ticket.startedAt, now: at, stoppedAt: ticket.closedAt, targetMinutes: policy?.resolutionMinutes, events: ticket.events }),
      responseMinutes: ticket.firstResponseAt ? elapsedTicketMinutes(ticket.startedAt, ticket.firstResponseAt, ticket.events) : null,
    };
  });
}

/** M2 / M3: clocks that stopped in the period within target ÷ clocks that stopped in the period with a target. */
export function complianceRate(tickets: readonly MeasuredTicket[], clock: 'response' | 'resolution', period: Period): number | null {
  const judged = tickets.map(ticket => ticket[clock])
    .filter(metric => (metric.state === 'met' || metric.state === 'breached') && inPeriod(metric.stoppedAt, period));
  return percent(judged.filter(metric => metric.state === 'met').length, judged.length);
}

/**
 * M4: tickets with a breached clock in the period — a clock that stopped late
 * in the period, or (for a period that ends now) a running clock already late.
 */
export function breachedTickets(tickets: readonly MeasuredTicket[], period: Period, now: number): MeasuredTicket[] {
  const includesNow = period.to >= now;
  const late = (metric: TicketSlaMetric) => metric.state === 'breached'
    && (metric.stoppedAt ? inPeriod(metric.stoppedAt, period) : includesNow);
  return tickets.filter(ticket => late(ticket.response) || late(ticket.resolution));
}

/** M5: open clocks that have used at least 80% of their target. */
export function atRiskTickets(tickets: readonly MeasuredTicket[]): MeasuredTicket[] {
  return tickets.filter(ticket => ticket.response.state === 'at_risk' || ticket.resolution.state === 'at_risk');
}

/** M6: mean minutes to the first reply for tickets answered in the period. */
export function meanFirstResponseMinutes(tickets: readonly MeasuredTicket[], period: Period): number | null {
  return mean(tickets.filter(ticket => ticket.responseMinutes !== null && inPeriod(ticket.firstResponseAt, period))
    .map(ticket => ticket.responseMinutes!));
}

/** S5: median whole days open across tickets that are still open at `now`. */
export function backlogAgeDays(tickets: readonly MeasuredTicket[], now: number): number | null {
  const ages = tickets.filter(ticket => !ticket.closedAt && !['closed', 'declined', 'cancelled'].includes(ticket.status))
    .map(ticket => (now - Date.parse(ticket.startedAt)) / DAY).filter(Number.isFinite).sort((a, b) => a - b);
  if (!ages.length) return null;
  const middle = Math.floor(ages.length / 2);
  return round1(ages.length % 2 ? ages[middle]! : (ages[middle - 1]! + ages[middle]!) / 2);
}

// ---- availability, incidents, changes --------------------------------------------

/**
 * Health checks per production project, counted per day (the report reads
 * daily totals so a long monitoring history stays small). `start` is when the
 * bucket begins; a bucket belongs to a period when it starts inside it.
 */
export interface ProbeBucket { projectId: string; start: string; total: number; ok: number }
/** M1: successful checks ÷ all checks × 100, pooled over the buckets in the period. */
export function availabilityRate(buckets: readonly ProbeBucket[], period: Period, projectId?: string): number | null {
  let total = 0; let ok = 0;
  for (const bucket of buckets) {
    if (projectId && bucket.projectId !== projectId) continue;
    if (!inPeriod(bucket.start, period)) continue;
    total += bucket.total; ok += bucket.ok;
  }
  return total ? round3(ok * 100 / total) : null;
}

export interface IncidentInput { projectId: string; startedAt: string; resolvedAt: string | null }
/** S1: mean minutes from an incident starting to the service being restored, for incidents restored in the period. */
export function meanTimeToRestoreMinutes(incidents: readonly IncidentInput[], period: Period): number | null {
  return mean(incidents.filter(incident => inPeriod(incident.resolvedAt, period))
    .map(incident => (Date.parse(incident.resolvedAt!) - Date.parse(incident.startedAt)) / 60_000)
    .filter(minutes => Number.isFinite(minutes) && minutes >= 0));
}

const DEPLOY_SUCCESS = new Set(['live', 'ready', 'success', 'succeeded', 'deployed', 'completed']);
const DEPLOY_FAILURE = new Set(['failed', 'failure', 'error', 'build_failed', 'update_failed', 'pre_deploy_failed']);
export interface DeploymentInput { status: string; startedAt: string; finishedAt: string | null }
/** S2: successful ÷ finished (successful + failed) deployments in the period. Cancelled and running ones are left out. */
export function changeSuccessRate(deployments: readonly DeploymentInput[], period: Period): number | null {
  const finished = deployments.filter(deployment => inPeriod(deployment.finishedAt ?? deployment.startedAt, period))
    .map(deployment => deployment.status.toLowerCase())
    .filter(status => DEPLOY_SUCCESS.has(status) || DEPLOY_FAILURE.has(status));
  return percent(finished.filter(status => DEPLOY_SUCCESS.has(status)).length, finished.length);
}

// ---- delivery ---------------------------------------------------------------

export interface MilestoneInput { projectId: string; targetDate: string | null; completedAt: string | null }
/** M7: milestones completed in the period on or before their target date ÷ milestones completed in the period that had one. */
export function milestoneOnTimeRate(milestones: readonly MilestoneInput[], period: Period): number | null {
  const done = milestones.filter(milestone => milestone.targetDate && inPeriod(milestone.completedAt, period));
  // A target date is a calendar day: completing any time that day is on time.
  const onTime = done.filter(milestone => Date.parse(milestone.completedAt!) < Date.parse(milestone.targetDate!.slice(0, 10)) + DAY);
  return percent(onTime.length, done.length);
}

/** A board task: its project, due date (a calendar day), status, and when it was last moved to done. */
export interface TaskInput { projectId: string; dueDate: string | null; status: string; completedAt: string | null }
const onTime = (task: TaskInput) => Date.parse(task.completedAt!) < Date.parse(task.dueDate!) + DAY;
/** S6: tasks completed in the period by their due date ÷ tasks completed in the period that had one. */
export function taskOnTimeRate(tasks: readonly TaskInput[], period: Period, projectId?: string): { value: number | null; count: number } {
  const done = tasks.filter(task => task.dueDate && task.status === 'done' && inPeriod(task.completedAt, period)
    && (!projectId || task.projectId === projectId));
  return { value: percent(done.filter(onTime).length, done.length), count: done.length };
}
/** Tasks not done whose due date has passed (a due date is the whole day). */
export function overdueTasks(tasks: readonly TaskInput[], now: number, projectId?: string): number {
  return tasks.filter(task => task.dueDate && task.status !== 'done' && Date.parse(task.dueDate) + DAY <= now
    && (!projectId || task.projectId === projectId)).length;
}

export interface RatingInput { projectId: string; rating: number; ratedAt: string }
/** M9: mean 1–5 rating given in the period, and how many ratings that is. */
export function satisfaction(ratings: readonly RatingInput[], period: Period): { value: number | null; count: number } {
  const given = ratings.filter(rating => inPeriod(rating.ratedAt, period)).map(rating => rating.rating);
  return { value: given.length ? Math.round(given.reduce((sum, value) => sum + value, 0) * 100 / given.length) / 100 : null, count: given.length };
}

export interface UatRoundInput { projectId: string; number: number; outcome: string | null; reviewedAt: string | null }
/** S3: projects' first UAT rounds reviewed in the period that passed ÷ those reviewed. */
export function uatFirstPassRate(rounds: readonly UatRoundInput[], period: Period): number | null {
  const first = rounds.filter(round => round.number === 1 && round.outcome && inPeriod(round.reviewedAt, period));
  return percent(first.filter(round => round.outcome === 'passed').length, first.length);
}

/** S4: counted revision rounds ÷ projects in development or completed (now). */
export function revisionRoundsPerProject(countedRounds: number, projectsInDelivery: number): number | null {
  return projectsInDelivery ? round1(countedRounds / projectsInDelivery) : null;
}

// ---- per project --------------------------------------------------------------

export interface ProjectLevels {
  availability: number | null; availabilityTarget: number | null;
  responseCompliance: number | null; resolutionCompliance: number | null;
}
/**
 * Whether a project met its agreed service levels in a period: availability at
 * or above its agreed target, and response and resolution compliance at or
 * above the workspace's compliance targets. Null when nothing was measurable.
 */
export function projectAttained(levels: ProjectLevels, responseTarget: number | null, resolutionTarget: number | null): boolean | null {
  const checks: boolean[] = [];
  if (levels.availability !== null && levels.availabilityTarget !== null) checks.push(levels.availability >= levels.availabilityTarget);
  if (levels.responseCompliance !== null && responseTarget !== null) checks.push(levels.responseCompliance >= responseTarget);
  if (levels.resolutionCompliance !== null && resolutionTarget !== null) checks.push(levels.resolutionCompliance >= resolutionTarget);
  return checks.length ? checks.every(Boolean) : null;
}
/** M8: projects that attained their SLA ÷ projects with a contract SLA and something measurable. */
export function slaAttainmentRate(attained: ReadonlyArray<boolean | null>): number | null {
  const judged = attained.filter((value): value is boolean => value !== null);
  return percent(judged.filter(Boolean).length, judged.length);
}

// ---- continual improvement --------------------------------------------------------

/** M10: the latest week's value minus the week before (null unless both were measured). */
export function periodChange(series: ReadonlyArray<number | null>): number | null {
  if (series.length < 2) return null;
  const current = series[series.length - 1]; const previous = series[series.length - 2];
  return current === null || current === undefined || previous === null || previous === undefined ? null : round3(current - previous);
}

/** M11: how far a value is from its target, in the KPI's unit. ≤ 0 means the target is reached. */
export function gapToTarget(kpi: KpiId, value: number | null, target: number | null): number | null {
  if (value === null || target === null) return null;
  const direction = KPI_BY_ID.get(kpi)!.direction;
  return round3(direction === 'higher' ? target - value : value - target);
}

/** Whether `value` reaches `target` for this KPI's direction. */
export function reachesTarget(kpi: KpiId, value: number | null, target: number): boolean | null {
  const gap = gapToTarget(kpi, value, target);
  return gap === null ? null : gap <= 0;
}

export type ImprovementStatus = 'proposed' | 'in_progress' | 'completed' | 'abandoned';
export interface ImprovementInput {
  kpi: KpiId; status: ImprovementStatus; baselineValue: number | null; targetValue: number; outcomeValue: number | null;
}
export interface ImprovementStats {
  /** M12 */ byStatus: Record<ImprovementStatus, number>;
  /** M13 */ successRate: number | null;
  /** M14: mean (outcome − baseline) per KPI, signed so that positive is better. */ impactByKpi: Partial<Record<KpiId, number>>;
}
export function improvementStats(improvements: readonly ImprovementInput[]): ImprovementStats {
  const byStatus: Record<ImprovementStatus, number> = { proposed: 0, in_progress: 0, completed: 0, abandoned: 0 };
  for (const improvement of improvements) byStatus[improvement.status] += 1;
  const completed = improvements.filter(improvement => improvement.status === 'completed');
  const judged = completed.map(improvement => reachesTarget(improvement.kpi, improvement.outcomeValue, improvement.targetValue))
    .filter((value): value is boolean => value !== null);
  const deltas = new Map<KpiId, number[]>();
  for (const improvement of completed) {
    if (improvement.outcomeValue === null || improvement.baselineValue === null) continue;
    const raw = improvement.outcomeValue - improvement.baselineValue;
    const better = KPI_BY_ID.get(improvement.kpi)!.direction === 'higher' ? raw : -raw;
    deltas.set(improvement.kpi, [...(deltas.get(improvement.kpi) ?? []), better]);
  }
  const impactByKpi: Partial<Record<KpiId, number>> = {};
  for (const [kpi, values] of deltas) impactByKpi[kpi] = round3(values.reduce((sum, value) => sum + value, 0) / values.length);
  return { byStatus, successRate: percent(judged.filter(Boolean).length, judged.length), impactByKpi };
}

/**
 * Why a request's priority can no longer change, or null when it can. Its
 * targets come from its priority, so changing it once the request is finished,
 * or after a target was missed, would rewrite a result already recorded.
 */
export function priorityLockReason(ticket: Pick<MeasuredTicket, 'closedAt' | 'response' | 'resolution'> & { done?: boolean }):
  'request_finished' | 'target_missed' | null {
  if (ticket.closedAt || ticket.done) return 'request_finished';
  if (ticket.response.state === 'breached' || ticket.resolution.state === 'breached') return 'target_missed';
  return null;
}
