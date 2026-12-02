import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseOrchestrationPlan } from './orchestrationContract.js';
import { SQLiteService } from './sqliteService.js';
import { OrchestrationService } from './orchestrationService.js';
import { activeTaskIds, type OrchestrationSnapshot } from './orchestrationStateMachine.js';
import { dispatchableTasks } from './orchestrationParallelism.js';

/**
 * Tasks side by side (ALPHA_MAX_CONCURRENT_TASKS above 1): implementation tasks in different
 * repositories run together; a second task in a busy repository waits; a failure lets the others
 * finish, starts nothing new, then stops the build on that failure.
 */
const agents = [{ id: 'frontend', role: 'Frontend Agent' }, { id: 'backend', role: 'Backend Agent' }] as const;
const task = (id: string, kind: 'frontend' | 'backend', repository: string) => ({
  id, title: `Task ${id}`, description: `Do ${id}.`, kind, repository, ownerAgentId: kind,
  requirementIds: ['feature'], acceptanceCriteria: [`${id} is done.`], scope: { includePaths: ['src/**'] }
});
const plan = parseOrchestrationPlan({ schemaVersion: 1, goal: 'Add room availability.',
  requirements: [{ id: 'feature', description: 'Show available rooms.' }],
  tasks: [task('web-ui', 'frontend', 'acme/web'), task('api-routes', 'backend', 'acme/api'), task('web-copy', 'frontend', 'acme/web')]
});

