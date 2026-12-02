import crypto from 'node:crypto';
import { canonicalRepository } from '../utils/repositoryName.js';
import fs from 'node:fs';
import path from 'node:path';
import type { Agent, PrototypeRun, Project } from '../models/index.js';
import { agentReadiness } from './agentReadiness.js';
import { resolveAgentLogged } from './personaService.js';
import { allowAttachedWorkspace, projectRunWorkspacePath, resolveProjectWorkspace, type ProjectWorkspace } from './workspaceService.js';
import { OrchestrationService, type OrchestrationExecutor, type OrchestrationLaunchReceipt, type OrchestrationLaunchRequest, type PreparedOrchestrationTask } from './orchestrationService.js';
import { runWithWorkspace } from './workspaceContext.js';
import { SQLiteService, sqliteService } from './sqliteService.js';
import { runnerService, type StartRunParams } from './runnerService.js';
import { reserveTicketExecution as reserveTicketExecutionDefault, stopTicketExecution as stopTicketExecutionDefault,
  type TicketExecutionHandle } from './ticketExecutionRelay.js';
import { addBranchWorktree, fetchRemoteBranch, getCurrentBranch, getHeadCommit, isGitRepo, isGitWorkingTreeClean, remoteHasDevBranch } from '../utils/gitUtils.js';
import { roleCanOwnSavedTask } from './orchestrationContract.js';
import { authorizedRepositoriesForRun, repositoryWorkspaceForRun } from './orchestrationWorkspace.js';
import { checkpointRef, ensureBuildWorktree, latestCheckpointCommit, type CheckpointRemote } from './orchestrationCheckpoints.js';
import { githubCheckpointRemote } from './orchestrationCheckpointRemote.js';
import type { OrchestrationSnapshot } from './orchestrationStateMachine.js';
import { logError, logInfo } from '../utils/logger.js';
import { preserveAndRestoreWorktree, worktreeChangesHash, type PreservedWorktreeChanges } from './orchestrationWorktreeRecovery.js';
import { contractFileForTask, renderApiContract, sameContractText } from './orchestrationApiContract.js';

/**
 * Put the generated API contract into the working copy before a task that owns it starts, so the
 * specialist builds to the same file the other repository has. Written only when it is missing or
 * differs; once a task commits it, later tasks find it unchanged.
 */
