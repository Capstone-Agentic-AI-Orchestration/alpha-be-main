import fs from 'node:fs';
import path from 'node:path';
import { activeTaskIds, type OrchestrationRunRecord, type OrchestrationSnapshot, type OrchestrationRepositoryWorkspace } from './orchestrationStateMachine.js';
import type { ProjectRoot } from './projectFiles.js';
import { addDetachedWorktree, removeDetachedWorktree } from '../utils/gitUtils.js';

import { canonicalRepository } from '../utils/repositoryName.js';

/** Resolve the authorized private branch for one repository in a product build. */
export function repositoryWorkspaceForRun(
  run: OrchestrationRunRecord,
  repository = run.repository
): OrchestrationRepositoryWorkspace | undefined {
  const wanted = canonicalRepository(repository);
  const saved = run.repositoryWorkspaces?.find(item => canonicalRepository(item.repository) === wanted);
  if (saved) return saved;
  if (wanted !== canonicalRepository(run.repository) || !run.branchName || !run.baseRef || !run.baseCommit || !run.worktreePath) return undefined;
  return {
    repository: run.repository,
    branchName: run.branchName,
    baseRef: run.baseRef,
    baseCommit: run.baseCommit,
    worktreePath: run.worktreePath
  };
}

/** Resolve the codebase selected on a task, falling back to old one-repository plans. */
export function repositoryWorkspaceForTask(
  snapshot: OrchestrationSnapshot,
  taskId: string
): OrchestrationRepositoryWorkspace | undefined {
  const definition = snapshot.run.plan.tasks.find(item => item.id === taskId);
  return repositoryWorkspaceForRun(snapshot.run, definition?.repository ?? snapshot.run.repository);
}

export function authorizedRepositoriesForRun(run: OrchestrationRunRecord): string[] {
  const saved = run.repositoryWorkspaces?.map(item => item.repository).filter(Boolean) ?? [];
  return saved.length ? saved : [run.repository];
}

/**
 * The build's other repositories, as read-only roots for a task in one of them. A frontend task
 * reads the backend's real routes and types instead of stopping when its description leaves a
 * field out. Writes, checks and audits still resolve to the task's own repository only
 * (taskFileAccess picks the root by the task scope), so these folders are never written.
 */
export function siblingReadRoots(run: OrchestrationRunRecord, taskRepository: string): ProjectRoot[] {
  const own = canonicalRepository(taskRepository);
  return (run.repositoryWorkspaces ?? [])
    .filter(item => canonicalRepository(item.repository) !== own && item.worktreePath && fs.existsSync(item.worktreePath))
    .map(item => ({
      name: item.repository.split('/').pop() || path.basename(item.worktreePath),
      repo: item.repository,
      dir: fs.realpathSync.native(item.worktreePath)
    }));
}

/**
 * The repository options every plan check on a saved run must use: the run's codebases, and the
 * ones a plan may leave without tasks. Use this, never the bare repository list, so a codebase the
 * planner was allowed to skip is not refused later at start, revision or milestone expansion.
 */
export function planRepositoryCoverage(run: OrchestrationRunRecord): { repositories: string[]; optionalRepositories: string[] } {
  const repositories = authorizedRepositoriesForRun(run);
  const workspaces = run.repositoryWorkspaces ?? [];
  if (workspaces.some(item => typeof item.optional === 'boolean')) {
    return { repositories, optionalRepositories: workspaces.filter(item => item.optional).map(item => item.repository) };
  }
  // Saved before the flag existed. That plan passed the full check when it was made, so a codebase
  // it left without tasks or milestone was optional then and stays optional.
  const used = new Set([
    ...(run.plan?.tasks ?? []).map(task => task.repository),
    ...(run.plan?.milestones ?? []).flatMap(milestone => milestone.repositories)
  ].filter((value): value is string => Boolean(value)).map(canonicalRepository));
  return { repositories, optionalRepositories: repositories.filter(repository => !used.has(canonicalRepository(repository))) };
}

/** A read-only copy made for one specialist run; removed when that run ends. */
export interface SiblingReadCopy { repositoryDir: string; dir: string }

/**
 * The other repositories a task may read. While one of them has a task of its own running beside
 * this one, its working copy is half-written, so this task reads a detached copy at that
 * repository's last accepted commit instead; the shared contract and the task text say what is
 * coming. Falls back to the live copy if the read-only copy cannot be made.
 */
export async function siblingReadRootsForTask(snapshot: OrchestrationSnapshot, taskRepository: string, label: string): Promise<{ roots: ProjectRoot[]; copies: SiblingReadCopy[]; failures: string[] }> {
  const busy = new Set(activeTaskIds(snapshot.run).flatMap(id => {
    const task = snapshot.tasks.find(item => item.id === id);
    return task ? [canonicalRepository(task.repository ?? snapshot.run.repository)] : [];
  }));
  const roots: ProjectRoot[] = [];
  const copies: SiblingReadCopy[] = [];
  const failures: string[] = [];
  for (const root of siblingReadRoots(snapshot.run, taskRepository)) {
    const workspace = busy.has(canonicalRepository(root.repo)) ? repositoryWorkspaceForRun(snapshot.run, root.repo) : undefined;
    const commit = workspace && lastAcceptedCommit(snapshot, root.repo ?? '', workspace.baseCommit);
    if (!workspace || !commit) {
      roots.push(root);
      continue;
    }
    const dir = `${workspace.worktreePath}-read-${label.replace(/[^A-Za-z0-9-]/g, '').slice(-24)}`;
    try {
      await removeDetachedWorktree(workspace.worktreePath, dir);
      await addDetachedWorktree(workspace.worktreePath, dir, commit);
      copies.push({ repositoryDir: workspace.worktreePath, dir });
      roots.push({ ...root, dir: fs.realpathSync.native(dir) });
    } catch (error) {
      failures.push(`Could not make a read-only copy of ${root.repo}; the task reads its working copy: ${error instanceof Error ? error.message : String(error)}`);
      roots.push(root);
    }
  }
  return { roots, copies, failures };
}

/** Remove a run's read-only copies; returns what could not be removed. */
export async function removeSiblingReadCopies(copies: readonly SiblingReadCopy[]): Promise<string[]> {
  const results = await Promise.all(copies.map(copy => removeDetachedWorktree(copy.repositoryDir, copy.dir).then(() => '', error =>
    `Could not remove the read-only copy ${copy.dir}: ${error instanceof Error ? error.message : String(error)}`)));
  return results.filter(Boolean);
}

/** The repository's latest accepted commit in this build, or its base when nothing was accepted there yet. */
function lastAcceptedCommit(snapshot: OrchestrationSnapshot, repository: string, baseCommit: string | undefined): string | undefined {
  const accepted = [...snapshot.attempts].reverse().find(attempt => {
    const task = snapshot.tasks.find(item => item.id === attempt.taskId);
    return attempt.status === 'accepted' && attempt.resultCommit && task &&
      canonicalRepository(task.repository ?? snapshot.run.repository) === canonicalRepository(repository);
  });
  return accepted?.resultCommit ?? baseCommit;
}

