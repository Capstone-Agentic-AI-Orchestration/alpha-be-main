import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const selectedRepo = 'acme/shop-fe';
const repositoryList = [selectedRepo, 'acme/shop-be'];
const project = { id: 'project-1', name: 'Calculator', description: 'Keep the interface accessible.', leadName: 'Orchestrator', resources: [] };
const agents = [
  { id: 'agent-1', name: 'Planner', role: 'Research Agent', modelProvider: 'OpenAI', modelName: 'test-model', isArchived: false },
  { id: 'agent-2', name: 'Frontend Builder', role: 'Frontend Agent', modelProvider: 'OpenAI', modelName: 'test-model', isArchived: false },
  { id: 'agent-3', name: 'Backend Builder', role: 'Backend Agent', modelProvider: 'OpenAI', modelName: 'test-model', isArchived: false }
];
const steps = [
  { id: 'step-1', position: 1, enabled: true, label: 'Plan acceptance criteria', phase: 'requirements', agentId: 'agent-1' },
  { id: 'step-2', position: 2, enabled: true, label: 'Build calculator interface', phase: 'implementation', agentId: 'agent-2' }
];

let checkoutDir: string;
let issueRows: any[];
let featureSpecRows: Map<string, any>;
let squadRuns: any[];
let createdIssue: ReturnType<typeof vi.fn>;
let startSquadRun: ReturnType<typeof vi.fn>;
let plannerCreatePlan: ReturnType<typeof vi.fn>;
let startOrchestration: ReturnType<typeof vi.fn>;
let reservePlanning: ReturnType<typeof vi.fn>;
let releasePlanning: ReturnType<typeof vi.fn>;
let removeWorktree: ReturnType<typeof vi.fn>;
let recordPlanningRecovery: ReturnType<typeof vi.fn>;
let previousOrchestrationFlag: string | undefined;
/** Readiness for one agent; every agent is ready unless a test says otherwise. */
let readinessOf: ((agent: any) => any) | undefined;

