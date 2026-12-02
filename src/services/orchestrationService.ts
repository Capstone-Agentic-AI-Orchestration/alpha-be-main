import { createHash, randomUUID } from 'node:crypto';
import { isImplementationTask } from './agentRoleContracts.js';
import { canonicalRepository, sameRepository } from '../utils/repositoryName.js';
import type { DependencyAuditSpec, DependencyAuditEvidence } from './dependencyAuditContract.js';
import fs from 'node:fs';
import path from 'node:path';
import type { Agent, PrototypeRun } from '../models/index.js';
import {
  ORCHESTRATION_AGENT_REPORT_SCHEMA_VERSION,
  ensureTaskAssignmentReasons,
  parseOrchestrationPlan,
  type OrchestrationPlan,
  type PlanValidationIssue,
  type OrchestrationRequiredCheck,
  type OrchestrationTaskKind
} from './orchestrationContract.js';
import { parseAgentReport } from './orchestrationAgentReport.js';
import { readSubmittedReport } from './taskReportFile.js';
export { parseAgentReport } from './orchestrationAgentReport.js';
import { initialTaskRecords, selectNextReadyTask, allRequiredTasksAccepted, activeTaskIds, isActiveTask, type OrchestrationPublicationRecord, type OrchestrationSnapshot } from './orchestrationStateMachine.js';
import { dispatchableTasks, stoppedRequiredTask } from './orchestrationParallelism.js';
import { contractFileForTask } from './orchestrationApiContract.js';
import { SQLiteService } from './sqliteService.js';
import { agentProductPicture, storeProductPictureSource } from './productPictureSource.js';
import { runWithWorkspace } from './workspaceContext.js';
import { buildHumanReviewAmendment, type OrchestrationReviewAmendment } from './orchestrationReviewWorkflow.js';
import type { Milestone, MilestoneExpansion, PlanNextMilestone } from './orchestrationMilestonePlanner.js';
import { getCurrentBranch, getGitChangedPaths, getGitDiffNumstat, getGitDiffPatch, getGitFileAtCommit, getGitTrackedPathsAtCommit, getHeadCommit, isGitRepo, isGitWorkingTreeClean } from '../utils/gitUtils.js';
import { pathMatchesScope, scopeAllowsPath } from '../utils/pathScope.js';
import { rankRelatedFiles, type RankingAnchor } from './reviewSourceRanking.js';
import { buildTaskRequiredChecks } from './repositoryChecks.js';
import { assertOrchestrationApprovalCheckpointCurrent, getOrchestrationFinalValidationEvidence } from './orchestrationReviewService.js';
import { OrchestrationPublicationService } from './orchestrationPublication.js';
import { authorizedRepositoriesForRun, repositoryWorkspaceForRun, repositoryWorkspaceForTask } from './orchestrationWorkspace.js';
import { checkNewRunPlan, checkRunPlan } from './orchestrationRunChecks.js';
import { DomainRefusal } from './domainRefusal.js';
import { milestoneDecisionAbout } from './milestoneDecisions.js';
import { memorySources, readMemoryAtCommit, renderProjectMemory } from './repositoryMemory.js';
import { preserveAndRestoreWorktree, worktreeChangesHash } from './orchestrationWorktreeRecovery.js';
import { clearCheckpointByproducts } from './runByproducts.js';
import { isBuildWorkspaceLost, latestCheckpointCommit, taskChangeBaseline } from './orchestrationCheckpoints.js';
import { logError } from '../utils/logger.js';
import {
  ALPHA_ORCHESTRATION_MAX_BUILD_AGE_MS,
  ALPHA_ORCHESTRATION_MAX_COST_USD,
  ALPHA_ORCHESTRATION_MAX_TOKENS,
  ALPHA_MAX_CONCURRENT_TASKS
} from '../config/env.js';
import { AUTO_REPAIR_ATTEMPT_LIMIT, MAX_REPAIR_ATTEMPTS_PER_EPISODE, MAX_RECOVERY_GUIDANCE_CHARS, MAX_REPORT_FORMAT_CORRECTIONS, hasRepeatedRecoveryFailure, reportFormatCorrectionCount, safeRecoveryGuidance, safeRecoverySummary, workAttemptCount, totalWorkAttemptCount } from './orchestrationRecoveryPolicy.js';
import { readableFailureContext, verificationFailureEvidence } from './verificationEvidence.js';

// The reviewer reads every accepted patch in one prompt, sent through stdin. 64 KiB
// stopped a first feature build on a starter project (72 KB of real code), so the
// budget allows about 64k tokens, well inside the context of the review models.
const MAX_REVIEW_CONTEXT_BYTES = 256 * 1024;
/**
 * Package-manager lockfiles: generated, often hundreds of kilobytes, and checked by Alpha's
 * own clean install before acceptance. A review reads their line counts, not their text;
 * otherwise one dependency change filled the review budget and stopped the build.
 */
const GENERATED_LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'];
const isGeneratedLockfile = (file: string) => GENERATED_LOCKFILES.includes(file.split(/[\\/]/).pop() ?? '');

/**
 * What a reviewer needs from an npm lockfile instead of its full text: each direct
 * dependency's declared range beside the exact version the lockfile resolved, so the
 * manifest and lockfile can be compared. Undefined for other lockfile formats.
 */
export function summarizeNpmLockfile(text: string): string | undefined {
  let lock: any;
  try { lock = JSON.parse(text); } catch { return undefined; }
  const root = lock?.packages?.[''];
  if (!root || typeof root !== 'object') return undefined;
  const rows: string[] = [];
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    for (const [name, range] of Object.entries((root[group] ?? {}) as Record<string, string>)) {
      const resolved = lock.packages?.[`node_modules/${name}`]?.version ?? 'not resolved';
      rows.push(`${group} ${name}: declared ${range}, locked ${resolved}`);
    }
  }
  return [`lockfileVersion ${lock.lockfileVersion ?? 'unknown'}; root ${root.name ?? lock.name ?? '?'}@${root.version ?? lock.version ?? '?'}; ${Object.keys(lock.packages ?? {}).length - 1} locked packages`, ...rows].join('\n').slice(0, 6_000);
}

/**
 * How long a specialist launch may take before Alpha stops waiting for it.
 *
 * A launch only checks the worktree, records the process id and queues the run, so
 * it normally finishes in well under a second. Without a limit, a launch that never
 * returned held the build's lock and left its attempt at "starting" for good: the
 * chat showed the agent working while nothing ran, and every later action queued.
 */
function launchDeadlineMs(): number {
  const configured = Number(process.env.ALPHA_ORCHESTRATION_LAUNCH_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 120_000;
}
const MAX_REVIEW_SOURCE_CONTEXT_BYTES = 16 * 1024;
const MAX_REVIEW_SOURCE_FILES = 12;
const MAX_REVIEW_SOURCE_FILE_BYTES = 16 * 1024;
const REVIEW_SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|scss|less|json|md|ya?ml)$/i;
const SENSITIVE_REVIEW_PATH = /(?:^|\/)(?:\.env(?:\.|$)|secrets?(?:\/|\.|$)|credentials?(?:\/|\.|$)|private[-_]?key|id_rsa|id_ed25519)/i;
const NON_REPAIRABLE_AGENT_FAILURE = /\b(?:provider|429|rate.?limit|quota|network|connection|timed? ?out|credential|authentication|permission|access denied|eacces|eperm|enoent|eio|worktree|working tree|branch|checkpoint|workspace|runtime|not ready|executable|spawn|disk full|enospc|read.only file system|no such file or directory)\b/i;

/**
 * Turn common verification failures into instructions an implementation agent
 * can act on without waiting for a person to translate the log. The raw,
 * redacted failure is retained after the guidance so the repair remains
 * evidence-driven and auditable.
 */
export function repairGuidanceForFailure(failureReason: string): string {
  const evidence = safeRecoveryGuidance(failureReason);
  const normalized = failureReason.toLowerCase();
  let guidance = 'Inspect the failing verification output, repair the underlying cause within the assigned scope, and rerun the exact failed check before reporting success.';

  if (/incompatible react versions|react(?:-dom|-test-renderer)?.{0,80}(?:exact same|incompatible|version)/i.test(normalized)) {
    guidance = 'The verification output indicates incompatible React package versions. Inspect package.json and the lockfile, align react, react-dom, and react-test-renderer (when present) to one exact compatible version, regenerate the lockfile, then rerun the test and build. Do not skip or weaken the test.';
  } else if (/no test files found|no tests found|could not find any test files/i.test(normalized)) {
    guidance = 'The test runner found no tests. Add a focused smoke test for the implemented behavior, or correct the test script if the repository already contains tests. Do not make an empty test command pass silently.';
  } else if (/cannot find module|module not found|module_not_found/i.test(normalized)) {
    guidance = 'The test runner cannot resolve a module. Check the import path and package manifest, install only the required dependency, update the lockfile, and rerun the failed check.';
  } else if (/error ts\d+/i.test(normalized)) {
    guidance = 'TypeScript reported the type errors listed below. Fix each one at the file and line shown, without any, @ts-ignore or loosening tsconfig, then run typecheck and test with project_run_check before reporting.';
  } else if (/\b\d+:\d+ +error\b/.test(normalized) || normalized.includes('✖')) {
    guidance = 'ESLint reported the errors listed below. Fix each one at the file and line shown, following the rule named at the end of the line, without disabling rules or editing the lint configuration, then run lint with project_run_check before reporting.';
  }

  return `[orchestrator-repair] ${guidance} Failure evidence: ${evidence}`;
}

/**
 * Why a specialist run ended without a result, in words a person can act on.
 *
 * The reason used to be the last 4,000 characters of the run log, which on a long run is
 * the middle of a tool call: the chat showed "ool Call] Bash: {"command":…" and nothing
 * about what went wrong. The reason now leads with what happened and the agent's own last
 * update, then keeps a short, readable tail of the log for the repair attempt.
 */
