import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDatabase, sqlFor } from '../store/testDatabase.js';
import { newTicketWorkflow } from '../ticketing/workflow.js';
import { buildServiceLevelReport, currentKpiValue, loadReportData, type ReportProject } from './serviceLevelReport.js';
import { operationsScope } from './operationsAccess.js';

/** The report's queries, against every migration: the live schema's column names and constraints. */
let pg: PGlite;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const day = (days: number) => new Date(NOW + days * DAY).toISOString().slice(0, 10);
const projects: ReportProject[] = [
  { id: 'p1', name: 'Shop', status: 'in_progress', milestones: [], workspaceId: 'ws', workspaceName: 'W' },
  { id: 'p2', name: 'Blog', status: 'in_progress', milestones: [], workspaceId: 'ws', workspaceName: 'W' },
];

async function ticket(id: string, priority: string, project: string, startedHours: number, closedHours: number | null, workspace = 'ws') {
  const state = { ...newTicketWorkflow(id, workspace, 'client-a'), projectId: project, status: closedHours ? 'closed' : 'received' };
  await pg.query(`insert into alpha_private.tickets(id,workspace_id,reference,title,description,client_safe_company_label,source,status,priority,
      version,workflow_state,client_user_id,project_id,project_display_name,project_client_visible,created_at,client_updated_at,internal_updated_at,closed_at)
    values ($1,$8,$1,'Request','Details','Client','authenticated_client',$2,$3,0,$4,'client-a',$5,'Project',true,$6,$6,$6,$7)`,
  [id, state.status, priority, JSON.stringify(state), project, ago(startedHours), closedHours ? ago(closedHours) : null, workspace]);
}

beforeAll(async () => {
  pg = await createTestDatabase();
  await pg.exec(`insert into public.workspaces(id,name,slug,status,settings_json) values ('ws','W','w','active','{}'),('ws2','Other','o','active','{}');
    insert into public.projects(id,workspace_id,name,key,status) values ('p1','ws','Shop','S','active'),('p2','ws','Blog','B','active'),('p3','ws2','Docs','D','active');`);
  await ticket('t1', 'high', 'p1', 30, 20);
  await ticket('t2', 'high', 'p1', 40, 2);
  await ticket('t3', 'low', 'p2', 5, null);
  await ticket('t9', 'urgent', 'p3', 50, null, 'ws2');
  // Shop's contract promises a 12-hour resolution for high priority, from before its tickets started.
  await pg.query(`insert into alpha_private.client_project_slas(workspace_id,project_id,client_user_id,version,availability_target,support_hours,
      ticket_targets,acceptance_window_days,effective_from,recorded_by)
    values ('ws','p1','client-a',1,99.5,'{"days":[1,2,3,4,5],"start":"09:00","end":"18:00","timezone":"Asia/Manila"}',
      '{"urgent":{"responseMinutes":30,"resolutionMinutes":240},"high":{"responseMinutes":120,"resolutionMinutes":720},
        "medium":{"responseMinutes":480,"resolutionMinutes":2880},"low":{"responseMinutes":1440,"resolutionMinutes":7200}}',7,$1,'pm')`, [ago(100)]);
  await pg.exec(`insert into alpha_private.ops_org_sla_policies(priority,response_minutes,resolution_minutes,updated_by) values ('low',60,600,'admin');
    insert into alpha_private.ops_monitored_targets(id,workspace_id,project_id,repository,environment,kind,provider,url,check_path)
    values ('target','ws','p1','org/shop','production','service','render','https://shop.example','/health');`);
  for (let hour = 1; hour <= 10; hour += 1) {
    await pg.query(`insert into alpha_private.ops_probe_samples(workspace_id,target_id,checked_at,ok,latency_ms) values ('ws','target',$1,$2,80)`,
      [ago(hour), hour !== 3]);
  }
  await pg.exec(`insert into alpha_private.ops_org_kpi_targets(kpi,target_value,updated_by) values ('resolution_compliance',80,'admin');
    insert into alpha_private.ops_improvements(id,workspace_id,title,kpi,baseline_value,target_value,owner,created_by)
    values ('imp',null,'Close high-priority tickets faster','resolution_compliance',20,80,'Ops lead','admin');`);
  // Shop's tasks: one done before its due date, one done after it, one overdue and not done.
  await pg.query(`insert into public.issues(id,workspace_id,identifier,title,status,priority,project_id,due_date) values
    ('i1','ws','S-1','On time','done','medium','p1',$1),('i2','ws','S-2','Late','done','medium','p1',$2),('i3','ws','S-3','Overdue','todo','medium','p1',$2)`,
  [day(1), day(-3)]);
}, 60000);
afterAll(async () => { await pg?.close(); });

