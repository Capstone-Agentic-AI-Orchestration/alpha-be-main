import { createHash } from 'node:crypto';
import { isImplementationTask } from './agentRoleContracts.js';
import { sameRepository } from '../utils/repositoryName.js';
import path from 'node:path';
import { taskAuditEvidence, finalDependencyAuditProblem } from './orchestrationAuditEvidence.js';
import type { PrototypeRun, RunVerificationEvidence } from '../models/index.js';
import { normalizeAndValidateAgentReport } from './orchestrationAgentReport.js';
import type { OrchestrationAgentReport } from './orchestrationContract.js';
import { getCurrentBranch, getGitChangedPaths, getGitFileAtCommit, getHeadCommit, isGitWorkingTreeClean } from '../utils/gitUtils.js';
import { runQueuedVerification, runVerification, type VerificationResult } from './verificationService.js';
import { contractFileForTask, renderApiContract, sameContractText } from './orchestrationApiContract.js';
import { clearCheckpointByproducts } from './runByproducts.js';
import { projectRunWorkspacePath } from './workspaceService.js';
import { runWithWorkspace } from './workspaceContext.js';
import { SQLiteService } from './sqliteService.js';
import { OrchestrationService } from './orchestrationService.js';
import { buildFinalValidationAmendment, buildOrchestrationReviewAmendment, OrchestrationReviewPlanError } from './orchestrationReviewWorkflow.js';
import { isActiveTask, type OrchestrationAttemptRecord, type OrchestrationSnapshot, type OrchestrationTaskRecord } from './orchestrationStateMachine.js';
import { repositoryWorkspaceForRun, repositoryWorkspaceForTask } from './orchestrationWorkspace.js';
import { codeTaskAllowsPath } from '../utils/pathScope.js';
import { buildTaskRequiredChecks, repositoryChecks } from './repositoryChecks.js';
import { isTestFile, testFileWeakeningDetail, testsNotKeptExactly } from './testWeakening.js';
import { scaffoldStarterTestTitles } from './scaffoldStarterTests.js';
import { classifyRisk } from './riskTier.js';
import { ORCHESTRATOR_FIX_REVIEW_CHECK, unapprovedOrchestratorFix, unapprovedOrchestratorTask } from './blockerResolutionRecord.js';
import { taskChangeBaseline } from './orchestrationCheckpoints.js';
import {
  AUTO_REPAIR_ATTEMPT_LIMIT,
  MAX_AUTOMATIC_REPORT_FORMAT_CORRECTIONS,
  hasRepeatedRecoveryFailure,
  hasRepairableFinalValidationEvidence,
  isAlphaOwnedGitBlocker,
  isToolOrEnvironmentBlocker,
  REPORT_FORMAT_CHECKS,
  TOOL_BLOCKER_PREFIX,
  reportFormatCorrectionCount,
  retiredTestTitles,
  safeRecoverySummary,
  safeRecoveryGuidance,
  workAttemptCount
} from './orchestrationRecoveryPolicy.js';
export { pathMatchesScope } from '../utils/pathScope.js';
export { isAlphaOwnedGitBlocker } from './orchestrationRecoveryPolicy.js';

export interface TaskAcceptanceOutcome {
  decision: 'accepted' | 'rejected' | 'blocked' | 'retrying' | 'awaiting_approval' | 'completed';
  snapshot: OrchestrationSnapshot;
  reason?: string;
  evidence?: Record<string, unknown>;
}

interface AcceptanceDependencies {
  getCurrentBranch: typeof getCurrentBranch;
  getHeadCommit: typeof getHeadCommit;
  isGitWorkingTreeClean: typeof isGitWorkingTreeClean;
  getGitChangedPaths: typeof getGitChangedPaths;
  getGitFileAtCommit: typeof getGitFileAtCommit;
  worktreePathFor: typeof projectRunWorkspacePath;
  runVerification: typeof runVerification;
  /** Clear install/build by-products from a checkpoint before it is checked for cleanliness. */
  clearByproducts: (cwd: string) => Promise<string[]>;
}

const REPORT_ONLY_CORRECTION_CHECKS = REPORT_FORMAT_CHECKS;
const AUTOMATIC_CODE_REPAIR_CHECKS = new Set([
  'scope_violation', 'accepted_artifact_mutation', 'accepted_artifact_weakened', 'test_weakened', 'required_check', 'verification_failed', 'tool_blocker',
  // A conflict with dev that was not fully resolved goes back to the same owner.
  'conflict_markers',
  // The code does not back the report: nothing changed, or a claimed file did not.
  'no_changes', 'deliverable_unchanged',
  // The shared API contract was edited or dropped: Alpha writes it back before the repair.
  'api_contract'
]);

const MAX_WEAKENING_CHECK_BYTES = 1024 * 1024;

/** Same case rule as the write tool (pathMatchesScope), so a file it allowed is never rejected here. */
function taskAllowsPath(task: OrchestrationTaskRecord, filePath: string): boolean {
  return isImplementationTask(task.kind) &&
    codeTaskAllowsPath(task.scope, filePath);
}

/** Title of a finding, as the reviewer or Alpha's acceptance gate wrote it. */
function findingTitle(finding: OrchestrationSnapshot['findings'][number]): string {
  const { title, instruction } = finding.evidence;
  if (typeof title === 'string' && title.trim()) return title.trim();
  if (typeof instruction === 'string' && instruction.trim()) return instruction.trim();
  return finding.path ? `Finding in ${finding.path}` : 'Unnamed finding';
}

/**
 * Why final validation stopped, naming the exact failed commands or open findings so
 * the person (and the chat) can see what is wrong instead of a generic sentence.
 */
export function finalValidationBlockReason(
  results: ReadonlyArray<{ repository: string; verification: VerificationResult }>,
  openBlockingFindings: ReadonlyArray<OrchestrationSnapshot['findings'][number]>
): string {
  const short = (repository: string) => repository.split('/').pop() || repository;
  const failed = results.flatMap(result => result.verification.commands
    .filter(command => command.exitCode !== 0 || command.signal !== null)
    .map(command => `${short(result.repository)}: ${command.command.display} (${command.signal ? 'stopped by ' + command.signal : 'exit ' + command.exitCode})`));
  const parts: string[] = [];
  if (failed.length) parts.push(`Final checks failed: ${failed.join('; ')}.`);
  else if (results.some(result => result.verification.status !== 'passed')) parts.push(`Final checks did not pass: ${results.map(result => short(result.repository) + ': ' + result.verification.summary).join(' ')}`);
  if (openBlockingFindings.length) {
    const titles = openBlockingFindings.slice(0, 3).map(finding => `“${findingTitle(finding)}”`).join(', ');
    const more = openBlockingFindings.length > 3 ? ` and ${openBlockingFindings.length - 3} more` : '';
    parts.push(`${failed.length ? 'Also, ' : 'Every final check passed, but '}${openBlockingFindings.length} blocking review ${openBlockingFindings.length === 1 ? 'finding is' : 'findings are'} still open: ${titles}${more}.`);
  }
  return parts.join(' ') || 'Final validation failed.';
}

/**
 * Whether a task may change a file an accepted task delivered. Both cases need the file in the
 * task's own approved scope, so the plan the person approved names it:
 * - the task builds on the owner (depends on it, directly or through other tasks). Repository
 *   checks and shared code reach across files, so later work must be able to update earlier
 *   files, tests included; the change is recorded as evolvedAcceptedPaths for the review.
 * - the owner sits in an earlier milestone (a persisted later milestone is a scoped amendment).
 * Tasks the plan runs side by side stay strict: neither may rewrite the other's accepted work.
 */
function mayEvolveAcceptedPath(
  snapshot: OrchestrationSnapshot,
  task: OrchestrationTaskRecord,
  filePath: string,
  ownerTaskId: string
): boolean {
  if (!taskAllowsPath(task, filePath)) return false;
  if (dependsTransitivelyOn(task, ownerTaskId, snapshot.tasks)) return true;
  const owner = snapshot.tasks.find(candidate => candidate.id === ownerTaskId);
  const milestones = snapshot.run.plan.milestones ?? [];
  const prior = milestones.findIndex(item => item.id === owner?.milestoneId);
  const current = milestones.findIndex(item => item.id === task.milestoneId);
  return prior >= 0 && current > prior;
}

function dependsTransitivelyOn(
  task: OrchestrationTaskRecord,
  dependencyId: string,
  tasks: readonly OrchestrationTaskRecord[]
): boolean {
  const byId = new Map(tasks.map(candidate => [candidate.id, candidate]));
  const seen = new Set<string>();
  const visit = (taskId: string): boolean => {
    for (const id of byId.get(taskId)?.dependsOn ?? []) {
      if (id === dependencyId) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      if (visit(id)) return true;
    }
    return false;
  };
  return visit(task.id);
}