describe('tasks side by side', () => {
  let directory = '';
  let store: SQLiteService | undefined;
  afterEach(() => { vi.restoreAllMocks(); store?.close(); store = undefined; if (directory) fs.rmSync(directory, { recursive: true, force: true }); directory = ''; });

  async function running(maxConcurrentTasks: number) {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-parallel-'));
    store = new SQLiteService({ dbPath: path.join(directory, 'alpha.db'), seedDefaults: false });
    vi.spyOn(store, 'getAgents').mockReturnValue(agents as any);
    store.addAllowedPath(directory, 'Parallel scheduling fixture');
    const launch = vi.fn(async (request: { attemptId: string; taskId: string }) => ({ prototypeRunId: `prototype-${request.attemptId}` }));
    const cancel = vi.fn(async (_prototypeRunId: string) => undefined);
    const orchestration = new OrchestrationService(store, { launch, cancel }, undefined, undefined, maxConcurrentTasks);
    const repositoryWorkspaces = ['acme/web', 'acme/api'].map(repository => ({ repository, branchName: 'alpha/orchestration/parallel-test',
      baseRef: 'main', baseCommit: 'a'.repeat(40), worktreePath: path.join(directory, repository) }));
    const ready = await orchestration.start({ workspaceId: 'ws-default', projectId: 'project', issueId: 'issue', repository: 'acme/web',
      requestKey: 'request', requestFingerprint: 'request-hash', createdBy: 'user', executorId: 'executor', eligibleAgents: agents,
      plan, repositoryWorkspaces });
    const snapshot = await orchestration.startPlannedWork({ workspaceId: 'ws-default', runId: ready.run.id, expectedRevision: ready.run.revision, actorId: 'user' });
    return { orchestration, launch, cancel, snapshot };
  }

  const launched = (launch: ReturnType<typeof vi.fn>) => launch.mock.calls.map(([request]) => (request as { taskId: string }).taskId);
  const attemptFor = (snapshot: OrchestrationSnapshot, taskId: string) => [...snapshot.attempts].reverse().find(attempt => attempt.taskId === taskId)!;

  async function finish(orchestration: OrchestrationService, snapshot: OrchestrationSnapshot, taskId: string) {
    const attempt = attemptFor(snapshot, taskId);
    const submitted = await orchestration.submitResult({ workspaceId: 'ws-default', runId: snapshot.run.id, taskId, attemptId: attempt.id,
      expectedTaskRevision: snapshot.tasks.find(item => item.id === taskId)!.revision, result: { resultSchemaVersion: 1, summary: 'Done.' }, resultCommit: 'b'.repeat(40) });
    return orchestration.acceptAttempt({ workspaceId: 'ws-default', runId: snapshot.run.id, taskId, attemptId: attempt.id,
      expectedTaskRevision: submitted.tasks.find(item => item.id === taskId)!.revision, acceptedBy: 'orchestrator', evidence: { checks: 'passed' } });
  }

  it('keeps one task at a time by default', async () => {
    const { launch, snapshot } = await running(1);
    expect(launched(launch)).toEqual(['web-ui']);
    expect(activeTaskIds(snapshot.run)).toEqual(['web-ui']);
  });

  it('runs tasks in different repositories together and holds a second task for a busy one', async () => {
    const { orchestration, launch, snapshot } = await running(2);
    expect(launched(launch)).toEqual(['web-ui', 'api-routes']);
    expect(activeTaskIds(snapshot.run)).toEqual(['web-ui', 'api-routes']);

    // The API finishes first: its slot frees, but web-copy still waits for the web repository.
    const afterApi = await finish(orchestration, snapshot, 'api-routes');
    expect(activeTaskIds(afterApi.run)).toEqual(['web-ui']);
    expect(launched(launch)).toEqual(['web-ui', 'api-routes']);

    const afterWeb = await finish(orchestration, afterApi, 'web-ui');
    expect(launched(launch)).toEqual(['web-ui', 'api-routes', 'web-copy']);
    expect(activeTaskIds(afterWeb.run)).toEqual(['web-copy']);
  });

  it('lets running tasks finish after a failure, starts nothing new, then stops on that failure', async () => {
    const { orchestration, launch, snapshot } = await running(2);
    const failedAttempt = attemptFor(snapshot, 'web-ui');
    const afterFailure = await orchestration.handleRunnerFailed({ id: failedAttempt.prototypeRunId!, workspaceId: 'ws-default', status: 'failed',
      orchestrationRunId: snapshot.run.id, orchestrationTaskId: 'web-ui', orchestrationAttemptId: failedAttempt.id,
      stages: [], activities: [], testSummary: 'The specialist could not reach its model.' } as any);
    expect(afterFailure!.run.status).toBe('executing');
    expect(afterFailure!.tasks.find(item => item.id === 'web-ui')!.status).toBe('failed');
    expect(activeTaskIds(afterFailure!.run)).toEqual(['api-routes']);
    expect(dispatchableTasks(afterFailure!, 2)).toEqual([]);

    const settled = await finish(orchestration, afterFailure!, 'api-routes');
    expect(settled.tasks.find(item => item.id === 'api-routes')!.status).toBe('accepted');
    expect(settled.run.status).toBe('blocked');
    expect(settled.run.stoppedReason).toContain('Task web-ui stopped while other tasks were running');
    expect(launched(launch)).toEqual(['web-ui', 'api-routes']);
  });

  it('picks both repositories\' reviews together, and holds build work while a review runs', () => {
    const record = (id: string, kind: string, repository: string, status: string, dependsOn: string[] = []) =>
      ({ id, kind, repository, status, dependsOn, required: true, revision: 1, attemptCount: 0 });
    const tasks = [
      record('web-ui', 'frontend', 'acme/web', 'accepted'), record('api-routes', 'backend', 'acme/api', 'accepted'),
      record('web-review', 'review', 'acme/web', 'ready', ['web-ui', 'api-routes']), record('api-review', 'review', 'acme/api', 'ready', ['web-ui', 'api-routes']),
      record('web-fix', 'frontend', 'acme/web', 'ready')
    ];
    const snapshot = (currentTaskId?: string) => ({ run: { repository: 'acme/web', currentTaskId, parallelTaskIds: [],
      plan: { tasks: tasks.map(task => ({ id: task.id, required: true })) } }, tasks }) as unknown as OrchestrationSnapshot;
    expect(dispatchableTasks(snapshot(), 2).map(task => task.id)).toEqual(['web-review', 'api-review']);
    // A correction a review added waits until the running review settles.
    tasks[2].status = 'running';
    expect(dispatchableTasks(snapshot('web-review'), 2).map(task => task.id)).toEqual(['api-review']);
  });

  it('finishes a rate-limited build one task at a time and runs the limited task again', async () => {
    const { orchestration, launch, snapshot } = await running(2);
    const limited = attemptFor(snapshot, 'web-ui');
    const afterLimit = await orchestration.handleRunnerFailed({ id: limited.prototypeRunId!, workspaceId: 'ws-default', status: 'failed',
      orchestrationRunId: snapshot.run.id, orchestrationTaskId: 'web-ui', orchestrationAttemptId: limited.id, stages: [],
      activities: [{ kind: 'error', message: 'Run failed: the provider returned 429 Too Many Requests.' }] } as any);
    expect(afterLimit!.run.status).toBe('executing');
    expect(afterLimit!.tasks.find(item => item.id === 'web-ui')!.status).toBe('ready');
    expect(launched(launch)).toEqual(['web-ui', 'api-routes']);

    // Once the backend settles, the frontend runs again, alone: web-copy waits its turn.
    const settled = await finish(orchestration, afterLimit!, 'api-routes');
    expect(launched(launch)).toEqual(['web-ui', 'api-routes', 'web-ui']);
    expect(activeTaskIds(settled.run)).toEqual(['web-ui']);
  });

  it('stops every running specialist when the build is cancelled', async () => {
    const { orchestration, cancel, snapshot } = await running(2);
    const cancelled = await orchestration.cancelRun({ workspaceId: 'ws-default', runId: snapshot.run.id, actorId: 'user' });
    expect(cancel.mock.calls.map(([id]) => id).sort()).toEqual([attemptFor(snapshot, 'web-ui').prototypeRunId, attemptFor(snapshot, 'api-routes').prototypeRunId].sort());
    expect(cancelled.run.status).toBe('cancelled');
    expect(cancelled.attempts.every(attempt => attempt.status === 'cancelled')).toBe(true);
    expect(activeTaskIds(cancelled.run)).toEqual([]);
  });
});