describe('service level report', () => {
  it('reads the live schema and measures every KPI with its target, gap and weekly history', async () => {
    const data = await loadReportData(sqlFor(pg), ['ws'], projects);
    // Tasks are stamped done by the database clock, after NOW: measure as of now.
    const report = buildServiceLevelReport(data, Date.now());
    const kpi = (id: string) => report.kpis.find(item => item.id === id)!;

    expect(report.kpis).toHaveLength(15);
    expect(kpi('availability')).toMatchObject({ value: 90, sampleSize: 10, target: 99.9, targetSource: 'standard', gap: 9.9 });
    expect(kpi('availability').summary).toMatch(/health checks/);
    // t1 resolved in 10 h (within its contract 12 h), t2 in 38 h (late); t3 (low, organisation 10 h) is still open and late.
    // No ticket got a reply, so t1 and t2 were answered by closing — both past the 2 h response target.
    expect(kpi('resolution_compliance')).toMatchObject({ value: 50, sampleSize: 2, target: 80, targetSource: 'set', gap: 30 });
    expect(kpi('sla_breaches').value).toBe(3);
    expect(kpi('response_compliance')).toMatchObject({ value: 0, sampleSize: 2 });
    expect(kpi('availability').series).toHaveLength(8);
    expect(kpi('at_risk_tickets').series).toBeNull();
    expect(kpi('task_on_time')).toMatchObject({ value: 50, sampleSize: 2, target: 90 });
    expect(report.breachedTicketIds.sort()).toEqual(['t1', 't2', 't3']);

    const shop = report.projects.find(project => project.projectId === 'p1')!;
    expect(shop).toMatchObject({ slaSource: 'contract', slaVersion: 1, agreed: { availabilityTarget: 99.5 }, availability: 90, attained: false,
      workspaceName: 'W', stage: null, requests: { open: 0, atRisk: 0 }, tasks: { onTime: 50, completed: 2, overdue: 1 } });
    // A project with nothing measured yet is still listed.
    expect(report.projects.find(project => project.projectId === 'p2')).toMatchObject({ slaSource: 'standard', resolutionCompliance: null,
      requests: { open: 1 }, tasks: { onTime: null, completed: 0, overdue: 0 } });

    expect(report.improvements[0]).toMatchObject({ id: 'imp', baselineValue: 20, currentValue: 50, achieved: false });
    expect(report.improvementStats.byStatus.proposed).toBe(1);
    expect(currentKpiValue(data, 'resolution_compliance', NOW)).toBe(50);
  });

  it('counts a request ticked done as resolved, and reopening it restarts the clock', async () => {
    await ticket('t4', 'medium', 'p2', 10, null);
    await pg.query(`insert into alpha_private.client_request_checks(workspace_id,ticket_id,done,changed_by_kind,changed_by,changed_at)
      values ('ws','t4',true,'pm','pm',$1)`, [ago(2)]);
    let data = await loadReportData(sqlFor(pg), ['ws'], projects);
    let t4 = buildServiceLevelReport(data, NOW).projects.find(project => project.projectId === 'p2')!;
    expect(data.tickets.find(item => item.id === 't4')!.closedAt).toBe(ago(2));
    // Medium has no organisation target, so the default (48 h) applies: resolved in 8 h is met.
    expect(t4).toMatchObject({ resolutionCompliance: 100, requests: { open: 1 } });

    await pg.exec(`update alpha_private.client_request_checks set done=false where ticket_id='t4'`);
    data = await loadReportData(sqlFor(pg), ['ws'], projects);
    t4 = buildServiceLevelReport(data, NOW).projects.find(project => project.projectId === 'p2')!;
    expect(data.tickets.find(item => item.id === 't4')!.closedAt).toBeNull();
    expect(t4).toMatchObject({ resolutionCompliance: null, requests: { open: 2 } });
    await pg.exec(`delete from alpha_private.client_request_checks where ticket_id='t4'; delete from alpha_private.ops_ticket_sla_events where ticket_id='t4';
      delete from alpha_private.tickets where id='t4'`);
  });

  it('reads every workspace in scope, and only those', async () => {
    const both = await loadReportData(sqlFor(pg), ['ws', 'ws2'], [...projects,
      { id: 'p3', name: 'Docs', status: 'in_progress', milestones: [], workspaceId: 'ws2', workspaceName: 'Other' }]);
    expect(both.tickets.map(item => item.id).sort()).toEqual(['t1', 't2', 't3', 't9']);
    const report = buildServiceLevelReport(both, NOW);
    expect(report.projects.find(project => project.projectId === 'p3')).toMatchObject({ workspaceName: 'Other', breaches: 1, requests: { open: 1 } });
    expect((await loadReportData(sqlFor(pg), ['ws2'], [])).tickets.map(item => item.id)).toEqual(['t9']);
  });

  it('leaves out the projects an admin excluded from the Operations Center', async () => {
    // The table the exclusions are saved in, from its migration.
    await pg.exec(`insert into alpha_private.ops_excluded_projects(workspace_id,project_id,excluded_by) values ('ws','p2','admin')`);
    const excluded = await pg.query<{ project_id: string }>(`select project_id from alpha_private.ops_excluded_projects where workspace_id='ws'`);
    const data = await loadReportData(sqlFor(pg), ['ws'], [projects[0]], new Set(excluded.rows.map(row => row.project_id)));
    // Blog's open request (t3) is not counted; Shop's requests and tasks are.
    expect(data.tickets.map(item => item.id).sort()).toEqual(['t1', 't2']);
    expect(data.tasks.map(task => task.projectId)).toEqual(['p1', 'p1', 'p1']);
    expect(buildServiceLevelReport(data, NOW).kpis.find(item => item.id === 'sla_breaches')!.value).toBe(2);
    await pg.exec(`delete from alpha_private.ops_excluded_projects`);
  });

  it('shows no breach or at-risk count until a request has a target', async () => {
    const data = await loadReportData(sqlFor(pg), ['ws'], projects);
    const unmeasured = { ...data, tickets: data.tickets.map(item => ({ ...item, priority: 'none' })), slas: [] };
    const kpi = (id: string) => buildServiceLevelReport(unmeasured, NOW).kpis.find(item => item.id === id)!;
    expect(kpi('sla_breaches').value).toBeNull();
    expect(kpi('at_risk_tickets').value).toBeNull();
  });

  it('stamps when a task is done and clears it when the task is reopened', async () => {
    const stamped = (await pg.query<{ completed_at: string | null }>(`select completed_at from public.issues where id='i1'`)).rows[0]!;
    expect(stamped.completed_at).not.toBeNull();
    await pg.exec(`update public.issues set status='todo' where id='i1'`);
    expect((await pg.query<{ completed_at: string | null }>(`select completed_at from public.issues where id='i1'`)).rows[0]!.completed_at).toBeNull();
    await pg.exec(`update public.issues set status='done' where id='i1'`);
  });

  it('announces request changes on the private operations channel', async () => {
    await pg.exec(`delete from realtime.messages; update alpha_private.tickets set priority='urgent' where id='t3'`);
    const { rows } = await pg.query<{ topic: string; event: string; payload: { table: string; workspaceId: string }; private: boolean }>(
      `select topic,event,payload,private from realtime.messages where topic='operations'`);
    expect(rows).toEqual([expect.objectContaining({ event: 'changed', private: true, payload: { table: 'tickets', workspaceId: 'ws' } })]);
    await pg.exec(`update alpha_private.tickets set priority='low' where id='t3'`);
  });
});

