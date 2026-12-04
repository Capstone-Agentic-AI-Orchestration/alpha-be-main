import { randomUUID } from 'node:crypto';
import { Request, Response, Router } from 'express';
import { IS_CLOUD } from '../config/env.js';
import { database } from '../store/database.js';
import { projectStore } from '../store/stores.js';
import { route } from './asyncRoute.js';
import { relayToCloud } from './cloudRelay.js';
import { paused, type TicketSlaStateEvent } from '../services/operationsSla.js';
import { availabilityPercentFromCounts } from '../services/operationsLogic.js';
import { cachedRead, clearOperationsCache, operationsScope, type OperationsScope } from '../services/operationsAccess.js';
import {
  buildServiceLevelReport, currentKpiValue, loadReportData, loadStandardPolicies, loadStandardPolicyHistory, ticketInput, TICKET_ROWS_SQL, type ReportProject,
} from '../services/serviceLevelReport.js';
import { isKpiId, KPI_BY_ID, measureTickets, priorityLockReason, type KpiId } from '../services/serviceLevelMetrics.js';
import { loadWorkspaceSlas } from '../services/projectSla.js';
import { hostedTargetsFor, MONOREPO_APPS, type MonorepoAppId } from '../services/monorepoApps.js';

/**
 * The Operations Center API. Every route covers the workspaces the caller
 * oversees (operationsAccess.ts): every active workspace for an organisation
 * admin. `?workspace=<id>` narrows a read to one of them. Service-level
 * targets belong to the organisation.
 */
export const operationsRouter = Router();
const priorities = new Set(['urgent', 'high', 'medium', 'low', 'none']);