async function load(
  runtimeOrchestrationAvailable = true,
  staleReservation?: any,
  runtimeCatalog: any[] = [],
  plannerModel?: string,
  agentRoster: any[] = agents,
  projectDescription = project.description
) {
  checkoutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-project-build-'));
  const selectedProject = { ...project, description: projectDescription };
  if (typeof staleReservation === 'function') staleReservation = staleReservation(checkoutDir);
  previousOrchestrationFlag = process.env.ALPHA_ORCHESTRATION_ENABLED;
  if (runtimeOrchestrationAvailable) process.env.ALPHA_ORCHESTRATION_ENABLED = '1';
  else delete process.env.ALPHA_ORCHESTRATION_ENABLED;
  issueRows = [];
  featureSpecRows = new Map();
  squadRuns = [];
  createdIssue = vi.fn(async (_workspaceId: string, input: any) => {
    const issueNumber = issueRows.length + 1;
    const issue = {
      ...input,
      identifier: `CALC-${issueNumber}`,
      createdAt: '2026-10-18T00:00:00.000Z'
    };
    issueRows.push(issue);
    return issue;
  });
  startSquadRun = vi.fn(async (input: any) => {
    const runNumber = squadRuns.length + 1;
    const run = {
      id: `squad-run-${runNumber}`,
      squadId: input.squadId,
      issueId: input.issueId,
      projectId: project.id,
      branchName: `build/CALC-${runNumber}`,
      memberAgentIds: input.memberAgentIds,
      currentMemberIndex: 0,
      status: 'running',
      mission: input.mission,
      plan: input.plan,
      createdAt: '2026-10-18T00:00:00.000Z',
      updatedAt: '2026-10-18T00:00:00.000Z'
    };
    squadRuns.push(run);
    return run;
  });
  const plan = {
    schemaVersion: 1,
    goal: 'Build a calculator interface.',
    exclusions: [],
    requirements: [{ id: 'REQ-1', description: 'The calculator interface supports keyboard input.' }],
    tasks: [
      {
        id: 'requirements-task', buildStepId: 'step-1', title: 'Confirm requirements',
        description: 'Record the keyboard interaction contract.', kind: 'requirements', ownerAgentId: 'agent-1',
        dependsOn: [], requirementIds: ['REQ-1'], acceptanceCriteria: ['The interaction contract is explicit.'],
        requiredChecks: [], scope: { includePaths: [], excludePaths: [] }, required: true
      },
      {
        id: 'frontend-task', buildStepId: 'step-2', title: 'Implement the calculator interface',
        description: 'Implement the interface for the approved interaction contract.', kind: 'frontend', ownerAgentId: 'agent-2',
        dependsOn: ['requirements-task'], requirementIds: ['REQ-1'], acceptanceCriteria: ['Keyboard input is supported.'],
        requiredChecks: ['test'], scope: { includePaths: ['src'], excludePaths: [] }, required: true
      }
    ]
  };
  plannerCreatePlan = vi.fn(async (input: any) => {
    const repositories = input.repositories ?? [{ repository: selectedRepo }];
    const plannedTasks: any[] = plan.tasks.map((task: any) => ({ ...task, repository: repositories[0].repository }));
    if (repositories.length > 1) plannedTasks.push({
      id: 'backend-task', title: 'Build the calculator service', description: 'Provide the API used by the calculator interface.',
      kind: 'backend', ownerAgentId: 'agent-3', repository: repositories[1].repository,
      dependsOn: ['requirements-task'], requirementIds: ['REQ-1'], acceptanceCriteria: ['The interface can load and save calculations.'],
      requiredChecks: ['test'], scope: { includePaths: ['src/**'], excludePaths: [] }, required: true
    });
    return { plan: { ...plan, tasks: plannedTasks }, planSource: 'model', planHash: 'plan-hash', formatRepairCount: 0 };
  });
  startOrchestration = vi.fn(async (input: any) => ({
    run: {
      id: input.runId ?? 'orchestration-planned', workspaceId: input.workspaceId, projectId: input.projectId,
      issueId: input.issueId, repository: input.repository, requestKey: input.requestKey,
      requestFingerprint: input.requestFingerprint, createdBy: input.createdBy,
      executorId: input.executorId, ownershipEpoch: 1, workflowVersion: 1, planVersion: 1,
      plan: input.plan, status: 'awaiting_plan_approval', revision: 1,
      branchName: input.branchName, baseRef: input.baseRef, baseCommit: input.baseCommit,
      worktreePath: input.worktreePath, repositoryWorkspaces: input.repositoryWorkspaces,
      createdAt: '2026-10-18T00:00:00.000Z', updatedAt: '2026-10-18T00:00:00.000Z'
    },
    tasks: input.plan.tasks.map((task: any) => ({ id: task.id, title: task.title, ownerAgentId: task.ownerAgentId, repository: task.repository })),
    attempts: [], artifacts: [], findings: []
  }));
  reservePlanning = vi.fn((input: any) => ({
    ...input,
    repositoryKey: selectedRepo,
    createdAt: '2026-10-18T00:00:00.000Z',
    created: true
  }));
  releasePlanning = vi.fn(() => true);
  recordPlanningRecovery = vi.fn((input: any) => ({
    runId: input.reservation.runId, repository: input.reservation.repository,
    branchName: input.reservation.branchName, baseCommit: input.reservation.baseCommit,
    state: input.state, reason: input.reason, revision: 0,
    createdAt: input.reservation.createdAt, updatedAt: input.reservation.createdAt
  }));
  removeWorktree = vi.fn(async (_repositoryDir: string, worktreePath: string) => {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  });
  const activeWorkflow = vi.fn();
  if (staleReservation) {
    activeWorkflow.mockReturnValueOnce({
      runId: staleReservation.runId, repository: staleReservation.repository, status: 'planning'
    }).mockReturnValue(undefined);
  } else {
    activeWorkflow.mockReturnValue(undefined);
  }

  vi.resetModules();
  vi.doMock('../store/stores.js', () => ({
    projectStore: () => ({
      get: vi.fn(async () => selectedProject),
      getBuildSteps: vi.fn(async () => steps)
    }),
    issueStore: () => ({
      list: vi.fn(async () => issueRows),
      get: vi.fn(async (_workspaceId: string, id: string) => issueRows.find(issue => issue.id === id)),
      create: createdIssue
    }),
    squadStore: () => ({ list: vi.fn(async () => []) })
  }));
  vi.doMock('../utils/gitUtils.js', () => ({
    isGitRepo: vi.fn(async () => true),
    getCurrentBranch: vi.fn(async () => staleReservation?.branchName ?? 'main'),
    getHeadCommit: vi.fn(async () => 'a'.repeat(40)),
    assertSafeBranchName: vi.fn(),
    remoteHasDevBranch: vi.fn(async () => false),
    fetchRemoteBranch: vi.fn(async (_cwd: string, branch: string) => `origin/${branch}`),
    isGitWorkingTreeClean: vi.fn(async (directory: string) => directory !== staleReservation?.worktreePath || staleReservation?.clean !== false),
    addBranchWorktree: vi.fn(async (_repositoryDir: string, worktreePath: string) => fs.mkdirSync(worktreePath, { recursive: true })),
    removeDetachedWorktree: removeWorktree
  }));
  vi.doMock('./workspaceService.js', () => ({
    resolveProjectWorkspace: vi.fn(() => ({ dir: checkoutDir, repo: selectedRepo, owner: 'acme' })),
    allowAttachedWorkspace: vi.fn(),
    projectRunWorkspacePath: vi.fn((projectId: string, runId: string) => path.join(checkoutDir, '_runs', projectId, runId))
  }));
  vi.doMock('./projectBindings.js', () => ({ cloneAndBindProject: vi.fn() }));
  vi.doMock('../services/workspaceContext.js', () => ({ runWithWorkspace: (_workspaceId: string, operation: () => unknown) => operation() }));
  vi.doMock('./workspaceRegistry.js', () => ({
    workspaceRegistry: {
      can: () => true,
      canAccessProject: () => true,
      canAccessSquad: () => true,
      canAccessProjectAgentRun: vi.fn(async () => true),
      listSquadProjectAssignments: vi.fn(async () => []),
      bind: vi.fn()
    }
  }));
  vi.doMock('./squadRunner.js', () => ({
    isSupportedTopology: () => true,
    orderedMembers: (squad: any) => squad.memberAgentIds,
    squadRunner: { startSquadRun }
  }));
  vi.doMock('../services/agentReadiness.js', () => ({ agentReadiness: (agent: any) => readinessOf?.(agent) ?? ({ status: 'ready', detail: 'Ready' }) }));
  vi.doMock('./personaService.js', () => ({
    resolveAgent: (agent: any) => ({
      id: agent.id, name: agent.name, role: agent.role, modelProvider: 'OpenAI', modelName: plannerModel ?? agent.modelName ?? '',
      reasoningEffort: 'medium', systemPrompt: `You are the ${agent.role}.`
    })
  }));
  vi.doMock('./orchestrationPlanner.js', () => ({
    OrchestrationPlanner: class { createPlan(input: any) { return plannerCreatePlan(input); } },
    OrchestrationPlanningError: class extends Error {}
  }));
  vi.doMock('./orchestrationRuntime.js', () => ({ orchestrationService: { start: startOrchestration } }));
  vi.doMock('../services/githubIssueMapping.js', () => ({ reposForProject: () => repositoryList }));
  vi.doMock('./sqliteService.js', () => ({
    sqliteService: {
      getAgents: () => agentRoster,
      getRuntimes: () => runtimeCatalog,
      getSquadRuns: () => squadRuns,
      getRunsForSquadRun: () => [],
      getIssues: () => issueRows,
      listProjectOrchestrationSnapshots: () => [],
      getActiveOrchestrationForProject: activeWorkflow,
      getOrchestrationByRequestKey: () => undefined,
      getFeatureSpec: (issueId: string) => featureSpecRows.get(issueId) ?? null,
      getOrchestrationPlanningReservation: () => staleReservation,
      getOrchestrationPlanningReservationByRun: () => staleReservation ? { ...staleReservation, repositoryKey: selectedRepo } : undefined,
      recordOrchestrationPlanningRecovery: recordPlanningRecovery,
      getActiveAgentCallProjectLock: () => undefined,
      reserveOrchestrationPlanning: reservePlanning,
      releaseOrchestrationPlanningReservation: releasePlanning,
      // Simulate a row written by an older build that had orchestration off.
      getProjectOrchestrationSetting: () => ({ enabled: false })
    }
  }));
  vi.doMock('./boardWriteThrough.js', () => ({ addCommentAndShare: vi.fn() }));
  vi.doMock('./supabaseService.js', () => ({ supabaseService: { shareIssue: vi.fn(async () => {}) } }));
  vi.doMock('./boardShareQueue.js', () => ({ shareCard: vi.fn(async () => true) }));

  return await import('./projectBuildOrchestrator.js');
}

