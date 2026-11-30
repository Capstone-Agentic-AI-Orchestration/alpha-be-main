/** Delivery is distinct from a completed build and from PM/client acceptance. */
export type DeliveryStage = 'pr_checks' | 'dev_approval' | 'dev_checks' | 'uat_prepare' |
  'uat_checks' | 'uat_approval' | 'uat_deploying' | 'uat_ready' | 'repair_required' | 'blocked' | 'superseded' |
  /** The pull request is behind dev or conflicts with it: Alpha brings dev into the branch. */
  'dev_sync';

export interface DeliveryCheck {
  /** skipped: the job did not run (a conditional job, or a neutral result). Fine unless the check is required. */
  name: string; state: 'passed' | 'skipped' | 'pending' | 'failed'; url?: string;
}
export interface DeliveryRepository {
  repository: string; branch: string; head: string; prNumber: number; prUrl: string;
  devBase?: string; devHead?: string; uatBase?: string; uatHead?: string;
  uatPrNumber?: number; uatPrUrl?: string;
  checks: DeliveryCheck[]; requiredChecks: string[];
  deployment?: { sha: string; url: string; status: string; verifiedAt?: string };
  /** The reviewed commit, when Alpha has since merged dev into the branch (checks passed on the merge). */
  syncedFrom?: string;
  /** dev's commit when bringing it in failed its checks: not retried until dev moves. */
  devSyncFailure?: { dev: string; detail: string };
}
export interface DeliveryRecord {
  runId: string; workspaceId: string; projectId: string; ownerId: string;
  revision: number; stage: DeliveryStage; reason: string; repositories: DeliveryRepository[];
  createdAt: string; updatedAt: string; repairAttempts: number; repairRunId?: string;
  /** What the follow-up build repairs: failed CI, or conflicts with dev. */
  repairKind?: 'ci' | 'conflicts';
  /**
   * A person's grant for automatic delivery of these exact source commits. `dev` (given by
   * approving the build) covers bringing dev in and merging into dev; without a scope it also
   * covers promotion to UAT (enabled from the delivery panel).
   */
  authorization?: { actorId: string; grantedAt: string; paused: boolean; failures?: number; scope?: 'dev'; sources: Array<{ repository: string; head: string }> };
  history: Array<{ revision?: number; at: string; actorId: string; action: string; detail: string;
    commits?: Array<{ repository: string; source: string; devBase?: string; devHead?: string; uatBase?: string; uatHead?: string }> }>;
}
export type DeliveryAction = 'enable_uat' | 'pause_delivery' | 'resume_delivery' | 'merge_dev' | 'prepare_uat' | 'merge_uat' | 'prepare_repair' | 'sync_dev';

export class DeliveryError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export function deliveryPrNumber(url: string, repository: string): number {
  const prefix = `https://github.com/${repository}/pull/`;
  if (!url.startsWith(prefix) || !/^[1-9]\d*$/.test(url.slice(prefix.length))) {
    throw new DeliveryError('The publication does not contain a valid repository pull request.');
  }
  return Number(url.slice(prefix.length));
}

/**
 * Required checks must pass; a required check that was skipped did not check anything, so it
 * counts as failed. Other jobs only stop delivery when they fail: a workflow's conditional job
 * (a Docker image built only on main, integration tests that need a database) is skipped on
 * pull requests by design, and used to make every such pull request look like failed CI.
 */
export function checksState(checks: DeliveryCheck[], required: string[]): 'passed' | 'pending' | 'failed' {
  if (!required.length) throw new DeliveryError('No required CI checks are configured. Configure branch protection before delivery can continue.');
  if (checks.some(check => blocksDelivery(check, required))) return 'failed';
  if (required.some(name => !checks.some(check => check.name === name && check.state === 'passed')) ||
      checks.some(check => check.state === 'pending')) return 'pending';
  return 'passed';
}

/** A check that stops delivery: it failed, or it is required and was skipped. */
export function blocksDelivery(check: DeliveryCheck, required: readonly string[]): boolean {
  return check.state === 'failed' || (check.state === 'skipped' && required.includes(check.name));
}