function asIso(value: Date | string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * The caller's Operations scope, or null once the response is sent: relayed to
 * the cloud from a desktop, refused for someone who oversees no workspace, or
 * not found for a workspace outside their scope.
 */
async function access(req: Request, res: Response): Promise<OperationsScope | null> {
  if (!IS_CLOUD) {
    if (!(await relayToCloud(req, res))) res.status(503).json({ error: 'The Operations Center requires the Alpha cloud.' });
    return null;
  }
  const requested = typeof req.query.workspace === 'string' && req.query.workspace !== 'all' ? req.query.workspace : null;
  const scope = await operationsScope(database(), req.workspace!, requested);
  if (!scope.available.length) {
    res.status(403).json({ error: 'The Operations Center is for admins.' });
    return null;
  }
  if (!scope.ids.length) {
    res.status(404).json({ error: 'That workspace is not one you oversee.' });
    return null;
  }
  return scope;
}

/** A write: the scope, with the cached reads cleared so the next read shows it. */
async function writeAccess(req: Request, res: Response): Promise<OperationsScope | null> {
  const scope = await access(req, res);
  if (scope) clearOperationsCache();
  return scope;
}

const workspaceName = (scope: OperationsScope) => new Map(scope.available.map(workspace => [workspace.id, workspace.name]));

/**
 * The active (not archived) projects in scope, with their workspace: `projects` are counted, `excluded` are
 * those an admin left out of the Operations Center (test and demo projects), and `excludedIds` their ids.
 */
async function scopeProjects(scope: OperationsScope) {
  const [lists, excludedRows] = await Promise.all([
    Promise.all(scope.workspaces.map(async workspace => (await projectStore().list(workspace.id))
      .filter(project => !project.archivedAt)
      .map(project => ({ ...project, workspaceId: workspace.id, workspaceName: workspace.name })))),
    database().query<{ project_id: string; excluded_at: Date | string }>(
      'select project_id,excluded_at from alpha_private.ops_excluded_projects where workspace_id=any($1::text[])', [scope.ids]),
  ]);
  const excludedAt = new Map(excludedRows.rows.map(row => [row.project_id, asIso(row.excluded_at)]));
  const all = lists.flat();
  return {
    projects: all.filter(project => !excludedAt.has(project.id)),
    excluded: all.filter(project => excludedAt.has(project.id)).map(project => ({
      projectId: project.id, projectName: project.name, workspaceId: project.workspaceId, workspaceName: project.workspaceName,
      excludedAt: excludedAt.get(project.id) ?? null,
    })),
    excludedIds: new Set(excludedAt.keys()),
  };
}

/** The service-level report data for a scope, without the projects an admin left out. */
async function scopeReportData(scope: OperationsScope) {
  const { projects, excludedIds } = await scopeProjects(scope);
  return loadReportData(database(), scope.ids, reportProjects(projects), excludedIds);
}

type ScopeProject = Awaited<ReturnType<typeof scopeProjects>>['projects'][number];

const reportProjects = (projects: ScopeProject[]): ReportProject[] => projects.map(project => ({
  id: project.id, name: project.name, status: project.status, milestones: project.milestones ?? [],
  workspaceId: project.workspaceId, workspaceName: project.workspaceName,
}));

/** The frontend app of a monorepo repository (`web`); null for a repository that is one app. */
function frontendApp(project: ScopeProject | undefined, repository: string): MonorepoAppId | null {
  return hostedTargetsFor(project, repository).find(target => target.app && MONOREPO_APPS[target.app].role === 'frontend')?.app ?? null;
}

operationsRouter.get('/operations', route(async (req: Request, res: Response) => {
  const scope = await access(req, res);
  if (!scope) return;
  const history = req.query.history === '1';
  const userId = req.workspace!.userId;
  res.setHeader('Cache-Control', 'no-store, private');
  res.json(await cachedRead(`snapshot:${userId}:${scope.key}:${history}`, req.query.fresh === '1', () => snapshot(scope, userId, history)));
}));

async function snapshot(scope: OperationsScope, userId: string, history: boolean) {
  const ids = [scope.ids];
  const names = workspaceName(scope);
  const sql = database();
  const { projects, excluded, excludedIds } = await scopeProjects(scope);
  // Rows of a project an admin left out are not shown; rows with no project (a request not yet linked) are.
  const counted = (row: { project_id?: string | null }) => !row.project_id || !excludedIds.has(row.project_id);
  const [deployments, targets, policies, settings, imports, notices, ticketRows, ticketEvents] = await Promise.all([
    sql.query<any>(`select d.*, p.name as project_name from alpha_private.ops_deployments d
      join public.projects p on p.workspace_id=d.workspace_id and p.id=d.project_id
      where d.workspace_id=any($1::text[]) order by d.started_at desc limit 250`, ids),
    // The last 48 checks per site, and its checks per day over the last 30 days (UTC days), are sent with the
    // first load only; refreshes send the totals.
    sql.query<any>(`select t.*, p.name as project_name,
        (select max(checked_at) from alpha_private.ops_probe_samples s where s.target_id=t.id and s.workspace_id=t.workspace_id) as last_checked_at,
        (select min(checked_at) from alpha_private.ops_probe_samples s where s.target_id=t.id and s.workspace_id=t.workspace_id) as coverage_start,
        (select count(*) from alpha_private.ops_probe_samples s where s.target_id=t.id and s.workspace_id=t.workspace_id and s.checked_at >= now()-interval '30 days') as sample_count,
        (select count(*) from alpha_private.ops_probe_samples s where s.target_id=t.id and s.workspace_id=t.workspace_id and s.checked_at >= now()-interval '30 days' and s.ok) as success_count,
        case when $2 then (select jsonb_agg(jsonb_build_object('checkedAt', q.checked_at, 'ok', q.ok, 'latencyMs', q.latency_ms) order by q.checked_at)
         from (select checked_at, ok, latency_ms from alpha_private.ops_probe_samples s where s.target_id=t.id and s.workspace_id=t.workspace_id order by checked_at desc limit 48) q) end as recent_samples,
        case when $2 then (select jsonb_agg(jsonb_build_object('day', to_char(d.day, 'YYYY-MM-DD'), 'checks', d.checks, 'passed', d.passed) order by d.day)
         from (select date_trunc('day', s.checked_at at time zone 'UTC') as day, count(*)::int as checks, (count(*) filter (where s.ok))::int as passed
           from alpha_private.ops_probe_samples s where s.target_id=t.id and s.workspace_id=t.workspace_id
             and s.checked_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC' - interval '29 days'
           group by 1) d) end as daily_checks
      from alpha_private.ops_monitored_targets t join public.projects p on p.workspace_id=t.workspace_id and p.id=t.project_id
      where t.workspace_id=any($1::text[]) and t.enabled order by p.name, t.environment, t.kind`, [scope.ids, history]),
    sql.query<any>('select priority,response_minutes,resolution_minutes,updated_by,updated_at from alpha_private.ops_org_sla_policies'),
    sql.query<any>('select production_availability_target from alpha_private.ops_org_settings'),
    sql.query<any>('select max(last_deployment_import_at) as at from alpha_private.ops_workspace_settings where workspace_id=any($1::text[])', ids),
    sql.query<any>(`select id,event_type,title,message,created_at,read_at,archived_at,incident_id from alpha_private.ops_notifications
      where workspace_id=any($1::text[]) and user_id=$2 order by created_at desc limit 100`, [scope.ids, userId]),
    sql.query<any>(TICKET_ROWS_SQL, ids),
    sql.query<any>(`select ticket_id,status,action_owner,occurred_at from alpha_private.ops_ticket_sla_events where workspace_id=any($1::text[]) order by ticket_id,occurred_at,id`, ids)
  ]);

  const ticketEventsById = new Map<string, TicketSlaStateEvent[]>();
  for (const row of ticketEvents.rows) {
    const events = ticketEventsById.get(row.ticket_id) ?? [];
    events.push({ status: row.status, actionOwner: row.action_owner, occurredAt: row.occurred_at });
    ticketEventsById.set(row.ticket_id, events);
  }
  const projectNames = new Map(projects.map(project => [project.id, project.name]));
  // The project manager responsible for a project: the GitHub login of the PM who created it.
  const projectOwners = new Map(projects.map(project => [project.id, project.createdBy ?? null]));
  const projectsByKey = new Map(projects.map(project => [`${project.workspaceId}|${project.id}`, project]));
  const countedTicketRows = ticketRows.rows.filter(counted);
  const rowsById = new Map(countedTicketRows.map(row => [row.id as string, row]));
  const [standard, standardHistory] = await Promise.all([loadStandardPolicies(sql), loadStandardPolicyHistory(sql)]);
  // Each ticket is measured against the targets in force when it started: its project's contract SLA, or the organisation standard then.
  const tickets = measureTickets(countedTicketRows.map(row => ticketInput(row, ticketEventsById.get(row.id) ?? [])),
    standard, await loadWorkspaceSlas(sql, scope.ids), Date.now(), standardHistory).map(ticket => {
    const row = rowsById.get(ticket.id);
    const last = ticket.events.at(-1);
    return {
      id: ticket.id, reference: ticket.reference, title: ticket.title, status: ticket.status, priority: ticket.priority,
      projectId: ticket.projectId, projectName: ticket.projectId ? projectNames.get(ticket.projectId) ?? null : null,
      ownerLogin: ticket.projectId ? projectOwners.get(ticket.projectId) ?? null : null,
      workspaceId: row?.workspace_id ?? null, workspaceName: names.get(row?.workspace_id) ?? null,
      startedAt: ticket.startedAt, firstResponseAt: ticket.firstResponseAt, closedAt: ticket.closedAt, done: Boolean(row?.done),
      // Who the next step is with: the client while the clocks are paused, the team otherwise.
      waitingOn: ticket.closedAt ? null : last && paused(last) ? 'client' : 'team',
      slaSource: ticket.slaSource, slaVersion: ticket.slaVersion, response: ticket.response, resolution: ticket.resolution
    };
  });

  // Each project's delivery date and whether it was met (the Targets view).
  const projectDeliveries = projects.map(project => {
    return {
      projectId: project.id, projectName: project.name, workspaceId: project.workspaceId, workspaceName: project.workspaceName, status: project.status,
      ownerLogin: project.createdBy ?? null,
      targetDate: project.targetDate || null, completedAt: project.completedAt ?? null,
      targetPerformance: deadlineState(project.targetDate, project.completedAt ?? null)
    };
  });
  const milestones = projects.flatMap(project => (project.milestones ?? []).map(milestone => ({
    projectId: project.id, projectName: project.name, workspaceName: project.workspaceName, ...milestone,
    targetPerformance: deadlineState(milestone.targetDate, milestone.completedAt ?? null)
  })));
  const probeTargets = targets.rows.filter(counted).map(row => {
    const count = Number(row.sample_count);
    return {
      id: row.id, projectId: row.project_id, projectName: row.project_name,
      workspaceId: row.workspace_id, workspaceName: names.get(row.workspace_id) ?? null,
      // Which app of a monorepo a Vercel site is, so its custom domains can be managed from here.
      ...(row.provider === 'vercel' ? { app: frontendApp(projectsByKey.get(`${row.workspace_id}|${row.project_id}`), row.repository) } : {}),
      repository: row.repository, environment: row.environment, kind: row.kind, provider: row.provider, url: row.url, checkPath: row.check_path,
      targetPercent: row.availability_target == null ? null : Number(row.availability_target),
      lastCheckedAt: asIso(row.last_checked_at), coverageStart: asIso(row.coverage_start),
      samples30d: count, uptimePercent30d: availabilityPercentFromCounts(Number(row.success_count), count),
      // Null on a refresh: the page keeps the history from its first load.
      recentSamples: history ? row.recent_samples ?? [] : null,
      dailyChecks: history ? row.daily_checks ?? [] : null
    };
  });
  const incidents = await sql.query<any>(`select i.id,i.workspace_id,i.started_at,i.resolved_at,i.last_error,t.project_id,p.name as project_name,t.repository,t.environment,t.kind,t.url
    from alpha_private.ops_incidents i join alpha_private.ops_monitored_targets t on t.id=i.target_id and t.workspace_id=i.workspace_id
    join public.projects p on p.id=t.project_id and p.workspace_id=t.workspace_id
    where i.workspace_id=any($1::text[]) and i.started_at >= now()-interval '90 days' order by i.started_at desc limit 250`, ids);
  const incidentRows = incidents.rows.filter(counted);
  const deploymentRows = deployments.rows.filter(counted);
  const openIncidentCount = incidentRows.filter(row => !row.resolved_at).length;
  const observedAvailability = probeTargets.filter(target => target.uptimePercent30d !== null && target.environment === 'production');
  const savedPolicies = new Set(policies.rows.map(row => row.priority as string));
  return {
    generatedAt: new Date().toISOString(),
    workspaces: scope.available,
    scope: scope.ids.length === scope.available.length ? 'all' : scope.ids[0],
    summary: {
      activeProjects: projects.filter(project => project.status === 'in_progress').length,
      deployments24h: deploymentRows.filter(row => Date.parse(row.started_at) >= Date.now() - 86_400_000).length,
      openIncidents: openIncidentCount,
      monitoredTargets: probeTargets.length,
      productionUptimePercent30d: observedAvailability.length
        ? roundPercent(observedAvailability.reduce((sum, target) => sum + (target.uptimePercent30d ?? 0), 0) / observedAvailability.length)
        : null,
      productionTargetPercent: Number(settings.rows[0]?.production_availability_target ?? 99.9)
    },
    projects: projectDeliveries,
    excludedProjects: excluded,
    milestones,
    deployments: deploymentRows.map(row => ({
      id: row.id, projectId: row.project_id, projectName: row.project_name, workspaceName: names.get(row.workspace_id) ?? null,
      repository: row.repository, provider: row.provider, providerDeploymentId: row.provider_deployment_id, environment: row.environment,
      status: row.status, branch: row.branch, commitSha: row.commit_sha, commitMessage: row.commit_message,
      url: row.deployment_url, createdBy: row.created_by, startedAt: asIso(row.started_at), finishedAt: asIso(row.finished_at)
    })),
    targets: probeTargets,
    incidents: incidentRows.map(row => ({
      id: row.id, projectId: row.project_id, projectName: row.project_name, workspaceName: names.get(row.workspace_id) ?? null,
      repository: row.repository, environment: row.environment, kind: row.kind, url: row.url, startedAt: asIso(row.started_at),
      resolvedAt: asIso(row.resolved_at), lastError: row.last_error
    })),
    // Every priority's targets: the organisation's where saved, otherwise the defaults.
    ticketPolicies: standard.map(policy => {
      const saved = policies.rows.find(row => row.priority === policy.priority);
      return {
        priority: policy.priority, responseMinutes: policy.responseMinutes, resolutionMinutes: policy.resolutionMinutes,
        isDefault: !savedPolicies.has(policy.priority), updatedBy: saved?.updated_by ?? null, updatedAt: asIso(saved?.updated_at)
      };
    }),
    ticketSlaConfigured: policies.rows.length > 0,
    tickets,
    notifications: notices.rows.map(row => ({
      id: row.id, type: 'ops_incident', title: row.title, message: row.message,
      read: Boolean(row.read_at), archived: Boolean(row.archived_at), timestamp: asIso(row.created_at) ?? new Date().toISOString(), entityType: 'ops_incident', entityId: row.incident_id,
      eventType: row.event_type
    })),
    lastDeploymentImportAt: asIso(imports.rows[0]?.at)
  };
}

/** The measurable service-level report: scorecard, weekly history, targets, per-project SLAs and improvements. */
operationsRouter.get('/operations/service-levels', route(async (req: Request, res: Response) => {
  const scope = await access(req, res);
  if (!scope) return;
  res.setHeader('Cache-Control', 'no-store, private');
  res.json(await cachedRead(`report:${scope.key}`, req.query.fresh === '1', async () =>
    buildServiceLevelReport(await scopeReportData(scope))));
}));

/**
 * Leave a project out of the Operations Center, or count it again: for test and demo projects, so their
 * requests, sites and releases do not count in the service levels. The project itself is unchanged.
 */
operationsRouter.put('/operations/projects/:projectId/exclusion', route(async (req: Request, res: Response) => {
  const workspaceId = req.body?.workspaceId;
  const excluded = req.body?.excluded;
  if (typeof workspaceId !== 'string' || typeof excluded !== 'boolean') return res.status(400).json({ error: 'Send the workspaceId and whether the project is left out.' });
  const scope = await writeAccess(req, res);
  if (!scope) return;
  if (!scope.ids.includes(workspaceId)) return res.status(404).json({ error: 'That workspace is not one you oversee.' });
  const project = (await projectStore().list(workspaceId)).find(item => item.id === req.params.projectId);
  if (!project) return res.status(404).json({ error: 'Project not found.' });
  if (excluded) {
    await database().query(`insert into alpha_private.ops_excluded_projects(workspace_id,project_id,excluded_by) values($1,$2,$3)
      on conflict(workspace_id,project_id) do nothing`, [workspaceId, project.id, req.workspace!.userId]);
  } else {
    await database().query('delete from alpha_private.ops_excluded_projects where workspace_id=$1 and project_id=$2', [workspaceId, project.id]);
  }
  res.json({ success: true });
}));

/**
 * The messages a request's client can see, oldest first, for an admin to read. Read-only: replies stay with the
 * project manager, and the project manager's internal notes are not included.
 */
operationsRouter.get('/operations/tickets/:ticketId/messages', route(async (req: Request, res: Response) => {
  const scope = await access(req, res);
  if (!scope) return;
  res.setHeader('Cache-Control', 'no-store, private');
  const { rows } = await database().query<any>(`select id,author_kind,body,created_at from alpha_private.ticket_messages
    where workspace_id=any($1::text[]) and ticket_id=$2 and audience='client' order by created_at,id limit 200`, [scope.ids, req.params.ticketId]);
  res.json({ messages: rows.map(row => ({ id: row.id, authorKind: row.author_kind, body: row.body, createdAt: asIso(row.created_at) })) });
}));

/** One requested KPI target, or why it cannot be saved. */
function parseKpiTarget(entry: Record<string, unknown>): { kpi: KpiId; value: number | null } | { error: string; code?: string } {
  const value = entry?.value === null || entry?.value === '' ? null : Number(entry?.value);
  if (!isKpiId(entry?.kpi) || (value !== null && (!Number.isFinite(value) || value < 0 || value > 1_000_000))) {
    return { error: 'Each target needs a known KPI and a value from 0 to 1,000,000.' };
  }
  // Availability has one target, the live site uptime target, so the two can never disagree.
  if (entry.kpi === 'availability') return { error: 'Set the availability target as the live site uptime target.', code: 'use_uptime_target' };
  if (value !== null && kpiUnit(entry.kpi) === '%' && value > 100) return { error: 'Percentage targets cannot exceed 100.' };
  if (value !== null && kpiUnit(entry.kpi) === 'score' && (value < 1 || value > 5)) return { error: 'Rating targets are from 1 to 5.' };
  return { kpi: entry.kpi, value };
}

/** Set or clear the organisation's target for each KPI. `value: null` clears a target. */
operationsRouter.put('/operations/kpi-targets', route(async (req: Request, res: Response) => {
  const entries: unknown[] = Array.isArray(req.body?.targets) ? req.body.targets : [];
  if (!entries.length || entries.length > 20) return res.status(400).json({ error: 'Send between 1 and 20 targets.' });
  const parsed: Array<{ kpi: KpiId; value: number | null }> = [];
  for (const entry of entries as Array<Record<string, unknown>>) {
    const result = parseKpiTarget(entry);
    if ('error' in result) return res.status(400).json(result);
    parsed.push(result);
  }
  if (!(await writeAccess(req, res))) return;
  await database().transaction(async tx => {
    for (const { kpi, value } of parsed) {
      if (value === null) {
        await tx.query('delete from alpha_private.ops_org_kpi_targets where kpi=$1', [kpi]);
      } else {
        await tx.query(`insert into alpha_private.ops_org_kpi_targets(kpi,target_value,updated_by) values($1,$2,$3)
          on conflict(kpi) do update set target_value=excluded.target_value,updated_by=excluded.updated_by,updated_at=now()`,
        [kpi, value, req.workspace!.userId]);
      }
    }
  });
  res.json({ success: true });
}));

const improvementStatuses = new Set(['proposed', 'in_progress', 'completed', 'abandoned']);
function improvementText(value: unknown, max: number, required: boolean): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) return null;
  return value.trim();
}
const dateOnly = (value: unknown) => value === null || value === '' ? null
  : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;

