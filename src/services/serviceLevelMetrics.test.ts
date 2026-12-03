import { describe, expect, it } from 'vitest';
import {
  atRiskTickets, availabilityRate, backlogAgeDays, breachedTickets, changeSuccessRate, complianceRate, gapToTarget,
  improvementStats, meanFirstResponseMinutes, meanTimeToRestoreMinutes, measureTickets, milestoneOnTimeRate, periodChange,
  priorityLockReason, projectAttained, reachesTarget, rollingPeriod, satisfaction, slaAttainmentRate, standardPolicyAt,
  uatFirstPassRate, weeklyPeriods, type StandardPolicyVersion, type TicketInput,
} from './serviceLevelMetrics.js';
import type { ProjectSlaVersion } from './projectSla.js';

const T0 = Date.parse('2026-11-01T00:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const NOW = T0 + 10 * 24 * 60 * 60_000;
const period = { from: T0, to: NOW };

function ticket(id: string, overrides: Partial<TicketInput> = {}): TicketInput {
  return {
    id, reference: id, title: id, status: 'closed', priority: 'high', projectId: 'p1', clientUserId: 'c1',
    startedAt: at(0), firstResponseAt: null, closedAt: null, events: [], ...overrides,
  };
}
const standard = [{ priority: 'high', responseMinutes: 60, resolutionMinutes: 600 }];
const contract = (overrides: Partial<ProjectSlaVersion> = {}): ProjectSlaVersion => ({
  projectId: 'p1', clientUserId: 'c1', version: 1, effectiveFrom: at(-60),
  availabilityTarget: 99.5, supportHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', timezone: 'Asia/Manila' },
  maintenanceWindow: null, acceptanceWindowDays: 7, contractReference: '',
  ticketTargets: {
    urgent: { responseMinutes: 15, resolutionMinutes: 120 }, high: { responseMinutes: 30, resolutionMinutes: 300 },
    medium: { responseMinutes: 120, resolutionMinutes: 1440 }, low: { responseMinutes: 480, resolutionMinutes: 4320 },
  },
  ...overrides,
});

describe('ticket service levels', () => {
  it('measures a ticket against the contract SLA in force when it started, else the workspace standard', () => {
    const [underContract, beforeContract, otherProject] = measureTickets([
      ticket('a', { firstResponseAt: at(45) }),
      ticket('b', { startedAt: at(-120), firstResponseAt: at(-75) }),
      ticket('c', { projectId: 'p2', firstResponseAt: at(45) }),
    ], standard, [contract()], NOW);
    expect(underContract).toMatchObject({ slaSource: 'contract', slaVersion: 1, response: { targetMinutes: 30, state: 'breached' } });
    expect(beforeContract).toMatchObject({ slaSource: 'standard', response: { targetMinutes: 60, state: 'met' } });
    expect(otherProject).toMatchObject({ slaSource: 'standard', response: { state: 'met' } });
  });

  it('leaves tickets without any target out of compliance, and counts only clocks stopped in the period', () => {
    const tickets = measureTickets([
      ticket('met', { firstResponseAt: at(20) }),
      ticket('late', { firstResponseAt: at(90) }),
      ticket('none', { priority: 'none', firstResponseAt: at(5) }),
      ticket('running', { status: 'in_progress' }),
      ticket('old', { startedAt: at(-50_000), firstResponseAt: at(-49_990) }),
    ], standard, [], NOW);
    expect(complianceRate(tickets, 'response', period)).toBe(50);
    expect(complianceRate(tickets, 'resolution', period)).toBeNull();
  });

  it('counts breaches once per ticket, and running late clocks only in a period that ends now', () => {
    const tickets = measureTickets([
      ticket('both', { firstResponseAt: at(90), closedAt: at(700) }),
      ticket('running', { status: 'in_progress', startedAt: at(0) }),
      ticket('fine', { firstResponseAt: at(10), closedAt: at(100) }),
    ], standard, [], NOW);
    expect(breachedTickets(tickets, period, NOW).map(item => item.id)).toEqual(['both', 'running']);
    expect(breachedTickets(tickets, { from: T0, to: T0 + 86_400_000 }, NOW).map(item => item.id)).toEqual(['both']);
  });

  it('flags open tickets at 80% of a target as at risk', () => {
    const tickets = measureTickets([ticket('warm', { status: 'in_progress', startedAt: at(0) })], standard, [], T0 + 50 * 60_000);
    expect(atRiskTickets(tickets).map(item => item.id)).toEqual(['warm']);
  });

  it('averages first-response minutes without time spent waiting on the client', () => {
    const tickets = measureTickets([
      ticket('paused', {
        firstResponseAt: at(100),
        events: [{ status: 'awaiting_client', actionOwner: 'client', occurredAt: at(10) }, { status: 'in_progress', actionOwner: 'pm', occurredAt: at(70) }],
      }),
      ticket('plain', { firstResponseAt: at(20) }),
    ], standard, [], NOW);
    expect(meanFirstResponseMinutes(tickets, period)).toBe(30);
  });

  it('takes the median age of open tickets', () => {
    const day = 86_400_000;
    const tickets = measureTickets([
      ticket('a', { status: 'received', startedAt: new Date(NOW - 2 * day).toISOString() }),
      ticket('b', { status: 'under_review', startedAt: new Date(NOW - 4 * day).toISOString() }),
      ticket('c', { closedAt: at(5), startedAt: new Date(NOW - 30 * day).toISOString() }),
    ], [], [], NOW);
    expect(backlogAgeDays(tickets, NOW)).toBe(3);
  });
});

describe('results already recorded stay as they were', () => {
  const version = (effectiveMinutes: number, responseMinutes: number | null, removed = false): StandardPolicyVersion => ({
    priority: 'high', responseMinutes, resolutionMinutes: responseMinutes === null ? null : responseMinutes * 10, removed, effectiveFrom: at(effectiveMinutes),
  });

  it('measures a request against the company targets in force when it started, not the current ones', () => {
    // 60 minutes when the first request came in; relaxed to 240 minutes later.
    const history = [version(-1000, 60), version(500, 240)];
    const [before, after] = measureTickets([
      ticket('before', { projectId: 'p2', firstResponseAt: at(120) }),
      ticket('after', { projectId: 'p2', startedAt: at(600), firstResponseAt: at(720) }),
    ], standard, [], NOW, history);
    expect(before).toMatchObject({ slaSource: 'standard', response: { targetMinutes: 60, state: 'breached' } });
    expect(after).toMatchObject({ slaSource: 'standard', response: { targetMinutes: 240, state: 'met' } });
  });

  it('falls back to the built-in default before any version, and after a priority is removed', () => {
    expect(standardPolicyAt([], 'high', at(0))).toMatchObject({ isDefault: true });
    expect(standardPolicyAt([version(-10, 45), version(100, null, true)], 'high', at(50))).toMatchObject({ responseMinutes: 45, isDefault: false });
    expect(standardPolicyAt([version(-10, 45), version(100, null, true)], 'high', at(200))).toMatchObject({ isDefault: true });
    expect(standardPolicyAt([], 'none', at(0))).toBeUndefined();
  });

  it('keeps a priority once the request is finished or has missed a target', () => {
    const clock = (state: 'on_track' | 'breached' | 'met') => ({ state, targetMinutes: 60, elapsedMinutes: 10, stoppedAt: null }) as never;
    expect(priorityLockReason({ closedAt: at(5), response: clock('met'), resolution: clock('met') })).toBe('request_finished');
    expect(priorityLockReason({ closedAt: null, done: true, response: clock('met'), resolution: clock('on_track') })).toBe('request_finished');
    expect(priorityLockReason({ closedAt: null, response: clock('breached'), resolution: clock('on_track') })).toBe('target_missed');
    expect(priorityLockReason({ closedAt: null, response: clock('on_track'), resolution: clock('on_track') })).toBeNull();
  });
});

describe('availability, incidents and changes', () => {
  it('pools health checks across buckets and projects', () => {
    const buckets = [
      { projectId: 'p1', start: at(0), total: 60, ok: 60 },
      { projectId: 'p1', start: at(60), total: 60, ok: 57 },
      { projectId: 'p2', start: at(0), total: 80, ok: 80 },
      { projectId: 'p2', start: at(-50_000), total: 60, ok: 0 },
    ];
    expect(availabilityRate(buckets, period)).toBe(98.5);
    expect(availabilityRate(buckets, period, 'p1')).toBe(97.5);
    expect(availabilityRate([], period)).toBeNull();
  });

  it('averages restore time for incidents restored in the period', () => {
    expect(meanTimeToRestoreMinutes([
      { projectId: 'p1', startedAt: at(0), resolvedAt: at(30) },
      { projectId: 'p1', startedAt: at(100), resolvedAt: at(190) },
      { projectId: 'p1', startedAt: at(200), resolvedAt: null },
    ], period)).toBe(60);
  });

  it('rates successful deployments against finished ones, ignoring cancelled and running ones', () => {
    expect(changeSuccessRate([
      { status: 'live', startedAt: at(0), finishedAt: at(5) },
      { status: 'READY', startedAt: at(0), finishedAt: at(5) },
      { status: 'build_failed', startedAt: at(0), finishedAt: at(5) },
      { status: 'canceled', startedAt: at(0), finishedAt: at(5) },
      { status: 'building', startedAt: at(0), finishedAt: null },
    ], period)).toBe(66.7);
  });
});

describe('delivery', () => {
  it('treats completing on the target day as on time', () => {
    expect(milestoneOnTimeRate([
      { projectId: 'p1', targetDate: '2026-11-02', completedAt: '2026-11-02T20:00:00.000Z' },
      { projectId: 'p1', targetDate: '2026-11-02', completedAt: '2026-11-03T01:00:00.000Z' },
      { projectId: 'p1', targetDate: null, completedAt: '2026-11-03T01:00:00.000Z' },
      { projectId: 'p1', targetDate: '2026-11-09', completedAt: null },
    ], period)).toBe(50);
  });

  it('averages ratings in the period and reports how many there were', () => {
    expect(satisfaction([
      { projectId: 'p1', rating: 5, ratedAt: at(10) }, { projectId: 'p2', rating: 4, ratedAt: at(20) },
      { projectId: 'p3', rating: 1, ratedAt: at(-50_000) },
    ], period)).toEqual({ value: 4.5, count: 2 });
  });

  it('counts only first UAT rounds that were reviewed', () => {
    expect(uatFirstPassRate([
      { projectId: 'p1', number: 1, outcome: 'passed', reviewedAt: at(10) },
      { projectId: 'p2', number: 1, outcome: 'changes_requested', reviewedAt: at(10) },
      { projectId: 'p2', number: 2, outcome: 'passed', reviewedAt: at(20) },
    ], period)).toBe(50);
  });

  it('judges a project on whatever was measurable', () => {
    expect(projectAttained({ availability: 99.9, availabilityTarget: 99.5, responseCompliance: 96, resolutionCompliance: null }, 95, 90)).toBe(true);
    expect(projectAttained({ availability: 99.0, availabilityTarget: 99.5, responseCompliance: 100, resolutionCompliance: 100 }, 95, 90)).toBe(false);
    expect(projectAttained({ availability: null, availabilityTarget: 99.5, responseCompliance: null, resolutionCompliance: null }, 95, 90)).toBeNull();
    expect(slaAttainmentRate([true, false, null, true])).toBe(66.7);
  });
});

describe('continual improvement', () => {
  it('builds eight rolling weeks ending now', () => {
    const weeks = weeklyPeriods(NOW, 8);
    expect(weeks).toHaveLength(8);
    expect(weeks[7]!.to).toBe(NOW);
    expect(weeks[0]!.from).toBe(NOW - 56 * 86_400_000);
    expect(rollingPeriod(NOW, 30).from).toBe(NOW - 30 * 86_400_000);
  });

  it('reports week-over-week change only when both weeks were measured', () => {
    expect(periodChange([90, 92.5])).toBe(2.5);
    expect(periodChange([null, 92.5])).toBeNull();
    expect(periodChange([92.5])).toBeNull();
  });

  it('signs the gap by the KPI direction', () => {
    expect(gapToTarget('response_compliance', 90, 95)).toBe(5);
    expect(gapToTarget('response_compliance', 97, 95)).toBe(-2);
    expect(gapToTarget('first_response_minutes', 45, 30)).toBe(15);
    expect(reachesTarget('sla_breaches', 0, 0)).toBe(true);
    expect(gapToTarget('csat', null, 4)).toBeNull();
  });

  it('counts initiatives, their success rate and their impact in the better direction', () => {
    const stats = improvementStats([
      { kpi: 'response_compliance', status: 'completed', baselineValue: 80, targetValue: 95, outcomeValue: 96 },
      { kpi: 'response_compliance', status: 'completed', baselineValue: 85, targetValue: 95, outcomeValue: 90 },
      { kpi: 'first_response_minutes', status: 'completed', baselineValue: 60, targetValue: 30, outcomeValue: 25 },
      { kpi: 'csat', status: 'in_progress', baselineValue: 3.5, targetValue: 4, outcomeValue: null },
      { kpi: 'csat', status: 'abandoned', baselineValue: 3.5, targetValue: 4, outcomeValue: null },
    ]);
    expect(stats.byStatus).toEqual({ proposed: 0, in_progress: 1, completed: 3, abandoned: 1 });
    expect(stats.successRate).toBe(66.7);
    expect(stats.impactByKpi).toEqual({ response_compliance: 10.5, first_response_minutes: 35 });
  });
});
