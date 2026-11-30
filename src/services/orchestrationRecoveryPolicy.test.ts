import { describe, expect, it } from 'vitest';
import type { OrchestrationSnapshot } from './orchestrationStateMachine.js';
import { classifyRecoveryCategory, isContentFreeDirection, isSpecialistBlocker, isToolOrEnvironmentBlocker, recoveryAvailableActions, redactSensitiveText, safeRecoveryGuidance, safeRecoverySummary } from './orchestrationRecoveryPolicy.js';

function blockedReviewSnapshot(reportOnlyRetries: number): OrchestrationSnapshot {
  return {
    run: { status: 'blocked' },
    tasks: [{ id: 'review-calculator', status: 'failed' }],
    attempts: Array.from({ length: reportOnlyRetries }, (_, index) => ({
      taskId: 'review-calculator',
      contextManifest: { reportOnlyReportRetry: true },
      id: `report-retry-${index}`
    })),
    findings: []
  } as unknown as OrchestrationSnapshot;
}

describe('orchestration recovery classification and report retry', () => {
  it('keeps Recheck and resume for a provider failure until the work attempts run out', () => {
    const providerSnapshot = (attempts: number) => ({
      run: { status: 'blocked' },
      tasks: [{ id: 'web-availability', status: 'failed' }],
      attempts: Array.from({ length: attempts }, (_, index) => ({
        taskId: 'web-availability', id: `attempt-${index}`, prototypeRunId: `run-${index}`, status: 'failed',
        contextManifest: {}, failureReason: 'stream disconnected before completion'
      })),
      findings: []
    } as unknown as OrchestrationSnapshot);
    const actions = (attempts: number) => recoveryAvailableActions({
      snapshot: providerSnapshot(attempts), category: 'provider', taskId: 'web-availability', canControl: true, episodeAgeMs: 0
    });

    expect(actions(3).availableActions).toContain('recheck_prerequisite');
    expect(actions(3).availableActions).not.toContain('provide_guidance');
    expect(actions(4).availableActions).not.toContain('recheck_prerequisite');
    expect(actions(4).actionReasons.recheck_prerequisite).toContain('4 work attempts');
  });

  it('does not ask for report-only repair when completed audit evidence is missing', () => {
    expect(classifyRecoveryCategory({ reason: 'The audit evidence was not produced by this task.', taskKind: 'audit', hasTask: true, hasReportError: true, finalValidation: false })).toBe('alpha');
  });
  it('routes a reviewer that could not read its assigned material to review-input recovery', () => {
    expect(classifyRecoveryCategory({
      reason: 'The reviewer could not inspect the supplied source because repository reads were blocked.',
      taskKind: 'review',
      hasTask: true,
      hasReportError: false,
      finalValidation: false
    })).toBe('review_input');
  });

  it('prioritizes a current repository-access blocker over stale report-format findings', () => {
    const reason = 'The specialist reported a blocker: Repository read access is required to inspect the current source and tests and complete the independent review.';
    const category = classifyRecoveryCategory({
      reason,
      taskKind: 'review',
      hasTask: true,
      hasReportError: true,
      finalValidation: false
    });
    const recovery = recoveryAvailableActions({
      snapshot: blockedReviewSnapshot(3),
      category,
      taskId: 'review-calculator',
      canControl: true,
      episodeAgeMs: 0
    });

    expect(category).toBe('review_input');
    expect(recovery.availableActions).toContain('recheck_prerequisite');
    expect(recovery.availableActions).not.toContain('retry_report_format');
  });

  it('classifies local permission and missing-runtime preparation errors before offering code repair', () => {
    expect(classifyRecoveryCategory({
      reason: 'spawn git ENOENT', taskKind: 'backend', hasTask: true, hasReportError: false, finalValidation: false
    })).toBe('configuration');
    expect(classifyRecoveryCategory({
      reason: 'EACCES: permission denied opening the saved worktree', taskKind: 'backend', hasTask: true,
      hasReportError: false, finalValidation: false
    })).toBe('workspace');
  });

  it('classifies a bounded verification preflight refusal as configuration, not project-code repair', () => {
    expect(classifyRecoveryCategory({
      reason: 'Alpha refused bounded verification during script preflight. No check commands ran.',
      taskKind: 'backend', hasTask: true, hasReportError: false, finalValidation: false
    })).toBe('configuration');
  });

  it('redacts credentials and local paths from chat-safe recovery details', () => {
    const safe = safeRecoverySummary('Request failed for https://builder:supersecret@example.test/api with Authorization: Bearer ghp_12345678901234567890 at C:\\Users\\Francis\\repo');
    expect(safe).not.toContain('supersecret');
    expect(safe).not.toContain('ghp_12345678901234567890');
    expect(safe).not.toContain('C:\\Users\\Francis');
    expect(safe).toContain('[redacted]');
    expect(safe).toContain('[local path]');
  });

  it('cleans direction and fixes with the same redaction as summaries, keeping their line breaks', () => {
    const text = 'Open /Users/dev/app/.env\nUse postgres://u:p4ss@db/x, client_secret=abc123 and private_key: "k1"\n' +
      '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\u0000done';
    for (const clean of [redactSensitiveText(text), safeRecoveryGuidance(text)]) {
      for (const leaked of ['/Users/dev', 'p4ss', 'abc123', 'k1', '\u0000']) expect(clean).not.toContain(leaked);
      expect(clean).toContain('[redacted private key]');
      expect(clean.split('\n')).toHaveLength(3);
    }
    expect(safeRecoverySummary(text)).not.toContain('\n');
  });

  it('offers bounded rechecks after a saved workspace-preparation failure', () => {
    const snapshot = {
      run: { status: 'blocked' },
      tasks: [{ id: 'implement', status: 'blocked' }],
      attempts: [{ id: 'attempt-1', taskId: 'implement', status: 'failed', contextManifest: { orchestrationPreparationFailed: true } }],
      findings: []
    } as unknown as OrchestrationSnapshot;
    const available = recoveryAvailableActions({
      snapshot, category: 'workspace', taskId: 'implement', canControl: true, episodeAgeMs: 0
    });
    expect(available.availableActions).toContain('recheck_prerequisite');
  });

  it('offers a bounded report-only correction and removes it after the limit', () => {
    const available = recoveryAvailableActions({
      snapshot: blockedReviewSnapshot(0), category: 'report', taskId: 'review-calculator',
      canControl: true, episodeAgeMs: 0
    });
    const developerDecision = recoveryAvailableActions({
      snapshot: blockedReviewSnapshot(2), category: 'report', taskId: 'review-calculator',
      canControl: true, episodeAgeMs: 0
    });
    const exhausted = recoveryAvailableActions({
      snapshot: blockedReviewSnapshot(3), category: 'report', taskId: 'review-calculator',
      canControl: true, episodeAgeMs: 0
    });

    expect(available.availableActions).toContain('retry_report_format');
    expect(developerDecision.availableActions).toContain('retry_report_format');
    expect(exhausted.availableActions).not.toContain('retry_report_format');
    expect(exhausted.actionReasons.retry_report_format).toContain('two automatic report-only corrections');
    expect(exhausted.actionReasons.retry_report_format).toContain('one developer-authorized correction');
  });

  it('keeps a verified saved checkpoint recoverable after the old one-hour window', () => {
    const stale = recoveryAvailableActions({
      snapshot: blockedReviewSnapshot(0), category: 'project_code', taskId: 'review-calculator',
      canControl: true, episodeAgeMs: 10 * 24 * 60 * 60_000
    });

    expect(stale.availableActions).toContain('repair_and_continue');
    expect(stale.actionReasons.provide_guidance).toBeUndefined();
  });
});