/** A KPI's current 30-day value over the caller's whole scope. */
async function kpiValueNow(scope: OperationsScope, kpi: KpiId): Promise<number | null> {
  return currentKpiValue(await scopeReportData(scope), kpi);
}

/** Log an organisation-wide improvement initiative. Its KPI's current 30-day value is recorded as the baseline. */
operationsRouter.post('/operations/improvements', route(async (req: Request, res: Response) => {
  const title = improvementText(req.body?.title, 200, true);
  const description = improvementText(req.body?.description ?? '', 4000, false);
  const owner = improvementText(req.body?.owner, 200, true);
  const targetValue = Number(req.body?.targetValue);
  const reviewDate = dateOnly(req.body?.reviewDate ?? null);
  if (!title || description === null || !owner || !isKpiId(req.body?.kpi) || !Number.isFinite(targetValue) || targetValue < 0
    || targetValue > 1_000_000 || reviewDate === undefined) {
    return res.status(400).json({ error: 'Enter a title, owner, KPI, numeric target and a valid review date.' });
  }
  const scope = await writeAccess(req, res);
  if (!scope) return;
  const baselineValue = await kpiValueNow(scope, req.body.kpi);
  const id = `improvement-${randomUUID()}`;
  await database().query(`insert into alpha_private.ops_improvements
    (id,workspace_id,title,description,kpi,baseline_value,target_value,owner,status,review_date,created_by)
    values($1,null,$2,$3,$4,$5,$6,$7,'proposed',$8,$9)`,
  [id, title, description ?? '', req.body.kpi, baselineValue, targetValue, owner, reviewDate, req.workspace!.userId]);
  res.status(201).json({ id, baselineValue });
}));