describe('operations scope', () => {
  beforeAll(async () => {
    await pg.exec(`insert into public.workspaces(id,name,slug,status,settings_json) values ('ws3','Archived','a','archived','{}');
      insert into public.workspace_members(id,workspace_id,user_id,role) values ('m1','ws','ana','admin'),('m2','ws2','ana','pm'),('m3','ws2','ben','pm');`);
  });

  it('gives an organisation admin every active workspace, members or not', async () => {
    const scope = await operationsScope(sqlFor(pg), { userId: 'zoe', teamRole: 'admin' }, null);
    expect(scope.ids).toEqual(['ws2', 'ws']);
    expect((await operationsScope(sqlFor(pg), { userId: 'zoe', teamRole: 'admin' }, 'ws2')).ids).toEqual(['ws2']);
  });

  it('gives anyone else only the workspaces they administer, and nothing outside them', async () => {
    expect((await operationsScope(sqlFor(pg), { userId: 'ana', teamRole: 'pm' }, null)).ids).toEqual(['ws']);
    const outside = await operationsScope(sqlFor(pg), { userId: 'ana', teamRole: 'pm' }, 'ws2');
    expect(outside).toMatchObject({ ids: [], available: [{ id: 'ws', name: 'W' }] });
    expect((await operationsScope(sqlFor(pg), { userId: 'ben', teamRole: 'pm' }, null)).available).toEqual([]);
  });
});