describe('a specialist that reports a blocker', () => {
  const blocker = 'The specialist reported a blocker: The frontend has no API client or documented endpoint contract, so API-backed workflows cannot be implemented without guessing.';
  const snapshot = {
    run: { status: 'blocked' },
    tasks: [{ id: 'frontend', status: 'failed' }],
    attempts: [{ id: 'attempt-1', taskId: 'frontend', status: 'rejected', failureReason: blocker, contextManifest: {} }],
    findings: []
  } as unknown as OrchestrationSnapshot;

  it('asks for the missing detail instead of resending the same task', () => {
    const recovery = recoveryAvailableActions({ snapshot, category: 'project_code', taskId: 'frontend', canControl: true, episodeAgeMs: 0 });
    expect(recovery.availableActions).toContain('provide_guidance');
    expect(recovery.availableActions).not.toContain('repair_and_continue');
    expect(recovery.actionReasons.repair_and_continue).toContain('no API client or documented endpoint contract');
  });

  it('offers a plain retry, not a demand for missing detail, when a tool refused the change', () => {
    const tool = 'The specialist reported a blocker: The scoped project file tool rejected replacement of src/App.tsx because its exact-content guard did not match; the tracker UI could not be implemented.';
    const refused = { ...snapshot, attempts: [{ ...snapshot.attempts[0], failureReason: tool }] } as unknown as OrchestrationSnapshot;
    const recovery = recoveryAvailableActions({ snapshot: refused, category: 'project_code', taskId: 'frontend', canControl: true, episodeAgeMs: 0 });
    expect(recovery.availableActions).toContain('repair_and_continue');
    expect(isSpecialistBlocker(tool)).toBe(false);
    expect(isSpecialistBlocker(blocker)).toBe(true);
  });

  it('tells tool and environment failures apart from missing information', () => {
    for (const text of ['The scoped project file tool rejected replacement of src/App.tsx because its exact-content guard did not match',
      'project_edit_file refused the edit: old_text must match exactly once', 'npm install was refused: EACCES permission denied', 'The check timed out after 600 s']) {
      expect(isToolOrEnvironmentBlocker(text)).toBe(true);
    }
    for (const text of ['The frontend has no API client or documented endpoint contract.', 'Which currency should totals use?', 'docs/payments-api.md is missing.']) {
      expect(isToolOrEnvironmentBlocker(text)).toBe(false);
    }
  });

  it('continues a task that left uncheckpointed work instead of waiting for inspection', () => {
    for (const reason of ['The repository changed after submission or has uncheckpointed edits. Reconcile it before acceptance.',
      'The runner reported completion without a verifiable checkpoint commit. Preserve the worktree and reconcile it before retrying.']) {
      const leftover = { ...snapshot, attempts: [{ ...snapshot.attempts[0], failureReason: reason }] } as unknown as OrchestrationSnapshot;
      expect(recoveryAvailableActions({ snapshot: leftover, category: 'workspace', taskId: 'frontend', canControl: true, episodeAgeMs: 0 }).availableActions)
        .toContain('repair_and_continue');
    }
  });

  it('resumes a build stopped between tasks, which repeats the planning or saving step', () => {
    for (const stoppedReason of ['Milestone planning stopped before dispatch: provider timed out', 'Plan document could not be saved before dispatch: disk busy']) {
      const between = { run: { status: 'blocked', stoppedReason }, tasks: [{ id: 'frontend', status: 'accepted', required: true }], attempts: [], findings: [] } as unknown as OrchestrationSnapshot;
      expect(recoveryAvailableActions({ snapshot: between, category: 'unknown', canControl: true, episodeAgeMs: 0 }).availableActions).toContain('resume_checkpoint');
    }
    const lost = { run: { status: 'blocked', stoppedReason: 'Build working copy lost: the folder was deleted.' }, tasks: [], attempts: [], findings: [] } as unknown as OrchestrationSnapshot;
    expect(recoveryAvailableActions({ snapshot: lost, category: 'workspace', canControl: true, episodeAgeMs: 0 }).availableActions).not.toContain('resume_checkpoint');
  });

  it('still offers a plain repair for a failed check', () => {
    const failedCheck = { ...snapshot, attempts: [{ ...snapshot.attempts[0], failureReason: 'Required check failed: npm run test' }] } as unknown as OrchestrationSnapshot;
    const recovery = recoveryAvailableActions({ snapshot: failedCheck, category: 'project_code', taskId: 'frontend', canControl: true, episodeAgeMs: 0 });
    expect(recovery.availableActions).toContain('repair_and_continue');
  });

  it('treats short continue phrases as carrying no new information', () => {
    for (const phrase of ['continue', 'Continue.', 'go ahead', 'fix and continue', 'continue with the plan', 'please retry']) {
      expect(isContentFreeDirection(phrase)).toBe(true);
    }
    expect(isContentFreeDirection('Use GET /transactions returning { id, amount, category, date }')).toBe(false);
    expect(isContentFreeDirection('continue, but store transactions in local state for now')).toBe(false);
  });
});