/**
 * Update an initiative. Completing it records the KPI's current value as its
 * outcome; completed and abandoned initiatives are final.
 */
operationsRouter.patch('/operations/improvements/:id', route(async (req: Request, res: Response) => {
  const scope = await writeAccess(req, res);
  if (!scope) return;
  const { rows } = await database().query<any>(`select kpi,status from alpha_private.ops_improvements
    where id=$1 and (workspace_id is null or workspace_id=any($2::text[]))`, [req.params.id, scope.ids]);
  const current = rows[0];
  if (!current) return res.status(404).json({ error: 'Improvement not found.' });
  if (current.status === 'completed' || current.status === 'abandoned') return res.status(409).json({ error: 'This improvement is already closed.' });
  const status = req.body?.status;
  const title = improvementText(req.body?.title, 200, true);
  const description = improvementText(req.body?.description, 4000, false);
  const owner = improvementText(req.body?.owner, 200, true);
  const targetValue = req.body?.targetValue === undefined ? undefined : Number(req.body.targetValue);
  const reviewDate = req.body?.reviewDate === undefined ? null : dateOnly(req.body.reviewDate);
  if ((status !== undefined && !improvementStatuses.has(status)) || title === null || description === null || owner === null
    || (targetValue !== undefined && (!Number.isFinite(targetValue) || targetValue < 0 || targetValue > 1_000_000))
    || reviewDate === undefined) {
    return res.status(400).json({ error: 'Check the improvement details and try again.' });
  }
  const outcomeValue = status === 'completed' ? await kpiValueNow(scope, current.kpi) : null;
  await database().query(`update alpha_private.ops_improvements set
      title=coalesce($2,title), description=coalesce($3,description), owner=coalesce($4,owner),
      target_value=coalesce($5,target_value), status=coalesce($6,status),
      review_date=case when $7::boolean then $8::date else review_date end,
      completed_at=case when $6 in ('completed','abandoned') then now() else completed_at end,
      outcome_value=case when $6='completed' then $9 else outcome_value end, updated_at=now()
    where id=$1`,
  [req.params.id, title ?? null, description ?? null, owner ?? null, targetValue ?? null, status ?? null,
    req.body?.reviewDate !== undefined, reviewDate, outcomeValue]);
  res.json({ success: true, outcomeValue });
}));

