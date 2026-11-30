import { MAX_INITIAL_PLAN_TASKS, MAX_TASK_ACCEPTANCE_CRITERIA, MAX_TASK_DEPENDENCIES, MAX_TASK_REQUIREMENTS, roleCanOwnOrchestrationTask, type OrchestrationPlan } from './orchestrationContract.js';
import { isImplementationTask } from './agentRoleContracts.js';
import { canonicalRepository } from '../utils/repositoryName.js';
import { taskRequiredChecks } from './repositoryChecks.js';

/** Tasks that only write a report: changing their bounds never widens what code can change. */
const ANALYSIS_KINDS = new Set(['requirements', 'architecture']);

type PlanTask = OrchestrationPlan['tasks'][number];
type Milestone = NonNullable<OrchestrationPlan['milestones']>[number];

export interface PlanCorrections<P> {
  plan: P;
  /** What was changed, for the log. Empty when the plan was left as it was. */
  corrections: string[];
}

/**
 * Fix the planner's mistakes that have exactly one safe answer, before the plan
 * check, so an otherwise good plan does not end the build.
 *
 * A model-written plan drifts in small structural ways; the check is right to
 * insist on the structure, but each drift used to stop the build after one
 * correction turn. Only two kinds of change are made here, neither of which can
 * widen what any code task may touch:
 *
 * - An analysis task (requirements or architecture, report only) that reaches
 *   past its milestone is narrowed to that milestone: its requirements to the
 *   milestone's, its repository to one the milestone names.
 * - Code work that does not yet wait for its milestone's required Manager brief
 *   is made to wait for it. This only adds ordering, never work.
 *
 * - A phased plan that details tasks for later milestones keeps only the first
 *   milestone's tasks. The roadmap stays; later milestones are planned from the work
 *   the first one delivers, so this only narrows what runs now.
 *
 * - Every code task gets all the checks its repository runs, and the CI checks its repository
 *   defines (taskRequiredChecks), so the saved plan shows what acceptance enforces. This adds
 *   checks, never paths.
 *
 * Anything that would mean inventing work (a missing review, a missing task in a
 * named repository) is left for the planner and the check.
 */
export function correctPlanSafely<P extends OrchestrationPlan>(
  plan: P,
  agents: readonly { id: string; role: string }[],
  /** The check scripts a task's repository defines (undefined repository: the run's). */
  scriptsFor: (repository: string | undefined) => readonly string[] = () => []
): PlanCorrections<P> {
  const corrections: string[] = [];
  let tasks = plan.tasks.map(task => ({ ...task, dependsOn: [...task.dependsOn], requirementIds: [...task.requirementIds] }));
  tasks = firstMilestoneTasksOnly(tasks, plan.milestones ?? [], corrections);
  const beforeMerge = new Set(tasks.map(task => task.id));
  tasks = mergeDuplicateChecks(tasks, corrections);
  const mergedAway = new Set([...beforeMerge].filter(id => !tasks.some(task => task.id === id)));
  narrowAnalysisTasks(tasks, plan.milestones ?? [], corrections);
  waitForManagerBriefs(tasks, agents, corrections);
  const added = reviewEveryCodeTask(tasks, agents, corrections);
  sameChecksPerRepository(tasks, scriptsFor, corrections);
  if (!corrections.length) return { plan, corrections };
  // A plan's fit check names every task; an added review only checks code the plan already holds.
  const keptFit = plan.fitCheck?.filter(entry => !(entry.subjectType === 'task' && mergedAway.has(entry.subject)));
  const fitCheck = keptFit && added.length
    ? [...keptFit, ...added.map(review => ({ subject: review.id, subjectType: 'task' as const, verdict: 'fits' as const,
      reason: `Alpha added this independent review of ${review.dependsOn.join(', ')}; it reviews work the plan already contains and adds none.` }))]
    : keptFit;
  return { plan: { ...plan, tasks, ...(fitCheck ? { fitCheck } : {}) }, corrections };
}

const AUDIT_LEVELS = ['low', 'moderate', 'high', 'critical'] as const;

/**
 * One independent review, one baseline audit and one verification audit per repository and
 * milestone. In a monorepo the planner naturally gives each app (apps/api, apps/web) its own, and
 * the plan check refused the whole plan before anything started. The duplicates are merged into
 * the first: it waits for everything they waited for, covers their requirements, criteria and
 * paths, keeps the strictest audit threshold, and every task that waited for one of them waits for
 * it instead. This only joins checking work; no code task changes. A merge that would break a
 * limit, create a cycle or leave no independent owner is left to the planner and the check.
 */