/**
 * Where this task's changes are measured from, across all its attempts (taskChangeBaseline).
 * Report-only and code retries alike: both continue the earlier attempt's saved work.
 */
function taskBaseline(snapshot: OrchestrationSnapshot, taskId: string, attempt: OrchestrationAttemptRecord): string | undefined {
  return taskChangeBaseline(snapshot, taskId, repositoryWorkspaceForTask(snapshot, taskId)?.baseCommit) ?? attempt.startingCommit;
}

function reviewRootTask(task: OrchestrationTaskRecord, tasks: readonly OrchestrationTaskRecord[]): OrchestrationTaskRecord | undefined {
  return tasks.find(candidate => candidate.id === (task.correctionOfTaskId ?? task.id));
}

function previousAgentReportResponse(result: Record<string, unknown> | undefined): string {
  if (typeof result?.agentReportResponse === 'string') {
    const response = result.agentReportResponse;
    if (result.agentReportResponseTruncated === true) {
      const marker = '\n[Alpha saved only the first part of the original response.]';
      return `${response.slice(0, Math.max(0, 12_000 - marker.length))}${marker}`;
    }
    return response.slice(0, 12_000);
  }
  if (result?.agentReport && typeof result.agentReport === 'object') {
    return JSON.stringify(result.agentReport).slice(0, 12_000);
  }
  return typeof result?.summary === 'string' ? result.summary.slice(0, 12_000) : '';
}

function validateAttemptReport(attempt: OrchestrationAttemptRecord) {
  const expectedVersion = typeof attempt.contextManifest.reportSchemaVersion === 'number'
    ? attempt.contextManifest.reportSchemaVersion
    : undefined;
  return normalizeAndValidateAgentReport(attempt.result?.agentReport, expectedVersion);
}

export class TaskAcceptanceService {
  private readonly dependencies: AcceptanceDependencies;

  constructor(
    private readonly store: SQLiteService,
    private readonly orchestration: OrchestrationService,
    dependencies: Partial<AcceptanceDependencies> = {}
  ) {
    this.dependencies = {
      getCurrentBranch,
      getHeadCommit,
      isGitWorkingTreeClean,
      getGitChangedPaths,
      getGitFileAtCommit,
      worktreePathFor: projectRunWorkspacePath,
      runVerification: runQueuedVerification,
      clearByproducts: clearCheckpointByproducts,
      ...dependencies
    };
  }

  async evaluateAndAccept(input: {
    workspaceId: string;
    runId: string;
    taskId: string;
    attemptId: string;
    acceptedBy: string;
    dispatchNext?: boolean;
    now?: string;
  }): Promise<TaskAcceptanceOutcome> {
    try {
      return await this.evaluateAndAcceptSubmitted(input);
    } catch (error) {
      return runWithWorkspace(input.workspaceId, (): TaskAcceptanceOutcome => {
        const latest = this.store.getOrchestrationSnapshot(input.runId);
        const task = latest?.tasks.find(item => item.id === input.taskId);
        const attempt = latest?.attempts.find(item => item.id === input.attemptId);
        if (!latest || !task || !attempt) throw error;
        if (attempt.status === 'accepted') return { decision: 'accepted', snapshot: latest };
        if (latest.run.status !== 'executing' || !isActiveTask(latest.run, task.id) ||
            attempt.taskId !== task.id || attempt.status !== 'submitted') {
          return {
            decision: 'blocked', snapshot: latest,
            reason: 'Alpha could not finish recording this handoff. The current build state was preserved for review.'
          };
        }
        return this.blockAcceptanceFailure(latest, task, attempt, input.acceptedBy, error, input.now);
      });
    }
  }

  private evaluateAndAcceptSubmitted(input: {
    workspaceId: string;
    runId: string;
    taskId: string;
    attemptId: string;
    acceptedBy: string;
    dispatchNext?: boolean;
    now?: string;
  }): Promise<TaskAcceptanceOutcome> {
    return runWithWorkspace(input.workspaceId, async (): Promise<TaskAcceptanceOutcome> => {
      const snapshot = this.store.getOrchestrationSnapshot(input.runId);
      const task = snapshot?.tasks.find(item => item.id === input.taskId);
      const attempt = snapshot?.attempts.find(item => item.id === input.attemptId);
      if (!snapshot || !task || !attempt) throw new Error('The submitted task or attempt is unavailable.');
      if (attempt.status === 'accepted') return { decision: 'accepted', snapshot };
      if (snapshot.run.status !== 'executing' || !isActiveTask(snapshot.run, task.id) || attempt.taskId !== task.id || attempt.status !== 'submitted') {
        return { decision: 'blocked', snapshot, reason: 'This submission is stale or no longer owns the active task.' };
      }

      let rejection: Awaited<ReturnType<TaskAcceptanceService['inspectSubmission']>>;
      try {
        rejection = await this.inspectSubmission(snapshot, task, attempt);
      } catch (error) {
        return this.blockAcceptanceFailure(snapshot, task, attempt, input.acceptedBy, error, input.now);
      }
      if (rejection) {
        const rejected = this.store.rejectOrchestrationAttempt({
          runId: snapshot.run.id,
          taskId: task.id,
          attemptId: attempt.id,
          expectedTaskRevision: task.revision,
          rejectedBy: input.acceptedBy,
          reason: rejection.reason,
          findings: rejection.findings,
          now: input.now
        });
        const reportCanBeRepaired = rejection.findings.every(finding =>
          typeof finding.evidence.check === 'string' && REPORT_ONLY_CORRECTION_CHECKS.has(finding.evidence.check));
        const automaticReportCorrectionsUsed = reportFormatCorrectionCount(rejected, task.id);
        if (reportCanBeRepaired && automaticReportCorrectionsUsed < MAX_AUTOMATIC_REPORT_FORMAT_CORRECTIONS && input.dispatchNext !== false) {
          const correctionTask = rejected.tasks.find(item => item.id === task.id);
          if (correctionTask) {
            try {
              const correction = await this.orchestration.retryTask({
                workspaceId: input.workspaceId,
                runId: input.runId,
                taskId: task.id,
                expectedTaskRevision: correctionTask.revision,
                actorId: input.acceptedBy,
                now: input.now,
                reportCorrection: {
                  validationErrors: rejection.findings.map(finding => {
                    const detail = finding.evidence.detail;
                    return typeof detail === 'string' ? detail : rejection.reason;
                  }),
                  previousResponse: previousAgentReportResponse(attempt.result),
                  startingCommit: taskBaseline(rejected, task.id, attempt)
                }
              });
              if (correction.run.status === 'executing' && isActiveTask(correction.run, task.id)) {
                return {
                  decision: 'retrying',
                  snapshot: correction,
                  reason: `The report format was invalid. The same specialist received the exact error for read-only format correction ${automaticReportCorrectionsUsed + 1} of ${MAX_AUTOMATIC_REPORT_FORMAT_CORRECTIONS}; no code changes or new checks were requested.`
                };
              }
              return {
                decision: 'blocked',
                snapshot: correction,
                reason: correction.run.stoppedReason ?? 'The report was rejected, and Alpha could not prepare its read-only format correction.'
              };
            } catch (error) {
              return {
                decision: 'blocked',
                snapshot: rejected,
                reason: error instanceof Error ? error.message : rejection.reason
              };
            }
          }
        }
        // A tool failure is retried for any task kind; code failures only for implementation tasks.
        const onlyToolFailures = rejection.findings.length > 0 && rejection.findings.every(finding => finding.evidence.check === 'tool_blocker');
        // A review overtaken by a plan change (another review running beside it amended the plan)
        // is run again on the current plan rather than stopping the build.
        const overtakenReview = task.kind === 'review' && rejection.findings.length > 0 &&
          rejection.findings.every(finding => finding.evidence.check === 'context_freshness');
        const repairableCodeFailure = overtakenReview || ((isImplementationTask(task.kind) || onlyToolFailures) && rejection.findings.length > 0 &&
          rejection.findings.every(finding => typeof finding.evidence.check === 'string' &&
            AUTOMATIC_CODE_REPAIR_CHECKS.has(finding.evidence.check) &&
            (finding.evidence.check !== 'required_check' ||
              !Array.isArray(finding.evidence.missingScripts) || finding.evidence.missingScripts.length === 0)));
        if (repairableCodeFailure && input.dispatchNext !== false &&
            workAttemptCount(rejected, task.id) < AUTO_REPAIR_ATTEMPT_LIMIT &&
            !hasRepeatedRecoveryFailure(rejected, task.id, 'project_code', rejection.reason)) {
          const correctionTask = rejected.tasks.find(item => item.id === task.id);
          // An overtaken review reruns on the new plan as a fresh review, without Alpha's own freshness note.
          if (overtakenReview) this.store.resolveStaleContextFindings(input.runId, task.id, input.now);
          if (correctionTask) {
            try {
              const correction = await this.orchestration.retryTask({
                workspaceId: input.workspaceId,
                runId: input.runId,
                taskId: task.id,
                expectedTaskRevision: correctionTask.revision,
                actorId: input.acceptedBy,
                now: input.now
              });
              if (correction.run.status === 'executing' && isActiveTask(correction.run, task.id)) {
                return {
                  decision: 'retrying',
                  snapshot: correction,
                  reason: `Alpha sent the failed acceptance checks and saved finding to ${correctionTask.ownerAgentId} for automatic repair (${workAttemptCount(rejected, task.id)} of ${AUTO_REPAIR_ATTEMPT_LIMIT} work attempts). It will recheck the result before continuing.`
                };
              }
              return {
                decision: 'blocked',
                snapshot: correction,
                reason: correction.run.stoppedReason ?? 'Alpha could not safely restart the failed task from its saved checkpoint.'
              };
            } catch (error) {
              return { decision: 'blocked', snapshot: rejected, reason: error instanceof Error ? error.message : rejection.reason };
            }
          }
        }
        return { decision: 'rejected', snapshot: rejected, reason: rejection.reason };
      }

      const reportValidation = validateAttemptReport(attempt);
      if (!reportValidation.success) {
        return this.blockAcceptanceFailure(snapshot, task, attempt, input.acceptedBy,
          new Error(reportValidation.error), input.now);
      }
      const baselineReview = isBaselineReview(task, snapshot.tasks);
      // A baseline review's findings are notes about code no build task owns: kept in its report, never routed.
      const canonicalReport = baselineReview && reportValidation.report.reviewFindings?.length
        ? advisoryReport(reportValidation.report as unknown as Record<string, unknown>, reportValidation.report.reviewFindings)
        : reportValidation.report as unknown as Record<string, unknown>;

      let evidence: Record<string, unknown>;
      try {
        evidence = await this.acceptanceEvidence(snapshot, task, attempt);
      } catch (error) {
        return this.blockAcceptanceFailure(snapshot, task, attempt, input.acceptedBy, error, input.now);
      }
      if (task.kind === 'review') {
        const report = reportValidation.report;
        const routedFindings = baselineReview ? [] : report.reviewFindings!;
        let amendment;
        try {
          amendment = buildOrchestrationReviewAmendment(
            snapshot,
            task,
            routedFindings,
            this.store.getAgents().filter(agent => !agent.isArchived).map(agent => ({ id: agent.id, role: agent.role }))
          );
        } catch (error) {
          const reason = error instanceof OrchestrationReviewPlanError
            ? error.message
            : 'The reviewer findings could not be routed safely. Keep the build blocked for human review.';
          const rejected = this.store.rejectOrchestrationAttempt({
            runId: snapshot.run.id, taskId: task.id, attemptId: attempt.id,
            expectedTaskRevision: task.revision, rejectedBy: input.acceptedBy, reason,
            findings: [{ severity: 'blocking', evidence: { origin: 'review-routing', instruction: reason } }], now: input.now
          });
          return { decision: 'rejected', snapshot: rejected, reason };
        }
        evidence.reviewFindingCount = report.reviewFindings!.length;
        if (baselineReview) evidence.advisoryFindingCount = report.reviewFindings!.length;
        evidence.routedCorrectionTaskIds = [...new Set(amendment.findings.flatMap(finding => finding.correctionTaskId ? [finding.correctionTaskId] : []))];
        let accepted = await this.orchestration.acceptReviewOutcome({
          workspaceId: input.workspaceId,
          runId: snapshot.run.id,
          taskId: task.id,
          attemptId: attempt.id,
          expectedTaskRevision: task.revision,
          expectedPlanVersion: snapshot.run.planVersion,
          acceptedBy: input.acceptedBy,
          evidence,
          canonicalReport,
          amendment,
          dispatchNext: input.dispatchNext,
          now: input.now
        });
        if (accepted.run.status === 'validating') {
          const finalized = await this.finalValidation(accepted, input.acceptedBy, input.now);
          accepted = finalized.snapshot;
          return finalized;
        }
        return { decision: 'accepted', snapshot: accepted, evidence };
      }
      let accepted = await this.orchestration.acceptAttempt({
        workspaceId: input.workspaceId,
        runId: snapshot.run.id,
        taskId: task.id,
        attemptId: attempt.id,
        expectedTaskRevision: task.revision,
        acceptedBy: input.acceptedBy,
        evidence,
        canonicalReport,
        dispatchNext: input.dispatchNext,
        now: input.now
      });
      if (accepted.run.status === 'validating') {
        const finalized = await this.finalizeSafely(accepted, input.acceptedBy, input.now);
        accepted = finalized.snapshot;
        return finalized;
      }
      return { decision: 'accepted', snapshot: accepted, evidence };
    });
  }