function kpiUnit(kpi: KpiId): string { return KPI_BY_ID.get(kpi)!.unit; }

operationsRouter.get('/operations/notifications', route(async (req: Request, res: Response) => {
  const scope = await access(req, res);
  if (!scope) return;
  const result = await database().query<any>(`select id,event_type,title,message,created_at,read_at,archived_at,incident_id
    from alpha_private.ops_notifications where workspace_id=any($1::text[]) and user_id=$2 order by created_at desc limit 100`,
  [scope.ids, req.workspace!.userId]);
  res.json(result.rows.map(row => ({ id: row.id, type: 'ops_incident', title: row.title, message: row.message,
    read: Boolean(row.read_at), archived: Boolean(row.archived_at), timestamp: asIso(row.created_at) ?? new Date().toISOString(), entityType: 'ops_incident', entityId: row.incident_id,
    eventType: row.event_type })));
}));

/** The organisation's production availability target, applied to every monitored production site. */
operationsRouter.patch('/operations/uptime-target', route(async (req: Request, res: Response) => {
  const target = Number(req.body?.targetPercent);
  if (!Number.isFinite(target) || target < 90 || target > 100) return res.status(400).json({ error: 'Set the production target between 90% and 100%.' });
  if (!(await writeAccess(req, res))) return;
  await database().query(`insert into alpha_private.ops_org_settings(singleton,production_availability_target) values(true,$1)
    on conflict(singleton) do update set production_availability_target=excluded.production_availability_target,updated_at=now()`, [target]);
  await database().query(`update alpha_private.ops_monitored_targets set availability_target=$1,updated_at=now() where environment='production'`, [target]);
  res.json({ targetPercent: target });
}));