function mergeDuplicateChecks(tasks: PlanTask[], corrections: string[]): PlanTask[] {
  const place = (task: PlanTask) => [task.repository ? canonicalRepository(task.repository) : '', task.milestoneId ?? ''];
  const keyOf = (task: PlanTask): string | undefined => {
    if (!task.required) return undefined;
    if (task.kind === 'review') return JSON.stringify(['review', ...place(task)]);
    if (task.kind === 'audit' && task.dependencyAudit && task.dependencyAudit.purpose !== 'self-check') return JSON.stringify(['audit', task.dependencyAudit.purpose, ...place(task)]);
    return undefined;
  };
  const groups = new Map<string, string[]>();
  for (const task of tasks) {
    const key = keyOf(task);
    if (key) groups.set(key, [...(groups.get(key) ?? []), task.id]);
  }
  let result = tasks;
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    const merged = mergeGroup(result, ids);
    if (!merged) continue;
    result = merged;
    corrections.push(`Merged ${ids.slice(1).join(', ')} into ${ids[0]}: one per repository and milestone, covering every app.`);
  }
  return result;
}

function mergeGroup(tasks: PlanTask[], ids: string[]): PlanTask[] | undefined {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const group = ids.map(id => byId.get(id)!);
  const groupIds = new Set(ids);
  const removed = new Set(ids.slice(1));
  const keep = group[0];
  const unique = <T>(values: T[]) => [...new Set(values)];
  const purposes = unique(group.map(task => task.dependencyAudit?.purpose).filter(Boolean));
  if (purposes.length > 1) return undefined;
  const dependsOn = unique(group.flatMap(task => task.dependsOn).filter(id => !groupIds.has(id)));
  const requirementIds = unique(group.flatMap(task => task.requirementIds));
  const acceptanceCriteria = unique(group.flatMap(task => task.acceptanceCriteria));
  // Checks come from one rule (repositoryChecks); duplicates that disagree are left to the planner.
  const checkSet = (task: PlanTask) => JSON.stringify([...task.requiredChecks].sort());
  if (group.some(task => checkSet(task) !== checkSet(keep))) return undefined;
  const requiredChecks = [...keep.requiredChecks];
  const includePaths = unique(group.flatMap(task => task.scope.includePaths));
  const excludePaths = unique(group.flatMap(task => task.scope.excludePaths)).filter(pattern => !includePaths.includes(pattern));
  if (dependsOn.length > MAX_TASK_DEPENDENCIES || requirementIds.length > MAX_TASK_REQUIREMENTS || acceptanceCriteria.length > MAX_TASK_ACCEPTANCE_CRITERIA ||
      requiredChecks.length > 7 || includePaths.length > 60 || excludePaths.length > 60) return undefined;
  // Independent means the owner wrote none of what it checks.
  const checkedOwners = new Set(dependsOn.map(id => byId.get(id)?.ownerAgentId));
  const ownerAgentId = group.map(task => task.ownerAgentId).find(owner => !checkedOwners.has(owner));
  if (!ownerAgentId) return undefined;
  const audits = group.map(task => task.dependencyAudit).filter((spec): spec is NonNullable<PlanTask['dependencyAudit']> => Boolean(spec));
  const dependencyAudit = audits.length ? { ...audits[0], level: AUDIT_LEVELS[Math.min(...audits.map(spec => AUDIT_LEVELS.indexOf(spec.level)))] } : undefined;
  const others = group.slice(1).map(task => task.title).join('; ');
  const merged: PlanTask = {
    ...keep, ownerAgentId, dependsOn, requirementIds, acceptanceCriteria, requiredChecks,
    scope: { includePaths, excludePaths },
    description: `${keep.description} Also covers: ${others}.`.slice(0, 4_000),
    ...(dependencyAudit ? { dependencyAudit } : {})
  };
  const next = tasks.filter(task => !removed.has(task.id)).map(task => task.id === keep.id ? merged : {
    ...task, dependsOn: unique(task.dependsOn.map(id => removed.has(id) ? keep.id : id)).filter(id => id !== task.id)
  });
  if (next.some(task => task.dependsOn.length > MAX_TASK_DEPENDENCIES) || hasCycle(next)) return undefined;
  return next;
}

function hasCycle(tasks: readonly PlanTask[]): boolean {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 'done') return false;
    if (state.get(id) === 'visiting') return true;
    state.set(id, 'visiting');
    const cyclic = (byId.get(id)?.dependsOn ?? []).some(visit);
    state.set(id, 'done');
    return cyclic;
  };
  return tasks.some(task => visit(task.id));
}