afterEach(() => {
  if (checkoutDir) fs.rmSync(checkoutDir, { recursive: true, force: true });
  readinessOf = undefined;
  for (const mod of [
    '../store/stores.js', '../utils/gitUtils.js', './workspaceService.js', './projectBindings.js',
    '../services/workspaceContext.js', './workspaceRegistry.js', './squadRunner.js',
    '../services/agentReadiness.js', '../services/githubIssueMapping.js', './sqliteService.js',
    './boardWriteThrough.js', './supabaseService.js', './boardShareQueue.js', './personaService.js',
    './orchestrationPlanner.js', './orchestrationRuntime.js'
  ]) vi.doUnmock(mod);
  if (previousOrchestrationFlag === undefined) delete process.env.ALPHA_ORCHESTRATION_ENABLED;
  else process.env.ALPHA_ORCHESTRATION_ENABLED = previousOrchestrationFlag;
  vi.resetModules();
});

describe('project builds triggered from chat', () => {
  it('pins CI repairs to the trusted source and preserves the original authorized paths', async () => {
    const service = await load();
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'repair-thread', messageId: crypto.randomUUID(),
      content: 'Fix the failed tests. Base branch: main', requestedRepository: selectedRepo,
      deliveryRepair: { repositories: [{ repository: selectedRepo, base: 'alpha/orchestration/original', commit: 'a'.repeat(40), includePaths: ['src/cart/**'], excludePaths: ['src/auth/**'] }] }
    });
    expect(result.status).toBe('plan_ready');
    const git = await import('../utils/gitUtils.js');
    expect(git.fetchRemoteBranch).toHaveBeenCalledWith(checkoutDir, 'alpha/orchestration/original');
    const plan = startOrchestration.mock.calls[0][0].plan;
    expect(plan.tasks.every((task: any) => task.scope.includePaths.join() === 'src/cart/**' && task.scope.excludePaths.includes('.github/workflows/**'))).toBe(true);
    expect(startSquadRun).not.toHaveBeenCalled();
  });
  it('files the task a chat build creates under the person who started it', async () => {
    const service = await load();
    await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'assign-thread', messageId: crypto.randomUUID(),
      content: '/build Add a history panel', requestedRepository: selectedRepo
    });
    expect(createdIssue).toHaveBeenCalledWith('workspace-1', expect.objectContaining({ createdBy: 'user-1', assignedHuman: 'user-1' }));
  });
  it('rejects a repair source that changed before planning', async () => {
    const service = await load();
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'repair-stale-thread', messageId: crypto.randomUUID(), content: 'Fix CI', requestedRepository: selectedRepo,
      deliveryRepair: { repositories: [{ repository: selectedRepo, base: 'dev', commit: 'z'.repeat(40), includePaths: ['src/**'], excludePaths: [] }] }
    });
    expect(result.status).toBe('blocked'); expect(result.reason).toMatch(/repair source changed/);
    expect(plannerCreatePlan).not.toHaveBeenCalled(); expect(startOrchestration).not.toHaveBeenCalled();
  });
  it('resolves the requested dev base before creating a planning worktree and supplies its evidence', async () => {
    const service = await load();
    const git = await import('../utils/gitUtils.js');
    vi.mocked(git.getHeadCommit).mockImplementation(async (_cwd, ref) => ref === 'origin/dev' ? 'b'.repeat(40) : 'a'.repeat(40));
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'branch-thread', messageId: crypto.randomUUID(),
      content: 'Build a landing page. Branch out from dev and create a new branch.', requestedRepository: selectedRepo
    });
    expect(result.status).toBe('plan_ready');
    expect(git.fetchRemoteBranch).toHaveBeenCalledWith(checkoutDir, 'dev');
    // A readable branch: what the build is for, then a short unique id.
    expect(git.addBranchWorktree).toHaveBeenCalledWith(checkoutDir, expect.any(String), expect.stringMatching(/^alpha\/[a-z0-9-]*landing-page[a-z0-9-]*-[a-z0-9]{8}$/), 'b'.repeat(40));
    expect(plannerCreatePlan).toHaveBeenCalledWith(expect.objectContaining({ branchContext: [expect.objectContaining({ baseRef: 'origin/dev', baseCommit: 'b'.repeat(40) })] }));
    expect(startOrchestration).toHaveBeenCalledWith(expect.objectContaining({ baseRef: 'origin/dev', baseCommit: 'b'.repeat(40) }));
  });

  it('blocks an unavailable requested base before planning instead of silently falling back to HEAD', async () => {
    const service = await load();
    const git = await import('../utils/gitUtils.js');
    vi.mocked(git.fetchRemoteBranch).mockRejectedValue(new Error('not found'));
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'missing-base', messageId: crypto.randomUUID(),
      content: 'Build the page on a new branch from dev.', requestedRepository: selectedRepo
    });
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('origin/dev');
    expect(plannerCreatePlan).not.toHaveBeenCalled();
    expect(reservePlanning).not.toHaveBeenCalled();
  });

  it('recognizes explicit branch instructions and rejects conflicting bases', async () => {
    const service = await load();
    expect(service.requestedBuildBase('Branch out from `dev`')).toBe('dev');
    expect(service.requestedBuildBase('Use a new branch from origin/release/next.')).toBe('release/next');
    expect(service.requestedBuildBase('Build a page.')).toBeUndefined();
    expect(service.requestedBuildBase('Build a page based on the supplied requirements.')).toBeUndefined();
    expect(() => service.requestedBuildBase('Branch from dev, branch based on main')).toThrow('conflicting');
  });

  it('routes project builds through the Orchestrator without a squad despite an old disabled setting', async () => {
    const service = await load();
    const input = {
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id,
      threadId: 'thread-1',
      messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a calculator with keyboard support.',
      requestedRepository: selectedRepo
    };

    const result = await service.startProjectBuild(input);

    expect(result).toMatchObject({
      status: 'plan_ready', repository: selectedRepo, issueIdentifier: 'CALC-1',
      orchestrationRunId: expect.any(String), orchestrationCurrentTask: undefined
    });
    expect(issueRows).toHaveLength(1);
    expect(issueRows[0]).toMatchObject({ projectId: project.id, githubRepo: selectedRepo, createdBy: 'user-1' });
    expect(issueRows[0].assignedSquadId).toBeUndefined();
    expect(startOrchestration).toHaveBeenCalledTimes(1);
    expect(startOrchestration).toHaveBeenCalledWith(expect.objectContaining({
      projectId: project.id, repository: selectedRepo, planSource: 'model',
      planningOwnerSessionId: expect.any(String), plan: expect.objectContaining({ tasks: expect.any(Array) })
    }));
    expect(startSquadRun).not.toHaveBeenCalled();
  });

  it('creates one shared Orchestrator plan for frontend and backend repositories', async () => {
    const service = await load();
    const input = {
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id,
      threadId: 'thread-1',
      messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a full stack calculator.',
      repositories: [selectedRepo, 'acme/shop-be']
    };

    const result = await service.startProjectBuildBatch(input);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ status: 'plan_ready', repositories: repositoryList, orchestrationRunId: expect.any(String) });
    expect(createdIssue).toHaveBeenCalledTimes(1);
    expect(startOrchestration).toHaveBeenCalledTimes(1);
    expect(startOrchestration.mock.calls[0][0].repositoryWorkspaces.map((item: any) => item.repository)).toEqual(repositoryList);
    expect(startOrchestration.mock.calls[0][0].plan.tasks.map((task: any) => task.repository)).toEqual(expect.arrayContaining(repositoryList));
    expect(startOrchestration.mock.calls[0][0].plan.tasks.find((task: any) => task.id === 'backend-task')).toMatchObject({ repository: 'acme/shop-be', ownerAgentId: 'agent-3' });
    // Selecting codebases does not force work in each: the agents decide, and a
    // codebase they leave alone is reported as a decision. The start check agrees.
    expect(plannerCreatePlan.mock.calls[0][0].repositories.map((item: any) => item.optional ?? false)).toEqual([true, true]);
    expect(startOrchestration.mock.calls[0][0].optionalRepositories).toEqual(repositoryList);
    expect(startSquadRun).not.toHaveBeenCalled();
  });

  it('goes ahead without a codebase that cannot be cloned, and says why, unless the person limited the build to it', async () => {
    const service = await load();
    const { resolveProjectWorkspace } = await import('./workspaceService.js');
    const { cloneAndBindProject } = await import('./projectBindings.js');
    vi.mocked(resolveProjectWorkspace).mockImplementation(((_project: unknown, repo?: string) =>
      repo === 'acme/shop-be' ? null : { dir: checkoutDir, repo: selectedRepo, owner: 'acme' }) as any);
    vi.mocked(cloneAndBindProject).mockRejectedValue(new Error('Repository access denied.'));
    const context = { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any;

    const result = await service.startProjectBuild({ context, projectId: project.id, threadId: 'thread-1', messageId: `message-${crypto.randomUUID()}`, content: 'Build it.' });
    expect(result).toMatchObject({ status: 'plan_ready', skippedRepositories: [{ repository: 'acme/shop-be', reason: expect.stringContaining('Repository access denied.') }] });
    expect(startOrchestration.mock.calls[0][0].repositoryWorkspaces.map((item: any) => item.repository)).toEqual([selectedRepo]);

    const limited = await service.startProjectBuild({ context, projectId: project.id, threadId: 'thread-1', messageId: `message-${crypto.randomUUID()}`,
      content: 'Build it.', requestedRepositories: ['acme/shop-be'] });
    expect(limited).toMatchObject({ status: 'blocked', reason: expect.stringContaining('could not connect acme/shop-be') });
  });

  it('selects every attached repository when the user starts a product build without narrowing the list', async () => {
    const service = await load();
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id,
      threadId: 'thread-1',
      messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a full stack calculator.'
    });

    expect(result).toMatchObject({ status: 'plan_ready', repositories: repositoryList });
    expect(createdIssue).toHaveBeenCalledTimes(1);
    expect(startOrchestration.mock.calls[0][0].repositoryWorkspaces.map((item: any) => item.repository)).toEqual(repositoryList);
    // Every repository reaches the planner and stays attached to the run, so any task may change it;
    // none was named, so the plan need not give each one work (frontend-only requests are fine).
    expect(plannerCreatePlan.mock.calls[0][0].repositories.map((item: any) => [item.repository, item.optional])).toEqual(repositoryList.map((repo: string) => [repo, true]));
    expect(startSquadRun).not.toHaveBeenCalled();
  });

  it('keeps a refused plan on this machine so the refusal can be read from the plan itself', async () => {
    const previousHome = process.env.ALPHA_HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-rejected-plan-'));
    process.env.ALPHA_HOME = home;
    try {
      const service = await load();
      const { OrchestrationPlanningError } = await import('./orchestrationPlanner.js');
      const refusal = Object.assign(new OrchestrationPlanningError('Task t1-board-brief exceeds its milestone requirements or repositories.', 'invalid_plan'),
        { rejectedPlans: { proposed: { tasks: [{ id: 't1-board-brief' }] }, corrected: { tasks: [{ id: 't1-board-brief' }] } } });
      plannerCreatePlan.mockRejectedValueOnce(refusal);

      const result = await service.startProjectBuild({
        context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
        projectId: project.id, threadId: 'thread-1', messageId: `message-${crypto.randomUUID()}`,
        content: 'Complete all remaining tasks in phases.'
      });

      expect(result).toMatchObject({ status: 'blocked', reason: expect.stringContaining('t1-board-brief') });
      const directory = path.join(home, 'orchestration-plans', 'rejected');
      const [file] = fs.readdirSync(directory);
      const saved = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
      expect(saved).toMatchObject({
        projectId: project.id, goal: 'Complete all remaining tasks in phases.',
        reason: expect.stringContaining('t1-board-brief'), proposed: { tasks: [{ id: 't1-board-brief' }] }, corrected: expect.any(Object)
      });
    } finally {
      if (previousHome === undefined) delete process.env.ALPHA_HOME; else process.env.ALPHA_HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('names the specialist left out as not ready when the plan then fails its owner checks', async () => {
    readinessOf = (agent: any) => agent.id === 'agent-2'
      ? { status: 'stale_model', detail: 'agy no longer offers `gemini-3.8-flash-high`, so this agent cannot answer. Edit the agent and pick a current model.', command: 'Available: gemini-4-neon-high, claude-sonnet' }
      : undefined;
    const service = await load();
    const { OrchestrationPlanningError } = await import('./orchestrationPlanner.js');
    plannerCreatePlan.mockRejectedValueOnce(new OrchestrationPlanningError('Manager Agent is not an approved owner role for frontend tasks.', 'invalid_plan'));

    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'thread-1', messageId: `message-${crypto.randomUUID()}`,
      content: 'Add an FAQ page.', requestedRepository: selectedRepo
    });

    expect(plannerCreatePlan.mock.calls[0][0].eligibleAgents.map((agent: any) => agent.id)).not.toContain('agent-2');
    expect(result).toMatchObject({ status: 'blocked' });
    expect(result.reason).toContain('Manager Agent is not an approved owner role');
    expect(result.reason).toContain('Frontend Builder (Frontend Agent): agy no longer offers `gemini-3.8-flash-high`');
    expect(result.reason).toContain('Available: gemini-4-neon-high, claude-sonnet.');
  });

  it('does not fall back to the legacy squad runner if the desktop orchestrator is unavailable', async () => {
    const service = await load(false);
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id,
      threadId: 'thread-1',
      messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a calculator with keyboard support.',
      requestedRepository: selectedRepo
    });

    expect(result).toMatchObject({ status: 'blocked', reason: expect.stringContaining('Orchestrator is unavailable') });
    expect(createdIssue).not.toHaveBeenCalled();
    expect(startOrchestration).not.toHaveBeenCalled();
    expect(startSquadRun).not.toHaveBeenCalled();
  });

  it('routes a selected single-repository request through the planner and task orchestrator', async () => {
    const service = await load();
    const result = await service.startProjectBuildBatch({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id,
      threadId: 'thread-1',
      messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a full stack calculator.',
      repositories: [selectedRepo]
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ status: 'plan_ready', repository: selectedRepo, orchestrationRunId: expect.any(String) });
    expect(reservePlanning).toHaveBeenCalledWith(expect.objectContaining({
      projectId: project.id, repository: selectedRepo, ownerSessionId: expect.any(String)
    }));
    expect(plannerCreatePlan).toHaveBeenCalledWith(expect.objectContaining({
      goal: 'Build a full stack calculator.',
      projectContext: expect.stringContaining('Project: Keep the interface accessible.'),
      // The product as Alpha records it, read for this plan; a chat request names no cards to build.
      productPicture: expect.stringContaining('Brief (project description): Keep the interface accessible.'),
      buildsCards: [],
      planner: expect.objectContaining({ id: 'agent-1', role: 'Research Agent' }),
      eligibleAgents: [
        expect.objectContaining({ id: 'agent-1', role: 'Research Agent', ready: true, official: false }),
        expect.objectContaining({ id: 'agent-2', role: 'Frontend Agent', ready: true, official: false }),
        expect.objectContaining({ id: 'agent-3', role: 'Backend Agent', ready: true, official: false })
      ]
    }));
    expect(startOrchestration).toHaveBeenCalledTimes(1);
    expect(startSquadRun).not.toHaveBeenCalled();
  });

  it('restores a set-aside plan exactly as it was, without planning it again', async () => {
    const service = await load();
    const restored = { schemaVersion: 1, goal: 'Restored calculator plan.', exclusions: [], requirements: [{ id: 'R1', description: 'Adds numbers.' }],
      tasks: [{ id: 'restored-task', title: 'Calculator', description: 'Build it.', kind: 'frontend', ownerAgentId: 'agent-2', repository: selectedRepo,
        dependsOn: [], requirementIds: ['R1'], acceptanceCriteria: ['Adds.'], requiredChecks: ['test'], scope: { includePaths: ['src/**'], excludePaths: [] }, required: true }] };
    const result = await service.startProjectBuildBatch({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'thread-1', messageId: `message-${crypto.randomUUID()}`,
      content: 'Restored calculator plan.', repositories: [selectedRepo], presetPlan: restored as any
    });
    expect(result[0]).toMatchObject({ status: 'plan_ready' });
    expect(plannerCreatePlan).not.toHaveBeenCalled();
    // The orchestrator still receives and validates it like any planned build.
    expect(startOrchestration.mock.calls[0][0].plan).toMatchObject({ goal: 'Restored calculator plan.', tasks: [expect.objectContaining({ id: 'restored-task' })] });
    expect(startOrchestration.mock.calls[0][0].plan).not.toBe(restored);
  });

  it('builds an existing board issue instead of creating a second one', async () => {
    const service = await load();
    issueRows.push({ id: 'issue-7', identifier: 'CALC-7', projectId: project.id, title: 'Keyboard input', status: 'todo', labels: [], assignedHuman: 'USER-1' });
    const result = await service.startProjectBuildBatch({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id,
      threadId: 'thread-issue',
      messageId: `message-${crypto.randomUUID()}`,
      content: '/build Keyboard input',
      repositories: [selectedRepo],
      issueId: 'issue-7'
    });

    expect(result[0]).toMatchObject({ status: 'plan_ready', issueId: 'issue-7', issueIdentifier: 'CALC-7' });
    expect(startOrchestration).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'issue-7' }));
    // The card being built is what the plan's fit check must cover, and the planner sees it on the board.
    expect(plannerCreatePlan).toHaveBeenCalledWith(expect.objectContaining({
      buildsCards: [{ key: 'CALC-7', title: 'Keyboard input' }],
      productPicture: expect.stringContaining('[todo] CALC-7 Keyboard input')
    }));
    expect(createdIssue).not.toHaveBeenCalled();
    expect(issueRows).toHaveLength(1);
  });

  describe('with a feature spec on the task', () => {
    const spec = {
      schemaVersion: 1, epicTitle: 'Keyboard input', summary: 'Type numbers with the keyboard.',
      personas: [{ id: 'P1', name: 'Developer', goal: 'Enter numbers quickly.' }],
      journeys: [{ id: 'J1', personaId: 'P1', title: 'Type a sum', steps: ['Focus the calculator', 'Type 2+2', 'Press Enter'] }],
      requirements: [{ id: 'REQ-1', behavior: 'Digits typed on the keyboard appear in the display.', acceptanceCriteria: ['Typing 7 shows 7.'], journeyIds: ['J1'] }],
      exclusions: ['No scientific functions.'], openQuestions: []
    };
    const request = (issueId: string) => ({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'thread-issue', messageId: 'message-' + crypto.randomUUID(),
      content: '/build Keyboard input', repositories: [selectedRepo], issueId
    });

    it('turns the saved manual checklist into fixed requirements without an AI spec', async () => {
      const service = await load();
      const { manualChecklistRequirements } = await import('./issueChecklist.js');
      const subtasks = [{ id: 'pm-1', title: 'Typing 7 shows 7.', completed: false }, { id: 'pm-2', title: 'Copy reviewed.', completed: true }];
      issueRows.push({ id: 'manual', identifier: 'CALC-8', projectId: project.id, title: 'Keyboard input', description: '', status: 'todo', labels: [], subtasks, assignedHuman: 'user-1' });
      await service.startProjectBuildBatch(request('manual'));
      expect(plannerCreatePlan).toHaveBeenCalledWith(expect.objectContaining({
        approvedSpec: expect.objectContaining({ requirements: manualChecklistRequirements(subtasks), exclusions: [] })
      }));
    });

    it('refuses an oversized checklist before reserving a workspace instead of dropping items', async () => {
      const service = await load();
      issueRows.push({ id: 'large', identifier: 'CALC-8', projectId: project.id, title: 'Large', status: 'todo', labels: [], assignedHuman: 'user-1',
        subtasks: Array.from({ length: 21 }, (_, i) => ({ id: `pm-${i}`, title: `Criterion ${i}`, completed: false })) });
      const [result] = await service.startProjectBuildBatch(request('large'));
      expect(result).toMatchObject({ status: 'blocked', reason: expect.stringMatching(/Split it into smaller tasks/) });
      expect(plannerCreatePlan).not.toHaveBeenCalled();
      expect(reservePlanning).not.toHaveBeenCalled();
    });

    it('gives the planner the approved requirements and exclusions', async () => {
      const service = await load();
      const { featureSpecSourceHash } = await import('./featureSpecContract.js');
      const issue = { id: 'issue-9', identifier: 'CALC-9', projectId: project.id, title: 'Keyboard input', description: 'Type numbers.', status: 'todo', labels: [], assignedHuman: 'user-1' };
      issueRows.push(issue);
      featureSpecRows.set(issue.id, { issueId: issue.id, version: 2, status: 'approved', spec, sourceHash: featureSpecSourceHash(issue), updatedBy: 'user-1', updatedAt: 'now' });

      await service.startProjectBuildBatch(request(issue.id));

      expect(plannerCreatePlan).toHaveBeenCalledWith(expect.objectContaining({
        approvedSpec: expect.objectContaining({
          requirements: [{ id: 'REQ-1', description: 'Digits typed on the keyboard appear in the display. Acceptance: (1) Typing 7 shows 7.' }],
          exclusions: ['No scientific functions.'],
          brief: expect.stringContaining('Type a sum')
        })
      }));
    });

    it('ignores a draft spec and stops before planning when the approved spec is stale', async () => {
      const service = await load();
      const draft = { id: 'issue-10', identifier: 'CALC-10', projectId: project.id, title: 'Keyboard input', description: 'Type numbers.', status: 'todo', labels: [], assignedHuman: 'user-1' };
      const stale = { ...draft, id: 'issue-11', identifier: 'CALC-11', description: 'Type numbers and letters.' };
      issueRows.push(draft, stale);
      featureSpecRows.set(draft.id, { issueId: draft.id, version: 1, status: 'draft', spec, sourceHash: 'x', updatedBy: 'user-1', updatedAt: 'now' });
      featureSpecRows.set(stale.id, { issueId: stale.id, version: 2, status: 'approved', spec, sourceHash: 'approved-against-older-text', updatedBy: 'user-1', updatedAt: 'now' });

      await service.startProjectBuildBatch(request(draft.id));
      expect(plannerCreatePlan).toHaveBeenLastCalledWith(expect.objectContaining({ approvedSpec: undefined }));

      plannerCreatePlan.mockClear();
      const [blocked] = await service.startProjectBuildBatch(request(stale.id));
      expect(blocked).toMatchObject({ status: 'blocked', reason: expect.stringMatching(/changed after its feature spec was approved/) });
      expect(plannerCreatePlan).not.toHaveBeenCalled();
    });
  });


  it.each([
    ['belongs to another project', { projectId: 'project-other', status: 'todo' }, /not part of this project/],
    ['has not reached this desktop', null, /not on this desktop yet\. Refresh the board/],
    ['is already done', { projectId: project.id, status: 'done' }, /already done/],
    ['is not assigned to anyone', { projectId: project.id, status: 'todo' }, /not assigned to anyone/],
    ['is assigned to someone else', { projectId: project.id, status: 'todo', assignedHuman: 'ana' }, /assigned to ana/]
  ])('refuses to build an issue that %s before planning', async (_label, issue, reason) => {
    const service = await load();
    if (issue) issueRows.push({ id: 'issue-8', identifier: 'CALC-8', title: 'Other', labels: [], ...issue });
    const [result] = await service.startProjectBuildBatch({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id,
      threadId: 'thread-issue',
      messageId: `message-${crypto.randomUUID()}`,
      content: '/build Other',
      repositories: [selectedRepo],
      issueId: 'issue-8'
    });

    expect(result).toMatchObject({ status: 'blocked', reason: expect.stringMatching(reason) });
    expect(reservePlanning).not.toHaveBeenCalled();
    expect(plannerCreatePlan).not.toHaveBeenCalled();
    expect(startOrchestration).not.toHaveBeenCalled();
  });

  it('uses a live runtime model when the planning agent intentionally has no pinned model', async () => {
    const service = await load(true, undefined, [{ id: 'codex', provider: 'OpenAI', status: 'online', models: ['gpt-default'] }], '');
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id,
      threadId: 'thread-1',
      messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a full stack calculator.',
      requestedRepository: selectedRepo
    });

    expect(result.status).toBe('plan_ready');
    expect(plannerCreatePlan).toHaveBeenCalledWith(expect.objectContaining({
      planner: expect.objectContaining({ modelName: 'gpt-default' }),
      projectContext: expect.stringContaining('Project: Keep the interface accessible.')
    }));
  });

  it('falls back to another planning-capable project agent when the Orchestrator has no usable model', async () => {
    const roster = [
      { ...agents[0], role: 'Orchestrator Agent', modelName: '' },
      agents[1],
      { ...agents[2], role: 'Architecture Agent', modelName: 'architecture-model' }
    ];
    const service = await load(true, undefined, [], undefined, roster);
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'thread-1', messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a full stack calculator.', requestedRepository: selectedRepo
    });

    expect(result.status).toBe('plan_ready');
    expect(plannerCreatePlan).toHaveBeenCalledWith(expect.objectContaining({
      planner: expect.objectContaining({ id: 'agent-3', role: 'Architecture Agent', modelName: 'architecture-model' })
    }));
  });

  it('explains missing planner models before creating a task or reserving a workspace', async () => {
    const roster = agents.map(agent => ({ ...agent, modelName: '' }));
    const service = await load(true, undefined, [], undefined, roster);
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'thread-1', messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a full stack calculator.', requestedRepository: selectedRepo
    });

    expect(result).toMatchObject({ status: 'blocked', reason: expect.stringContaining('No model is available') });
    expect(reservePlanning).not.toHaveBeenCalled();
    expect(createdIssue).not.toHaveBeenCalled();
    expect(plannerCreatePlan).not.toHaveBeenCalled();
  });

  it('rejects oversized ground rules before making a plan or reserving a workspace', async () => {
    const service = await load(true, undefined, [], undefined, agents, 'x'.repeat(8_001));
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'thread-1', messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a full stack calculator.', requestedRepository: selectedRepo
    });

    expect(result).toMatchObject({ status: 'blocked', reason: expect.stringContaining('8,000 characters') });
    expect(reservePlanning).not.toHaveBeenCalled();
    expect(createdIssue).not.toHaveBeenCalled();
    expect(plannerCreatePlan).not.toHaveBeenCalled();
  });

  it('reconciles a clean planning reservation from a stopped daemon before starting a new build', async () => {
    let reservation: any;
    const service = await load(true, (root: string) => {
      reservation = {
        runId: 'orchestration-old', repository: selectedRepo, requestKey: 'old-request',
        requestFingerprint: 'old-fingerprint', branchName: 'alpha/orchestration/old',
        baseCommit: 'a'.repeat(40), worktreePath: path.join(root, '_runs', project.id, 'orchestration-old'),
        ownerSessionId: 'old-session', createdAt: '2026-10-17T00:00:00.000Z'
      };
      fs.mkdirSync(reservation.worktreePath, { recursive: true });
      return reservation;
    });
    const input = {
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id,
      threadId: 'thread-1',
      messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a calculator with keyboard support.',
      requestedRepository: selectedRepo
    };

    const result = await service.startProjectBuild(input);

    expect(result.status).toBe('plan_ready');
    expect(removeWorktree).toHaveBeenCalledWith(checkoutDir, reservation.worktreePath);
    expect(fs.existsSync(reservation.worktreePath)).toBe(false);
    expect(releasePlanning).toHaveBeenCalledWith('old-request', 'old-fingerprint', 'old-session');
    expect(reservePlanning).toHaveBeenCalledTimes(1);
    expect(startOrchestration).toHaveBeenCalledTimes(1);
  });

  it('persists a reviewable recovery instead of removing a changed stale planning worktree', async () => {
    let reservation: any;
    const service = await load(true, (root: string) => {
      reservation = {
        runId: 'orchestration-old', repository: selectedRepo, requestKey: 'old-request',
        requestFingerprint: 'old-fingerprint', branchName: 'alpha/orchestration/old',
        baseCommit: 'a'.repeat(40), worktreePath: path.join(root, '_runs', project.id, 'orchestration-old'),
        ownerSessionId: 'old-session', createdAt: '2026-10-17T00:00:00.000Z', clean: false
      };
      fs.mkdirSync(reservation.worktreePath, { recursive: true });
      return reservation;
    });
    const result = await service.startProjectBuild({
      context: { workspaceId: 'workspace-1', userId: 'user-1', role: 'pm' } as any,
      projectId: project.id, threadId: 'thread-1', messageId: `message-${crypto.randomUUID()}`,
      content: 'Build a calculator with keyboard support.', requestedRepository: selectedRepo
    });

    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('preserved');
    expect(result.reason).toContain('Review');
    expect(fs.existsSync(reservation.worktreePath)).toBe(true);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(recordPlanningRecovery).toHaveBeenCalledWith(expect.objectContaining({
      projectId: project.id, state: 'needs_review', reservation: expect.objectContaining({ runId: reservation.runId })
    }));
    expect(reservePlanning).not.toHaveBeenCalled();
  });
});

describe('codebases a board-card build must touch', () => {
  it('counts a codebase as named only when the request mentions it', async () => {
    const { mentionsRepository } = await import('./projectBuildOrchestrator.js');
    expect(mentionsRepository('Do all remaining tasks', 'org/project-a-be')).toBe(false);
    expect(mentionsRepository('Add the API in project-a-be too', 'org/project-a-be')).toBe(true);
    expect(mentionsRepository('Build in org/project-a-fe', 'org/project-a-fe')).toBe(true);
    expect(mentionsRepository('Only touch project-a-fe-legacy', 'org/project-a-fe')).toBe(false);
  });
});