/** The organisation's response and resolution targets per priority. A removed priority falls back to the default targets. */
operationsRouter.put('/operations/ticket-policies', route(async (req: Request, res: Response) => {
  if (!Array.isArray(req.body?.policies)) return res.status(400).json({ error: 'Policies must be an array.' });
  const removePriorities: unknown[] = Array.isArray(req.body?.removePriorities) ? req.body.removePriorities : [];
  if (removePriorities.some(priority => !priorities.has(priority as string))) return res.status(400).json({ error: 'Unknown ticket priority.' });
  for (const policy of req.body.policies) {
    const response = Number(policy.responseMinutes);
    const resolution = Number(policy.resolutionMinutes);
    if (!priorities.has(policy.priority) || !Number.isInteger(response) || !Number.isInteger(resolution)
      || response < 1 || response > 525600 || resolution < 1 || resolution > 525600) {
      return res.status(400).json({ error: 'Each priority needs response and resolution targets from 1 to 525600 minutes.' });
    }
  }
  if (!(await writeAccess(req, res))) return;
  const updatedBy = req.workspace!.userId;
  await database().transaction(async tx => {
    const current = new Map((await tx.query<any>('select priority,response_minutes,resolution_minutes from alpha_private.ops_org_sla_policies')).rows
      .map(row => [row.priority as string, row]));
    // A version is recorded for each real change, effective now: requests received earlier keep the targets they started with.
    const removed = removePriorities.filter(priority => current.has(priority as string));
    if (removed.length) {
      await tx.query('delete from alpha_private.ops_org_sla_policies where priority=any($1::text[])', [removed]);
      await tx.query(`insert into alpha_private.ops_org_sla_policy_versions(priority,removed,created_by)
        select unnest($1::text[]),true,$2`, [removed, updatedBy]);
    }
    for (const policy of req.body.policies) {
      const response = Number(policy.responseMinutes);
      const resolution = Number(policy.resolutionMinutes);
      const before = current.get(policy.priority);
      if (before && Number(before.response_minutes) === response && Number(before.resolution_minutes) === resolution) continue;
      await tx.query(`insert into alpha_private.ops_org_sla_policies(priority,response_minutes,resolution_minutes,updated_by)
        values($1,$2,$3,$4) on conflict(priority) do update set
          response_minutes=excluded.response_minutes,resolution_minutes=excluded.resolution_minutes,updated_by=excluded.updated_by,updated_at=now()`,
      [policy.priority, response, resolution, updatedBy]);
      await tx.query(`insert into alpha_private.ops_org_sla_policy_versions(priority,response_minutes,resolution_minutes,created_by)
        values($1,$2,$3,$4)`, [policy.priority, response, resolution, updatedBy]);
    }
  });
  res.json({ success: true });
}));