  async validateFinalState(input: {
    workspaceId: string;
    runId: string;
    actorId: string;
    now?: string;
  }): Promise<TaskAcceptanceOutcome> {
    return runWithWorkspace(input.workspaceId, async () => {
      const snapshot = this.store.getOrchestrationSnapshot(input.runId);
      if (!snapshot) throw new Error('The orchestration run is unavailable.');
      if (snapshot.run.status !== 'validating') {
        return { decision: 'blocked', snapshot, reason: 'The build is not waiting for final validation.' };
      }
      return this.finalizeSafely(snapshot, input.actorId, input.now);
    });
  }

  private async finalizeSafely(
    snapshot: OrchestrationSnapshot,
    actorId: string,
    now?: string
  ): Promise<TaskAcceptanceOutcome> {
    try {
      return await this.finalValidation(snapshot, actorId, now);
    } catch (error) {
      const detail = safeRecoverySummary(error instanceof Error ? error.message : String(error));
      const reason = `Alpha could not complete final validation: ${detail || 'The verification service failed unexpectedly.'}`;
      const evidence = {
        validationVersion: 1,
        check: 'validation_system',
        repository: snapshot.run.repository,
        checks: { status: 'failed', missingScripts: [], observed: [], summary: reason }
      };
      const current = this.store.getOrchestrationSnapshot(snapshot.run.id) ?? snapshot;
      const blocked = current.run.status === 'validating'
        ? this.store.transitionOrchestrationRun({
            runId: current.run.id,
            expectedRevision: current.run.revision,
            nextStatus: 'blocked',
            actorId,
            reason,
            evidence,
            now
          })
        : current;
      return { decision: 'blocked', snapshot: blocked, reason, evidence };
    }
  }

  private blockAcceptanceFailure(
    snapshot: OrchestrationSnapshot,
    task: OrchestrationTaskRecord,
    attempt: OrchestrationAttemptRecord,
    rejectedBy: string,
    error: unknown,
    now?: string
  ): TaskAcceptanceOutcome {
    const detail = safeRecoverySummary(error instanceof Error ? error.message : String(error));
    const reason = `Alpha could not complete its acceptance checks: ${detail || 'The verification service failed unexpectedly.'}`;
    const evidence = { check: 'acceptance_system', origin: 'alpha_acceptance', detail };
    const blocked = this.store.rejectOrchestrationAttempt({
      runId: snapshot.run.id,
      taskId: task.id,
      attemptId: attempt.id,
      expectedTaskRevision: task.revision,
      rejectedBy,
      reason,
      findings: [{ severity: 'blocking', evidence: { instruction: reason, ...evidence } }],
      now
    });
    return { decision: 'blocked', snapshot: blocked, reason, evidence };
  }

