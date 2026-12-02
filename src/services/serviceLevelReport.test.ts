import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDatabase, sqlFor } from '../store/testDatabase.js';
import { newTicketWorkflow } from '../ticketing/workflow.js';
import { buildServiceLevelReport, currentKpiValue, loadReportData } from './serviceLevelReport.js';

/** The report's queries, against every migration: the live schema's column names and constraints. */
let pg: PGlite;
const HOUR = 3_600_000;
const NOW = Date.now();
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();

beforeAll(async () => {
  pg = await createTestDatabase();
  await pg.exec(`insert into public.workspaces(id,name,slug,status,settings_json) values ('ws','W','w','active','{}');
    insert into public.projects(id,workspace_id,name,key,status) values ('p1','ws','Shop','S','active'),('p2','ws','Blog','B','active');`);
  for (const [id, priority, project, startedHours, closedHours] of [
    ['t1', 'high', 'p1', 30, 20], ['t2', 'high', 'p1', 40, 2], ['t3', 'low', 'p2', 5, null],
  ] as const) {
    const state = { ...newTicketWorkflow(id, 'ws', 'client-a'), projectId: project, status: closedHours ? 'closed' : 'received' };
    await pg.query(`insert into alpha_private.tickets(id,workspace_id,reference,title,description,client_safe_company_label,source,status,priority,
        version,workflow_state,client_user_id,project_id,project_display_name,project_client_visible,created_at,client_updated_at,internal_updated_at,closed_at)
      values ($1,'ws',$1,'Request','Details','Client','authenticated_client',$2,$3,0,$4,'client-a',$5,'Project',true,$6,$6,$6,$7)`,
    [id, state.status, priority, JSON.stringify(state), project, ago(startedHours), closedHours ? ago(closedHours) : null]);
  }
  // Shop's contract promises a 12-hour resolution for high priority, from before its tickets started.
  await pg.query(`insert into alpha_private.client_project_slas(workspace_id,project_id,client_user_id,version,availability_target,support_hours,
      ticket_targets,acceptance_window_days,effective_from,recorded_by)
    values ('ws','p1','client-a',1,99.5,'{"days":[1,2,3,4,5],"start":"09:00","end":"18:00","timezone":"Asia/Manila"}',
      '{"urgent":{"responseMinutes":30,"resolutionMinutes":240},"high":{"responseMinutes":120,"resolutionMinutes":720},
        "medium":{"responseMinutes":480,"resolutionMinutes":2880},"low":{"responseMinutes":1440,"resolutionMinutes":7200}}',7,$1,'pm')`, [ago(100)]);
  await pg.exec(`insert into alpha_private.ops_ticket_sla_policies(workspace_id,priority,response_minutes,resolution_minutes,updated_by)
    values ('ws','low',60,600,'admin');
    insert into alpha_private.ops_monitored_targets(id,workspace_id,project_id,repository,environment,kind,provider,url,check_path)
    values ('target','ws','p1','org/shop','production','service','render','https://shop.example','/health');`);
  for (let hour = 1; hour <= 10; hour += 1) {
    await pg.query(`insert into alpha_private.ops_probe_samples(workspace_id,target_id,checked_at,ok,latency_ms) values ('ws','target',$1,$2,80)`,
      [ago(hour), hour !== 3]);
  }
  await pg.exec(`insert into alpha_private.ops_kpi_targets(workspace_id,kpi,target_value,updated_by) values ('ws','resolution_compliance',80,'admin');
    insert into alpha_private.ops_improvements(id,workspace_id,title,kpi,baseline_value,target_value,owner,created_by)
    values ('imp','ws','Close high-priority tickets faster','resolution_compliance',20,80,'Ops lead','admin');`);
}, 60000);
afterAll(async () => { await pg?.close(); });

describe('service level report', () => {
  it('reads the live schema and measures every KPI with its target, gap and weekly history', async () => {
    const data = await loadReportData(sqlFor(pg), 'ws', [
      { id: 'p1', name: 'Shop', status: 'in_progress', milestones: [] }, { id: 'p2', name: 'Blog', status: 'in_progress', milestones: [] },
    ]);
    const report = buildServiceLevelReport(data, NOW);
    const kpi = (id: string) => report.kpis.find(item => item.id === id)!;

    expect(report.kpis).toHaveLength(14);
    expect(kpi('availability')).toMatchObject({ value: 90, sampleSize: 10, target: 99.9, targetSource: 'agreed', gap: 9.9 });
    // t1 resolved in 10 h (within its contract 12 h), t2 in 38 h (late); t3 (low, standard 10 h) is still open and late.
    // No ticket got a reply, so t1 and t2 were answered by closing — both past the 2 h response target.
    expect(kpi('resolution_compliance')).toMatchObject({ value: 50, sampleSize: 2, target: 80, targetSource: 'set', gap: 30 });
    expect(kpi('sla_breaches').value).toBe(3);
    expect(kpi('response_compliance')).toMatchObject({ value: 0, sampleSize: 2 });
    expect(kpi('availability').series).toHaveLength(8);
    expect(kpi('at_risk_tickets').series).toBeNull();
    expect(report.breachedTicketIds.sort()).toEqual(['t1', 't2', 't3']);

    const shop = report.projects.find(project => project.projectId === 'p1')!;
    expect(shop).toMatchObject({ slaSource: 'contract', slaVersion: 1, agreed: { availabilityTarget: 99.5 }, availability: 90, attained: false });
    expect(report.projects.find(project => project.projectId === 'p2')).toMatchObject({ slaSource: 'standard', resolutionCompliance: null });

    expect(report.improvements[0]).toMatchObject({ id: 'imp', baselineValue: 20, currentValue: 50, achieved: false });
    expect(report.improvementStats.byStatus.proposed).toBe(1);
    expect(currentKpiValue(data, 'resolution_compliance', NOW)).toBe(50);
  });
});