export function writeSharedApiContract(snapshot: OrchestrationSnapshot, taskId: string, workingDir: string): void {
  const contract = snapshot.run.plan?.apiContract;
  if (!contract) return;
  const task = snapshot.tasks?.find(item => item.id === taskId);
  const relative = task && contractFileForTask(contract, task, snapshot.run.repository);
  if (!relative) return;
  const target = path.resolve(workingDir, relative);
  if (!target.startsWith(path.resolve(workingDir) + path.sep)) throw new Error('The API contract path leaves the task working copy.');
  const content = renderApiContract(contract);
  if (fs.existsSync(target) && sameContractText(fs.readFileSync(target, 'utf8'), content)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

export interface RunnerEvents {
  on(event: 'run_completed' | 'run_failed' | 'run_cancelled', listener: (run: PrototypeRun) => void): unknown;
  startRun(params: StartRunParams): Promise<PrototypeRun>;
  cancelRun?(runId: string): Promise<void>;
}
type OrchestrationResultHandlers = Pick<
  OrchestrationService,
  'handleRunnerCompleted' | 'handleRunnerFailed' | 'handleRunnerCancelled'
>;

interface AdapterDependencies {
  store?: SQLiteService;
  runner?: RunnerEvents;
  resolveWorkspace?: (project: Project, repository: string) => ProjectWorkspace | null;
  allowWorkspace?: typeof allowAttachedWorkspace;
  worktreePathFor?: typeof projectRunWorkspacePath;
  isPathAllowed?: (workingDir: string) => boolean;
  resolvePersona?: typeof resolveAgentLogged;
  readinessFor?: typeof agentReadiness;
  reserveTicketExecution?: (input: Parameters<typeof reserveTicketExecutionDefault>[0]) => Promise<TicketExecutionHandle | null>;
  stopTicketExecution?: (handle: TicketExecutionHandle) => Promise<void>;
  checkpointRemote?: CheckpointRemote;
}

const normalizeRepository = canonicalRepository;

export function orchestrationBranchName(runId: string): string {
  const suffix = runId.replace(/[^a-zA-Z0-9]/g, '').slice(-20).toLowerCase();
  if (!suffix) throw new Error('The orchestration run has no safe branch identity.');
  return `alpha/orchestration/${suffix}`;
}

export class OrchestrationRunnerAdapter implements OrchestrationExecutor {
  private readonly store: SQLiteService;
  private readonly runner: RunnerEvents;
  private readonly resolveWorkspace: (project: Project, repository: string) => ProjectWorkspace | null;
  private readonly allowWorkspace: typeof allowAttachedWorkspace;
  private readonly worktreePathFor: typeof projectRunWorkspacePath;
  private readonly isPathAllowed: (workingDir: string) => boolean;
  private readonly resolvePersona: typeof resolveAgentLogged;
  private readonly readinessFor: typeof agentReadiness;
  private readonly reserveTicketExecution: NonNullable<AdapterDependencies['reserveTicketExecution']>;
  private readonly stopTicketExecution: NonNullable<AdapterDependencies['stopTicketExecution']>;
  private readonly checkpointRemote: CheckpointRemote;
  private resultHandlers?: OrchestrationResultHandlers;
  private eventHandlersAttached = false;

  constructor(dependencies: AdapterDependencies = {}) {
    this.store = dependencies.store ?? sqliteService;
    this.runner = dependencies.runner ?? runnerService;
    this.resolveWorkspace = dependencies.resolveWorkspace ?? resolveProjectWorkspace;
    this.allowWorkspace = dependencies.allowWorkspace ?? allowAttachedWorkspace;
    this.worktreePathFor = dependencies.worktreePathFor ?? projectRunWorkspacePath;
    this.isPathAllowed = dependencies.isPathAllowed ?? (workingDir => this.store.isPathAllowed(workingDir));
    this.resolvePersona = dependencies.resolvePersona ?? resolveAgentLogged;
    this.readinessFor = dependencies.readinessFor ?? agentReadiness;
    this.reserveTicketExecution = dependencies.reserveTicketExecution ?? reserveTicketExecutionDefault;
    this.stopTicketExecution = dependencies.stopTicketExecution ?? stopTicketExecutionDefault;
    this.checkpointRemote = dependencies.checkpointRemote ?? githubCheckpointRemote;
  }

  /**
   * Repair or rebuild every working copy of a build before it plans a milestone or
   * resumes, so a re-cloned project folder is recovered from the saved checkpoints
   * instead of failing every retry with "not a git repository".
   */
  async ensureWorkspaces(snapshot: OrchestrationSnapshot): Promise<void> {
    return runWithWorkspace(snapshot.run.workspaceId, async () => {
      const project = this.store.getProjects().find(candidate => candidate.id === snapshot.run.projectId);
      if (!project) throw new Error('The build project is unavailable in this workspace.');
      for (const repositoryName of authorizedRepositoriesForRun(snapshot.run)) {
        const workspace = repositoryWorkspaceForRun(snapshot.run, repositoryName);
        // No checkpoint yet means no working copy was created yet: nothing to protect.
        if (!workspace?.baseCommit || !workspace.branchName) continue;
        const repository = this.resolveWorkspace(project, workspace.repository);
        if (!repository || !fs.existsSync(repository.dir) || !(await isGitRepo(repository.dir))) {
          throw new Error(`The ${workspace.repository} checkout is unavailable on this executor. Reconnect the project repository before retrying.`);
        }
        const result = await ensureBuildWorktree({
          checkoutDir: repository.dir,
          worktreePath: workspace.worktreePath,
          branchName: workspace.branchName,
          repository: workspace.repository,
          expectedCommit: latestCheckpointCommit(snapshot, workspace.repository, workspace.baseCommit),
          runId: snapshot.run.id,
          remote: this.checkpointRemote
        });
        if (result.status !== 'connected') {
          logInfo(`${snapshot.run.id}: ${result.status} the ${workspace.repository} working copy` +
            (result.status === 'rebuilt' ? ` at ${result.commit.slice(0, 7)}${result.preservedFolder ? `; the old folder is at ${result.preservedFolder}` : ''}` : ''));
        }
      }
    });
  }

  /** Back up an accepted checkpoint to GitHub, so losing the project folder cannot lose the work. */
  async checkpoint(snapshot: OrchestrationSnapshot, attemptId: string): Promise<void> {
    await runWithWorkspace(snapshot.run.workspaceId, async () => {
      const attempt = snapshot.attempts.find(item => item.id === attemptId);
      const task = attempt && snapshot.tasks.find(item => item.id === attempt.taskId);
      if (!attempt?.resultCommit || !task) return;
      const workspace = repositoryWorkspaceForRun(snapshot.run, task.repository ?? snapshot.run.repository);
      if (!workspace?.branchName) return;
      const project = this.store.getProjects().find(candidate => candidate.id === snapshot.run.projectId);
      // The checkout supplies the commits; the push itself runs in an isolated repository
      // (see withIsolatedRepository), because agents can write the config it shares.
      const checkout = project && this.resolveWorkspace(project, workspace.repository);
      if (!checkout || !fs.existsSync(checkout.dir) || !(await isGitRepo(checkout.dir))) return;
      const ownerRepo = workspace.repository.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/$/, '');
      await this.checkpointRemote.push(path.resolve(checkout.dir), ownerRepo, attempt.resultCommit, checkpointRef(workspace.branchName));
    });
  }

  attachResultHandlers(handlers: OrchestrationResultHandlers): void {
    this.resultHandlers = handlers;
    if (this.eventHandlersAttached) return;
    this.eventHandlersAttached = true;
    this.runner.on('run_completed', (run: PrototypeRun) => {
      if (!run.orchestrationRunId || !this.resultHandlers) return;
      void this.resultHandlers.handleRunnerCompleted(run).catch(error => logError('Orchestration result submission failed:', error));
    });
    this.runner.on('run_failed', (run: PrototypeRun) => {
      if (!run.orchestrationRunId || !this.resultHandlers) return;
      void this.resultHandlers.handleRunnerFailed(run).catch(error => logError('Orchestration task failure update failed:', error));
    });
    this.runner.on('run_cancelled', (run: PrototypeRun) => {
      if (!run.orchestrationRunId || !this.resultHandlers) return;
      void this.resultHandlers.handleRunnerCancelled(run).catch(error => logError('Orchestration task cancellation update failed:', error));
    });
  }

  async prepare(request: OrchestrationLaunchRequest): Promise<PreparedOrchestrationTask> {
    return runWithWorkspace(request.workspaceId, async () => {
      const { project, issue, agent } = this.loadEntities(request);
      const readiness = this.readinessFor(agent, this.store.getRuntimes());
      if (readiness.status !== 'ready') {
        throw new Error(`${agent.name} is not ready: ${readiness.detail}${readiness.command ? ` Run “${readiness.command}” and retry.` : ''}`);
      }
      const persona = this.resolvePersona(agent, { projectKey: project.key, includeToolPolicy: false });
      const roleVersion = this.store.getOrchestrationSnapshot(request.runId)?.run.plan?.roleContractVersion;
      if (!roleCanOwnSavedTask(request.taskKind, persona.role, roleVersion)) {
        throw new Error(`${persona.role} in the current persona file cannot own the assigned ${request.taskKind} task. Update the plan or persona before retrying.`);
      }
      const snapshot = this.store.getOrchestrationSnapshot(request.runId);
      const repositoryWorkspace = snapshot && repositoryWorkspaceForRun(snapshot.run, request.repository);
      if (!repositoryWorkspace || normalizeRepository(request.repository) !== normalizeRepository(repositoryWorkspace.repository)) {
        throw new Error('The task names a codebase that was not selected for this orchestrated product build.');
      }
      if (normalizeRepository(issue.githubRepo) !== normalizeRepository(snapshot!.run.repository) &&
          !(snapshot!.run.repositoryWorkspaces ?? []).some(item => normalizeRepository(item.repository) === normalizeRepository(request.repository))) {
        throw new Error('The build task no longer matches a codebase authorized for this orchestration run.');
      }

      const repository = this.resolveWorkspace(project, request.repository);
      if (!repository || !fs.existsSync(repository.dir) || !(await isGitRepo(repository.dir))) {
        throw new Error(`The ${request.repository} checkout is unavailable on this executor. Reconnect the project repository before retrying.`);
      }
      this.allowWorkspace(repository, project.name);

      const expectedBranch = repositoryWorkspace.branchName || orchestrationBranchName(request.runId);
      if (request.branchName && request.branchName !== expectedBranch) {
        throw new Error('The orchestration run branch does not match its deterministic run identity.');
      }
      const branchName = expectedBranch;
      const workingDir = path.resolve(repositoryWorkspace.worktreePath);
      if (request.workingDir && path.resolve(request.workingDir) !== workingDir) {
        throw new Error('The task workspace does not match its selected codebase.');
      }
      let baseRef = request.baseRef ?? repositoryWorkspace.baseRef ?? 'HEAD';
      let preserved: PreservedWorktreeChanges | undefined;
      let resumedWorktreeHash: string | undefined;
      if (repositoryWorkspace.baseCommit) {
        // A recorded working copy must still belong to the project checkout. When the
        // project folder was re-cloned, rebuild it at its last checkpoint before any check below.
        await ensureBuildWorktree({
          checkoutDir: repository.dir,
          worktreePath: workingDir,
          branchName,
          repository: request.repository,
          expectedCommit: latestCheckpointCommit(snapshot!, request.repository, repositoryWorkspace.baseCommit),
          runId: request.runId,
          remote: this.checkpointRemote
        });
      }
      if (fs.existsSync(workingDir)) {
        if (!(await isGitRepo(workingDir))) {
          throw new Error('The orchestration worktree path exists but is not a Git worktree. Preserve it for recovery and inspect it before retrying.');
        }
        const currentBranch = await getCurrentBranch(workingDir);
        if (currentBranch !== branchName) {
          throw new Error(`The existing orchestration worktree is on ${currentBranch}; expected ${branchName}. Preserve it for recovery.`);
        }
        if (!(await isGitWorkingTreeClean(workingDir))) {
          // Dispatch happens only while no specialist is active in this repository (tasks side by
          // side always use different ones), so these changes are the leftovers of a stopped
          // attempt: save them aside and start from the checkpoint.
          const sameRepository = (taskId: string) => normalizeRepository(snapshot!.tasks.find(task => task.id === taskId)?.repository ?? snapshot!.run.repository) === normalizeRepository(request.repository);
          const besideRunningTasks = Boolean(snapshot!.run.currentTaskId);
          if (snapshot!.attempts.some(attempt => ['starting', 'running', 'submitted'].includes(attempt.status) &&
              (!besideRunningTasks || sameRepository(attempt.taskId)))) {
            throw new Error('The previous task left uncheckpointed changes. Preserve the worktree and reconcile those changes before dispatching another task.');
          }
          const previous = [...snapshot!.attempts].reverse().find(attempt => attempt.taskId === request.taskId);
          const sameTaskRetry = request.attemptNumber > 1 && previous && ['failed', 'rejected', 'cancelled'].includes(previous.status);
          if (sameTaskRetry) resumedWorktreeHash = await worktreeChangesHash(workingDir);
          preserved = await preserveAndRestoreWorktree({ worktree: workingDir, runId: request.runId, label: request.taskId, keepChanges: Boolean(sameTaskRetry) });
          if (resumedWorktreeHash && resumedWorktreeHash !== await worktreeChangesHash(workingDir)) {
            throw new Error('The saved task edits changed while recovery was being prepared. Review them before retrying.');
          }
          if (preserved) logInfo(`${request.runId}: saved a stopped attempt's leftover changes to ${preserved.folder} before ${request.taskId} starts`);
        }
        if (request.attemptNumber === 1) {
          // Attempt numbers belong to tasks, not the build. A new specialist
          // starts from the last accepted checkpoint in its own repository.
          const latestAccepted = [...snapshot!.attempts].reverse().find(attempt => {
            const task = snapshot!.tasks.find(item => item.id === attempt.taskId);
            return attempt.status === 'accepted' && task &&
              normalizeRepository(task.repository ?? snapshot!.run.repository) === normalizeRepository(request.repository);
          });
          const expectedCommit = latestAccepted?.resultCommit ?? repositoryWorkspace.baseCommit;
          if (expectedCommit && await getHeadCommit(workingDir) !== expectedCommit) {
            throw new Error(latestAccepted
              ? 'The handoff worktree no longer matches its latest accepted checkpoint. Preserve it and reconcile the build before retrying.'
              : 'The planning worktree no longer matches its recorded base commit. Preserve it and reconcile the build before retrying.');
          }
        } else {
          const latestTaskCheckpoint = [...snapshot!.attempts].reverse().find(attempt =>
            attempt.taskId === request.taskId && attempt.resultCommit &&
            ['accepted', 'failed', 'rejected', 'recovery_required'].includes(attempt.status));
          const latestAccepted = [...snapshot!.attempts].reverse().find(attempt => {
            const task = snapshot!.tasks.find(item => item.id === attempt.taskId);
            return attempt.status === 'accepted' && task &&
              normalizeRepository(task.repository ?? snapshot!.run.repository) === normalizeRepository(request.repository);
          });
          const expectedCommit = latestTaskCheckpoint?.resultCommit ?? latestAccepted?.resultCommit ?? repositoryWorkspace.baseCommit;
          if (expectedCommit && await getHeadCommit(workingDir) !== expectedCommit) {
            throw new Error('The retry worktree no longer matches its latest saved checkpoint. Preserve the branch and reconcile it before dispatching another specialist attempt.');
          }
        }
      } else {
        if (repositoryWorkspace.baseCommit) {
          throw new Error('The persisted orchestration worktree is missing. Do not rebuild it from a different base; reconcile the saved checkpoint first.');
        }
        if (!request.baseRef && !repositoryWorkspace.baseCommit && await remoteHasDevBranch(repository.dir)) baseRef = await fetchRemoteBranch(repository.dir, 'dev');
        await addBranchWorktree(repository.dir, workingDir, branchName, baseRef);
      }

      writeSharedApiContract(snapshot!, request.taskId, workingDir);
      const startingCommit = await getHeadCommit(workingDir);
      const taskPackageHash = crypto.createHash('sha256')
        .update(JSON.stringify(request.taskPackage))
        .digest('hex');
      return {
        startingCommit,
        personaHash: persona.personaHash,
        modelProvider: persona.modelProvider,
        modelName: persona.modelName,
        branchName,
        workingDir,
        contextManifest: {
          packageVersion: request.taskPackage.packageVersion,
          reportSchemaVersion: request.taskPackage.reportSchemaVersion,
          taskPackageHash,
          // Which repository memory this attempt was given, for the Build tab and later questions.
          repositoryMemory: request.taskPackage.repositoryMemorySources ?? [],
          personaHash: persona.personaHash,
          modelProvider: persona.modelProvider,
          modelName: persona.modelName,
          branchName,
          baseRef,
          baseCommit: repositoryWorkspace.baseCommit ?? request.baseCommit ?? startingCommit,
          startingCommit,
          workspacePathHash: crypto.createHash('sha256').update(path.resolve(workingDir)).digest('hex'),
          ...(resumedWorktreeHash ? { resumedWorktreeHash } : {}),
          ...(preserved ? { preservedLeftovers: { folder: preserved.folder, trackedChanges: Boolean(preserved.patchFile), movedPaths: preserved.movedPaths.slice(0, 20) } } : {})
        }
      };
    });
  }

  async launch(request: OrchestrationLaunchRequest): Promise<OrchestrationLaunchReceipt> {
    return runWithWorkspace(request.workspaceId, async () => {
      const { issue, agent, project } = this.loadEntities(request);
      const snapshot = this.store.getOrchestrationSnapshot(request.runId);
      const repositoryWorkspace = snapshot && repositoryWorkspaceForRun(snapshot.run, request.repository);
      if (!snapshot || !repositoryWorkspace) throw new Error('The task repository is not authorized by this build plan.');
      const expectedWorktree = path.resolve(repositoryWorkspace.worktreePath);
      const workingDir = path.resolve(request.workingDir ?? '');
      const expectedBranch = repositoryWorkspace.branchName || orchestrationBranchName(request.runId);
      if (!workingDir || workingDir !== expectedWorktree || request.branchName !== expectedBranch) {
        throw new Error('The task executor received a workspace or branch outside the run-scoped allocation.');
      }
      if (!this.isPathAllowed(workingDir) || !(await isGitRepo(workingDir))) {
        throw new Error('The orchestration worktree is outside Alpha’s approved workspace or is no longer a Git checkout.');
      }

      const prototypeRunId = `run-${request.attemptId}`;
      const ticketExecution = await this.reserveTicketExecution({
        workspaceId: request.workspaceId,
        issueId: issue.id,
        projectId: project.id,
        runId: prototypeRunId,
        executor: { kind: 'agent', id: agent.id },
      });
      const task = request.taskPackage.task;
      const plan = [
        `Orchestration plan version ${request.planVersion}.`,
        `Complete only task ${task.id}: ${task.title}.`,
        `Task package version ${request.taskPackage.packageVersion}.`
      ];
      try {
        // Bind the durable attempt before queueing the process. A very fast CLI
        // completion can then never arrive before its parent task is known.
        this.store.bindOrchestrationAttempt({
          runId: request.runId,
          attemptId: request.attemptId,
          prototypeRunId,
          actorId: 'orchestrator'
        });
        await this.runner.startRun({
          runId: prototypeRunId,
          issueId: issue.id,
          agentId: agent.id,
          plan,
          workspaceId: request.workspaceId,
          workingDir,
          ...(ticketExecution ? { ticketExecution } : {}),
          orchestration: {
            orchestrationRunId: request.runId,
            taskId: request.taskId,
            attemptId: request.attemptId,
            branchName: expectedBranch,
            baseRef: repositoryWorkspace.baseRef,
            baseCommit: repositoryWorkspace.baseCommit,
            planVersion: request.planVersion,
            taskPackage: request.taskPackage,
            ...(typeof request.contextManifest.resumedWorktreeHash === 'string' ? { resumedWorktreeHash: request.contextManifest.resumedWorktreeHash } : {}),
            personaHash: request.personaHash ?? '',
            modelProvider: request.modelProvider ?? '',
            modelName: request.modelName ?? ''
          }
        });
      } catch (error) {
        if (ticketExecution) {
          try { await this.stopTicketExecution(ticketExecution); }
          catch (releaseError) { logError(`Could not release ticket execution ${ticketExecution.claimId}:`, releaseError); }
        }
        throw error;
      }
      return { prototypeRunId };
    });
  }

  async cancel(prototypeRunId: string): Promise<void> {
    if (!this.runner.cancelRun) throw new Error('The configured task runner cannot stop an active process safely.');
    await this.runner.cancelRun(prototypeRunId);
  }

  private loadEntities(request: OrchestrationLaunchRequest): { project: Project; issue: ReturnType<SQLiteService['getIssues']>[number]; agent: Agent } {
    const issue = this.store.getIssues().find(candidate => candidate.id === request.issueId);
    if (!issue || issue.projectId !== request.projectId) throw new Error('The build task is unavailable or no longer belongs to the requested project.');
    const project = this.store.getProjects().find(candidate => candidate.id === request.projectId);
    if (!project) throw new Error('The build project is unavailable in this workspace.');
    const agent = this.store.getAgents().find(candidate => candidate.id === request.ownerAgentId && !candidate.isArchived);
    if (!agent) throw new Error('The task owner is unavailable or archived. Choose an eligible specialist before retrying.');
    return { issue, project, agent };
  }
}