  private async inspectSubmission(
    snapshot: OrchestrationSnapshot,
    task: OrchestrationTaskRecord,
    attempt: OrchestrationAttemptRecord
  ): Promise<{ reason: string; findings: Array<{ severity: 'blocking'; requirementId?: string; path?: string; evidence: Record<string, unknown> }>; evidence?: Record<string, unknown> } | null> {
    const result = attempt.result;
    const fail = (reason: string, evidence: Record<string, unknown>, filePath?: string) => ({
      reason,
      findings: [{ severity: 'blocking' as const, path: filePath, evidence: { instruction: reason, ...evidence } }]
    });
    if (!result || result.resultSchemaVersion !== 1 || typeof result.summary !== 'string' || !result.summary.trim()) {
      return fail('The task result is missing the required versioned summary.', { check: 'result_schema' });
    }
    const reportValidation = validateAttemptReport(attempt);
    if (!reportValidation.success) {
      const detail = typeof result.agentReportError === 'string' ? result.agentReportError : reportValidation.error;
      return fail(`The specialist report is invalid: ${detail}`, {
        check: 'agent_report', detail,
        instruction: `The report could not be read: ${detail}`
      });
    }
    const report = reportValidation.report;
    if (report.taskId !== task.id) {
      const detail = `Expected taskId "${task.id}" but received "${report.taskId}".`;
      return fail(`The specialist report names a different task. ${detail}`, {
        check: 'report_identity', detail, expectedTaskId: task.id, reportedTaskId: report.taskId
      });
    }
    if (task.kind === 'review') {
      if (!report.reviewFindings) {
        return fail('The independent reviewer must return a reviewFindings array, including an explicit empty array when no defect is found.', {
          check: 'review_findings_missing', detail: 'The report must include "reviewFindings": [].'
        });
      }
      const seenFindings = new Set<string>();
      const baselineReview = isBaselineReview(task, snapshot.tasks);
      for (const finding of report.reviewFindings) {
        const key = `${finding.targetTaskId}\0${finding.path ?? ''}\0${finding.title.toLowerCase()}`;
        if (seenFindings.has(key)) return fail('The independent review contains a duplicate finding.', { check: 'duplicate_review_finding', title: finding.title });
        seenFindings.add(key);
        // Code that was there before the build has no owning task; the finding becomes a note.
        if (baselineReview) continue;
        const target = snapshot.tasks.find(candidate => candidate.id === finding.targetTaskId);
        const root = target && reviewRootTask(target, snapshot.tasks);
        if (!target || target.status !== 'accepted' || !isImplementationTask(target.kind) || !root ||
            target.ownerAgentId === task.ownerAgentId || !dependsTransitivelyOn(task, target.id, snapshot.tasks)) {
          return fail(`Review finding “${finding.title}” does not refer to accepted code owned by a different specialist and included in this review's dependencies.`, {
            check: 'review_target', targetTaskId: finding.targetTaskId
          });
        }
        if (finding.requirementId && !root.requirementIds.includes(finding.requirementId)) {
          return fail(`Review finding “${finding.title}” names a requirement outside task ${root.id}.`, {
            check: 'review_requirement', requirementId: finding.requirementId
          });
        }
        if (finding.path && !taskAllowsPath(target, finding.path)) {
          return fail(`Review finding “${finding.title}” points to ${finding.path}, which is outside the owning task's authorized scope.`, {
            check: 'review_path_scope', path: finding.path, targetTaskId: target.id
          }, finding.path);
        }
      }
    }
    if (task.correctionOfTaskId) {
      const expectedFindingIds = snapshot.findings
        .filter(finding => finding.status === 'open' && finding.correctionTaskId === task.id)
        .map(finding => finding.id).sort();
      const reportedFindingCoverage = report.findingCoverage?.map(item => item.findingId).sort() ?? [];
      if (!expectedFindingIds.length || expectedFindingIds.length !== reportedFindingCoverage.length ||
          expectedFindingIds.some((id, index) => id !== reportedFindingCoverage[index]) ||
          report.findingCoverage?.some(item => !item.evidence.trim())) {
        return fail('The correction report must address every linked reviewer finding exactly once with concrete evidence.', {
          check: 'review_finding_coverage', expectedFindingIds, reportedFindingIds: reportedFindingCoverage
        });
      }
    }
    // Requirement and criterion coverage in the report is the agent's own bookkeeping. It is kept for
    // the reviewer and the request trail, but no longer refuses work: matching criteria word for word
    // and counting requirements cost whole attempts on code that passed its checks. What decides
    // acceptance is the diff, the scope, the protected files and Alpha's own run of the checks.
    // Alpha stages and commits the specialist's changes itself, so a sandbox refusing the
    // agent's own git add or commit is expected and says nothing about the task.
    const unresolvedBlockers = report.blockers.filter(blocker => !isAlphaOwnedGitBlocker(blocker));
    // A refused tool call or an environment error is not missing information: the specialist
    // gets one more try with the error and how to get past it, before anyone is asked.
    const needsPerson = unresolvedBlockers.find(blocker => !isToolOrEnvironmentBlocker(blocker));
    if (needsPerson) {
      return fail(`The specialist reported a blocker: ${needsPerson}`, {
        check: 'agent_blocker', blockers: report.blockers
      });
    }
    if (unresolvedBlockers.length) {
      return fail(`${TOOL_BLOCKER_PREFIX} ${unresolvedBlockers.join(' ')} This is not a product blocker. Re-read the file and retry with project_edit_file and a longer, unique old_text, or replace the file with its current content as expected_content (line endings do not matter).`, {
        check: 'tool_blocker', blockers: report.blockers
      });
    }
    const authorizedWorkspace = repositoryWorkspaceForTask(snapshot, task.id);
    if (!authorizedWorkspace) return fail('The task repository is not part of this build.', { check: 'repository_authority' });
    if (result.prototypeRunId !== attempt.prototypeRunId || result.branchName !== authorizedWorkspace.branchName) {
      return fail('The submitted result does not match this attempt and its authorized branch.', {
        check: 'attempt_identity', expectedRunId: attempt.prototypeRunId, resultRunId: result.prototypeRunId,
        expectedBranch: authorizedWorkspace.branchName, resultBranch: result.branchName
      });
    }
    if (attempt.contextManifest.planVersion !== snapshot.run.planVersion || attempt.contextManifest.taskId !== task.id) {
      return fail('The task attempt was created from a different plan version or task identity.', {
        check: 'context_freshness', expectedPlanVersion: snapshot.run.planVersion,
        attemptPlanVersion: attempt.contextManifest.planVersion, expectedTaskId: task.id,
        attemptTaskId: attempt.contextManifest.taskId
      });
    }
    if (!attempt.resultCommit || !/^[a-f0-9]{40,64}$/i.test(attempt.resultCommit)) {
      return fail('The submission has no valid checkpoint commit.', { check: 'checkpoint_identity' });
    }
    const artifact = snapshot.artifacts.find(item => item.attemptId === attempt.id && item.type === 'task_result' && item.status === 'submitted');
    if (!artifact?.content || createHash('sha256').update(artifact.content).digest('hex') !== artifact.contentHash) {
      return fail('The submitted result artifact is missing or its content hash does not match.', { check: 'artifact_integrity' });
    }
    if (artifact.content !== JSON.stringify(result)) {
      return fail('The saved result artifact differs from the attempt result.', { check: 'artifact_consistency', artifactId: artifact.id });
    }

    const worktreePath = path.resolve(authorizedWorkspace.worktreePath);
    if (task.dependencyAudit) {
      try { taskAuditEvidence(snapshot, task, attempt, worktreePath, report.auditEvidenceIds); }
      catch (error) { return fail(error instanceof Error ? error.message : 'Dependency audit evidence could not be checked.', { check: 'dependency_audit' }); }
    }
    if (!authorizedWorkspace.branchName || !this.store.isPathAllowed(worktreePath)) {
      return fail('The orchestration branch or approved local worktree is missing.', { check: 'workspace_authority' });
    }
    // The submitted work is committed; lockfiles or build output left since then are not edits.
    await this.dependencies.clearByproducts(worktreePath);
    const [branchResult, commitResult, cleanResult] = await Promise.allSettled([
      this.dependencies.getCurrentBranch(worktreePath),
      this.dependencies.getHeadCommit(worktreePath),
      this.dependencies.isGitWorkingTreeClean(worktreePath)
    ] as const);
    if (branchResult.status === 'rejected') throw branchResult.reason;
    if (commitResult.status === 'rejected') throw commitResult.reason;
    if (cleanResult.status === 'rejected') throw cleanResult.reason;
    const branchName = branchResult.value;
    const currentCommit = commitResult.value;
    const isClean = cleanResult.value;
    if (branchName !== authorizedWorkspace.branchName || currentCommit !== attempt.resultCommit || !isClean) {
      return fail('The repository changed after submission or has uncheckpointed edits. Reconcile it before acceptance.', {
        check: 'freshness', expectedBranch: authorizedWorkspace.branchName, currentBranch: branchName,
        submittedCommit: attempt.resultCommit, currentCommit, workingTreeClean: isClean
      });
    }
    const diffStartingCommit = taskBaseline(snapshot, task.id, attempt);
    if (!diffStartingCommit) {
      return fail('The attempt has no recorded starting commit, so its changed-file scope cannot be verified.', { check: 'starting_commit' });
    }
    const changedPaths = await this.dependencies.getGitChangedPaths(worktreePath, diffStartingCommit, attempt.resultCommit);
    // Which files changed comes from git, not the report, so a report that forgets a file or lists
    // one it did not touch is no longer refused. Every changed file still passes the scope and
    // protected-file checks below.
    // Files an open finding sent back to this task to fix; putting one back as it was is a real change.
    const correctionPaths = new Set(snapshot.findings
      .filter(finding => finding.status === 'open' && finding.correctionTaskId === task.id && finding.path)
      .map(finding => finding.path!));
    // The code is the evidence, not the report: a building task must have changed something.
    // Its retries count, since the diff runs from where the task began.
    if (isImplementationTask(task.kind)) {
      if (!changedPaths.length && !correctionPaths.size) {
        return fail('This task changed no files. Make the change it asks for. If the code already does what the task asks, report that as a blocker naming the files that already do it, so the person can decide.', {
          check: 'no_changes', baselineCommit: diffStartingCommit
        });
      }
    }
    if (!authorizedWorkspace.baseCommit) {
      return fail('The orchestration has no recorded base commit, so cumulative change scope cannot be verified.', { check: 'base_commit' });
    }
    const cumulativeChangedPaths = await this.dependencies.getGitChangedPaths(worktreePath, authorizedWorkspace.baseCommit, attempt.resultCommit);
    const readOnlyTask = !isImplementationTask(task.kind);
    if (readOnlyTask && changedPaths.length) {
      return fail('This planning, review, validation, or delivery task changed repository files.', {
        check: 'read_only_scope', changedPaths
      }, changedPaths[0]);
    }
    if (changedPaths.length && !task.scope.includePaths.length && !readOnlyTask) {
      return fail('This code task has no approved path scope. Add an explicit scope before accepting repository changes.', {
        check: 'scope_unconfigured', changedPaths
      }, changedPaths[0]);
    }
    const correctionLineageTaskIds = new Set(task.correctionOfTaskId
      ? [task.correctionOfTaskId, ...snapshot.tasks.filter(candidate => candidate.correctionOfTaskId === task.correctionOfTaskId).map(candidate => candidate.id)]
      : [task.id]);
    const { owners: acceptedPathOwners, restored: restoredAcceptedPaths } =
      await this.acceptedPathOwnership(snapshot, task, worktreePath, attempt.resultCommit);
    const outsideScope = changedPaths.find(filePath => !taskAllowsPath(task, filePath) &&
      !(correctionPaths.has(filePath) &&
        (!cumulativeChangedPaths.includes(filePath) ||
          restoredAcceptedPaths.has(filePath))));
    if (outsideScope) {
      return fail(`The task changed ${outsideScope}, which is outside its approved path scope.`, {
        check: 'scope_violation', changedPath: outsideScope,
        includePaths: task.scope.includePaths, excludePaths: task.scope.excludePaths
      }, outsideScope);
    }
    // Both repositories build to the same generated contract; a task that changed or dropped its
    // copy would let the frontend and backend drift apart again.
    const contract = snapshot.run.plan.apiContract;
    const contractPath = contractFileForTask(contract, task, snapshot.run.repository);
    if (contract && contractPath) {
      const committed = await this.readForWeakening(worktreePath, contractPath, attempt.resultCommit);
      if (typeof committed !== 'string' || !sameContractText(committed, renderApiContract(contract))) {
        return fail(`The shared API contract ${contractPath} was changed or removed. Keep it exactly as Alpha generated it and build to it; if the contract cannot work, report a blocker naming the endpoint and the change it needs.`, {
          check: 'api_contract', changedPath: contractPath
        }, contractPath);
      }
    }
    const modifiedAcceptedPath = changedPaths.find(filePath =>
      acceptedPathOwners.has(filePath) && !restoredAcceptedPaths.has(filePath) &&
      !mayEvolveAcceptedPath(snapshot, task, filePath, acceptedPathOwners.get(filePath)!.taskId) &&
      !(task.correctionOfTaskId && correctionPaths.has(filePath) &&
        correctionLineageTaskIds.has(acceptedPathOwners.get(filePath)!.taskId) && taskAllowsPath(task, filePath)));
    if (modifiedAcceptedPath) {
      const owner = acceptedPathOwners.get(modifiedAcceptedPath)!;
      // Only reached when this task does not build on the owner: the plan runs them as separate
      // work, so this is a real conflict. Name only ways out that exist for a started build.
      return fail(`This task changed ${modifiedAcceptedPath}, which accepted task ${owner.taskId} delivered, and this task does not build on ${owner.taskId}. Restore that file to its accepted version, or cancel this build and plan the change with ${owner.taskId}'s work.`, {
        check: 'accepted_artifact_mutation', changedPath: modifiedAcceptedPath,
        acceptedTaskId: owner.taskId, acceptedCommit: owner.commit
      }, modifiedAcceptedPath);
    }
    const repository = task.repository ?? snapshot.run.repository;
    // Every route that may change another task's accepted file (building on it, a later milestone, a
    // review correction) may update it, never delete it or weaken its tests: fail closed here rather
    // than trusting the reviewer to notice. A change here already passed the ownership guard above.
    for (const filePath of changedPaths) {
      const owner = acceptedPathOwners.get(filePath);
      if (!owner || owner.taskId === task.id || restoredAcceptedPaths.has(filePath)) continue;
      const weakened = await this.acceptedFileWeakening(worktreePath, filePath, owner.commit, attempt.resultCommit,
        retiredTestTitles(snapshot, repository, filePath));
      if (weakened) {
        return fail(`This task ${weakened.reason} in ${filePath}, which accepted task ${owner.taskId} delivered. Work that builds on ${owner.taskId} may update its files but not delete them or remove their tests or assertions. Restore what was removed and keep the update.`, {
          check: 'accepted_artifact_weakened', changedPath: filePath,
          acceptedTaskId: owner.taskId, acceptedCommit: owner.commit, testTitles: weakened.titles
        }, filePath);
      }
    }
    // Every task's own diff, not only changes to accepted work: tests that existed before the task
    // keep their cases, titles and assertions, except tests the person retired as obsolete.
    for (const filePath of changedPaths) {
      const owner = acceptedPathOwners.get(filePath);
      if (owner && owner.taskId !== task.id && !restoredAcceptedPaths.has(filePath)) continue;
      const weakened = await this.ownTestWeakening(worktreePath, filePath, diffStartingCommit, attempt.resultCommit,
        retiredTestTitles(snapshot, repository, filePath));
      if (weakened) {
        return fail(`This task ${weakened.reason} in ${filePath}. A task may add and update tests but not delete, skip or replace them or remove assertions. Restore what was removed and keep the update.`, {
          check: 'test_weakened', changedPath: filePath, baselineCommit: diffStartingCommit, testTitles: weakened.titles
        }, filePath);
      }
    }
    // Code never leaves a task with Git conflict markers in it (dev conflicts are resolved by tasks).
    if (isImplementationTask(task.kind)) {
      for (const filePath of changedPaths) {
        const content = await this.readForWeakening(worktreePath, filePath, attempt.resultCommit);
        if (typeof content === 'string' && hasConflictMarkers(content)) {
          return fail(`This task left Git conflict markers in ${filePath}. Resolve each conflict so both changes work together, and remove every <<<<<<<, ======= and >>>>>>> line.`, {
            check: 'conflict_markers', changedPath: filePath
          }, filePath);
        }
      }
    }
    const scopeOwners = snapshot.tasks.filter(candidate =>
      (candidate.status === 'accepted' || candidate.id === task.id) &&
      sameRepository((candidate.repository ?? snapshot.run.repository), (task.repository ?? snapshot.run.repository)));
    const outsideBuildScope = cumulativeChangedPaths.find(filePath =>
      !scopeOwners.some(candidate => taskAllowsPath(candidate, filePath)));
    if (outsideBuildScope) {
      return fail(`The build still contains a change to ${outsideBuildScope} that no accepted or active task owns.`, {
        check: 'cumulative_scope_violation', changedPath: outsideBuildScope,
        authorizedTaskIds: scopeOwners.filter(candidate => taskAllowsPath(candidate, outsideBuildScope)).map(candidate => candidate.id)
      }, outsideBuildScope);
    }

    const verification = result.verification && typeof result.verification === 'object'
      ? (result.verification as Record<string, unknown>).observed as RunVerificationEvidence | null
      : null;
    const observedCommands = verification?.commands ?? [];
    const missingScripts = verification?.missingScripts ?? [];
    const requiredChecks = buildTaskRequiredChecks(snapshot, task);
    const failedCheck = requiredChecks.find(script => missingScripts.includes(script) ||
      !observedCommands.some(command => command.script === script && command.exitCode === 0 && command.signal === null));
    if (failedCheck) {
      return fail(`Required check “${failedCheck}” was not observed passing on this attempt.`, {
        check: 'required_check', requiredScript: failedCheck, missingScripts, observedCommands
      });
    }
    if (isImplementationTask(task.kind) && (!verification || verification.status !== 'passed' || !observedCommands.length || missingScripts.length)) {
      return fail('No complete, passing repository check evidence is available for this code task.', {
        check: 'verification_evidence', verification: verification ?? null
      });
    }
    if (verification?.status === 'failed' || observedCommands.some(command => command.exitCode !== 0 || command.signal !== null)) {
      return fail('One or more observed verification commands failed.', {
        check: 'verification_failed', verification
      });
    }
    // Last, so ordinary failures still get their automatic repair first: only work that would
    // otherwise be accepted is held here, and its check is not an automatic one.
    const unrestored = await this.orchestratorFixUnrestoredTests(snapshot, task, worktreePath, diffStartingCommit, attempt.resultCommit);
    if (unrestored) return fail(unrestored.reason, unrestored.evidence, unrestored.evidence.unrestoredTests[0]?.path);
    const overreach = this.orchestratorFixOverreach(snapshot, task, changedPaths,
      [...acceptedPathOwners].filter(([, owner]) => owner.taskId !== task.id).map(([filePath]) => filePath));
    if (overreach) return fail(overreach.reason, overreach.evidence, overreach.evidence.sensitivePaths[0] ?? overreach.evidence.outsidePaths[0]);
    return null;
  }

