import type { Issue } from '../models/index.js';
import type { WorkspaceRole } from '../store/workspaceDirectory.js';

/**
 * Who works on a task.
 *
 * A task is built by the person it is assigned to, whatever their role: a
 * project manager can work as a developer. Project managers and admins hand
 * out work; everyone else takes an unassigned task or releases their own.
 * Logins compare without case, as GitHub's do.
 */

export interface TaskActor {
  login: string;
  role: WorkspaceRole;
}

const key = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

export function sameLogin(left: unknown, right: unknown): boolean {
  return Boolean(key(left)) && key(left) === key(right);
}

export function isAssignedTo(issue: Pick<Issue, 'assignedHuman'>, login: string): boolean {
  return sameLogin(issue.assignedHuman, login);
}

/** Why this person may not start a build on the task, or null when they may. */
export function buildAssignmentRefusal(issue: Pick<Issue, 'assignedHuman' | 'identifier'>, login: string): string | null {
  if (isAssignedTo(issue, login)) return null;
  const assignee = issue.assignedHuman?.trim();
  return assignee
    ? `${issue.identifier} is assigned to ${assignee}. Only they can build it; ask a project manager to reassign it.`
    : `${issue.identifier} is not assigned to anyone. Assign it to yourself before building it.`;
}

export function assignsOthers(role: WorkspaceRole): boolean {
  return role === 'pm' || role === 'admin';
}

/**
 * Why this person may not change a task's assignee from `current` to `next`,
 * or null when they may. An unchanged assignee is always allowed.
 */
export function assigneeChangeRefusal(actor: TaskActor, current: unknown, next: unknown): string | null {
  if (next !== undefined && next !== null && typeof next !== 'string') return 'The assignee must be a login.';
  const target = typeof next === 'string' ? next.trim() : '';
  const before = typeof current === 'string' ? current.trim() : '';
  if (target.length > 200) return 'The assignee must be a login.';
  if (key(target) === key(before)) return null;
  if (actor.role === 'client') return 'Clients cannot assign tasks.';
  if (assignsOthers(actor.role)) return null;
  if (!target) return sameLogin(before, actor.login) ? null : `Only a project manager can unassign ${before}.`;
  if (!sameLogin(target, actor.login)) return 'Only a project manager can assign a task to someone else.';
  if (before) return `This task is assigned to ${before}. Ask a project manager to reassign it.`;
  return null;
}