/**
 * Keep only the first milestone's tasks in a phased plan. Skipped when a kept task depends on
 * a later one (that plan needs the planner, not a trim) or when the first milestone has none.
 */
function firstMilestoneTasksOnly(tasks: PlanTask[], milestones: readonly Milestone[], corrections: string[]): PlanTask[] {
  const first = milestones[0]?.id;
  if (!first || !tasks.some(task => task.milestoneId === first)) return tasks;
  const kept = tasks.filter(task => task.milestoneId === first);
  const dropped = tasks.filter(task => task.milestoneId !== first);
  if (!dropped.length) return tasks;
  const droppedIds = new Set(dropped.map(task => task.id));
  if (kept.some(task => task.dependsOn.some(id => droppedIds.has(id)))) return tasks;
  corrections.push(`Kept only milestone ${first}'s tasks; ${dropped.length} later task(s) are planned when their milestone comes up.`);
  return kept;
}

function narrowAnalysisTasks(tasks: PlanTask[], milestones: readonly Milestone[], corrections: string[]): void {
  for (const task of tasks) {
    const milestone = ANALYSIS_KINDS.has(task.kind) ? milestones.find(item => item.id === task.milestoneId) : undefined;
    if (!milestone) continue;
    const inMilestone = task.requirementIds.filter(id => milestone.requirementIds.includes(id));
    if (inMilestone.length !== task.requirementIds.length) {
      task.requirementIds = inMilestone.length ? inMilestone : [...milestone.requirementIds];
      corrections.push(`Narrowed ${task.id} to the requirements of milestone ${milestone.id}.`);
    }
    const repositories = milestone.repositories.map(repo => repo.toLowerCase());
    if (repositories.length && !repositories.includes(task.repository?.toLowerCase() ?? '')) {
      task.repository = milestone.repositories[0];
      corrections.push(`Placed ${task.id} in ${milestone.repositories[0]}, a repository of milestone ${milestone.id}.`);
    }
  }
}

function waitForManagerBriefs(tasks: PlanTask[], agents: readonly { id: string; role: string }[], corrections: string[]): void {
  const roleOf = new Map(agents.map(agent => [agent.id, agent.role.trim().toLowerCase()]));
  const byId = new Map(tasks.map(task => [task.id, task]));
  const briefs = tasks.filter(task => task.kind === 'requirements' && task.required && roleOf.get(task.ownerAgentId) === 'manager agent');
  for (const brief of briefs) {
    // Two briefs in one milestone is the planner's call to resolve, not ours.
    if (briefs.some(other => other !== brief && other.milestoneId === brief.milestoneId)) continue;
    const waiting = tasks.filter(task => isImplementationTask(task.kind) && task.milestoneId === brief.milestoneId && canWaitFor(task, brief, byId));
    for (const task of waiting) {
      task.dependsOn.push(brief.id);
      corrections.push(`Made ${task.id} wait for the Manager brief ${brief.id}.`);
    }
  }
}

/**
 * Every code task must be followed by an independent review in its repository (one review per
 * repository and milestone). Planners kept forgetting one: a FreshPress plan added a backend task
 * and reviewed only the frontend, and the build stopped before anyone started. Both fixes here
 * only add checking, never code work or scope:
 * - a review already planned for that repository is made to wait for the code task it misses;
 * - a repository with code and no review gets one, owned by an eligible reviewer who wrote none
 *   of the code, covering those code tasks' requirements and paths, read only like every review.
 * Without an eligible reviewer, a free task slot or room for the dependency, the plan is left to
 * the planner and the check.
 */