  /**
   * An Orchestrator fix for a task that stopped on weakened tests is cleared only to put them back:
   * every test those files had at the task's start must be back with the same title and code
   * (testsNotKeptExactly), not just the same count of assertions. Anything else is held for the
   * person. A file too large to read or that does not parse cannot show it, so it is held too.
   */
  private async orchestratorFixUnrestoredTests(
    snapshot: OrchestrationSnapshot,
    task: OrchestrationTaskRecord,
    worktreePath: string,
    baselineCommit: string,
    resultCommit: string
  ): Promise<{ reason: string; evidence: { check: string; sensitivePaths: string[]; outsidePaths: string[]; unrestoredTests: Array<{ path: string; titles: string[] }> } } | undefined> {
    const resolution = unapprovedOrchestratorFix(this.store.getOpenOrchestrationRecoveryEpisode(snapshot.run.id), task.id);
    if (!resolution?.restoreTests?.length) return undefined;
    const unrestoredTests: Array<{ path: string; titles: string[] }> = [];
    for (const filePath of resolution.restoreTests) {
      const before = await this.readForWeakening(worktreePath, filePath, baselineCommit);
      if (before === undefined) continue;
      const after = await this.readForWeakening(worktreePath, filePath, resultCommit);
      let titles: string[];
      try {
        if (after === undefined) titles = ['(the file was deleted)'];
        else if (before === null || after === null) titles = ['(the file is too large to compare)'];
        else titles = testsNotKeptExactly(before, after, filePath, retiredTestTitles(snapshot, task.repository ?? snapshot.run.repository, filePath));
      } catch {
        titles = ['(could not parse the file)'];
      }
      if (titles.length) unrestoredTests.push({ path: filePath, titles: titles.slice(0, 10) });
    }
    if (!unrestoredTests.length) return undefined;
    const named = unrestoredTests.map(item => `${item.path} (${item.titles.slice(0, 3).map(title => `“${title}”`).join(', ')})`).join('; ');
    return {
      reason: `The Orchestrator's fix for this task was cleared to put its tests back, but these are not back word for word: ${named}. The work is kept and waits for the person to approve it.`,
      evidence: { check: ORCHESTRATOR_FIX_REVIEW_CHECK, sensitivePaths: [], outsidePaths: [], unrestoredTests }
    };
  }