operationsRouter.delete('/operations/ticket-policies/:priority', route(async (req: Request, res: Response) => {
  if (!priorities.has(req.params.priority)) return res.status(400).json({ error: 'Unknown ticket priority.' });
  if (!(await writeAccess(req, res))) return;
  await database().transaction(async tx => {
    const deleted = await tx.query('delete from alpha_private.ops_org_sla_policies where priority=$1 returning priority', [req.params.priority]);
    if (deleted.rows.length) await tx.query(`insert into alpha_private.ops_org_sla_policy_versions(priority,removed,created_by) values($1,true,$2)`,
      [req.params.priority, req.workspace!.userId]);
  });
  res.json({ success: true });
}));

operationsRouter.patch('/operations/tickets/:ticketId/priority', route(async (req: Request, res: Response) => {
  const priority = req.body?.priority;
  if (!priorities.has(priority)) return res.status(400).json({ error: 'Choose a valid ticket priority.' });
  const scope = await writeAccess(req, res);
  if (!scope) return;
  const sql = database();
  // The request as it is measured now: its targets come from its priority, so a finished request
  // or one that already missed a target keeps its priority (and its result).
  const [rows, events, standard, history, slas] = await Promise.all([
    sql.query<any>(TICKET_ROWS_SQL, [scope.ids]),
    sql.query<any>(`select status,action_owner,occurred_at from alpha_private.ops_ticket_sla_events
      where workspace_id=any($1::text[]) and ticket_id=$2 order by occurred_at,id`, [scope.ids, req.params.ticketId]),
    loadStandardPolicies(sql), loadStandardPolicyHistory(sql), loadWorkspaceSlas(sql, scope.ids),
  ]);
  const row = rows.rows.find(item => item.id === req.params.ticketId);
  if (!row) return res.status(404).json({ error: 'Ticket not found.' });
  const [measured] = measureTickets([ticketInput(row, events.rows.map(event => ({ status: event.status, actionOwner: event.action_owner, occurredAt: event.occurred_at })))],
    standard, slas, Date.now(), history);
  const locked = priorityLockReason({ ...measured, done: Boolean(row.done) });
  if (locked === 'request_finished') return res.status(409).json({ error: 'This request is finished, so its priority stays as it was measured.', code: locked });
  if (locked === 'target_missed') return res.status(409).json({ error: 'This request already missed a target, so its priority stays as it was measured.', code: locked });
  await sql.query(`update alpha_private.tickets set priority=$3 where workspace_id=any($1::text[]) and id=$2`, [scope.ids, req.params.ticketId, priority]);
  res.json({ success: true });
}));