export function describeRunnerFailure(run: Pick<PrototypeRun, 'activities' | 'testSummary'>, logs: readonly string[]): string {
  const activities = run.activities ?? [];
  const errors = activities.filter(item => item.kind === 'error').map(item => item.message ?? '');
  const ranOutOfTime = [...errors, ...logs.slice(-10)].some(line => /timed? ?out/i.test(line));
  const lastUpdate = [...activities].reverse().find(item => item.kind === 'assistant' && item.message?.trim() && !item.message.trim().startsWith('{'))?.message?.trim();
  const readable = logs.slice(-30).filter(line => !/^\s*\[Tool Result\]/i.test(line))
    .filter(line => line.trim() && !/(?:^|\[)T?ool Call\]|^\s*[{[]"|^\s*@'|"command"\s*:/.test(line))
    .map(line => line.length > 300 ? line.slice(0, 300) + '…' : line);
  const tail = readable.slice(-8).join('\n').slice(-1_200);
  const headline = ranOutOfTime
    ? 'The agent ran out of time before it submitted a result, so Alpha stopped it.'
    : errors.at(-1)?.replace(/^Run failed:\s*/i, 'The agent stopped before it submitted a result: ') ?? 'The agent stopped before it submitted a result.';
  return [
    headline,
    lastUpdate ? `Agent's last update: ${lastUpdate.length > 600 ? lastUpdate.slice(0, 600) + '…' : lastUpdate}` : '',
    tail ? `Recent output:\n${tail}` : run.testSummary ?? ''
  ].filter(Boolean).join('\n\n');
}

export interface OrchestrationLaunchRequest {
  runId: string;
  workspaceId: string;
  projectId: string;
  issueId: string;
  repository: string;
  planVersion: number;
  taskId: string;
  taskTitle: string;
  taskDescription: string;
  taskKind: OrchestrationTaskKind;
  ownerAgentId: string;
  attemptId: string;
  attemptNumber: number;
  taskPackage: OrchestrationTaskPackage;
  contextManifest: Record<string, unknown>;
  branchName?: string;
  workingDir?: string;
  baseRef?: string;
  baseCommit?: string;
  personaHash?: string;
  modelProvider?: string;
  modelName?: string;
}

/** Most planner-opened files one task is shown (see plannerReads). */
const MAX_PLANNER_READ_PATHS_PER_TASK = 60;

export interface OrchestrationTaskPackage {
  /** 7 added repository memory, 8 the product picture; saved older packages run without them. */
  packageVersion: 6 | 7 | 8;
  reportSchemaVersion: number;
  goal: string;
  projectContext: string;
  /**
   * The generated API contract file in this task's repository (orchestrationApiContract.ts). An
   * implementation task builds to it and must leave it unchanged; a review checks both sides use it.
   */
  sharedApiContract?: { path: string; role: 'build' | 'review' };
  /**
   * The team product picture (brief, board, chat requests, builds, recorded decisions, open
   * questions), read fresh when the task is dispatched, so a decision made during the build reaches
   * the next task. Internal only, like the whole package. Absent before version 8.
   */
  productPicture?: string;
  /**
   * The project's repository memory (AGENTS.md of each repository) as committed at
   * each repository's checkpoint when the task was prepared. Part of the package, so
   * the package hash covers it and an edit during the build cannot reach this task.
   */
  repositoryMemory?: string;
  /** Which file and commit each repository's memory came from. */
  repositoryMemorySources?: Array<{ repository: string; file: string; version?: string }>;
  /** Optional instructions selected for the originating chat message. */
  chatSkillIds?: string[];
  chatSkillGuidance?: string;
  exclusions: string[];
  task: {
    id: string;
    title: string;
    kind: OrchestrationTaskKind;
    dependencyAudit?: DependencyAuditSpec;
    repository: string;
    description: string;
    acceptanceCriteria: string[];
    requiredChecks: OrchestrationRequiredCheck[];
    scope: { includePaths: string[]; excludePaths: string[] };
  };
  requirements: Array<{ id: string; description: string }>;
  acceptedDependencies: Array<{
    taskId: string;
    taskKind: OrchestrationTaskKind;
    ownerAgentId: string;
    acceptedRevision: number;
    summary: string;
    resultCommit?: string;
    resultArtifactHash?: string;
    requirementCoverage: Array<{ requirementId: string; evidence: string }>;
    deliverables: Array<{ summary: string; paths: string[] }>;
    verificationStatus: 'passed' | 'failed' | 'skipped' | 'cancelled' | 'not_recorded';
    missingScripts: string[];
    observedChecks: Array<{ script: string; result: 'passed' | 'failed' | 'not_run' }>;
    changedPaths: string[];
    /** Files this dependency changed that an earlier accepted task delivered; reviewers check they were not weakened. */
    evolvedAcceptedPaths?: Array<{ path: string; ownerTaskId: string }>;
    dependencyAudits?: DependencyAuditEvidence[];
  }>;
  reviewInputs: Array<{
    taskId: string;
    title: string;
    repository: string;
    ownerAgentId: string;
    startingCommit: string;
    resultCommit: string;
    changedPaths: string[];
    diff: string;
    diffHash: string;
    /** Lockfiles changed by the task, summarized by line counts and left out of `diff`. */
    generatedFiles?: Array<{ path: string; additions: number; deletions: number; summary?: string }>;
    sourceFiles?: Array<{ path: string; content: string; contentHash: string }>;
    relatedFindings: Array<{
      findingId: string;
      title: string;
      severity: string;
      path?: string;
      evidence: string;
      instruction: string;
    }>;
  }>;
  corrections: string[];
  findingIds: string[];
  /**
   * Files this task's earlier attempts already changed, saved in the working copy the retry
   * continues. They are this task's work too: the report must list them as deliverables.
   */
  earlierAttemptChangedPaths?: string[];
  /**
   * Files in this task's repository that the Orchestrator opened while planning, as a place to
   * start reading. Context only: they do not widen the task's authorized paths.
   */
  plannerReadPaths?: string[];
  /** Explicit project-owner clarification for one bounded recovery retry. */
  developerGuidance?: string;
  /** Bounded, read-only retries used only to repair an invalid task report. */
  reportCorrection?: {
    validationErrors: string[];
    previousResponse: string;
    /** Original code-attempt base, retained so acceptance/review still inspect that patch. */
    startingCommit?: string;
  };
}

function taskExecutionAttemptCount(snapshot: OrchestrationSnapshot, taskId: string): number {
  return workAttemptCount(snapshot, taskId);
}

function contextDependencyIds(snapshot: OrchestrationSnapshot, taskId: string): Set<string> {
  const task = snapshot.tasks.find(item => item.id === taskId)!;
  const milestones = snapshot.run.plan.milestones ?? [];
  const index = milestones.findIndex(item => item.id === task.milestoneId);
  const previous = index > 0 ? milestones[index - 1].id : undefined;
  const checkpointTasks = previous ? snapshot.tasks.filter(item => item.milestoneId === previous && item.status === 'accepted').slice(-12) : [];
  return new Set([...task.dependsOn, ...checkpointTasks.map(item => item.id)]);
}

export interface PreparedOrchestrationTask {
  startingCommit?: string;
  personaHash?: string;
  modelProvider?: string;
  modelName?: string;
  contextManifest?: Record<string, unknown>;
  branchName?: string;
  workingDir?: string;
  baseRef?: string;
}

export interface OrchestrationLaunchReceipt {
  /** Existing prototype-run identity, used to reconcile real runner events. */
  prototypeRunId: string;
}

/** Execution boundary; tests use a fake, while M3 supplies the runner adapter. */
export interface OrchestrationExecutor {
  /** Prepare a bounded task workspace and persona snapshot before recording an attempt. */
  prepare?(request: OrchestrationLaunchRequest): Promise<PreparedOrchestrationTask>;
  launch(request: OrchestrationLaunchRequest): Promise<OrchestrationLaunchReceipt>;
  /** Stop a provider process when a concrete runner id is available. */
  cancel?(prototypeRunId: string): Promise<void>;
  /** Repair or rebuild the build's working copies from their checkpoints before planning or resuming. */
  ensureWorkspaces?(snapshot: OrchestrationSnapshot): Promise<void>;
  /** Back up an accepted checkpoint off this machine. Best effort: a failure never stops the build. */
  checkpoint?(snapshot: OrchestrationSnapshot, attemptId: string): Promise<void>;
}

export interface StartOrchestrationInput {
  workspaceId: string;
  projectId: string;
  issueId: string;
  repository: string;
  requestKey: string;
  /** Stable hash of the original user request and authorized scope. */
  requestFingerprint: string;
  createdBy: string;
  executorId: string;
  /** Stable identity reserved before planning so a retried request resumes it. */
  runId?: string;
  /** Local planning reservation owner used to fence stale daemon sessions. */
  planningOwnerSessionId?: string;
  branchName?: string;
  baseRef?: string;
  baseCommit?: string;
  worktreePath?: string;
  repositoryWorkspaces?: OrchestrationSnapshot['run']['repositoryWorkspaces'];
  eligibleAgents: readonly Pick<Agent, 'id' | 'role'>[];
  plan: unknown;
  planSource?: 'template' | 'model' | 'manual';
  /** Selected repositories the planner was allowed to leave without tasks. */
  optionalRepositories?: readonly string[];
  startingCommit?: string;
  now?: string;
}

/** A plan that failed its check. An expected refusal: the start path hands it to the Orchestrator to correct. */
export class OrchestrationPlanError extends DomainRefusal {
  constructor(readonly issues: PlanValidationIssue[]) {
    super(issues.map(issue => issue.detail).join(' '), 'plan_check', ['ask_orchestrator', 'open_plan', 'stop_plan'], issues);
    this.name = 'OrchestrationPlanError';
  }
}

/**
 * Deterministic, single-active-task orchestrator. It validates and saves a plan
 * first; a human starts the planned work before any specialist is dispatched.
 */
export class OrchestrationService {
  private readonly transitionQueues = new Map<string, Promise<unknown>>();
  private readonly planningMilestones = new Set<string>();
  /** Builds that hit a provider rate limit with tasks side by side: they finish one task at a time. */
  private readonly serialRuns = new Set<string>();
  private readonly publication: OrchestrationPublicationService;

  constructor(
    private readonly store: SQLiteService,
    private readonly executor: OrchestrationExecutor,
    publication?: OrchestrationPublicationService,
    private readonly planNextMilestone?: PlanNextMilestone,
    /** Tasks one build may run at once; 1 is the serial scheduler (ALPHA_MAX_CONCURRENT_TASKS). */
    private readonly maxConcurrentTasks = ALPHA_MAX_CONCURRENT_TASKS
  ) {
    this.publication = publication ?? new OrchestrationPublicationService({ store });
  }

  /** Record human approval, then reconcile one idempotent branch/PR publication. */
  async approveAndPublish(input: {
    workspaceId: string;
    runId: string;
    expectedRevision?: number;
    actorId: string;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      let snapshot = this.store.getOrchestrationSnapshot(input.runId);
      if (!snapshot) throw new Error('Orchestration run not found.');

      if (snapshot.run.status === 'completed') {
        await this.publication.synchronizePublishedIssue(snapshot);
        return this.store.getOrchestrationSnapshot(input.runId)!;
      }

      if (snapshot.run.status === 'awaiting_approval') {
        if (!Number.isSafeInteger(input.expectedRevision) || snapshot.run.revision !== input.expectedRevision) {
          throw new Error('The build changed after this review was loaded. Refresh the review before approving it.');
        }
        // A moved or re-cloned project folder can often be repaired from its checkout before
        // approval. A lost copy stops here; anything else is reported by the check below.
        try {
          await this.executor.ensureWorkspaces?.(snapshot);
        } catch (error) {
          if (error instanceof Error && isBuildWorkspaceLost(error.message)) throw error;
        }
        await assertOrchestrationApprovalCheckpointCurrent(snapshot, this.store);
        const publicationTarget = await this.publication.prepare(snapshot);
        snapshot = this.store.transitionOrchestrationRun({
          runId: input.runId,
          expectedRevision: input.expectedRevision!,
          nextStatus: 'publishing',
          actorId: input.actorId,
          now: input.now,
          evidence: {
            decision: 'approved',
            approvedBy: input.actorId,
            approvedAt: input.now ?? new Date().toISOString(),
            resultCommit: publicationTarget.resultCommit,
            branchName: snapshot.run.branchName,
            publicationBaseBranch: publicationTarget.publicationBaseBranch,
            publicationTargets: publicationTarget.publicationTargets
          }
        });
      }

      if (snapshot.run.status !== 'publishing') {
        throw new Error('This task build is not waiting for approval or publication recovery.');
      }

      const approvalEvents = runWithWorkspace(input.workspaceId, () => this.store.listOrchestrationEvents(input.runId, 0, 500));
      const approval = [...approvalEvents].reverse().find(event => event.type === 'run_publishing' &&
        event.payload.evidence && typeof event.payload.evidence === 'object' &&
        (event.payload.evidence as Record<string, unknown>).decision === 'approved');
      if (!approval) throw new Error('The durable human approval event is missing. Reopen the final review before retrying publication.');

      let publications: OrchestrationPublicationRecord[];
      try {
        publications = await this.publication.publishAll(snapshot);
      } catch (error) {
        // The run stays publishing so a retry is safe, but the chat now hears why it stopped.
        const { postPublicationFailedNotice } = await import('./orchestrationChatNotice.js');
        await postPublicationFailedNotice(this.store, snapshot, error instanceof Error ? error.message : String(error));
        throw error;
      }
      // The primary record is the run's repository when it has a pull request, else any that does.
      const opened = publications.filter(item => !item.unchanged);
      const publication = opened.find(item => sameRepository(item.repository, snapshot.run.repository))
        ?? opened[0] ?? publications[0];
      if (!publication) throw new Error('No codebase pull request was published.');
      const completed = this.store.transitionOrchestrationRun({
        runId: input.runId,
        expectedRevision: snapshot.run.revision,
        nextStatus: 'completed',
        actorId: input.actorId,
        now: input.now,
        evidence: {
          ...approval.payload.evidence as Record<string, unknown>,
          publication,
          publications
        }
      });
      await this.publication.synchronizePublishedIssue(completed);
      const { postPublishedNotice } = await import('./orchestrationChatNotice.js');
      await postPublishedNotice(this.store, completed, publications);
      if (typeof this.store.saveOrchestrationDelivery === 'function') {
        const { OrchestrationDeliveryService } = await import('./orchestrationDeliveryService.js');
        // Approving the build is the person's grant to deliver these exact commits into dev.
        new OrchestrationDeliveryService(this.store).ensure(completed, input.actorId);
      }
      return this.store.getOrchestrationSnapshot(input.runId)!;
    }));
  }

  async start(input: StartOrchestrationInput): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, async () => {
      const plan = ensureTaskAssignmentReasons(parseOrchestrationPlan(input.plan), input.eligibleAgents);
      const issues = checkNewRunPlan(plan, input.eligibleAgents, {
        repositories: input.repositoryWorkspaces?.map(item => item.repository),
        optionalRepositories: input.optionalRepositories
      });
      if (issues.length) throw new OrchestrationPlanError(issues);

      const existing = this.store.getOrchestrationByRequestKey(input.requestKey);
      if (existing) {
        if (existing.run.requestFingerprint !== input.requestFingerprint) {
          throw new Error('This request key is already attached to a different build request.');
        }
        return this.serialize(input.workspaceId, existing.run.id, async () => {
          const latest = this.store.getOrchestrationSnapshot(existing.run.id)!;
          return latest.run.status === 'executing' ? this.dispatchNextUnlocked(latest, input.createdBy) : latest;
        });
      }

      const now = input.now ?? new Date().toISOString();
      const run = this.store.createOrchestrationSnapshot({
        id: input.runId ?? `orchestration-${randomUUID()}`,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        issueId: input.issueId,
        repository: input.repository,
        requestKey: input.requestKey,
        requestFingerprint: input.requestFingerprint,
        createdBy: input.createdBy,
        executorId: input.executorId,
        ownershipEpoch: 1,
        workflowVersion: plan.schemaVersion,
        planVersion: 1,
        plan,
        status: 'planning',
        revision: 0,
        branchName: input.branchName,
        baseRef: input.baseRef,
        baseCommit: input.baseCommit,
        worktreePath: input.worktreePath,
        repositoryWorkspaces: input.repositoryWorkspaces,
        createdAt: now,
        updatedAt: now
      }, initialTaskRecords(plan), input.planSource ?? 'template', input.planningOwnerSessionId);
      try {
        this.store.ensureOrchestrationPlanDocuments(run.run.id);
      } catch (error) {
        return this.store.transitionOrchestrationRun({ runId: run.run.id, expectedRevision: run.run.revision, nextStatus: 'failed', actorId: input.createdBy,
          reason: `The initial plan document could not be saved: ${error instanceof Error ? error.message : 'Storage unavailable'}`, now });
      }
      return this.store.transitionOrchestrationRun({
        runId: run.run.id,
        expectedRevision: run.run.revision,
        nextStatus: 'awaiting_plan_approval',
        actorId: input.createdBy,
        now,
        evidence: { decision: 'plan_ready_for_review', taskCount: plan.tasks.length, planVersion: run.run.planVersion }
      });
    });
  }

  /** Recheck the saved assignments and start only after an authorized user reviews the plan. */
  /** The Orchestrator proposes a replacement; a human still approves before dispatch. */
  async proposeAuditReplan(input: { workspaceId: string; runId: string; expectedRevision: number; actorId: string }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(input.runId);
      if (!snapshot || snapshot.run.status !== 'blocked' || snapshot.run.currentTaskId || snapshot.run.revision !== input.expectedRevision ||
          snapshot.attempts.some(attempt => ['starting', 'running', 'submitted'].includes(attempt.status))) throw new Error('The build changed or still has active work. Refresh before replanning.');
      if (!/audit|vulnerab/i.test(snapshot.run.stoppedReason ?? '')) throw new Error('This blocker needs its existing recovery path, not an audit plan replacement.');
      if (snapshot.tasks.some(task => task.required && task.dependencyAudit?.purpose === 'baseline')) throw new Error('This build already has an audit plan. Use its existing task recovery and Security verification.');
      if (!this.planNextMilestone) throw new Error('The Orchestrator planning runtime is unavailable.');
      const repositories = snapshot.run.repositoryWorkspaces?.length ? snapshot.run.repositoryWorkspaces.map(item => item.repository) : [snapshot.run.repository];
      const baseline = {
        id: 'audit-baseline-v' + (snapshot.run.planVersion + 1), title: 'Security dependency evidence',
        objective: 'Gather baseline npm dependency-audit evidence in each selected repository. This milestone contains ONLY required Security kind:audit tasks with dependencyAudit purpose:baseline, one per repository. Do not plan implementation, review or functional validation yet: those tasks will be planned from the accepted findings in the next milestone. Cover all approved requirement IDs across these evidence tasks.',
        requirementIds: snapshot.run.plan.requirements.map(item => item.id), repositories
      };
      const expansion = await this.planNextMilestone(snapshot, baseline);
      if (expansion.tasks.some(task => task.kind !== 'audit' || !task.required || task.dependencyAudit?.purpose !== 'baseline')) throw new Error('The recovery evidence milestone must contain only required Security baseline audits.');
      const prefix = 'audit-v' + (snapshot.run.planVersion + 1) + '-';
      const ids = new Map(expansion.tasks.map(task => [task.id, prefix + task.id]));
      const plan = parseOrchestrationPlan({ ...snapshot.run.plan, schemaVersion: 2, roleContractVersion: 2,
        milestones: [baseline, { id: 'audit-remediation-v' + (snapshot.run.planVersion + 1), title: 'Remediation and independent verification',
          objective: 'Use accepted Security dependency findings to assign only necessary repository-scoped fixes to the appropriate implementation owners. Require current committed lockfiles, independent Security code review and dependency re-audit in each repository, then functional validation. The Orchestrator decides concrete fixes and next actions from the accepted evidence; unresolved scanner/access failures remain explicit blockers.',
          requirementIds: baseline.requirementIds, repositories }],
        tasks: [
          ...snapshot.run.plan.tasks.map(task => ({ ...task, milestoneId: baseline.id, required: false })),
          ...expansion.tasks.map(task => ({ ...task, milestoneId: baseline.id, id: ids.get(task.id), dependsOn: task.dependsOn.map(id => ids.get(id)) }))
        ] });
      // The normal planner rechecks project access/readiness/checkpoints before returning.
      return this.store.replaceBlockedAuditPlan({ runId: input.runId, expectedRevision: input.expectedRevision, plan, actorId: input.actorId });
    }));
  }

  /**
   * Plan and add the next milestone. When the build's checks refuse the tasks, the Orchestrator
   * plans them once more with the reason (one correction, as everywhere); a second refusal stops
   * the build with that reason, as before.
   */
  private async appendMilestone(snapshot: OrchestrationSnapshot, milestone: Milestone, actorId: string): Promise<OrchestrationSnapshot> {
    const append = (expansion: MilestoneExpansion) => {
      const saved = this.store.appendOrchestrationMilestone({ runId: snapshot.run.id, expectedRevision: snapshot.run.revision,
        expectedPlanVersion: snapshot.run.planVersion, milestoneId: milestone.id, ...expansion, actorId });
      void this.announceMilestone(saved, milestone, expansion);
      return saved;
    };
    const first = await this.planNextMilestone!(snapshot, milestone);
    try {
      return append(first);
    } catch (error) {
      if (!(error instanceof DomainRefusal) || error.code !== 'plan_check') throw error;
      return append(await this.planNextMilestone!(snapshot, milestone, error.message));
    }
  }

  /** The milestone's decisions and settled conflicts, in the build's chat (best effort, as every notice). */
  private async announceMilestone(snapshot: OrchestrationSnapshot, milestone: Milestone, expansion: MilestoneExpansion): Promise<void> {
    const { postMilestoneDecisionsNotice } = await import('./orchestrationChatNotice.js');
    await postMilestoneDecisionsNotice(this.store, snapshot, milestone.id, {
      milestoneTitle: milestone.title,
      decisions: (expansion.decisions ?? []).map(item => ({ ...item, about: milestoneDecisionAbout(milestone.title, item.about) })),
      conflicts: (expansion.fitCheck ?? []).filter(entry => entry.verdict === 'conflicts')
        .map(entry => ({ subject: snapshot.tasks.find(task => task.id === entry.subject)?.title ?? entry.subject, reason: entry.reason,
          ...(entry.surfacedIn ? { surfacedIn: entry.surfacedIn } : {}) }))
    }).catch(error => logError('Could not post the milestone decisions:', error));
  }

  /**
   * Add the work a stopped task needs that the plan was missing (prerequisiteTasks.ts), then
   * continue the build with it. Refused (DomainRefusal) when the build's token, cost or time budget
   * is spent (`budget`), the build changed (`stale`) or the amended plan fails its checks
   * (`plan_check`); nothing changes then. The recovery record, when given, is saved in the same
   * transaction as the amended plan.
   */
  async addPrerequisiteTasks(input: {
    workspaceId: string; runId: string; taskId: string;
    expectedRunRevision: number; expectedTaskRevision: number;
    plan: OrchestrationPlan; actorId: string; reason: string;
    recovery?: Parameters<SQLiteService['amendBlockedRunWithPrerequisites']>[0]['recovery'];
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const current = this.store.getOrchestrationSnapshot(input.runId);
      if (!current) throw new Error('Orchestration run not found.');
      const budget = this.recoveryBudgetStop(current);
      if (budget) throw new DomainRefusal(budget.reason, 'budget');
      const amended = this.store.amendBlockedRunWithPrerequisites({
        runId: input.runId, expectedRunRevision: input.expectedRunRevision, expectedPlanVersion: current.run.planVersion,
        taskId: input.taskId, expectedTaskRevision: input.expectedTaskRevision, plan: input.plan,
        actorId: input.actorId, reason: input.reason, recovery: input.recovery, now: input.now
      });
      return this.dispatchNextUnlocked(amended, input.actorId, undefined, input.now);
    }));
  }

  async startPlannedWork(input: {
    workspaceId: string;
    runId: string;
    expectedRevision: number;
    actorId: string;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(input.runId);
      if (!snapshot) throw new Error('Orchestration run not found.');
      if (snapshot.run.status === 'executing') {
        return snapshot.run.currentTaskId ? snapshot : this.dispatchNextUnlocked(snapshot, input.actorId, undefined, input.now);
      }
      if (snapshot.run.status !== 'awaiting_plan_approval') {
        throw new Error('This build plan is no longer waiting to start. Refresh the project build review to see its current state.');
      }
      if (!Number.isSafeInteger(input.expectedRevision) || snapshot.run.revision !== input.expectedRevision) {
        throw new Error('The build plan changed after you opened it. Refresh the project build review before starting work.');
      }
      const eligibleAgents = this.store.getAgents().filter(agent => !agent.isArchived);
      if (eligibleAgents.length) {
        // Historical optional tasks remain visible but cannot hold a replacement plan hostage.
        const executableIds = new Set<string>();
        const include = (id: string) => {
          if (executableIds.has(id)) return;
          executableIds.add(id);
          snapshot.run.plan.tasks.find(task => task.id === id)?.dependsOn.forEach(include);
        };
        snapshot.run.plan.tasks.filter(task => task.required).forEach(task => include(task.id));
        const issues = checkRunPlan(snapshot.run, { ...snapshot.run.plan, tasks: snapshot.run.plan.tasks.filter(task => executableIds.has(task.id)) }, 'start', eligibleAgents);
        if (issues.length) throw new OrchestrationPlanError(issues);
      }
      const executing = this.store.transitionOrchestrationRun({
        runId: input.runId,
        expectedRevision: snapshot.run.revision,
        nextStatus: 'executing',
        actorId: input.actorId,
        now: input.now,
        evidence: { decision: 'plan_approved', approvedBy: input.actorId, approvedAt: input.now ?? new Date().toISOString() }
      });
      return this.dispatchNextUnlocked(executing, input.actorId, undefined, input.now);
    }));
  }

  async submitResult(input: {
    workspaceId: string;
    runId: string;
    taskId: string;
    attemptId: string;
    expectedTaskRevision: number;
    result: Record<string, unknown>;
    resultCommit?: string;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () =>
      this.store.submitOrchestrationAttempt(input)));
  }

  async acceptAttempt(input: {
    workspaceId: string;
    runId: string;
    taskId: string;
    attemptId: string;
    expectedTaskRevision: number;
    acceptedBy: string;
    evidence: Record<string, unknown>;
    canonicalReport?: Record<string, unknown>;
    dispatchNext?: boolean;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const snapshot = this.store.acceptOrchestrationAttempt(input);
      // Off the critical path: the build continues while the backup uploads.
      void this.executor.checkpoint?.(snapshot, input.attemptId)
        .catch(error => logError(`${input.runId}: could not back up the accepted checkpoint to GitHub:`, error));
      return input.dispatchNext === false
        ? snapshot
        : this.dispatchNextUnlocked(snapshot, input.acceptedBy, undefined, input.now);
    }));
  }

  async acceptReviewOutcome(input: {
    workspaceId: string;
    runId: string;
    taskId: string;
    attemptId: string;
    expectedTaskRevision: number;
    expectedPlanVersion: number;
    acceptedBy: string;
    evidence: Record<string, unknown>;
    canonicalReport?: Record<string, unknown>;
    amendment: OrchestrationReviewAmendment;
    dispatchNext?: boolean;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const snapshot = this.store.acceptOrchestrationReviewOutcome({
        runId: input.runId,
        taskId: input.taskId,
        attemptId: input.attemptId,
        expectedTaskRevision: input.expectedTaskRevision,
        expectedPlanVersion: input.expectedPlanVersion,
        acceptedBy: input.acceptedBy,
        evidence: input.evidence,
        canonicalReport: input.canonicalReport,
        plan: input.amendment.plan,
        addedTasks: input.amendment.addedTasks,
        findings: input.amendment.findings,
        now: input.now
      });
      return input.dispatchNext === false
        ? snapshot
        : this.dispatchNextUnlocked(snapshot, input.acceptedBy, undefined, input.now);
    }));
  }

  async retryTask(input: {
    reviewedCandidateHash?: string;
    workspaceId: string;
    runId: string;
    taskId: string;
    expectedTaskRevision: number;
    expectedRunRevision?: number;
    actorId: string;
    startingCommit?: string;
    reportCorrection?: { validationErrors: string[]; previousResponse: string; startingCommit?: string };
    developerGuidance?: string;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      let snapshot = this.store.getOrchestrationSnapshot(input.runId);
      if (!snapshot) throw new Error('Orchestration run not found.');
      if (input.expectedRunRevision !== undefined && snapshot.run.revision !== input.expectedRunRevision) {
        throw new Error('The build changed since this recovery was opened. Refresh before retrying.');
      }
      if (!['executing', 'blocked'].includes(snapshot.run.status)) {
        throw new Error(snapshot.run.status === 'recovery_required'
          ? 'Review the preserved attempt and use Resume before retrying an interrupted task.'
          : 'This build is not in a retryable state. Refresh the workflow before trying again.');
      }
      const task = snapshot.tasks.find(item => item.id === input.taskId);
      if (!task) throw new Error('Orchestration task not found.');
      if (!['failed', 'blocked'].includes(task.status)) throw new Error('Only a failed or blocked task can be retried.');
      let executionAttempts = taskExecutionAttemptCount(snapshot, task.id);
      const developerGuidance = input.developerGuidance?.trim();
      if (developerGuidance && developerGuidance.length > MAX_RECOVERY_GUIDANCE_CHARS) {
        throw new Error(`Keep developer guidance under ${MAX_RECOVERY_GUIDANCE_CHARS.toLocaleString()} characters.`);
      }
      if (input.reviewedCandidateHash) {
        if (snapshot.run.status !== 'blocked' || (executionAttempts < MAX_REPAIR_ATTEMPTS_PER_EPISODE && reportFormatCorrectionCount(snapshot, task.id) < MAX_REPORT_FORMAT_CORRECTIONS) || !developerGuidance || developerGuidance.length < 20 || input.reportCorrection ||
            snapshot.run.pauseRequestedAt) throw new Error('Review the exhausted step and describe the changed condition before authorizing recovery.');
        const budget = this.recoveryBudgetStop(snapshot);
        if (budget) throw new Error(budget.reason);
        const recoveryIssueId = snapshot.run.issueId;
        if (this.store.getPrototypeRuns().some(run => run.issueId === recoveryIssueId && ['running', 'queued', 'validating'].includes(run.status))) throw new Error('A task process may still be active. Confirm it stopped before authorizing recovery.');
        await this.assertRecoverableCheckpoint(snapshot);
        const workspace = repositoryWorkspaceForTask(snapshot, task.id);
        if (!workspace || await worktreeChangesHash(workspace.worktreePath) !== input.reviewedCandidateHash) throw new Error('The saved candidate changed since inspection. Review it again.');
        snapshot = this.store.authorizeReviewedRecovery({ runId: input.runId, taskId: task.id, expectedRevision: snapshot.run.revision,
          afterWorkAttempts: totalWorkAttemptCount(snapshot, task.id), actorId: input.actorId, reason: developerGuidance, candidateHash: input.reviewedCandidateHash });
        executionAttempts = taskExecutionAttemptCount(snapshot, task.id);
      }
      if (input.reportCorrection) {
        if (reportFormatCorrectionCount(snapshot, task.id) >= MAX_REPORT_FORMAT_CORRECTIONS) {
          throw new Error('Two automatic report-only corrections and one developer-authorized correction have already been used. Review the saved response and exact field error before starting a new build.');
        }
      } else if (executionAttempts >= MAX_REPAIR_ATTEMPTS_PER_EPISODE ||
          (executionAttempts >= AUTO_REPAIR_ATTEMPT_LIMIT && !developerGuidance)) {
        throw new Error(executionAttempts >= MAX_REPAIR_ATTEMPTS_PER_EPISODE
          ? 'This recovery reached its four-work-attempt limit. Review saved work on this task before authorizing a bounded recovery restart.'
          : 'This task reached its automatic retry limit. Provide clear direction to authorize one bounded recovery retry.');
      }
      snapshot = this.store.transitionOrchestrationTask({
        runId: input.runId,
        taskId: input.taskId,
        expectedRevision: input.expectedTaskRevision,
        nextStatus: 'ready',
        actorId: input.actorId,
        reason: input.reportCorrection
          ? 'The same specialist is being asked to fix the report format only. No code changes or checks are requested.'
          : 'Authorized retry requested.',
        now: input.now
      });
      if (snapshot.run.status === 'blocked') {
        snapshot = this.store.transitionOrchestrationRun({
          runId: input.runId,
          expectedRevision: snapshot.run.revision,
          nextStatus: 'executing',
          actorId: input.actorId,
          clearStoppedReason: true,
          now: input.now
        });
      }
      return this.dispatchNextUnlocked(snapshot, input.actorId, input.startingCommit, input.now, input.reportCorrection, developerGuidance, task.id);
    }));
  }

  async restoreArchivedCandidate(input: { workspaceId: string; runId: string; expectedRevision: number; taskId: string; archiveId: string; archiveHash: string; candidateHash: string; actorId: string }) {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(input.runId);
      const task = snapshot?.tasks.find(item => item.id === input.taskId);
      if (!snapshot || !task || snapshot.run.status !== 'blocked' || snapshot.run.revision !== input.expectedRevision ||
          !['failed', 'blocked'].includes(task.status) || snapshot.attempts.some(item => ['starting', 'running', 'submitted', 'recovery_required'].includes(item.status))) throw new Error('The build changed or still has active work. Refresh before restoring.');
      if (this.store.getPrototypeRuns().some(run => run.issueId === snapshot.run.issueId && ['running', 'queued', 'validating'].includes(run.status))) throw new Error('A task process may still be writing. Confirm it stopped before restoring.');
      const { restoreSavedArchive } = await import('./orchestrationSavedArchives.js');
      const candidateHash = await restoreSavedArchive(snapshot, task, input);
      this.store.recordArchiveRestore({ ...input, candidateHash });
      return { candidateHash };
    }));
  }

  async resume(input: {
    workspaceId: string;
    runId: string;
    expectedRunRevision?: number;
    actorId?: string;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(input.runId);
      if (!snapshot) throw new Error('Orchestration run not found.');
      if (input.expectedRunRevision !== undefined && snapshot.run.revision !== input.expectedRunRevision) {
        throw new Error('The build changed since this recovery was opened. Refresh before resuming.');
      }
      if (snapshot.run.currentTaskId || !['executing', 'paused', 'blocked', 'recovery_required'].includes(snapshot.run.status)) return snapshot;
      let ready = snapshot;
      if (snapshot.run.status === 'recovery_required') {
        await this.assertRecoverableCheckpoint(snapshot);
        const interruptedTasks = snapshot.tasks.filter(task => task.status === 'blocked' &&
          snapshot.attempts.some(attempt => attempt.taskId === task.id && attempt.status === 'recovery_required'));
        if (interruptedTasks.length > 1) {
          throw new Error('More than one interrupted task needs reconciliation. Review the workflow before resuming.');
        }
        const interruptedTask = interruptedTasks[0];
        if (interruptedTask && taskExecutionAttemptCount(snapshot, interruptedTask.id) >= MAX_REPAIR_ATTEMPTS_PER_EPISODE) {
          throw new Error(`The interrupted task reached its ${MAX_REPAIR_ATTEMPTS_PER_EPISODE}-attempt limit. Review saved work on this task before authorizing a bounded recovery restart.`);
        }
        if (interruptedTask) {
          const interruptedAttempt = [...ready.attempts].reverse().find(attempt =>
            attempt.taskId === interruptedTask.id && attempt.status === 'recovery_required');
          if (!interruptedAttempt) throw new Error('The interrupted task has no recoverable attempt record. Review the workflow before resuming.');
          ready = this.store.settleOrchestrationRecoveryAttempt({
            runId: input.runId, taskId: interruptedTask.id, attemptId: interruptedAttempt.id,
            actorId: input.actorId ?? 'orchestrator',
            reason: 'The saved checkpoint was reviewed; this interrupted attempt is preserved as failed before a controlled retry.',
            now: input.now
          });
          ready = this.store.transitionOrchestrationTask({
            runId: input.runId, taskId: interruptedTask.id, expectedRevision: interruptedTask.revision,
            nextStatus: 'ready', actorId: input.actorId ?? 'orchestrator',
            reason: 'The saved branch was reviewed and the interrupted task is being retried.', now: input.now
          });
        }
      }
      if (ready.run.status !== 'executing') {
        ready = this.store.transitionOrchestrationRun({
          runId: input.runId, expectedRevision: ready.run.revision, nextStatus: 'executing',
          actorId: input.actorId ?? 'orchestrator', clearPauseRequest: true, clearStoppedReason: true, now: input.now
        });
      }
      return this.dispatchNextUnlocked(ready, input.actorId ?? 'orchestrator', undefined, input.now);
    }));
  }

  private async assertRecoverableCheckpoint(snapshot: OrchestrationSnapshot): Promise<void> {
    const interruptedTask = snapshot.tasks.find(task => task.status === 'blocked' &&
      snapshot.attempts.some(attempt => attempt.taskId === task.id && attempt.status === 'recovery_required'));
    const interruptedAttempt = interruptedTask && [...snapshot.attempts].reverse().find(attempt =>
      attempt.taskId === interruptedTask.id && attempt.status === 'recovery_required');
    if (interruptedAttempt) {
      // The executor records the process id before it starts any process, so an attempt
      // without one never reached a specialist. A run recorded for the attempt anyway
      // (an older executor) means Alpha cannot be sure, and the attempt stays held.
      const recordedRun = !interruptedAttempt.prototypeRunId
        ? this.store.getPrototypeRuns().find(run => run.orchestrationAttemptId === interruptedAttempt.id)
        : undefined;
      if (!interruptedAttempt.prototypeRunId && recordedRun) {
        throw new Error('Alpha cannot confirm whether the interrupted specialist started. Review the saved work and process state before resuming.');
      }
      const prototypeRun = interruptedAttempt.prototypeRunId
        ? this.store.getPrototypeRuns().find(run => run.id === interruptedAttempt.prototypeRunId)
        : undefined;
      if (interruptedAttempt.prototypeRunId && (!prototypeRun || ['queued', 'running', 'validating'].includes(prototypeRun.status))) {
        throw new Error('The previous specialist may still be active. Alpha will not start another writer until that process is confirmed stopped.');
      }
      if (prototypeRun?.status === 'completed') {
        throw new Error('The interrupted specialist has a completed run that still needs result reconciliation. Refresh the build before retrying.');
      }
    }

    const workspaces = snapshot.run.repositoryWorkspaces?.length
      ? snapshot.run.repositoryWorkspaces
      : snapshot.run.worktreePath && snapshot.run.repository && snapshot.run.branchName && snapshot.run.baseRef && snapshot.run.baseCommit
        ? [{ repository: snapshot.run.repository, worktreePath: snapshot.run.worktreePath, branchName: snapshot.run.branchName, baseRef: snapshot.run.baseRef, baseCommit: snapshot.run.baseCommit }]
        : [];
    if (!workspaces.length) throw new Error('The saved build has no recorded private workspace. Review the saved work before resuming.');
    // A re-cloned project folder disconnects the working copies; rebuild them from their checkpoints.
    await this.executor.ensureWorkspaces?.(snapshot);
    for (const workspace of workspaces) {
      const worktree = path.resolve(workspace.worktreePath);
      if (!fs.existsSync(worktree) || !(await isGitRepo(worktree))) {
        throw new Error(`The saved ${workspace.repository} worktree is missing or unreadable. Preserve it and reconcile the checkpoint before resuming.`);
      }
      const [branch, head, clean] = await Promise.all([
        getCurrentBranch(worktree), getHeadCommit(worktree), isGitWorkingTreeClean(worktree)
      ]);
      if (branch !== workspace.branchName) {
        throw new Error(`The saved ${workspace.repository} worktree is on branch ${branch}, but this build owns ${workspace.branchName}. Review the branch before resuming.`);
      }
      if (!clean) {
        // The checks above proved the interrupted specialist is no longer running, so its
        // leftovers are saved aside and the worktree returns to the checkpoint.
        await preserveAndRestoreWorktree({ worktree, runId: snapshot.run.id, label: interruptedTask?.id ?? 'resume', keepChanges: true });
      }
      const latestAccepted = [...snapshot.attempts].reverse().find(attempt => {
        const task = snapshot.tasks.find(item => item.id === attempt.taskId);
        return attempt.status === 'accepted' && attempt.resultCommit && task &&
          sameRepository((task.repository ?? snapshot.run.repository), workspace.repository);
      });
      const expectedCommit = latestAccepted?.resultCommit ?? workspace.baseCommit;
      if (!expectedCommit || head !== expectedCommit) {
        throw new Error(`The saved ${workspace.repository} HEAD no longer matches its last accepted checkpoint. Preserve the current commit and reconcile it before resuming.`);
      }
    }
  }

  async pauseScheduling(input: {
    workspaceId: string;
    runId: string;
    actorId?: string;
    reason: string;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(input.runId);
      if (!snapshot) throw new Error('Orchestration run not found.');
      if (snapshot.run.status !== 'executing' || snapshot.run.currentTaskId) return snapshot;
      return this.store.transitionOrchestrationRun({
        runId: input.runId, expectedRevision: snapshot.run.revision, nextStatus: 'blocked',
        actorId: input.actorId ?? 'orchestrator', reason: input.reason, now: input.now
      });
    }));
  }

  async pauseRun(input: {
    workspaceId: string;
    runId: string;
    expectedRevision: number;
    actorId: string;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    if (this.planningMilestones.has(`${input.workspaceId}/${input.runId}`)) {
      return runWithWorkspace(input.workspaceId, () => this.store.requestOrchestrationPause(input));
    }
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () =>
      this.store.requestOrchestrationPause({
        runId: input.runId,
        expectedRevision: input.expectedRevision,
        actorId: input.actorId,
        now: input.now
      })
    ));
  }

  async cancelRun(input: {
    workspaceId: string;
    runId: string;
    expectedRevision?: number;
    actorId: string;
    reason?: string;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    if (this.planningMilestones.has(`${input.workspaceId}/${input.runId}`)) {
      return runWithWorkspace(input.workspaceId, () => {
        const snapshot = this.store.getOrchestrationSnapshot(input.runId);
        if (!snapshot || (input.expectedRevision !== undefined && snapshot.run.revision !== input.expectedRevision)) throw new Error('The build changed before cancellation. Refresh and try again.');
        return this.store.cancelOrchestrationRun(input);
      });
    }
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      let snapshot = this.store.getOrchestrationSnapshot(input.runId);
      if (!snapshot) throw new Error('Orchestration run not found.');
      if (input.expectedRevision !== undefined && snapshot.run.revision !== input.expectedRevision) {
        throw new Error('The build changed since this recovery was opened. Refresh before cancelling.');
      }
      if (['completed', 'failed', 'cancelled'].includes(snapshot.run.status)) return snapshot;
      if (snapshot.run.status === 'publishing') {
        throw new Error('This build has been approved and is reconciling its pull request. Wait for publication or retry it; cancellation cannot safely undo a remote change.');
      }
      // One process in a serial build; every task running side by side in a parallel one.
      const running = this.activeAttempts(snapshot).filter(attempt => attempt.prototypeRunId && ['starting', 'running'].includes(attempt.status));
      if (running.length) {
        if (!this.executor.cancel) {
          throw new Error('The configured task runner cannot confirm that an active specialist has stopped. The build remains unchanged.');
        }
        if (snapshot.run.status !== 'cancelling') {
          snapshot = this.store.transitionOrchestrationRun({
            runId: input.runId,
            expectedRevision: snapshot.run.revision,
            nextStatus: 'cancelling',
            actorId: input.actorId,
            reason: input.reason ?? 'Stop requested. Waiting for the specialist process to exit.',
            now: input.now
          });
        }
        await Promise.all(running.map(attempt => this.executor.cancel!(attempt.prototypeRunId!)));
        snapshot = this.store.getOrchestrationSnapshot(input.runId)!;
        if (snapshot.run.status === 'cancelled') return snapshot;
      }
      return this.store.cancelOrchestrationRun({
        runId: input.runId,
        actorId: input.actorId,
        reason: input.reason,
        now: input.now
      });
    }));
  }

  async retryFinalValidation(input: {
    workspaceId: string;
    runId: string;
    expectedRunRevision: number;
    actorId: string;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(input.runId);
      if (!snapshot) throw new Error('Orchestration run not found.');
      if (snapshot.run.revision !== input.expectedRunRevision) {
        throw new Error('The build changed since this recovery was opened. Refresh before rechecking.');
      }
      if (snapshot.run.status !== 'blocked' || snapshot.run.currentTaskId ||
          !snapshot.tasks.filter(task => task.required).every(task => task.status === 'accepted')) {
        throw new Error('Final checks can only be rechecked after all required tasks are accepted and the build is stopped at final validation.');
      }
      const validationEvent = this.store.listOrchestrationEvents(input.runId, 0, 500).slice().reverse()
        .find(event => ['run_blocked', 'run_recovery_required'].includes(event.type) &&
          event.payload.evidence && typeof event.payload.evidence === 'object' &&
          (event.payload.evidence as Record<string, unknown>).validationVersion === 1);
      if (!validationEvent) throw new Error('Alpha could not confirm that this blocker came from final validation. Review the saved changes before continuing.');
      const savedEvidence = validationEvent.payload.evidence as Record<string, unknown>;
      const check = String(savedEvidence.check ?? '');
      if (check === 'final_scope') {
        throw new Error('A changed file belongs to no accepted task, so the final checks would stop again. Tell the Orchestrator which task should own it, or review the saved changes.');
      }
      // A missing working copy is rebuilt from its checkpoints; a copy with changes no accepted
      // task made is set aside (kept on disk) and restored to the accepted checkpoint.
      if (check === 'workspace_missing') await this.executor.ensureWorkspaces?.(snapshot);
      if (check === 'workspace_checkpoint') {
        const copies = (snapshot.run.repositoryWorkspaces ?? []).map(workspace => workspace.worktreePath);
        if (!copies.length && snapshot.run.worktreePath) copies.push(snapshot.run.worktreePath);
        for (const worktree of copies) {
          if (!fs.existsSync(worktree)) continue;
          // Lockfiles and build output from the last check are cleared; only real changes are set aside.
          await clearCheckpointByproducts(worktree);
          await preserveAndRestoreWorktree({ worktree, runId: snapshot.run.id, label: 'final-checks', keepChanges: false });
        }
      }
      this.store.resolveAnsweredReportFindings(input.runId, input.now);
      return this.store.transitionOrchestrationRun({
        runId: input.runId,
        expectedRevision: snapshot.run.revision,
        nextStatus: 'validating',
        actorId: input.actorId,
        clearStoppedReason: true,
        reason: 'The developer requested a fresh run of the saved final checks.',
        now: input.now
      });
    }));
  }

  /**
   * A reviewer sends finished work back before publication.
   *
   * The request becomes scoped corrections for the accepted implementation
   * owners, followed by a fresh independent review and validation, on the same
   * branch and worktree. Nothing is published; the build returns to final
   * review when the corrections pass. Correction-cycle limits still apply.
   */
  async requestReviewChanges(input: {
    workspaceId: string;
    runId: string;
    expectedRunRevision: number;
    actorId: string;
    feedback: string;
    /** Agents this project may still run; correction owners and reviewers come only from these. */
    eligibleAgents: readonly Pick<Agent, 'id' | 'role'>[];
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const current = this.store.getOrchestrationSnapshot(input.runId);
      if (!current) throw new Error('Orchestration run not found.');
      if (current.run.revision !== input.expectedRunRevision) {
        throw new Error('The build changed since it was reviewed. Refresh before sending it back.');
      }
      const amendment = buildHumanReviewAmendment(current, input.feedback, input.eligibleAgents);
      const snapshot = this.store.appendOrchestrationFinalValidationAmendment({
        runId: input.runId,
        expectedRunRevision: input.expectedRunRevision,
        expectedPlanVersion: current.run.planVersion,
        actorId: input.actorId,
        evidence: { request: input.feedback.trim() },
        plan: amendment.plan,
        addedTasks: amendment.addedTasks,
        findings: amendment.findings,
        source: 'human_review',
        now: input.now
      });
      return this.dispatchNextUnlocked(snapshot, input.actorId, undefined, input.now);
    }));
  }


  async amendFinalValidation(input: {
    workspaceId: string;
    runId: string;
    expectedRunRevision: number;
    actorId: string;
    amendment: OrchestrationReviewAmendment;
    evidence: Record<string, unknown>;
    now?: string;
  }): Promise<OrchestrationSnapshot> {
    return runWithWorkspace(input.workspaceId, () => this.serialize(input.workspaceId, input.runId, async () => {
      const snapshot = this.store.appendOrchestrationFinalValidationAmendment({
        runId: input.runId,
        expectedRunRevision: input.expectedRunRevision,
        expectedPlanVersion: this.store.getOrchestrationSnapshot(input.runId)?.run.planVersion ?? -1,
        actorId: input.actorId,
        evidence: input.evidence,
        plan: input.amendment.plan,
        addedTasks: input.amendment.addedTasks,
        findings: input.amendment.findings,
        now: input.now
      });
      return this.dispatchNextUnlocked(snapshot, input.actorId, undefined, input.now);
    }));
  }

  async handleRunnerCompleted(run: PrototypeRun): Promise<OrchestrationSnapshot | undefined> {
    if (run.status !== 'completed' || !run.workspaceId || !run.orchestrationRunId || !run.orchestrationTaskId || !run.orchestrationAttemptId) return undefined;
    return runWithWorkspace(run.workspaceId, () => this.serialize(run.workspaceId!, run.orchestrationRunId!, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(run.orchestrationRunId!);
      const task = snapshot?.tasks.find(item => item.id === run.orchestrationTaskId);
      const attempt = snapshot?.attempts.find(item => item.id === run.orchestrationAttemptId);
      if (!snapshot || !task || !attempt) return snapshot;
      if (snapshot.run.status === 'cancelling' && isActiveTask(snapshot.run, task.id) &&
          attempt.status === 'running' && attempt.prototypeRunId === run.id) {
        return this.store.cancelOrchestrationRun({
          runId: snapshot.run.id,
          actorId: 'orchestrator',
          reason: snapshot.run.stoppedReason ?? 'The specialist finished settling after the stop request.'
        });
      }
      if (snapshot.run.status !== 'executing' || !isActiveTask(snapshot.run, task.id) ||
          attempt.status !== 'running' || attempt.prototypeRunId !== run.id) return snapshot;

      const resultCommit = run.checkpointCommit;
      if (!resultCommit || !/^[a-f0-9]{40,64}$/i.test(resultCommit)) {
        return this.failActiveAttempt(snapshot, task.id, attempt.id,
          'The runner reported completion without a verifiable checkpoint commit. Preserve the worktree and reconcile it before retrying.');
      }
      // The report the specialist handed in with project_submit_work, already checked; otherwise
      // its final message, from agents that could not call the tool.
      const rawSummary = readSubmittedReport(run.id) ?? [...(run.activities ?? [])].reverse()
        .find(activity => activity.kind === 'assistant' && !activity.isStreaming)?.message
        ?? [...(run.activities ?? [])].reverse().find(activity => activity.kind === 'summary')?.message
        ?? 'The runner completed without a structured specialist summary.';
      const expectedReportSchemaVersion = typeof attempt.contextManifest.reportSchemaVersion === 'number'
        ? attempt.contextManifest.reportSchemaVersion
        : undefined;
      const agentReport = parseAgentReport(rawSummary, expectedReportSchemaVersion);
      const agentSummary = typeof agentReport.report?.summary === 'string'
        ? agentReport.report.summary
        : 'The specialist response did not match Alpha’s required task-report format.';
      const verificationStage = run.stages.find(stage => stage.id === 'tests');
      return this.store.submitOrchestrationAttempt({
        runId: snapshot.run.id,
        taskId: task.id,
        attemptId: attempt.id,
        expectedTaskRevision: task.revision,
        resultCommit,
        actorId: 'orchestrator',
        result: {
          resultSchemaVersion: 1,
          summary: agentSummary.slice(0, 4_000),
          prototypeRunId: run.id,
          branchName: run.branchName,
          agentReport: agentReport.report ?? null,
          agentReportError: agentReport.error,
          agentReportSchemaVersionExpected: expectedReportSchemaVersion ?? ORCHESTRATION_AGENT_REPORT_SCHEMA_VERSION,
          agentReportSchemaVersionReceived: agentReport.schemaVersion,
          // Keep bounded raw output next to the canonical report so every
          // normalisation and correction remains auditable after restart.
          agentReportResponse: rawSummary.slice(0, 12_000),
          agentReportResponseTruncated: rawSummary.length > 12_000,
          changedFiles: run.changedFiles ?? 0,
          insertions: run.insertions ?? 0,
          deletions: run.deletions ?? 0,
          verification: {
            stageStatus: verificationStage?.status ?? 'unavailable',
            observed: run.verificationEvidence ?? null,
            observedSummary: run.testSummary ?? null
          }
        }
      });
    }));
  }

  async handleRunnerFailed(run: PrototypeRun): Promise<OrchestrationSnapshot | undefined> {
    if (!run.workspaceId || !run.orchestrationRunId || !run.orchestrationTaskId || !run.orchestrationAttemptId) return undefined;
    return runWithWorkspace(run.workspaceId, () => this.serialize(run.workspaceId!, run.orchestrationRunId!, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(run.orchestrationRunId!);
      const task = snapshot?.tasks.find(item => item.id === run.orchestrationTaskId);
      const attempt = snapshot?.attempts.find(item => item.id === run.orchestrationAttemptId);
      if (!snapshot || !task || !attempt) return snapshot;
      if (snapshot.run.status === 'cancelling' && isActiveTask(snapshot.run, task.id) &&
          attempt.status === 'running' && attempt.prototypeRunId === run.id) {
        return this.store.cancelOrchestrationRun({
          runId: snapshot.run.id,
          actorId: 'orchestrator',
          reason: snapshot.run.stoppedReason ?? 'The specialist finished settling after the stop request.'
        });
      }
      if (snapshot.run.status !== 'executing' || !isActiveTask(snapshot.run, task.id) ||
          attempt.status !== 'running' || attempt.prototypeRunId !== run.id) return snapshot;
      const failedStage = run.stages.find(stage => stage.status === 'failed');
      const verificationRefusal = run.verificationEvidence?.refusal;
      const isVerificationFailure = failedStage?.id === 'tests'
        && (run.verificationEvidence?.status === 'failed' || /verification failed|could not prepare .*dependencies/i.test(run.testSummary ?? ''));
      const isRepairableImplementationFailure = failedStage?.id === 'implementation' && isImplementationTask(task.kind) &&
        !NON_REPAIRABLE_AGENT_FAILURE.test(failedStage.logs.slice(-30).join('\n'));
      // The failing commands' error lines, first, so the repair sees them before any noise is cut.
      const verificationOutput = failedStage ? verificationFailureEvidence(failedStage.logs) || readableFailureContext(failedStage.logs, 1_600) : '';
      const reason = verificationRefusal
        ? `Alpha refused bounded verification during script preflight. No check commands ran. This is a verification configuration issue, not a code failure. ${safeRecoverySummary(verificationRefusal.message)}`
        : isVerificationFailure
        ? [run.testSummary || 'The repository verification check failed.', verificationOutput].filter(Boolean).join('\n')
        : describeRunnerFailure(run, failedStage?.logs ?? []);
      return this.failActiveAttempt(snapshot, task.id, attempt.id, reason,
        !verificationRefusal && (isVerificationFailure || isRepairableImplementationFailure || /Process timed out/i.test(run.testSummary ?? '')) && isImplementationTask(task.kind));
    }));
  }

  async handleRunnerCancelled(run: PrototypeRun): Promise<OrchestrationSnapshot | undefined> {
    if (!run.workspaceId || !run.orchestrationRunId || !run.orchestrationTaskId || !run.orchestrationAttemptId) return undefined;
    return runWithWorkspace(run.workspaceId, () => this.serialize(run.workspaceId!, run.orchestrationRunId!, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(run.orchestrationRunId!);
      const task = snapshot?.tasks.find(item => item.id === run.orchestrationTaskId);
      const attempt = snapshot?.attempts.find(item => item.id === run.orchestrationAttemptId);
      if (!snapshot || !task || !attempt) return snapshot;
      if (snapshot.run.status === 'cancelling' && isActiveTask(snapshot.run, task.id) &&
          attempt.status === 'running' && attempt.prototypeRunId === run.id) {
        return this.store.cancelOrchestrationRun({
          runId: snapshot.run.id,
          actorId: 'orchestrator',
          reason: snapshot.run.stoppedReason ?? 'The specialist process stopped after a cancellation request.'
        });
      }
      if (snapshot.run.status !== 'executing' || !isActiveTask(snapshot.run, task.id) ||
          attempt.status !== 'running' || attempt.prototypeRunId !== run.id) return snapshot;
      const siblings = this.activeAttempts(snapshot).filter(item => item.id !== attempt.id);
      if (siblings.length) {
        // A stopped specialist cancels its build; stop the ones running beside it too, so no
        // writer is left behind, and settle every task together.
        await Promise.all(siblings.map(item => item.prototypeRunId ? this.executor.cancel?.(item.prototypeRunId).catch(() => undefined) : undefined));
        return this.store.cancelOrchestrationRun({
          runId: snapshot.run.id,
          actorId: 'orchestrator',
          reason: 'Specialist runner was cancelled. Partial work is preserved for reconciliation.'
        });
      }
      return this.store.cancelOrchestrationAttempt({
        runId: snapshot.run.id,
        taskId: task.id,
        attemptId: attempt.id,
        expectedTaskRevision: task.revision,
        actorId: 'orchestrator',
        reason: 'Specialist runner was cancelled. Partial work is preserved for reconciliation.'
      });
    }));
  }

  private async failActiveAttempt(
    snapshot: OrchestrationSnapshot,
    taskId: string,
    attemptId: string,
    reason: string,
    autoRepairableFailure = false
  ): Promise<OrchestrationSnapshot> {
    const task = snapshot.tasks.find(item => item.id === taskId)!;
    const reportOnlyAttempt = snapshot.attempts.some(attempt => attempt.id === attemptId &&
      attempt.contextManifest.reportOnlyReportRetry === true);
    const shouldAutoRepairFailure = autoRepairableFailure && !reportOnlyAttempt;
    const pauseWasRequested = Boolean(snapshot.run.pauseRequestedAt);
    const failed = this.store.failOrchestrationAttempt({
      runId: snapshot.run.id,
      taskId,
      attemptId,
      expectedTaskRevision: task.revision,
      reason,
      actorId: 'orchestrator'
    });
    if (failed.run.status !== 'executing') return failed;
    const issue = reason.split(/\r?\n/, 1)[0].slice(0, 400);
    const attemptsUsed = taskExecutionAttemptCount(failed, taskId);
    const repeatedFailure = shouldAutoRepairFailure && hasRepeatedRecoveryFailure(failed, taskId, 'project_code', reason);
    const canAutomaticallyRepair = shouldAutoRepairFailure && !pauseWasRequested &&
      attemptsUsed < AUTO_REPAIR_ATTEMPT_LIMIT && !repeatedFailure;
    if (failed.run.currentTaskId) {
      // Other tasks are still running beside this one (parallel scheduling). Blocking the build now
      // would discard their results, so keep it executing: a focused repair starts at once, and any
      // other failure stops new work until they settle (stopOnParallelFailure).
      const failedTask = failed.tasks.find(candidate => candidate.id === taskId);
      if (failedTask && RATE_LIMITED.test(reason) && attemptsUsed < AUTO_REPAIR_ATTEMPT_LIMIT) {
        // The provider is out of capacity for two specialists at once: finish this build one task
        // at a time, and run this task again once the others settle.
        this.serialRuns.add(runKey(failed.run));
        return this.retryFailedTaskUnlocked(failed, failedTask, reason);
      }
      if (canAutomaticallyRepair && failedTask) return this.retryFailedTaskUnlocked(failed, failedTask, reason);
      await this.noticeStopAfterSiblings(failed, taskId, attemptId, issue);
      return failed;
    }
    const repairAction = pauseWasRequested
      ? `The current specialist failed while a pause was pending. The work is preserved for review; inspect the failed checks before retrying.`
      : repeatedFailure
        ? `The same failure remained after a focused repair. Alpha stopped automatic retries early and saved the latest result. Provide direction before another bounded attempt.`
      : shouldAutoRepairFailure
      ? attemptsUsed >= AUTO_REPAIR_ATTEMPT_LIMIT
        ? `The Orchestrator reviewed the failure, but it remains after ${attemptsUsed} execution attempts. The two automatic repair attempts are used. Review the latest failure details, then provide a new direction or start a fresh build.`
        : `The Orchestrator reviewed the reported failure (${issue}) and assigned ${task.ownerAgentId} to make a focused repair. It will check the new result before handing work to another specialist.`
      : 'Specialist execution failed; Alpha preserved the work and error details for the developer to review in project chat.';
    const blocked = this.store.transitionOrchestrationRun({
      runId: failed.run.id,
      expectedRevision: failed.run.revision,
      nextStatus: 'blocked',
      actorId: 'orchestrator',
      reason: repairAction,
      clearPauseRequest: pauseWasRequested,
      evidence: repeatedFailure ? { recoveryVersion: 1, repeatedFailure: true, taskId } : undefined
    });
    if (pauseWasRequested) return blocked;
    const failedTask = blocked.tasks.find(candidate => candidate.id === taskId);
    if (!canAutomaticallyRepair || !failedTask) return blocked;

    return this.retryFailedTaskUnlocked(blocked, failedTask, reason);
  }

  /** The live attempt of each task holding an execution slot (one in a serial build). */
  private maxFor(snapshot: OrchestrationSnapshot): number {
    return this.serialRuns.has(runKey(snapshot.run)) ? 1 : this.maxConcurrentTasks;
  }

  /**
   * Say in the build's chat, as soon as it happens, that a task stopped while others run: they
   * finish first, then the build stops for review. Cancelling the build stops them now.
   */
  private async noticeStopAfterSiblings(snapshot: OrchestrationSnapshot, taskId: string, attemptId: string, issue: string): Promise<void> {
    try {
      const binding = this.store.getOrchestrationChatBinding(snapshot.run.id);
      if (!binding) return;
      const id = `parallel-stop-${attemptId}`;
      if (this.store.getChatMessages(binding.threadId).some(message => message.id === id)) return;
      const task = snapshot.tasks.find(item => item.id === taskId);
      const running = activeTaskIds(snapshot.run).map(active => snapshot.tasks.find(item => item.id === active)?.title ?? active);
      const message = {
        id, threadId: binding.threadId, senderType: 'agent' as const, senderName: 'Alpha Orchestrator',
        content: `${task?.title ?? taskId} stopped: ${issue}. ${running.join(' and ')} ${running.length === 1 ? 'is' : 'are'} still running, so Alpha is letting ${running.length === 1 ? 'it' : 'them'} finish and starting nothing new; then the build stops for your review with every result kept. To stop now instead, cancel the build.`,
        messageType: 'build_milestone' as const, orchestrationRunId: snapshot.run.id, timestamp: new Date().toISOString()
      };
      const { saveChatMessageAndShare } = await import('./chatWriteThrough.js');
      saveChatMessageAndShare(message);
      const { chatService } = await import('./chatService.js');
      chatService.emit('chat_message', message);
    } catch (error) {
      logError(`${snapshot.run.id}: could not post the stopped-task notice:`, error instanceof Error ? error.message : String(error));
    }
  }

  /** The live attempt of each task holding an execution slot (one in a serial build). */
  private activeAttempts(snapshot: OrchestrationSnapshot): OrchestrationSnapshot['attempts'] {
    return activeTaskIds(snapshot.run).flatMap(taskId => {
      const attempt = [...snapshot.attempts].reverse().find(item => item.taskId === taskId && ['starting', 'running', 'submitted'].includes(item.status));
      return attempt ? [attempt] : [];
    });
  }

  private async retryFailedTaskUnlocked(
    snapshot: OrchestrationSnapshot,
    task: OrchestrationSnapshot['tasks'][number],
    failureReason: string
  ): Promise<OrchestrationSnapshot> {
    if (!['executing', 'blocked'].includes(snapshot.run.status) || !['failed', 'blocked'].includes(task.status) ||
        taskExecutionAttemptCount(snapshot, task.id) >= AUTO_REPAIR_ATTEMPT_LIMIT) {
      return snapshot;
    }
    let next = this.store.transitionOrchestrationTask({
      runId: snapshot.run.id,
      taskId: task.id,
      expectedRevision: task.revision,
      nextStatus: 'ready',
      actorId: 'orchestrator',
      reason: `The Orchestrator reviewed the failed checks and assigned ${task.ownerAgentId} to fix the reported problem.`,
    });
    if (next.run.status === 'blocked') {
      next = this.store.transitionOrchestrationRun({
        runId: next.run.id,
        expectedRevision: next.run.revision,
        nextStatus: 'executing',
        actorId: 'orchestrator',
        reason: `Repair assigned to ${task.ownerAgentId}: ${failureReason.slice(0, 500)}`
      });
    }
    return this.dispatchNextUnlocked(next, 'orchestrator');
  }

  private async dispatchNextUnlocked(
    snapshot: OrchestrationSnapshot,
    actorId: string,
    startingCommit?: string,
    now?: string,
    reportCorrection?: { validationErrors: string[]; previousResponse: string; startingCommit?: string },
    developerGuidance?: string,
    /** The task a retry is for: with tasks side by side its correction must reach that task only. */
    retriedTaskId?: string
  ): Promise<OrchestrationSnapshot> {
    if (snapshot.run.status !== 'executing') return snapshot;
    if (snapshot.run.currentTaskId) {
      // Serial: one task at a time. Parallel: fill free slots beside the running tasks, never
      // while a pause waits for them to settle.
      if (this.maxFor(snapshot) <= 1 || snapshot.run.pauseRequestedAt) return snapshot;
      return this.startBesideUnlocked(snapshot, actorId, now, retriedTaskId ? { taskId: retriedTaskId, startingCommit, reportCorrection, developerGuidance } : undefined);
    }
    try {
      this.store.ensureOrchestrationPlanDocuments(snapshot.run.id);
    } catch (error) {
      return this.store.transitionOrchestrationRun({ runId: snapshot.run.id, expectedRevision: snapshot.run.revision, nextStatus: 'blocked', actorId,
        reason: `Plan document could not be saved before dispatch: ${error instanceof Error ? error.message : 'Storage unavailable'}`, now });
    }
    const parallel = this.maxFor(snapshot) > 1;
    const stopped = parallel ? stoppedRequiredTask(snapshot) : undefined;
    if (stopped) return this.stopOnParallelFailure(snapshot, stopped.id, actorId, now);
    if (snapshot.run.pauseRequestedAt) {
      return this.store.transitionOrchestrationRun({
        runId: snapshot.run.id,
        expectedRevision: snapshot.run.revision,
        nextStatus: 'paused',
        actorId,
        reason: 'The current step is complete. The build is paused before the next specialist handoff.',
        clearPauseRequest: true,
        now
      });
    }
    const candidates = parallel ? dispatchableTasks(snapshot, this.maxFor(snapshot)) : [];
    const next = parallel
      ? candidates.find(task => task.id === retriedTaskId) ?? candidates[0]
      : selectNextReadyTask(snapshot.run.plan, snapshot.tasks);
    if (!next) return this.closeSchedulingWindow(snapshot, actorId, now);

    const budgetStop = this.recoveryBudgetStop(snapshot);
    if (budgetStop) {
      return this.store.transitionOrchestrationRun({
        runId: snapshot.run.id,
        expectedRevision: snapshot.run.revision,
        nextStatus: 'blocked',
        actorId,
        reason: budgetStop.reason,
        evidence: { recoveryBudgetVersion: 1, ...budgetStop.evidence },
        now
      });
    }

    // In parallel, a retry's correction belongs to the retried task alone.
    const ownsRetryContext = !parallel || !retriedTaskId || next.id === retriedTaskId;
    const started = ownsRetryContext
      ? await this.launchTaskUnlocked(snapshot, next, actorId, startingCommit, now, reportCorrection, developerGuidance)
      : await this.launchTaskUnlocked(snapshot, next, actorId, undefined, now);
    return parallel && started.run.status === 'executing' && started.run.currentTaskId
      ? this.startBesideUnlocked(started, actorId, now)
      : started;
  }

  /** Start every task dispatchableTasks allows beside the ones already running. */
  private async startBesideUnlocked(
    snapshot: OrchestrationSnapshot,
    actorId: string,
    now?: string,
    retry?: { taskId: string; startingCommit?: string; reportCorrection?: { validationErrors: string[]; previousResponse: string; startingCommit?: string }; developerGuidance?: string }
  ): Promise<OrchestrationSnapshot> {
    let current = snapshot;
    for (let slot = 0; slot < this.maxConcurrentTasks; slot++) {
      if (current.run.status !== 'executing' || !current.run.currentTaskId || current.run.pauseRequestedAt) break;
      // A spent budget stops the build at the next serial handoff, once the running tasks settle.
      if (this.recoveryBudgetStop(current)) break;
      const candidates = dispatchableTasks(current, this.maxFor(current)).filter(task => !isActiveTask(current.run, task.id));
      const candidate = candidates.find(task => task.id === retry?.taskId) ?? candidates[0];
      if (!candidate) break;
      current = candidate.id === retry?.taskId
        ? await this.launchTaskUnlocked(current, candidate, actorId, retry.startingCommit, now, retry.reportCorrection, retry.developerGuidance)
        : await this.launchTaskUnlocked(current, candidate, actorId, undefined, now);
    }
    return current;
  }

  /**
   * A required task stopped while others ran beside it. Nothing new started since, and now that the
   * others have settled the build stops on that failure, as a serial build would have at once.
   */
  private stopOnParallelFailure(snapshot: OrchestrationSnapshot, taskId: string, actorId: string, now?: string): OrchestrationSnapshot {
    const task = snapshot.tasks.find(item => item.id === taskId)!;
    const attempt = [...snapshot.attempts].reverse().find(item => item.taskId === taskId);
    const detail = attempt?.failureReason ? ` ${safeRecoverySummary(attempt.failureReason)}` : '';
    return this.store.transitionOrchestrationRun({
      runId: snapshot.run.id,
      expectedRevision: snapshot.run.revision,
      nextStatus: 'blocked',
      actorId,
      reason: `${task.title} stopped while other tasks were running, so Alpha let them finish and started nothing new. Alpha preserved the work and error details for review.${detail}`,
      clearPauseRequest: Boolean(snapshot.run.pauseRequestedAt),
      now
    });
  }

  private async launchTaskUnlocked(
    snapshot: OrchestrationSnapshot,
    next: OrchestrationSnapshot['tasks'][number],
    actorId: string,
    startingCommit?: string,
    now?: string,
    reportCorrection?: { validationErrors: string[]; previousResponse: string; startingCommit?: string },
    developerGuidance?: string
  ): Promise<OrchestrationSnapshot> {
    const attemptId = `attempt-${randomUUID()}`;
    const contextManifest = {
      ...this.createFixtureManifest(snapshot, next.id),
      ...(reportCorrection ? {
        reportOnlyReportRetry: true,
        ...(reportCorrection.startingCommit ? { reportOnlyBaselineCommit: reportCorrection.startingCommit } : {})
      } : {})
    };
    let baseRequest: OrchestrationLaunchRequest;
    let prepared: PreparedOrchestrationTask = {};
    try {
      const taskRepository = next.repository ?? snapshot.run.repository;
      const taskWorkspace = repositoryWorkspaceForTask(snapshot, next.id) ?? legacySingleRepositoryWorkspace(snapshot.run, taskRepository);
      if (!taskWorkspace) throw new Error(`The repository assigned to task ${next.id} is not part of this build.`);
      const taskPackage = await this.createTaskPackage(snapshot, next.id, reportCorrection, developerGuidance);
      baseRequest = {
        runId: snapshot.run.id,
        workspaceId: snapshot.run.workspaceId,
        projectId: snapshot.run.projectId,
        issueId: snapshot.run.issueId,
        repository: taskWorkspace.repository,
        planVersion: snapshot.run.planVersion,
        branchName: taskWorkspace.branchName,
        workingDir: taskWorkspace.worktreePath,
        baseRef: taskWorkspace.baseRef,
        baseCommit: taskWorkspace.baseCommit,
        taskId: next.id,
        taskTitle: next.title,
        taskDescription: next.description,
        taskKind: next.kind,
        ownerAgentId: next.ownerAgentId,
        attemptId,
        attemptNumber: next.attemptCount + 1,
        taskPackage,
        contextManifest
      };
      try {
        prepared = await this.executor.prepare?.(baseRequest) ?? {};
      } catch (error) {
        return this.failPreparation(snapshot, next, attemptId, baseRequest.baseCommit, contextManifest, error, actorId, now);
      }
    } catch (error) {
      return this.blockUnpreparedTask(snapshot, next, error, actorId, now);
    }
    const finalContextManifest = {
      ...contextManifest,
      ...(prepared.contextManifest ?? {}),
      packageVersion: baseRequest.taskPackage.packageVersion,
      reportSchemaVersion: baseRequest.taskPackage.reportSchemaVersion
    };
    if (prepared.branchName && prepared.workingDir && prepared.baseRef && prepared.startingCommit) {
      this.store.bindOrchestrationWorkspace({
        runId: snapshot.run.id,
        repository: baseRequest.repository,
        branchName: prepared.branchName,
        baseRef: prepared.baseRef,
        baseCommit: prepared.startingCommit,
        worktreePath: prepared.workingDir,
        actorId
      });
    }
    const started = this.store.startOrchestrationAttempt({
      runId: snapshot.run.id,
      taskId: next.id,
      expectedTaskRevision: next.revision,
      attemptId,
      maxConcurrentTasks: this.maxFor(snapshot),
      startingCommit: prepared.startingCommit ?? startingCommit,
      personaHash: prepared.personaHash,
      modelProvider: prepared.modelProvider,
      modelName: prepared.modelName,
      contextManifest: finalContextManifest,
      actorId,
      now
    });
    const attempt = started.attempts.find(item => item.id === attemptId);
    if (!attempt) throw new Error('The specialist attempt could not be read after it was persisted.');

    const launch: OrchestrationLaunchRequest = {
      ...baseRequest,
      runId: started.run.id,
      attemptNumber: attempt.attemptNumber,
      contextManifest: finalContextManifest,
      branchName: prepared.branchName,
      workingDir: prepared.workingDir,
      baseRef: prepared.baseRef,
      personaHash: prepared.personaHash,
      modelProvider: prepared.modelProvider,
      modelName: prepared.modelName
    };
    try {
      const receipt = await this.launchWithDeadline(launch);
      return runWithWorkspace(started.run.workspaceId, () => {
        return this.store.bindOrchestrationAttempt({
          runId: started.run.id,
          attemptId,
          prototypeRunId: receipt.prototypeRunId,
          actorId
        });
      });
    } catch (error) {
      return runWithWorkspace(started.run.workspaceId, () => this.reconcileFailedLaunch(started, next.id, attemptId, error, actorId));
    }
  }

  /** The executor could not prepare the task: record a failed attempt, and stop the build unless others still run. */
  private failPreparation(
    snapshot: OrchestrationSnapshot,
    next: OrchestrationSnapshot['tasks'][number],
    attemptId: string,
    baseCommit: string | undefined,
    contextManifest: Record<string, unknown>,
    error: unknown,
    actorId: string,
    now?: string
  ): OrchestrationSnapshot {
    const reason = error instanceof Error ? error.message : 'The task workspace or persona could not be prepared.';
    const started = this.store.startOrchestrationAttempt({
      runId: snapshot.run.id,
      taskId: next.id,
      expectedTaskRevision: next.revision,
      attemptId,
      maxConcurrentTasks: this.maxFor(snapshot),
      startingCommit: baseCommit,
      contextManifest: { ...contextManifest, orchestrationPreparationFailed: true },
      actorId,
      now
    });
    const failedTask = started.tasks.find(item => item.id === next.id);
    if (!failedTask) throw new Error('The failed preparation attempt could not be read after it was persisted.');
    const failed = this.store.failOrchestrationAttempt({
      runId: started.run.id,
      taskId: next.id,
      attemptId,
      expectedTaskRevision: failedTask.revision,
      reason,
      actorId: 'orchestrator'
    });
    // With tasks still running beside it, the build stops on this once they settle (stopOnParallelFailure).
    return failed.run.status === 'executing' && !failed.run.currentTaskId
      ? this.store.transitionOrchestrationRun({
          runId: failed.run.id,
          expectedRevision: failed.run.revision,
          nextStatus: 'blocked',
          actorId,
          reason: `The task could not be prepared for its specialist: ${reason}`,
          now
        })
      : failed;
  }

  /** The task package or workspace could not be built: block the task, and the build unless others still run. */
  private blockUnpreparedTask(snapshot: OrchestrationSnapshot, next: OrchestrationSnapshot['tasks'][number], error: unknown, actorId: string, now?: string): OrchestrationSnapshot {
    const reason = error instanceof Error ? error.message : 'The task workspace or persona could not be prepared.';
    const blocked = this.store.transitionOrchestrationTask({
      runId: snapshot.run.id,
      taskId: next.id,
      expectedRevision: next.revision,
      nextStatus: 'blocked',
      actorId,
      reason,
      now
    });
    if (blocked.run.status !== 'executing' || blocked.run.currentTaskId) return blocked;
    return this.store.transitionOrchestrationRun({
      runId: blocked.run.id,
      expectedRevision: blocked.run.revision,
      nextStatus: 'blocked',
      actorId,
      reason,
      now
    });
  }

  /** Start the specialist, giving up after the launch deadline; a late start is stopped so no writer is left behind. */
  private async launchWithDeadline(launch: OrchestrationLaunchRequest): Promise<{ prototypeRunId: string }> {
    const deadline = launchDeadlineMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const launching = this.executor.launch(launch);
    return Promise.race([
      launching,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`The specialist did not start within ${Math.round(deadline / 1000)} seconds, so Alpha stopped waiting. Nothing was changed; if the process starts late, Alpha stops it. Retry the task when ready.`));
        }, deadline);
        timer.unref?.();
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer);
      // A launch that returns after Alpha gave up must not leave a writer behind.
      if (timedOut) void launching.then(late => this.executor.cancel?.(late.prototypeRunId)).catch(() => undefined);
    });
  }

  /** The specialist did not start: fail its attempt, and stop the build unless others still run. */
  private reconcileFailedLaunch(started: OrchestrationSnapshot, taskId: string, attemptId: string, error: unknown, actorId: string): OrchestrationSnapshot {
    const current = this.store.getOrchestrationSnapshot(started.run.id);
    const currentTask = current?.tasks.find(item => item.id === taskId);
    const active = current?.attempts.find(item => item.id === attemptId);
    if (!current) throw new Error('Orchestration run disappeared while its task launch was being reconciled.');
    if (!currentTask || !active || !['starting', 'running'].includes(active.status)) return current;
    const launchError = error instanceof Error ? error.message : 'The executor failed to start the task.';
    const failed = this.store.failOrchestrationAttempt({
      runId: started.run.id,
      taskId,
      attemptId,
      expectedTaskRevision: currentTask.revision,
      reason: launchError,
      actorId
    });
    if (failed.run.status !== 'executing' || failed.run.currentTaskId) return failed;
    return this.store.transitionOrchestrationRun({
      runId: failed.run.id,
      expectedRevision: failed.run.revision,
      nextStatus: 'blocked',
      actorId,
      reason: `Specialist launch failed before the task could run: ${launchError}`,
    });
  }

  private recoveryBudgetStop(snapshot: OrchestrationSnapshot): { reason: string; evidence: Record<string, unknown> } | undefined {
    if (ALPHA_ORCHESTRATION_MAX_BUILD_AGE_MS > 0) {
      const createdAt = Date.parse(snapshot.run.createdAt);
      if (!Number.isFinite(createdAt)) {
        return {
          reason: 'Alpha could not verify the build age limit because its start time is missing. Review the saved build before continuing.',
          evidence: { budgetType: 'elapsed_time', measuredMs: null, limitMs: ALPHA_ORCHESTRATION_MAX_BUILD_AGE_MS }
        };
      }
      const elapsedMs = Math.max(0, Date.now() - createdAt);
      if (elapsedMs >= ALPHA_ORCHESTRATION_MAX_BUILD_AGE_MS) {
        return {
          reason: `The build reached its configured elapsed-time budget (${Math.round(elapsedMs / 60_000)} of ${Math.round(ALPHA_ORCHESTRATION_MAX_BUILD_AGE_MS / 60_000)} minutes). Saved work is preserved; increase the limit or review the build before continuing.`,
          evidence: { budgetType: 'elapsed_time', measuredMs: elapsedMs, limitMs: ALPHA_ORCHESTRATION_MAX_BUILD_AGE_MS }
        };
      }
    }

    const prototypeRunIds = [...new Set(snapshot.attempts.flatMap(attempt => attempt.prototypeRunId ? [attempt.prototypeRunId] : []))];
    const prototypeRuns = new Map(this.store.getPrototypeRuns()
      .filter(run => prototypeRunIds.includes(run.id)).map(run => [run.id, run]));
    const usageRuns = prototypeRunIds.map(id => prototypeRuns.get(id));
    if (ALPHA_ORCHESTRATION_MAX_TOKENS > 0) {
      const missing = usageRuns.filter(run => !run?.usage || typeof run.usage.inputTokens !== 'number' || typeof run.usage.outputTokens !== 'number').length;
      const measuredTokens = usageRuns.reduce((total, run) => total + (run?.usage?.inputTokens ?? 0) + (run?.usage?.outputTokens ?? 0), 0);
      if (missing) {
        return {
          reason: `Alpha cannot verify the configured token budget because ${missing} agent run${missing === 1 ? ' has' : 's have'} incomplete usage data. Review the saved build or use a provider that reports both input and output tokens before continuing.`,
          evidence: { budgetType: 'tokens', measuredTokens, limitTokens: ALPHA_ORCHESTRATION_MAX_TOKENS, runsMissingUsage: missing }
        };
      }
      if (measuredTokens >= ALPHA_ORCHESTRATION_MAX_TOKENS) {
        return {
          reason: `The build reached its configured token budget (${measuredTokens.toLocaleString()} of ${ALPHA_ORCHESTRATION_MAX_TOKENS.toLocaleString()} tokens). Saved work is preserved; increase the limit or review the build before continuing.`,
          evidence: { budgetType: 'tokens', measuredTokens, limitTokens: ALPHA_ORCHESTRATION_MAX_TOKENS }
        };
      }
    }
    if (ALPHA_ORCHESTRATION_MAX_COST_USD > 0) {
      const missing = usageRuns.filter(run => typeof run?.usage?.costUsd !== 'number').length;
      const measuredCostUsd = usageRuns.reduce((total, run) => total + (run?.usage?.costUsd ?? 0), 0);
      if (missing) {
        return {
          reason: `Alpha cannot verify the configured cost budget because ${missing} agent run${missing === 1 ? ' has' : 's have'} no reported cost. Review the saved build or use a provider that reports cost before continuing.`,
          evidence: { budgetType: 'cost', measuredCostUsd, limitCostUsd: ALPHA_ORCHESTRATION_MAX_COST_USD, runsMissingCost: missing }
        };
      }
      if (measuredCostUsd >= ALPHA_ORCHESTRATION_MAX_COST_USD) {
        return {
          reason: `The build reached its configured cost budget ($${measuredCostUsd.toFixed(2)} of $${ALPHA_ORCHESTRATION_MAX_COST_USD.toFixed(2)}). Saved work is preserved; increase the limit or review the build before continuing.`,
          evidence: { budgetType: 'cost', measuredCostUsd, limitCostUsd: ALPHA_ORCHESTRATION_MAX_COST_USD }
        };
      }
    }
    return undefined;
  }

  private async closeSchedulingWindow(snapshot: OrchestrationSnapshot, actorId: string, now?: string): Promise<OrchestrationSnapshot> {
    if (!allRequiredTasksAccepted(snapshot.tasks)) {
      return this.store.transitionOrchestrationRun({
        runId: snapshot.run.id,
        expectedRevision: snapshot.run.revision,
        nextStatus: 'blocked',
        actorId,
        reason: 'No eligible task can run, but required work remains unresolved.',
        now
      });
    }

    const milestone = snapshot.run.plan.milestones?.find(item => !snapshot.run.plan.tasks.some(task => task.milestoneId === item.id));
    if (milestone) {
      const planningKey = `${snapshot.run.workspaceId}/${snapshot.run.id}`;
      try {
        const budgetStop = this.recoveryBudgetStop(snapshot);
        if (budgetStop) throw new Error(budgetStop.reason);
        if (!this.planNextMilestone) throw new Error('Milestone planning is unavailable in this executor.');
        // The planner reads the working copies; repair or rebuild them first.
        await this.executor.ensureWorkspaces?.(snapshot);
        this.planningMilestones.add(planningKey);
        const expanded = await this.appendMilestone(snapshot, milestone, actorId);
        this.planningMilestones.delete(planningKey);
        return await this.dispatchNextUnlocked(expanded, actorId);
      } catch (error) {
        const latest = this.store.getOrchestrationSnapshot(snapshot.run.id)!;
        if (latest.run.status !== 'executing' || latest.run.currentTaskId) return latest;
        const message = error instanceof Error ? error.message : 'Planning failed.';
        // A lost working copy is not a planning failure: no retry can fix it, so say so plainly.
        return this.store.transitionOrchestrationRun({ runId: latest.run.id, expectedRevision: latest.run.revision, nextStatus: 'blocked', actorId,
          reason: isBuildWorkspaceLost(message) ? message : `Milestone planning stopped before dispatch: ${message}`, now });
      } finally {
        this.planningMilestones.delete(planningKey);
      }
    }

    let current = snapshot;
    for (const task of current.tasks) {
      if (task.required || !['pending', 'ready', 'failed', 'blocked'].includes(task.status)) continue;
      current = this.store.transitionOrchestrationTask({
        runId: current.run.id,
        taskId: task.id,
        expectedRevision: task.revision,
        nextStatus: 'superseded',
        actorId,
        reason: 'Optional task omitted after all required work was accepted.',
        now
      });
    }
    return this.store.transitionOrchestrationRun({
      runId: current.run.id,
      expectedRevision: current.run.revision,
      nextStatus: 'validating',
      actorId,
      now
    });
  }

  private createFixtureManifest(snapshot: OrchestrationSnapshot, taskId: string): Record<string, unknown> {
    const task = snapshot.tasks.find(item => item.id === taskId)!;
    const dependencyIds = contextDependencyIds(snapshot, taskId);
    const acceptedDependencies = snapshot.tasks
      .filter(item => dependencyIds.has(item.id) && item.status === 'accepted')
      .map(item => ({ taskId: item.id, revision: item.acceptedRevision ?? item.revision }));
    return {
      manifestVersion: 1,
      reportSchemaVersion: ORCHESTRATION_AGENT_REPORT_SCHEMA_VERSION,
      runId: snapshot.run.id,
      planVersion: snapshot.run.planVersion,
      taskId,
      ownerAgentId: task.ownerAgentId,
      requirementIds: task.requirementIds,
      acceptedDependencies
    };
  }

  private async createTaskPackage(
    snapshot: OrchestrationSnapshot,
    taskId: string,
    reportCorrection?: { validationErrors: string[]; previousResponse: string; startingCommit?: string },
    developerGuidance?: string
  ): Promise<OrchestrationTaskPackage> {
    const task = snapshot.tasks.find(item => item.id === taskId)!;
    const requirementIds = new Set(task.requirementIds);
    const dependencyIds = contextDependencyIds(snapshot, taskId);
    const acceptedDependencies = snapshot.tasks
      .filter(item => dependencyIds.has(item.id) && item.status === 'accepted')
      .map(item => {
        const acceptedAttempt = [...snapshot.attempts]
          .reverse()
          .find(attempt => attempt.taskId === item.id && attempt.status === 'accepted');
        const result = acceptedAttempt?.result ?? {};
        const summary = typeof result.summary === 'string' ? result.summary.slice(0, 2_000) : 'Accepted; no summary was submitted.';
        const report = result.agentReport && typeof result.agentReport === 'object'
          ? result.agentReport as Record<string, unknown>
          : {};
        const acceptanceEvidence = result.acceptanceEvidence && typeof result.acceptanceEvidence === 'object'
          ? result.acceptanceEvidence as Record<string, unknown>
          : {};
        const verification = result.verification && typeof result.verification === 'object'
          ? result.verification as Record<string, unknown>
          : {};
        const observed = verification.observed && typeof verification.observed === 'object'
          ? verification.observed as Record<string, unknown>
          : {};
        const commands = Array.isArray(observed.commands)
          ? observed.commands as Array<Record<string, unknown>>
          : [];
        const verificationStatus: OrchestrationTaskPackage['acceptedDependencies'][number]['verificationStatus'] =
          ['passed', 'failed', 'skipped', 'cancelled'].includes(String(observed.status))
          ? observed.status as 'passed' | 'failed' | 'skipped' | 'cancelled'
          : 'not_recorded';
        const missingScripts = Array.isArray(observed.missingScripts)
          ? observed.missingScripts.filter((script): script is string => typeof script === 'string').slice(0, 20)
          : [];
        const coverage = Array.isArray(report.requirementCoverage)
          ? report.requirementCoverage as Array<Record<string, unknown>>
          : [];
        const deliverables = Array.isArray(report.deliverables)
          ? report.deliverables as Array<Record<string, unknown>>
          : [];
        const artifact = acceptedAttempt && snapshot.artifacts.find(candidate =>
          candidate.attemptId === acceptedAttempt.id && candidate.type === 'task_result'
        );
        return {
          taskId: item.id,
          taskKind: item.kind,
          dependencyAudits: Array.isArray(acceptanceEvidence.dependencyAudits) ? acceptanceEvidence.dependencyAudits as DependencyAuditEvidence[] : undefined,
          ownerAgentId: item.ownerAgentId,
          acceptedRevision: item.acceptedRevision ?? item.revision,
          summary,
          resultCommit: acceptedAttempt?.resultCommit,
          resultArtifactHash: artifact?.contentHash,
          requirementCoverage: coverage.slice(0, 12).flatMap(item =>
            typeof item.requirementId === 'string' && typeof item.evidence === 'string'
              ? [{ requirementId: item.requirementId.slice(0, 80), evidence: item.evidence.slice(0, 500) }]
              : []
          ),
          deliverables: deliverables.slice(0, 20).flatMap(item =>
            typeof item.summary === 'string'
              ? [{
                  summary: item.summary.slice(0, 500),
                  paths: Array.isArray(item.paths)
                    ? item.paths.filter((filePath): filePath is string => typeof filePath === 'string').slice(0, 60)
                    : []
                }]
              : []
          ),
          verificationStatus,
          missingScripts,
          observedChecks: commands.slice(0, 20).map(command => {
            const commandInfo = command.command && typeof command.command === 'object'
              ? command.command as Record<string, unknown>
              : {};
            const script = command.script ?? commandInfo.script ?? command.display ?? commandInfo.display;
            const exitCode = command.exitCode;
            const signal = command.signal;
            return {
              script: typeof script === 'string' ? script.slice(0, 180) : 'Registered check',
              result: exitCode === 0 && (signal === null || signal === undefined)
                ? 'passed' as const
                : exitCode === null || exitCode === undefined ? 'not_run' as const : 'failed' as const
            };
          }),
          changedPaths: Array.isArray(acceptanceEvidence.changedPaths)
            ? acceptanceEvidence.changedPaths.filter((filePath): filePath is string => typeof filePath === 'string').slice(0, 60)
            : [],
          ...(() => {
            const evolved = Array.isArray(acceptanceEvidence.evolvedAcceptedPaths)
              ? acceptanceEvidence.evolvedAcceptedPaths.flatMap((item: unknown) => {
                const entry = item && typeof item === 'object' ? item as Record<string, unknown> : {};
                return typeof entry.path === 'string' && typeof entry.ownerTaskId === 'string'
                  ? [{ path: entry.path, ownerTaskId: entry.ownerTaskId }] : [];
              }).slice(0, 60)
              : [];
            return evolved.length ? { evolvedAcceptedPaths: evolved } : {};
          })()
        };
      });
    const reviewInputs = task.kind === 'review' && !reportCorrection
      ? await this.createReviewInputs(snapshot, task)
      : [];
    const memory = await repositoryMemoryAtCheckpoints(snapshot);
    const productPicture = this.productPictureFor(snapshot);
    const taskPackage: OrchestrationTaskPackage = {
      packageVersion: 8,
      reportSchemaVersion: ORCHESTRATION_AGENT_REPORT_SCHEMA_VERSION,
      goal: snapshot.run.plan.goal,
      projectContext: snapshot.run.plan.projectContext ?? '',
      ...sharedApiContractFor(snapshot, task),
      ...(productPicture ? { productPicture } : {}),
      ...(memory.text ? { repositoryMemory: memory.text, repositoryMemorySources: memory.sources } : {}),
      ...(snapshot.run.plan.chatSkillIds?.length ? { chatSkillIds: snapshot.run.plan.chatSkillIds } : {}),
      ...(snapshot.run.plan.chatSkillGuidance ? { chatSkillGuidance: snapshot.run.plan.chatSkillGuidance } : {}),
      exclusions: snapshot.run.plan.exclusions,
      task: {
        id: task.id,
        title: task.title,
        kind: task.kind,
        ...(task.dependencyAudit ? { dependencyAudit: task.dependencyAudit } : {}),
        repository: task.repository ?? snapshot.run.repository,
        description: task.description,
        acceptanceCriteria: task.acceptanceCriteria,
        requiredChecks: buildTaskRequiredChecks(snapshot, task),
        scope: task.scope
      },
      requirements: snapshot.run.plan.requirements.filter(requirement => requirementIds.has(requirement.id)),
      acceptedDependencies: reportCorrection ? [] : acceptedDependencies,
      reviewInputs,
      corrections: reportCorrection ? [] : snapshot.findings
        .filter(finding => finding.correctionTaskId === taskId && finding.status === 'open')
        .map(finding => {
          const evidence = finding.evidence;
          const instruction = typeof evidence.instruction === 'string' ? evidence.instruction
            : typeof evidence.message === 'string' ? evidence.message
              : typeof evidence.reason === 'string' ? evidence.reason
                : 'Resolve the recorded acceptance finding and provide evidence.';
          const title = typeof evidence.title === 'string' ? evidence.title.slice(0, 240) : undefined;
          const detail = typeof evidence.evidence === 'string' ? evidence.evidence
            : typeof evidence.detail === 'string' ? evidence.detail
              : typeof evidence.reason === 'string' ? evidence.reason : undefined;
          const location = finding.path ? `Path: ${finding.path}. ` : '';
          const failure = detail ? `Evidence: ${detail.slice(0, 1_000)} ` : '';
          return `[finding:${finding.id}] ${title ? `${title}. ` : ''}${location}${failure}Requested: ${instruction.slice(0, 2_000)}`;
        }),
      findingIds: reportCorrection ? [] : snapshot.findings
        .filter(finding => finding.correctionTaskId === taskId && finding.status === 'open')
        .map(finding => finding.id)
    };
    const earlierAttemptChangedPaths = await this.earlierAttemptChangedPaths(snapshot, taskId);
    if (earlierAttemptChangedPaths.length) taskPackage.earlierAttemptChangedPaths = earlierAttemptChangedPaths;
    const plannerReadPaths = (snapshot.run.plan.plannerReads ?? [])
      .filter(read => sameRepository(read.repository, taskPackage.task.repository))
      .map(read => read.path)
      .slice(0, MAX_PLANNER_READ_PATHS_PER_TASK);
    if (!reportCorrection && plannerReadPaths.length) taskPackage.plannerReadPaths = plannerReadPaths;
    if (!reportCorrection && developerGuidance?.trim()) {
      taskPackage.developerGuidance = developerGuidance.trim().slice(0, MAX_RECOVERY_GUIDANCE_CHARS);
    }
    if (reportCorrection) {
      taskPackage.reportCorrection = {
        validationErrors: reportCorrection.validationErrors.slice(0, 8).map(error => error.slice(0, 500)),
        previousResponse: reportCorrection.previousResponse.slice(0, 12_000)
      };
    }
    // The latest earlier attempt that failed or was refused: a retry that cannot see why the
    // last try ended asks for "the failure details" instead of fixing them.
    const priorFailure = [...snapshot.attempts].reverse().find(attempt =>
      attempt.taskId === taskId && (attempt.status === 'failed' || attempt.status === 'rejected') && attempt.failureReason
    );
    if (!reportCorrection && priorFailure?.failureReason) {
      taskPackage.corrections.push(
        repairGuidanceForFailure(priorFailure.failureReason)
      );
    }
    if (task.kind === 'review' && Buffer.byteLength(JSON.stringify(taskPackage), 'utf8') > MAX_REVIEW_CONTEXT_BYTES) {
      throw new Error(`The independent review package exceeds Alpha’s ${MAX_REVIEW_CONTEXT_BYTES / 1024} KiB context limit. Split the work into smaller tasks or request human review.`);
    }
    return taskPackage;
  }

  /** The team product picture for a task, read now from this store, sized beside the plan's project context. */
  private productPictureFor(snapshot: OrchestrationSnapshot): string {
    const project = this.store.getProjects().find(item => item.id === snapshot.run.projectId);
    return project ? agentProductPicture(project, snapshot.run.plan.projectContext, storeProductPictureSource(this.store)) : '';
  }

  private async createReviewInputs(
    snapshot: OrchestrationSnapshot,
    reviewTask: OrchestrationSnapshot['tasks'][number]
  ): Promise<OrchestrationTaskPackage['reviewInputs']> {
    const taskById = new Map(snapshot.tasks.map(item => [item.id, item]));
    const ancestors = new Set<string>();
    const visit = (taskId: string) => {
      for (const dependencyId of taskById.get(taskId)?.dependsOn ?? []) {
        if (ancestors.has(dependencyId)) continue;
        ancestors.add(dependencyId);
        visit(dependencyId);
      }
    };
    visit(reviewTask.id);

    const codeTasks = new Map<string, OrchestrationSnapshot['tasks'][number]>();
    for (const ancestorId of ancestors) {
      const candidate = taskById.get(ancestorId);
      if (!candidate || candidate.status !== 'accepted' || !isImplementationTask(candidate.kind)) continue;
      codeTasks.set(candidate.id, candidate);
      if (candidate.correctionOfTaskId) {
        const root = taskById.get(candidate.correctionOfTaskId);
        if (root?.status === 'accepted') codeTasks.set(root.id, root);
      }
    }

    if (!codeTasks.size) return [];

    const results: OrchestrationTaskPackage['reviewInputs'] = [];
    let totalBytes = 0;
    for (const codeTask of codeTasks.values()) {
      const repositoryWorkspace = repositoryWorkspaceForTask(snapshot, codeTask.id);
      if (!repositoryWorkspace) throw new Error(`The accepted code task ${codeTask.id} has no authorized repository workspace. Preserve the build and use human review.`);
      const worktree = repositoryWorkspace.worktreePath;
      const attempt = [...snapshot.attempts].reverse().find(item => item.taskId === codeTask.id && item.status === 'accepted');
      const acceptanceEvidence = attempt?.result?.acceptanceEvidence && typeof attempt.result.acceptanceEvidence === 'object'
        ? attempt.result.acceptanceEvidence as Record<string, unknown>
        : undefined;
      const diffStartingCommit = typeof acceptanceEvidence?.diffStartingCommit === 'string'
        ? acceptanceEvidence.diffStartingCommit
        : attempt?.startingCommit;
      if (!diffStartingCommit || !attempt?.resultCommit) {
        throw new Error(`Accepted task ${codeTask.id} is missing its immutable diff commits. Preserve the build and use human review.`);
      }
      const [diff, changedPaths, generatedFiles] = await Promise.all([
        getGitDiffPatch(worktree, diffStartingCommit, attempt.resultCommit, GENERATED_LOCKFILES),
        getGitChangedPaths(worktree, diffStartingCommit, attempt.resultCommit),
        getGitDiffNumstat(worktree, diffStartingCommit, attempt.resultCommit, GENERATED_LOCKFILES)
      ]);
      totalBytes += Buffer.byteLength(diff, 'utf8');
      if (totalBytes > MAX_REVIEW_CONTEXT_BYTES) {
        throw new Error(`The independent review needs more than ${MAX_REVIEW_CONTEXT_BYTES / 1024} KiB of accepted code changes. Split the work into smaller tasks or request human review.`);
      }
      const relatedFindings = snapshot.findings
        .filter(finding => finding.status === 'open' && finding.correctionTaskId === codeTask.id)
        .map(finding => ({
          findingId: finding.id,
          title: typeof finding.evidence.title === 'string' ? finding.evidence.title.slice(0, 180) : 'Review finding',
          severity: finding.severity,
          path: finding.path,
          evidence: typeof finding.evidence.evidence === 'string' ? finding.evidence.evidence.slice(0, 350) : 'No evidence text was recorded.',
          instruction: typeof finding.evidence.instruction === 'string' ? finding.evidence.instruction.slice(0, 450) : 'Recheck the recorded issue.'
        }));
      const diffHash = createHash('sha256').update(diff).digest('hex');
      const sourceBudget = Math.min(MAX_REVIEW_SOURCE_CONTEXT_BYTES, MAX_REVIEW_CONTEXT_BYTES - totalBytes);
      const sourceFiles = await this.readReviewSourceContext(
        worktree, codeTask, attempt, changedPaths.filter(file => !isGeneratedLockfile(file)), sourceBudget, !diff.trim() && !generatedFiles.length
      );
      results.push({
        taskId: codeTask.id,
        title: codeTask.title,
        repository: repositoryWorkspace.repository,
        ownerAgentId: codeTask.ownerAgentId,
        startingCommit: diffStartingCommit,
        resultCommit: attempt.resultCommit,
        changedPaths,
        diff,
        diffHash,
        ...(generatedFiles.length ? { generatedFiles: await Promise.all(generatedFiles.map(async file => {
          const name = file.path.split('/').pop();
          const text = name === 'package-lock.json' || name === 'npm-shrinkwrap.json'
            ? await getGitFileAtCommit(worktree, attempt.resultCommit!, file.path, 8 * 1024 * 1024).catch(() => undefined)
            : undefined;
          const summary = text ? summarizeNpmLockfile(text) : undefined;
          return summary ? { ...file, summary } : file;
        })) } : {}),
        ...(sourceFiles.length ? { sourceFiles } : {}),
        relatedFindings
      });
      for (const file of results.at(-1)?.sourceFiles ?? []) {
        totalBytes += Buffer.byteLength(file.content, 'utf8');
        if (totalBytes > MAX_REVIEW_CONTEXT_BYTES) {
          throw new Error(`The independent review needs more than ${MAX_REVIEW_CONTEXT_BYTES / 1024} KiB of accepted code and source context. Split the work into smaller tasks or request human review.`);
        }
      }
    }
    return results;
  }

  /**
   * Files this task's earlier attempts left in the checkpoint a retry continues from (the same
   * checkpoint the executor requires a retry to start at). Empty for a first attempt.
   */
  private async earlierAttemptChangedPaths(snapshot: OrchestrationSnapshot, taskId: string): Promise<string[]> {
    const workspace = repositoryWorkspaceForTask(snapshot, taskId);
    const checkpoint = [...snapshot.attempts].reverse().find(attempt => attempt.taskId === taskId && attempt.resultCommit &&
      ['failed', 'rejected', 'recovery_required'].includes(attempt.status))?.resultCommit;
    const baseline = workspace && taskChangeBaseline(snapshot, taskId, workspace.baseCommit);
    if (!workspace || !checkpoint || !baseline || checkpoint === baseline) return [];
    try {
      return (await getGitChangedPaths(workspace.worktreePath, baseline, checkpoint)).slice(0, 200);
    } catch (error) {
      // Acceptance still measures the whole task, and names any file the report leaves out.
      logError(`${snapshot.run.id}: could not list ${taskId}'s earlier attempt files: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private async readReviewSourceContext(
    worktree: string,
    task: OrchestrationSnapshot['tasks'][number],
    acceptedAttempt: OrchestrationSnapshot['attempts'][number],
    changedPaths: string[],
    maxContextBytes: number,
    required: boolean
  ): Promise<NonNullable<OrchestrationTaskPackage['reviewInputs'][number]['sourceFiles']>> {
    if (!task.scope.includePaths.length) {
      if (required) throw new Error(`Review input missing for ${task.id}: the accepted patch is empty and the task has no approved source paths. Add a concrete source/test path or request human review.`);
      return [];
    }
    if (maxContextBytes <= 0) return [];
    const report = acceptedAttempt.result?.agentReport as { deliverables?: Array<{ paths?: string[] }> } | undefined;
    const reportedPaths = (report?.deliverables ?? []).flatMap(deliverable => deliverable.paths ?? []);
    const tracked = await getGitTrackedPathsAtCommit(worktree, acceptedAttempt.resultCommit!);
    // Files the task changed outside its suggested paths are part of what the reviewer reads.
    const included = (filePath: string) => scopeAllowsPath(task.scope, filePath) || changedPaths.includes(filePath);
    const candidates = tracked.filter(filePath =>
      included(filePath) && REVIEW_SOURCE_EXTENSIONS.test(filePath) && !SENSITIVE_REVIEW_PATH.test(filePath)
    );
    const acceptedReportedPaths = [...new Set(reportedPaths)].filter(filePath => candidates.includes(filePath));
    const anchorPaths = [
      ...acceptedReportedPaths,
      ...changedPaths.filter(filePath => candidates.includes(filePath) && !acceptedReportedPaths.includes(filePath))
    ];
    const contents = new Map<string, string | undefined>();
    const readAtCommit = async (relativePath: string) => {
      if (!contents.has(relativePath)) {
        contents.set(relativePath, await getGitFileAtCommit(
          worktree, acceptedAttempt.resultCommit!, relativePath, MAX_REVIEW_SOURCE_FILE_BYTES
        ).catch(() => undefined));
      }
      return contents.get(relativePath);
    };
    // The remaining slots go to the files the changed code is connected to: what it
    // imports, its tests, and its folder. See reviewSourceRanking.
    const anchors: RankingAnchor[] = [];
    for (const anchorPath of anchorPaths.slice(0, MAX_REVIEW_SOURCE_FILES)) {
      const content = await readAtCommit(anchorPath);
      if (content !== undefined) anchors.push({ path: anchorPath, content });
    }
    const ordered = [
      ...anchorPaths,
      ...rankRelatedFiles(candidates.filter(filePath => !anchorPaths.includes(filePath)), anchors)
    ].slice(0, MAX_REVIEW_SOURCE_FILES);
    const files: NonNullable<OrchestrationTaskPackage['reviewInputs'][number]['sourceFiles']> = [];
    let contextBytes = 0;
    for (const relativePath of ordered) {
      const segments = relativePath.split('/');
      if (path.isAbsolute(relativePath) || segments.some(segment => !segment || segment === '.' || segment === '..')) continue;
      // An unreadable object is skipped; the immutable patch and the other scoped
      // source files are still packaged.
      const content = await readAtCommit(relativePath);
      if (content === undefined) continue;
      const size = Buffer.byteLength(content, 'utf8');
      if (contextBytes + size > maxContextBytes) break;
      contextBytes += size;
      files.push({ path: relativePath, content, contentHash: createHash('sha256').update(content).digest('hex') });
    }
    if (required && !files.length) {
      throw new Error(`Review input missing for ${task.id}: the accepted patch is empty and no readable source or test file was found within its approved paths. No reviewer attempt was started.`);
    }
    return files;
  }

  private serialize<T>(workspaceId: string, runId: string, action: () => Promise<T>): Promise<T> {
    const key = `${workspaceId}:${runId}`;
    const previous = this.transitionQueues.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(action);
    this.transitionQueues.set(key, current);
    void current.then(
      () => { if (this.transitionQueues.get(key) === current) this.transitionQueues.delete(key); },
      () => { if (this.transitionQueues.get(key) === current) this.transitionQueues.delete(key); }
    );
    return current;
  }
}

/** Preserve direct one-repository service integrations while product builds use saved per-repository workspaces. */
/** A provider refusing for capacity (HTTP 429, rate or quota limits), not a code failure. */
const RATE_LIMITED = /\b429\b|rate.?limit|too many requests|quota/i;

const runKey = (run: { workspaceId: string; id: string }) => `${run.workspaceId}/${run.id}`;

/** Where this task's repository keeps the generated API contract, and what the task does with it. */
function sharedApiContractFor(snapshot: OrchestrationSnapshot, task: OrchestrationSnapshot['tasks'][number]): Pick<OrchestrationTaskPackage, 'sharedApiContract'> {
  const contract = snapshot.run.plan.apiContract;
  if (!contract) return {};
  const buildPath = contractFileForTask(contract, task, snapshot.run.repository);
  if (buildPath) return { sharedApiContract: { path: buildPath, role: 'build' } };
  if (task.kind !== 'review') return {};
  const file = contract.files.find(item => sameRepository(item.repository, task.repository ?? snapshot.run.repository));
  return file ? { sharedApiContract: { path: file.path, role: 'review' } } : {};
}

function legacySingleRepositoryWorkspace(
  run: OrchestrationSnapshot['run'],
  repository: string
): { repository: string; branchName: string; baseRef: string; baseCommit: string; worktreePath: string } | undefined {
  const canonical = canonicalRepository;
  if (run.repositoryWorkspaces?.length || canonical(repository) !== canonical(run.repository)) return undefined;
  const suffix = run.id.replace(/[^a-zA-Z0-9]/g, '').slice(-20).toLowerCase();
  if (!suffix) return undefined;
  return {
    repository: run.repository,
    branchName: run.branchName ?? `alpha/orchestration/${suffix}`,
    baseRef: run.baseRef ?? 'HEAD',
    baseCommit: run.baseCommit ?? '',
    worktreePath: run.worktreePath ?? ''
  };
}

export function orchestrationRequestFingerprint(input: {
  repairScopeHash?: string;
  workspaceId: string;
  projectId: string;
  issueId: string;
  repository: string;
  repositories?: readonly string[];
  createdBy: string;
  originalRequest: string;
}): string {
  const repositories = [...new Set((input.repositories ?? [input.repository]).map(value => canonicalRepository(value)))].sort();
  return createHash('sha256').update(JSON.stringify({ ...input, repositories })).digest('hex');
}

/**
 * The project's repository memory as committed at each repository's checkpoint:
 * its latest accepted commit, or the build's base. Read from git, not the folder,
 * so uncommitted edits and changes after preparation never reach the task.
 */
export async function repositoryMemoryAtCheckpoints(snapshot: OrchestrationSnapshot): Promise<{ text: string; sources: Array<{ repository: string; file: string; version?: string }> }> {
  const entries = await Promise.all(authorizedRepositoriesForRun(snapshot.run).map(async repository => {
    const workspace = repositoryWorkspaceForRun(snapshot.run, repository);
    const commit = workspace ? latestCheckpointCommit(snapshot, repository, workspace.baseCommit) : undefined;
    if (!workspace?.worktreePath || !commit) return { repository, text: '', origin: 'commit' as const };
    return readMemoryAtCommit(repository, workspace.worktreePath, commit);
  }));
  return { text: renderProjectMemory(entries), sources: memorySources(entries) };
}