  /**
   * The risk gate on what an Orchestrator fix actually did, not only on what it said it would change:
   * a retry that changed a sensitive area (or, in `strict`, earlier accepted work), or files beyond the
   * fix's expected files and what the task already had, is held for the person. A fix the person
   * applied is theirs and is not held.
   */
  private orchestratorFixOverreach(
    snapshot: OrchestrationSnapshot,
    task: OrchestrationTaskRecord,
    changedPaths: readonly string[],
    otherTasksAcceptedPaths: readonly string[]
  ): { reason: string; evidence: { check: string; sensitivePaths: string[]; outsidePaths: string[] } } | undefined {
    const resolution = unapprovedOrchestratorFix(this.store.getOpenOrchestrationRecoveryEpisode(snapshot.run.id), task.id);
    const addedBy = resolution ? undefined : unapprovedOrchestratorTask(this.store.listOrchestrationRecoveryEpisodes(snapshot.run.id), task.id);
    if (!resolution && !addedBy) return undefined;
    const repository = task.repository ?? snapshot.run.repository;
    const setting = this.store.getProjectOrchestrationSetting(snapshot.run.projectId);
    const risk = classifyRisk({
      paths: changedPaths.map(filePath => ({ repository, path: filePath })),
      acceptedPaths: otherTasksAcceptedPaths.map(filePath => ({ repository, path: filePath })),
      projectPatterns: setting.sensitivePaths
    });
    const sensitivePaths = risk.classifiedPaths
      .filter(item => item.tier >= 2 || (item.tier === 1 && setting.autonomy === 'strict'))
      .map(item => item.path);
    if (!resolution) {
      // A task the Orchestrator added: acceptance already holds it to its scope; what it may not do
      // alone is change a sensitive area, which a broad scope pattern cannot show in advance.
      if (!sensitivePaths.length) return undefined;
      return {
        reason: `This task was added by the Orchestrator and changed ${sensitivePaths.slice(0, 5).join(', ')}, a sensitive area Alpha may not change on its own. The work is kept and waits for the person to approve it.`,
        evidence: { check: ORCHESTRATOR_FIX_REVIEW_CHECK, sensitivePaths, outsidePaths: [] }
      };
    }
    const cleared = new Set([
      ...(resolution.priorChangedPaths ?? []),
      ...(resolution.proposedFix?.expectedFiles ?? []).filter(file => sameRepository(file.repository, repository)).map(file => file.path)
    ]);
    const outsidePaths = changedPaths.filter(filePath => !cleared.has(filePath));
    if (!sensitivePaths.length && !outsidePaths.length) return undefined;
    const named = [...sensitivePaths, ...outsidePaths.filter(filePath => !sensitivePaths.includes(filePath))].slice(0, 5).join(', ');
    return {
      reason: `The Orchestrator's fix for this task changed ${named}, beyond what Alpha may change on its own. The work is kept and waits for the person to approve the fix.`,
      evidence: { check: ORCHESTRATOR_FIX_REVIEW_CHECK, sensitivePaths, outsidePaths }
    };
  }

  private async acceptanceEvidence(
    snapshot: OrchestrationSnapshot,
    task: OrchestrationTaskRecord,
    attempt: OrchestrationAttemptRecord
  ): Promise<Record<string, unknown>> {
    const authorizedWorkspace = repositoryWorkspaceForTask(snapshot, task.id);
    if (!authorizedWorkspace) throw new Error(`Task ${task.id} has no authorized repository workspace.`);
    const worktree = authorizedWorkspace.worktreePath;
    const diffStartingCommit = taskBaseline(snapshot, task.id, attempt);
    const changedPaths = diffStartingCommit && attempt.resultCommit
      ? await this.dependencies.getGitChangedPaths(worktree, diffStartingCommit, attempt.resultCommit)
      : [];
    // Files this task changed that an earlier accepted task delivered (allowed by mayEvolveAcceptedPath).
    // Recorded so the reviewers that depend on this task look at what changed in accepted work.
    const ownership = attempt.resultCommit
      ? await this.acceptedPathOwnership(snapshot, task, worktree, attempt.resultCommit)
      : undefined;
    const evolvedAcceptedPaths = ownership
      ? changedPaths.flatMap(filePath => {
        const owner = ownership.owners.get(filePath);
        return owner && owner.taskId !== task.id && !ownership.restored.has(filePath) ? [{ path: filePath, ownerTaskId: owner.taskId }] : [];
      })
      : [];
    return {
      acceptanceVersion: 1,
      attemptId: attempt.id,
      diffStartingCommit,
      artifactId: snapshot.artifacts.find(item => item.attemptId === attempt.id && item.type === 'task_result')?.id,
      resultCommit: attempt.resultCommit,
      currentHead: attempt.resultCommit,
      branchName: authorizedWorkspace.branchName,
      repository: authorizedWorkspace.repository,
      changedPaths,
      cumulativeChangedPaths: authorizedWorkspace.baseCommit && attempt.resultCommit
        ? await this.dependencies.getGitChangedPaths(worktree, authorizedWorkspace.baseCommit, attempt.resultCommit)
        : [],
      ...(evolvedAcceptedPaths.length ? { evolvedAcceptedPaths } : {}),
      scope: { includePaths: task.scope.includePaths, excludePaths: task.scope.excludePaths, passed: true },
      requiredChecks: buildTaskRequiredChecks(snapshot, task),
      verification: attempt.result?.verification,
      semanticReviewRequired: isImplementationTask(task.kind),
      ...(task.dependencyAudit ? { dependencyAudits: taskAuditEvidence(snapshot, task, attempt, worktree,
        validateAttemptReport(attempt).success ? (attempt.result?.agentReport as { auditEvidenceIds?: string[] }).auditEvidenceIds : undefined) } : {})
    };
  }

