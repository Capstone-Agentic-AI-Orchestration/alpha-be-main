import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fetchRemoteBranch, getCurrentBranch, getHeadCommit, isGitWorkingTreeClean } from '../utils/gitUtils.js';
import { clearCheckpointByproducts } from './runByproducts.js';
import { DeliveryError } from './orchestrationDelivery.js';
import { repositoryWorkspaceForRun } from './orchestrationWorkspace.js';
import type { OrchestrationSnapshot } from './orchestrationStateMachine.js';
import type { VerificationResult } from './verificationService.js';
import { sameRepository } from '../utils/repositoryName.js';

const execFileAsync = promisify(execFile);

/**
 * Bringing dev into a published build's branch, so its pull request can merge.
 *
 * GitHub refuses to merge a pull request whose branch conflicts with dev, and a dev protected with
 * up-to-date checks refuses one that is merely behind. Before, either stopped delivery for good.
 * Alpha now merges dev into the build's own working copy:
 * - no conflicts: the repository's checks run on the merged result, and only if they pass is the
 *   branch pushed, so the pull request carries dev and CI runs again;
 * - conflicts: the merge is committed with its conflict markers on its own commit, and the build
 *   branch is put back exactly as reviewed. The owning agents resolve the markers in a follow-up
 *   build, which is reviewed, validated and approved like any other.
 */
export type DevSyncResult =
  | { kind: 'up_to_date' }
  | { kind: 'synced'; head: string; detail: string }
  | { kind: 'checks_failed'; dev: string; detail: string }
  | { kind: 'conflicts'; dev: string; files: string[]; conflictCommit: string };

export interface DevSyncDeps {
  ensureWorkspaces(snapshot: OrchestrationSnapshot): Promise<void>;
  verify(input: { runId: string; cwd: string; requiredScripts?: readonly string[]; changedPaths?: readonly string[] }): Promise<VerificationResult>;
  pushBranch(cwd: string, branch: string, repository: string): Promise<void>;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 32 * 1024 * 1024, windowsHide: true, timeout: 120_000 });
  return String(stdout);
}

async function gitTry(cwd: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  try { return { ok: true, output: await git(cwd, args) }; }
  catch (error) {
    const failure = error as { stdout?: unknown; stderr?: unknown; message?: string };
    return { ok: false, output: [failure.stdout, failure.stderr].map(value => String(value ?? '')).join('\n').trim() || String(failure.message ?? '') };
  }
}

/** Use the checkout's own Git identity; a checkout without one commits as Alpha. */
async function identityArgs(cwd: string): Promise<string[]> {
  const email = await gitTry(cwd, ['config', 'user.email']);
  return email.ok && email.output.trim() ? [] : ['-c', 'user.name=Alpha', '-c', 'user.email=alpha@users.noreply.github.com'];
}

const lines = (text: string) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

export async function syncBranchWithDev(input: {
  snapshot: OrchestrationSnapshot;
  repository: string;
  branch: string;
  head: string;
  requiredScripts?: readonly string[];
}, deps: DevSyncDeps): Promise<DevSyncResult> {
  const workspace = repositoryWorkspaceForRun(input.snapshot.run, input.repository);
  if (!workspace?.worktreePath) throw new DeliveryError(input.repository + ': this build has no saved working copy to bring dev into.');
  if (!fs.existsSync(workspace.worktreePath)) await deps.ensureWorkspaces(input.snapshot);
  const cwd = workspace.worktreePath;
  await clearCheckpointByproducts(cwd);
  const [branch, head, clean] = await Promise.all([getCurrentBranch(cwd), getHeadCommit(cwd), isGitWorkingTreeClean(cwd)]);
  if (branch !== input.branch || head !== input.head || !clean) {
    throw new DeliveryError(input.repository + ': the build\'s working copy no longer matches its pull request, so Alpha did not merge dev into it. Review the branch first.');
  }
  const devRef = await fetchRemoteBranch(cwd, 'dev');
  const dev = (await git(cwd, ['rev-parse', devRef])).trim();
  if ((await gitTry(cwd, ['merge-base', '--is-ancestor', dev, 'HEAD'])).ok) return { kind: 'up_to_date' };

  const who = await identityArgs(cwd);
  const merge = await gitTry(cwd, [...who, 'merge', '--no-ff', '--no-edit', '-m', 'Merge dev into ' + input.branch, dev]);
  if (!merge.ok) {
    const files = lines(await git(cwd, ['diff', '--name-only', '--diff-filter=U']));
    if (!files.length) {
      await gitTry(cwd, ['merge', '--abort']);
      throw new DeliveryError(input.repository + ': Git could not merge dev into ' + input.branch + ': ' + merge.output.slice(0, 300));
    }
    // The conflicted merge, markers and all, becomes its own commit for the agents to resolve.
    await git(cwd, ['add', '-A']);
    await git(cwd, [...who, 'commit', '--no-verify', '-m', 'Merge dev into ' + input.branch + ': conflicts in ' + files.length + ' file(s) for their owners to resolve']);
    const conflictCommit = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
    // The reviewed branch itself stays exactly as approved.
    await git(cwd, ['reset', '--hard', input.head]);
    return { kind: 'conflicts', dev, files, conflictCommit };
  }

  const merged = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  const changedPaths = lines(await git(cwd, ['diff', '--name-only', dev, 'HEAD']));
  let verification: VerificationResult;
  try {
    verification = await deps.verify({ runId: 'dev-sync-' + merged.slice(0, 12), cwd, ...(input.requiredScripts?.length ? { requiredScripts: input.requiredScripts } : {}), changedPaths });
  } finally {
    await clearCheckpointByproducts(cwd);
  }
  if (verification.status === 'failed' || verification.status === 'cancelled') {
    await git(cwd, ['reset', '--hard', input.head]);
    return { kind: 'checks_failed', dev, detail: verification.summary };
  }
  await deps.pushBranch(cwd, input.branch, input.repository);
  return { kind: 'synced', head: merged, detail: verification.summary };
}

/**
 * Who should resolve each conflicted file: the accepted code task that last changed it, else the
 * code task whose scope allows it. Given to the planner so each file goes to the agent that owns it.
 */
export function conflictOwners(snapshot: OrchestrationSnapshot, repository: string, files: readonly string[]): Array<{ file: string; taskId?: string; agentId?: string }> {
  const code = snapshot.tasks.filter(task => ['backend', 'frontend', 'database', 'mobile'].includes(task.kind) &&
    sameRepository(task.repository ?? snapshot.run.repository, repository));
  return files.map(file => {
    const changedBy = [...snapshot.attempts].reverse().find(attempt => attempt.status === 'accepted' &&
      code.some(task => task.id === attempt.taskId) &&
      ((attempt.result?.acceptanceEvidence as { changedPaths?: string[] } | undefined)?.changedPaths ?? []).includes(file));
    const task = code.find(item => item.id === changedBy?.taskId) ?? code.find(item => item.scope.includePaths.some(pattern =>
      pattern === file || (pattern.endsWith('/**') && file.startsWith(pattern.slice(0, -2)))));
    return { file, ...(task ? { taskId: task.id, agentId: task.ownerAgentId } : {}) };
  });
}