operationsRouter.patch('/operations/notifications/read-all', route(async (req: Request, res: Response) => {
  const scope = await writeAccess(req, res);
  if (!scope) return;
  await database().query(`update alpha_private.ops_notifications set read_at=now() where workspace_id=any($1::text[]) and user_id=$2 and read_at is null`,
    [scope.ids, req.workspace!.userId]);
  res.json({ success: true });
}));

operationsRouter.patch('/operations/notifications/:id/read', route(async (req: Request, res: Response) => {
  const scope = await writeAccess(req, res);
  if (!scope) return;
  const updated = await database().query(`update alpha_private.ops_notifications set read_at=coalesce(read_at,now())
    where workspace_id=any($1::text[]) and user_id=$2 and id=$3 returning id`, [scope.ids, req.workspace!.userId, req.params.id]);
  if (!updated.rows.length) return res.status(404).json({ error: 'Notification not found.' });
  res.json({ success: true });
}));

operationsRouter.patch('/operations/notifications/:id/archive', route(async (req: Request, res: Response) => {
  const scope = await writeAccess(req, res);
  if (!scope) return;
  const updated = await database().query(`update alpha_private.ops_notifications set archived_at=coalesce(archived_at,now()),read_at=coalesce(read_at,now())
    where workspace_id=any($1::text[]) and user_id=$2 and id=$3 returning id`, [scope.ids, req.workspace!.userId, req.params.id]);
  if (!updated.rows.length) return res.status(404).json({ error: 'Notification not found.' });
  res.json({ success: true });
}));

function roundPercent(value: number): number { return Math.round(value * 1000) / 1000; }

function deadlineState(targetDate?: string | null, completedAt?: string | null): 'on_track' | 'late' | 'upcoming' | 'unconfigured' {
  if (!targetDate) return 'unconfigured';
  if (!completedAt) return Date.parse(targetDate) < Date.now() ? 'late' : 'upcoming';
  return Date.parse(completedAt) <= Date.parse(targetDate) ? 'on_track' : 'late';
}