  /** A file at a commit: its content, null when too large to read, undefined when absent. */
  private readForWeakening(worktreePath: string, filePath: string, commit: string): Promise<string | null | undefined> {
    return this.dependencies.getGitFileAtCommit(worktreePath, commit, filePath, MAX_WEAKENING_CHECK_BYTES)
      .then(content => content ?? null, () => undefined);
  }

  /**
   * How a change weakened an accepted file, or undefined when it did not: deleted it, or (for a test
   * file) removed, skipped or replaced tests or removed assertions (testFileWeakening, parsed). A file
   * too large to read or that does not parse is treated as weakened (fail closed).
   */
  private async acceptedFileWeakening(
    worktreePath: string, filePath: string, acceptedCommit: string, resultCommit: string, retired: readonly string[]
  ): Promise<{ reason: string; titles: string[] } | undefined> {
    const after = await this.readForWeakening(worktreePath, filePath, resultCommit);
    if (after === undefined && !isTestFile(filePath)) return { reason: 'deleted a file', titles: [] };
    if (!isTestFile(filePath)) return undefined;
    const before = await this.readForWeakening(worktreePath, filePath, acceptedCommit);
    if (before === undefined) return after === undefined ? { reason: 'deleted a file', titles: [] } : undefined;
    if (before === null || after === null) return { reason: 'changed a test file too large to compare', titles: [] };
    // A deleted test file whose every test the person retired is no longer held to them.
    return testFileWeakeningDetail(filePath, before, after, retired);
  }

  /**
   * How this task's own diff weakened a test file that existed before it started, or undefined. The
   * rule for accepted files, applied to every test the task found in place: whatever happened
   * before, deleting, skipping or replacing tests or removing assertions does not pass. Tests the
   * person retired (`retired`) are left out.
   */
  private async ownTestWeakening(
    worktreePath: string, filePath: string, baselineCommit: string, resultCommit: string, retired: readonly string[]
  ): Promise<{ reason: string; titles: string[] } | undefined> {
    if (!isTestFile(filePath)) return undefined;
    const before = await this.readForWeakening(worktreePath, filePath, baselineCommit);
    if (before === undefined) return undefined;
    const after = await this.readForWeakening(worktreePath, filePath, resultCommit);
    if (before === null || after === null) return { reason: 'changed a test file too large to compare', titles: [] };
    // Alpha's own untouched placeholder spec is there to be replaced by the first real feature.
    return testFileWeakeningDetail(filePath, before, after, [...retired, ...scaffoldStarterTestTitles(before)]);
  }

  /**
   * Which accepted task delivered each file in this task's repository (the later task when two did),
   * and which of those files are back at their accepted version at `resultCommit`.
   */
  private async acceptedPathOwnership(
    snapshot: OrchestrationSnapshot,
    task: OrchestrationTaskRecord,
    worktreePath: string,
    resultCommit: string
  ): Promise<{ owners: Map<string, { taskId: string; commit: string }>; restored: Set<string> }> {
    const owners = new Map<string, { taskId: string; commit: string }>();
    for (const acceptedTask of snapshot.tasks.filter(candidate => candidate.status === 'accepted' &&
      sameRepository((candidate.repository ?? snapshot.run.repository), (task.repository ?? snapshot.run.repository)))) {
      const acceptedAttempt = [...snapshot.attempts].reverse().find(candidate =>
        candidate.taskId === acceptedTask.id && candidate.status === 'accepted' && candidate.resultCommit);
      const acceptedEvidence = acceptedAttempt?.result?.acceptanceEvidence;
      const acceptedChangedPaths = acceptedEvidence && typeof acceptedEvidence === 'object'
        ? (acceptedEvidence as Record<string, unknown>).changedPaths
        : undefined;
      if (!acceptedAttempt?.resultCommit || !Array.isArray(acceptedChangedPaths)) continue;
      for (const acceptedPath of acceptedChangedPaths) {
        if (typeof acceptedPath === 'string') owners.set(acceptedPath, {
          taskId: acceptedTask.id, commit: acceptedAttempt.resultCommit
        });
      }
    }
    const pathsChangedSinceAccepted = new Map<string, Set<string>>();
    for (const acceptedCommit of new Set([...owners.values()].map(owner => owner.commit))) {
      pathsChangedSinceAccepted.set(acceptedCommit,
        new Set(await this.dependencies.getGitChangedPaths(worktreePath, acceptedCommit, resultCommit)));
    }
    const restored = new Set([...owners]
      .filter(([filePath, owner]) => !pathsChangedSinceAccepted.get(owner.commit)?.has(filePath))
      .map(([filePath]) => filePath));
    return { owners, restored };
  }

