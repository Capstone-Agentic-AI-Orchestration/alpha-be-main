import { isImplementationTask } from './agentRoleContracts.js';
import { activeTaskIds, selectNextReadyTask, selectReadyTasks, type OrchestrationSnapshot, type OrchestrationTaskRecord } from './orchestrationStateMachine.js';
import { canonicalRepository } from '../utils/repositoryName.js';

/**
 * Which tasks may start now.
 *
 * With one slot (the default) this is the serial scheduler: the next ready task, only while nothing
 * runs. With more slots, implementation tasks in different repositories run side by side, because
 * each repository has its own working copy and nothing else writes there. Everything else (reviews,
 * audits, planning and validation steps) runs alone: a review can amend the plan, and an audit or
 * validation must see settled code. Once a required task has failed or is blocked, nothing new
 * starts, so the build stops on that failure as soon as the tasks already running settle.
 */
export function dispatchableTasks(snapshot: OrchestrationSnapshot, maxConcurrentTasks: number): OrchestrationTaskRecord[] {
  const active = activeTaskIds(snapshot.run);
  if (maxConcurrentTasks <= 1) {
    if (active.length) return [];
    const next = selectNextReadyTask(snapshot.run.plan, snapshot.tasks);
    return next ? [next] : [];
  }
  if (stoppedRequiredTask(snapshot)) return [];
  const byId = new Map(snapshot.tasks.map(task => [task.id, task]));
  const running = active.map(id => byId.get(id)).filter((task): task is OrchestrationTaskRecord => Boolean(task));
  if (running.some(task => !runsInParallel(task))) return [];
  // Implementation tasks run beside implementation tasks, reviews beside reviews, never mixed:
  // a review must see settled code, and its plan changes must not land under a running build task.
  const runningClass = running.length ? parallelClass(running[0]) : undefined;
  const occupied = new Set(running.map(task => repositoryOf(snapshot, task)));
  const chosen: OrchestrationTaskRecord[] = [];
  for (const candidate of selectReadyTasks(snapshot.run.plan, snapshot.tasks)) {
    if (running.length + chosen.length >= maxConcurrentTasks) break;
    if (!running.length && !chosen.length && !runsInParallel(candidate)) return [candidate];
    if (!runsInParallel(candidate) || occupied.has(repositoryOf(snapshot, candidate))) continue;
    const candidateClass = parallelClass(candidate);
    if ((runningClass ?? parallelClass(chosen[0] ?? candidate)) !== candidateClass) continue;
    occupied.add(repositoryOf(snapshot, candidate));
    chosen.push(candidate);
  }
  return chosen;
}

/**
 * May run beside others of its class in other repositories: implementation tasks (each writes only
 * its own repository), or reviews (read-only; a plan change from one is applied while the other
 * keeps running, and a review overtaken by it is run again on the new plan).
 */
export function runsInParallel(task: Pick<OrchestrationTaskRecord, 'kind' | 'dependencyAudit'>): boolean {
  return !task.dependencyAudit && (isImplementationTask(task.kind) || task.kind === 'review');
}

function parallelClass(task: Pick<OrchestrationTaskRecord, 'kind'>): 'build' | 'review' {
  return task.kind === 'review' ? 'review' : 'build';
}

/** A required task that stopped while others ran beside it; the build stops on it once they settle. */
export function stoppedRequiredTask(snapshot: OrchestrationSnapshot): OrchestrationTaskRecord | undefined {
  return snapshot.tasks.find(task => task.required && ['failed', 'blocked'].includes(task.status));
}

function repositoryOf(snapshot: OrchestrationSnapshot, task: Pick<OrchestrationTaskRecord, 'repository'>): string {
  return canonicalRepository(task.repository ?? snapshot.run.repository);
}