function reviewEveryCodeTask(tasks: PlanTask[], agents: readonly { id: string; role: string }[], corrections: string[]): PlanTask[] {
  const added: PlanTask[] = [];
  const code = tasks.filter(task => task.required && isImplementationTask(task.kind));
  if (!code.length) return added;
  const codeOwners = new Set(code.map(task => task.ownerAgentId));
  const reviewers = agents.filter(agent => roleCanOwnOrchestrationTask('review', agent.role) && !codeOwners.has(agent.id));
  const byId = new Map(tasks.map(task => [task.id, task]));
  // A review belongs to the repository whose code it reads, in every plan version.
  const group = (task: PlanTask) => JSON.stringify([task.repository ? canonicalRepository(task.repository) : '', task.milestoneId ?? '']);
  for (const task of code) {
    const reviews = tasks.filter(review => review.required && review.kind === 'review' && group(review) === group(task));
    if (reviews.some(review => waitsFor(review.id, task.id, byId))) continue;
    const linkable = reviews.find(review => review.ownerAgentId !== task.ownerAgentId && canWaitFor(review, task, byId));
    if (linkable) {
      linkable.dependsOn.push(task.id);
      corrections.push(`Made review ${linkable.id} wait for ${task.id}.`);
      continue;
    }
    // The smallest task limit any plan check applies, so an added review never makes a plan too big.
    if (reviews.length || tasks.length >= MAX_INITIAL_PLAN_TASKS) continue;
    const planned = tasks.find(other => other.kind === 'review' && reviewers.some(agent => agent.id === other.ownerAgentId));
    const owner = planned?.ownerAgentId ?? reviewers[0]?.id;
    if (!owner) continue;
    const review = reviewTaskFor(code.filter(other => group(other) === group(task)).slice(0, MAX_TASK_DEPENDENCIES), owner, byId);
    tasks.push(review);
    added.push(review);
    byId.set(review.id, review);
    corrections.push(`Added independent review ${review.id} for ${review.dependsOn.join(', ')}.`);
  }
  return added;
}

/** A read-only review of these code tasks, all in one repository and milestone, with a fresh id. */
function reviewTaskFor(reviewed: PlanTask[], owner: string, byId: ReadonlyMap<string, PlanTask>): PlanTask {
  const first = reviewed[0];
  const name = first.repository?.split('/').pop() || 'code';
  let id = `review-${name}`.replace(/[^a-zA-Z0-9._:-]/g, '-').slice(0, 70);
  while (byId.has(id)) id = `${id}-x`;
  const unique = (values: string[], max: number) => [...new Set(values)].slice(0, max);
  return {
    id,
    ...(first.milestoneId ? { milestoneId: first.milestoneId } : {}),
    title: `Independent review of ${name} changes`.slice(0, 240),
    description: `Review the changes from ${reviewed.map(item => item.id).join(', ')} in ${first.repository ?? 'this repository'} for correctness, security and code quality. Name each finding's file, evidence and fix.`,
    kind: 'review',
    ...(first.repository ? { repository: first.repository } : {}),
    ownerAgentId: owner,
    assignmentReason: 'Alpha added the independent review this repository\'s code needs; the reviewer wrote none of it.',
    dependsOn: reviewed.map(item => item.id),
    requirementIds: unique(reviewed.flatMap(item => item.requirementIds), MAX_TASK_REQUIREMENTS),
    acceptanceCriteria: ['Every file these tasks changed is reviewed, and each finding names its file, evidence and a concrete fix.'],
    requiredChecks: [],
    scope: {
      includePaths: unique(reviewed.flatMap(item => item.scope.includePaths), 60),
      excludePaths: unique(reviewed.flatMap(item => item.scope.excludePaths), 60)
    },
    required: true
  };
}

/**
 * Give each code task every check its repository runs, and each CI check its repository defines.
 * Tasks with no repository share the run's.
 */
function sameChecksPerRepository(tasks: PlanTask[], scriptsFor: (repository: string | undefined) => readonly string[], corrections: string[]): void {
  const checked = tasks.map(task => ({ ...task, requiredChecks: [...task.requiredChecks] }));
  for (const [index, task] of tasks.entries()) {
    const required = taskRequiredChecks(checked[index], checked, '', scriptsFor(task.repository));
    if (required.length === task.requiredChecks.length) continue;
    task.requiredChecks = required;
    corrections.push(`Gave ${task.id} every check its repository runs: ${required.join(', ')}.`);
  }
}

/** Whether `task` should and can be made to wait for `brief`: not already, no cycle, under the dependency limit. */
function canWaitFor(task: PlanTask, brief: PlanTask, byId: ReadonlyMap<string, PlanTask>): boolean {
  return !waitsFor(task.id, brief.id, byId) && !waitsFor(brief.id, task.id, byId) && task.dependsOn.length < MAX_TASK_DEPENDENCIES;
}

/** Whether `from` depends on `target`, directly or through other tasks. */
function waitsFor(from: string, target: string, byId: ReadonlyMap<string, PlanTask>): boolean {
  const seen = new Set<string>();
  const stack = [...(byId.get(from)?.dependsOn ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === target) return true;
    if (!seen.has(id)) {
      seen.add(id);
      stack.push(...(byId.get(id)?.dependsOn ?? []));
    }
  }
  return false;
}