  private async finalValidation(
    snapshot: OrchestrationSnapshot,
    actorId: string,
    now?: string
  ): Promise<TaskAcceptanceOutcome> {
    const current = await this.store.getOrchestrationSnapshot(snapshot.run.id);
    if (!current) throw new Error('The orchestration run disappeared before final validation.');
    if (current.run.plan.milestones?.some(milestone => !current.run.plan.tasks.some(task => task.milestoneId === milestone.id))) {
      throw new Error('The approved milestone roadmap is incomplete; plan and accept its remaining work before final validation.');
    }
    const reportOnly = !current.tasks.some(task => isImplementationTask(task.kind));
    const repositoryResults: Array<Record<string, unknown> & { repository: string; worktree: string; branchName: string; resultCommit: string; baseCommit: string; cumulativeChangedPaths: string[]; verification: VerificationResult }> = [];
    for (const workspace of current.run.repositoryWorkspaces?.length
      ? current.run.repositoryWorkspaces
      : [repositoryWorkspaceForRun(current.run, current.run.repository)].filter((item): item is NonNullable<typeof item> => Boolean(item))) {
      const worktree = path.resolve(workspace.worktreePath);
      const auditProblem = finalDependencyAuditProblem(current, workspace.repository, worktree, this.store.getAgents());
      if (auditProblem) {
        const evidence = { validationVersion: 1, check: 'dependency_audit', repository: workspace.repository };
        const blocked = this.store.transitionOrchestrationRun({ runId: current.run.id, expectedRevision: current.run.revision, nextStatus: 'blocked', actorId, reason: auditProblem, evidence, now });
        return { decision: 'blocked', snapshot: blocked, reason: auditProblem, evidence };
      }
      // A previous run of these checks (or a preview) may have installed here; that is not a change.
      await this.dependencies.clearByproducts(worktree);
      const [branchName, currentCommit, clean] = await Promise.all([
        this.dependencies.getCurrentBranch(worktree), this.dependencies.getHeadCommit(worktree), this.dependencies.isGitWorkingTreeClean(worktree)
      ]);
      const taskCommits = current.attempts.filter(attempt => attempt.status === 'accepted' &&
        sameRepository(current.tasks.find(task => task.id === attempt.taskId)?.repository ?? current.run.repository, workspace.repository))
        .map(attempt => attempt.resultCommit).filter((value): value is string => Boolean(value));
      const latestTaskCommit = taskCommits[taskCommits.length - 1];
      if (branchName !== workspace.branchName || !clean || (latestTaskCommit && currentCommit !== latestTaskCommit)) {
        const reason = `The ${workspace.repository} branch changed after its last accepted task; final checks need a fresh review.`;
        const evidence = {
          validationVersion: 1, check: 'workspace_checkpoint', repository: workspace.repository,
          expectedBranch: workspace.branchName, branchName, expectedCommit: latestTaskCommit ?? workspace.baseCommit,
          resultCommit: currentCommit, workingTreeClean: clean
        };
        const blocked = this.store.transitionOrchestrationRun({ runId: current.run.id, expectedRevision: current.run.revision, nextStatus: 'blocked', actorId, reason, evidence, now });
        return { decision: 'blocked', snapshot: blocked, reason, evidence };
      }
      const cumulativeChangedPaths = await this.dependencies.getGitChangedPaths(worktree, workspace.baseCommit, currentCommit);
      const acceptedCodeTasks = current.tasks.filter(task => task.status === 'accepted' && isImplementationTask(task.kind) &&
        sameRepository((task.repository ?? current.run.repository), workspace.repository));
      const unownedPath = cumulativeChangedPaths.find(filePath => !acceptedCodeTasks.some(task => taskAllowsPath(task, filePath)));
      if (unownedPath) {
        const reason = `Final checks found ${unownedPath} in ${workspace.repository}, outside the accepted task assignments.`;
        const evidence = { validationVersion: 1, check: 'final_scope', repository: workspace.repository, changedPath: unownedPath, cumulativeChangedPaths };
        const blocked = this.store.transitionOrchestrationRun({ runId: current.run.id, expectedRevision: current.run.revision, nextStatus: 'blocked', actorId, reason, evidence, now });
        return { decision: 'blocked', snapshot: blocked, reason, evidence };
      }
      const requiredScripts = repositoryChecks(current.tasks.filter(task => task.required), workspace.repository, current.run.repository);
      let verification: VerificationResult;
      try {
        verification = reportOnly && !requiredScripts.length ? {
          status: 'passed', missingScripts: [], commands: [], summary: 'Accepted read-only reports; no source changes or assigned repository checks.'
        } : await this.dependencies.runVerification({
          runId: `orchestration-final-${current.run.id}-${Buffer.from(workspace.repository).toString('hex').slice(0, 16)}`,
          cwd: worktree,
          requiredScripts: requiredScripts.length ? requiredScripts : undefined,
          changedPaths: cumulativeChangedPaths
        });
      } catch (error) {
        const detail = safeRecoverySummary(error instanceof Error ? error.message : String(error));
        verification = {
          status: 'failed',
          missingScripts: [],
          commands: [],
          summary: `Alpha could not start final validation: ${detail || 'The verification service failed unexpectedly.'}`
        };
      }
      // The checks install and build in the checkpoint (a monorepo's postinstall recreates each app's
      // lockfile). Leave it exactly at the validated commit, or publishing sees "the branch changed".
      await this.dependencies.clearByproducts(worktree);
      repositoryResults.push({ repository: workspace.repository, worktree, branchName, resultCommit: currentCommit, baseCommit: workspace.baseCommit, cumulativeChangedPaths, verification });
    }
    const primary = repositoryResults[0];
    const verification: VerificationResult = repositoryResults.length === 1 ? primary.verification : {
      status: repositoryResults.every(item => item.verification.status === 'passed') ? 'passed' : 'failed',
      missingScripts: repositoryResults.flatMap(item => item.verification.missingScripts.map(script => `${item.repository}: ${script}`)),
      commands: repositoryResults.flatMap(item => item.verification.commands),
      summary: repositoryResults.map(item => `${item.repository}: ${item.verification.summary}`).join('\n')
    };
    if (!primary) {
      const reason = 'No selected repository has a private build workspace to validate.';
      const evidence = { validationVersion: 1, check: 'workspace_missing' };
      const blocked = this.store.transitionOrchestrationRun({ runId: current.run.id, expectedRevision: current.run.revision, nextStatus: 'blocked', actorId, reason, evidence, now });
      return { decision: 'blocked', snapshot: blocked, reason, evidence };
    }
    const finalRepositoryEvidence = repositoryResults.map(item => ({
      repository: item.repository, baseCommit: item.baseCommit, resultCommit: item.resultCommit,
      branchName: item.branchName, cumulativeChangedPaths: item.cumulativeChangedPaths,
      checks: { status: item.verification.status, missingScripts: item.verification.missingScripts, observed: item.verification.commands.map(command => ({
        script: command.command.script, display: command.command.display, exitCode: command.exitCode, signal: command.signal,
        outputSummary: safeRecoveryGuidance(command.output).slice(0, 1_500)
      })) }
    }));
    const evidence = {
      validationVersion: 1,
      repository: primary.repository,
      resultCommit: primary.resultCommit,
      branchName: primary.branchName,
      repositories: finalRepositoryEvidence,
      acceptedRequiredTaskIds: current.tasks.filter(task => task.required && task.status === 'accepted').map(task => task.id),
      cumulativeChangedPaths: primary.cumulativeChangedPaths,
      checks: {
        status: verification.status,
        missingScripts: verification.missingScripts,
        observed: verification.commands.map(command => ({
          script: command.command.script,
          display: command.command.display,
          exitCode: command.exitCode,
          signal: command.signal,
          outputSummary: safeRecoveryGuidance(command.output).slice(0, 1_500)
        })),
        summary: verification.summary
      },
      noOpenBlockingFindings: !current.findings.some(finding => finding.status === 'open' && ['blocking', 'critical'].includes(finding.severity))
    };
    const reportNeedsNoChecks = reportOnly && current.tasks.every(task => !task.requiredChecks.length);
    if (verification.status !== 'passed' || verification.missingScripts.length || (!verification.commands.length && !reportNeedsNoChecks) || !evidence.noOpenBlockingFindings) {
      const reason = verification.summary.startsWith('Alpha could not start final validation:')
        ? verification.summary
        : verification.missingScripts.length
        ? `Final validation could not run required checks: ${verification.missingScripts.join(', ')}.`
        : verification.commands.length
          ? finalValidationBlockReason(repositoryResults, current.findings.filter(finding => finding.status === 'open' && ['blocking', 'critical'].includes(finding.severity)))
          : 'No configured automated checks were observed; add a validation path before approval.';
      const blocked = this.store.transitionOrchestrationRun({
        runId: current.run.id, expectedRevision: current.run.revision, nextStatus: 'blocked', actorId, reason,
        evidence, now
      });
      if (hasRepairableFinalValidationEvidence(evidence) && !current.run.pauseRequestedAt) {
        try {
          const amendment = buildFinalValidationAmendment(
            blocked,
            evidence,
            this.store.getAgents().filter(agent => !agent.isArchived).map(agent => ({ id: agent.id, role: agent.role }))
          );
          const repairing = await this.orchestration.amendFinalValidation({
            workspaceId: current.run.workspaceId,
            runId: current.run.id,
            expectedRunRevision: blocked.run.revision,
            actorId,
            amendment,
            evidence,
            now
          });
          if (repairing.run.status === 'executing' && repairing.run.currentTaskId) {
            return {
              decision: 'retrying', snapshot: repairing,
              reason: 'Final checks failed. Alpha routed a bounded correction to the affected code owner, followed by an independent review and fresh validation.'
            };
          }
          return {
            decision: 'blocked', snapshot: repairing,
            reason: repairing.run.stoppedReason ?? 'Alpha saved the correction plan but could not start its next specialist. Review the recovery details in project chat.'
          };
        } catch (error) {
          const detail = error instanceof Error ? error.message : 'Alpha could not safely plan an owner correction.';
          return {
            decision: 'blocked', snapshot: blocked,
            reason: `${reason} Alpha could not safely assign an automatic correction: ${detail}`,
            evidence: { ...evidence, automaticRepairError: detail }
          };
        }
      }
      return { decision: 'blocked', snapshot: blocked, reason, evidence };
    }
    const completedReport = reportOnly && repositoryResults.every(item => item.cumulativeChangedPaths.length === 0);
    const awaitingApproval = this.store.transitionOrchestrationRun({
      runId: current.run.id,
      expectedRevision: current.run.revision,
      nextStatus: completedReport ? 'completed' : 'awaiting_approval',
      actorId,
      evidence: completedReport ? { ...evidence, completionType: 'report_only' } : evidence,
      now
    });
    return { decision: completedReport ? 'completed' : 'awaiting_approval', snapshot: awaitingApproval, evidence };
  }
}
/**
 * A review that checks no build work: nothing it depends on, directly or not, is a code task.
 * Its findings are about code that was there before the build, which no task owns and no
 * correction can be routed to, so they are kept as advisory notes for the person.
 */
function isBaselineReview(task: OrchestrationTaskRecord, tasks: readonly OrchestrationTaskRecord[]): boolean {
  return task.kind === 'review' && !tasks.some(candidate => isImplementationTask(candidate.kind) && dependsTransitivelyOn(task, candidate.id, tasks));
}

/** Whether a file still holds an unresolved Git conflict: an opening and a closing marker line. */
export function hasConflictMarkers(content: string): boolean {
  return /^<{7}(?: .*)?$/m.test(content) && /^>{7}(?: .*)?$/m.test(content);
}

/** A baseline review's findings as report deliverables the person reads; no correction is routed. */
function advisoryReport(report: Record<string, unknown>, findings: NonNullable<OrchestrationAgentReport['reviewFindings']>): Record<string, unknown> {
  const notes = findings.map(finding => ({
    summary: `Pre-existing issue (${finding.severity}): ${finding.title}. ${finding.evidence} Suggested fix: ${finding.instruction}`.slice(0, 4_000),
    paths: finding.path ? [finding.path] : []
  }));
  const deliverables = [...((report.deliverables as unknown[]) ?? []), ...notes].slice(0, 20);
  return { ...report, deliverables, reviewFindings: [] };
}

