import { describe, expect, it } from 'vitest';
import { validateOrchestrationPlan, type OrchestrationPlan } from './orchestrationContract.js';
import { correctPlanSafely } from './orchestrationPlanCorrections.js';

const agents = [
  { id: 'manager', role: 'Manager Agent' },
  { id: 'frontend', role: 'Frontend Agent' },
  { id: 'reviewer', role: 'Security / Code Quality Agent' }
];

function task(overrides: Record<string, unknown>) {
  return {
    title: 'Task', description: 'Do the task.', dependsOn: [], acceptanceCriteria: ['Done.'], requiredChecks: [],
    scope: { includePaths: ['src/**'], excludePaths: [] }, required: true, ...overrides
  };
}

/** The reported plan: a phased roadmap whose Manager brief covered the whole board, not just milestone one. */
function phasedPlan(): OrchestrationPlan {
  return {
    schemaVersion: 2,
    goal: 'Complete the remaining expense tasks in phases.',
    exclusions: [],
    requirements: [
      { id: 'R-STORE', description: 'Expenses persist in localStorage.' },
      { id: 'R-EDIT', description: 'People add, edit and delete expenses.' },
      { id: 'R-SUMMARY', description: 'Spending and category summaries.' }
    ],
    milestones: [
      { id: 'M1', title: 'Foundation', objective: 'Storage and model.', requirementIds: ['R-STORE'], repositories: ['acme/web'] },
      { id: 'M2', title: 'Workflow', objective: 'Editing and summaries.', requirementIds: ['R-EDIT', 'R-SUMMARY'], repositories: ['acme/web'] }
    ],
    tasks: [
      task({ id: 't1-board-brief', kind: 'requirements', ownerAgentId: 'manager', milestoneId: 'M1', repository: 'acme/api',
        requirementIds: ['R-STORE', 'R-EDIT', 'R-SUMMARY'], scope: undefined }),
      task({ id: 't1-storage', kind: 'frontend', ownerAgentId: 'frontend', milestoneId: 'M1', repository: 'acme/web', requirementIds: ['R-STORE'] }),
      task({ id: 't1-review', kind: 'review', ownerAgentId: 'reviewer', milestoneId: 'M1', repository: 'acme/web', requirementIds: ['R-STORE'], dependsOn: ['t1-storage'] })
    ]
  } as unknown as OrchestrationPlan;
}

describe('safe plan corrections', () => {
  it('narrows a board-wide Manager brief to its milestone, and makes the milestone code wait for it', () => {
    const { plan, corrections } = correctPlanSafely(phasedPlan(), agents);
    const brief = plan.tasks.find(item => item.id === 't1-board-brief')!;
    expect(brief.requirementIds).toEqual(['R-STORE']);
    expect(brief.repository).toBe('acme/web');
    expect(plan.tasks.find(item => item.id === 't1-storage')!.dependsOn).toEqual(['t1-board-brief']);
    expect(corrections).toHaveLength(3);
  });

  it('never changes what a code task may touch', () => {
    const original = phasedPlan();
    const outOfBounds = { ...original, tasks: original.tasks.map(item => item.id === 't1-storage'
      ? { ...item, requirementIds: ['R-STORE', 'R-EDIT'], repository: 'acme/api' } : item) } as OrchestrationPlan;
    const code = correctPlanSafely(outOfBounds, agents).plan.tasks.find(item => item.id === 't1-storage')!;
    // Still out of bounds, so the plan check refuses it; widening or moving code work is the planner's job.
    expect(code.requirementIds).toEqual(['R-STORE', 'R-EDIT']);
    expect(code.repository).toBe('acme/api');
  });

  it('does not add a dependency that would close a cycle', () => {
    const original = phasedPlan();
    const cyclic = { ...original, tasks: original.tasks.map(item => item.id === 't1-board-brief'
      ? { ...item, dependsOn: ['t1-storage'] } : item) } as OrchestrationPlan;
    expect(correctPlanSafely(cyclic, agents).plan.tasks.find(item => item.id === 't1-storage')!.dependsOn).toEqual([]);
  });

  it('adds the review a repository with code is missing, owned by an independent reviewer', () => {
    const original = phasedPlan();
    const unreviewed = { ...original, tasks: original.tasks.filter(item => item.id !== 't1-review') } as OrchestrationPlan;
    const corrected = correctPlanSafely(unreviewed, agents).plan;
    expect(corrected.tasks.map(item => item.id)).toEqual(['t1-board-brief', 't1-storage', 'review-web']);
    expect(corrected.tasks.at(-1)).toMatchObject({ kind: 'review', ownerAgentId: 'reviewer', milestoneId: 'M1', repository: 'acme/web', dependsOn: ['t1-storage'] });
    // Without an independent reviewer the plan is left to the planner and the check.
    expect(correctPlanSafely(unreviewed, agents.filter(agent => agent.id !== 'reviewer')).plan.tasks).toHaveLength(2);
  });

  /** The refused Project A plan: milestone 2's frontend tasks were detailed in the first plan. */
  it('keeps only the first milestone\'s tasks, and leaves the roadmap alone', () => {
    const original = phasedPlan();
    const early = { ...original, tasks: [...original.tasks,
      task({ id: 't2-edit', kind: 'frontend', ownerAgentId: 'frontend', milestoneId: 'M2', repository: 'acme/web', requirementIds: ['R-EDIT'], dependsOn: ['t1-review'] })] } as OrchestrationPlan;
    const { plan, corrections } = correctPlanSafely(early, agents);
    expect(plan.tasks.map(item => item.id)).toEqual(['t1-board-brief', 't1-storage', 't1-review']);
    expect(plan.milestones?.map(item => item.id)).toEqual(['M1', 'M2']);
    expect(corrections.some(item => item.includes('later task'))).toBe(true);
  });

  it('does not trim when a first-milestone task depends on a later one', () => {
    const original = phasedPlan();
    const tangled = { ...original, tasks: [...original.tasks.map(item => item.id === 't1-review' ? { ...item, dependsOn: ['t1-storage', 't2-edit'] } : item),
      task({ id: 't2-edit', kind: 'frontend', ownerAgentId: 'frontend', milestoneId: 'M2', repository: 'acme/web', requirementIds: ['R-EDIT'] })] } as OrchestrationPlan;
    expect(correctPlanSafely(tangled, agents).plan.tasks.map(item => item.id)).toContain('t2-edit');
  });

  it('leaves a plan with nothing to correct exactly as it was', () => {
    const corrected = correctPlanSafely(phasedPlan(), agents).plan;
    const again = correctPlanSafely(corrected, agents);
    expect(again.corrections).toEqual([]);
    expect(again.plan).toBe(corrected);
  });

  it('gives every code task all the checks its repository runs, and leaves other repositories and report tasks alone', () => {
    // Lint covers the whole repository: a first task accepted without it leaves errors no later task may fix.
    const plan = {
      schemaVersion: 1, goal: 'Accounts and sign-in.', exclusions: [],
      requirements: [{ id: 'R-AUTH', description: 'Sign in.' }],
      tasks: [
        task({ id: 'data', kind: 'database', ownerAgentId: 'frontend', repository: 'acme/api', requirementIds: ['R-AUTH'], requiredChecks: ['test', 'typecheck'] }),
        task({ id: 'auth', kind: 'backend', ownerAgentId: 'frontend', repository: 'https://github.com/Acme/API.git', requirementIds: ['R-AUTH'], requiredChecks: ['test', 'typecheck', 'lint'], dependsOn: ['data'] }),
        task({ id: 'pages', kind: 'frontend', ownerAgentId: 'frontend', repository: 'acme/web', requirementIds: ['R-AUTH'], requiredChecks: ['test'] }),
        task({ id: 'review', kind: 'review', ownerAgentId: 'reviewer', repository: 'acme/api', requirementIds: ['R-AUTH'], dependsOn: ['auth'] })
      ]
    } as unknown as OrchestrationPlan;
    const { plan: corrected, corrections } = correctPlanSafely(plan, agents);
    const checks = (id: string) => corrected.tasks.find(item => item.id === id)!.requiredChecks;
    expect(checks('data')).toEqual(['test', 'typecheck', 'lint']);
    expect(checks('auth')).toEqual(['test', 'typecheck', 'lint']);
    expect(checks('pages')).toEqual(['test']);
    expect(checks('review')).toEqual([]);
    expect(corrections).toEqual([
      'Added independent review review-web for pages.',
      'Gave data every check its repository runs: test, typecheck, lint.'
    ]);
    expect(correctPlanSafely(corrected, agents).corrections).toEqual([]);

    // With the repositories' scripts known, each code task also gets the CI checks its repository defines.
    const scripts = (repository: string | undefined) => repository === 'acme/web' ? ['test', 'lint', 'build'] : ['test', 'typecheck', 'lint'];
    const withCi = correctPlanSafely(plan, agents, scripts).plan;
    expect(withCi.tasks.find(item => item.id === 'pages')!.requiredChecks).toEqual(['test', 'lint', 'build']);
    expect(withCi.tasks.find(item => item.id === 'data')!.requiredChecks).toEqual(['test', 'typecheck', 'lint']);
    expect(withCi.tasks.find(item => item.id === 'review')!.requiredChecks).toEqual([]);
  });

  it('adds the review a repository with code is missing, and links a review that skips a code task', () => {
    // The refused FreshPress plan: backend code in -be, but the only review was in -fe.
    const team = [...agents, { id: 'backend', role: 'Backend Agent' }, { id: 'tester', role: 'Validation / Checking Agent' }] as unknown as Parameters<typeof validateOrchestrationPlan>[1];
    const plan = {
      schemaVersion: 1, roleContractVersion: 2, goal: 'Build the FreshPress website.', exclusions: [],
      requirements: [{ id: 'R1', description: 'An informational website.' }, { id: 'R2', description: 'Business details.' }],
      tasks: [
        task({ id: 'site', kind: 'frontend', ownerAgentId: 'frontend', repository: 'acme/fe', requirementIds: ['R1'] }),
        task({ id: 'site-2', kind: 'frontend', ownerAgentId: 'frontend', repository: 'acme/fe', requirementIds: ['R1'], dependsOn: ['site'] }),
        task({ id: 'details', kind: 'backend', ownerAgentId: 'backend', repository: 'acme/be', requirementIds: ['R2'] }),
        task({ id: 'review-site', kind: 'review', ownerAgentId: 'reviewer', repository: 'acme/fe', requirementIds: ['R1'], dependsOn: ['site'] }),
        task({ id: 'validate', kind: 'validation', ownerAgentId: 'tester', repository: 'acme/fe', requirementIds: ['R1'], dependsOn: ['review-site'] })
      ]
    } as unknown as OrchestrationPlan;
    const before = validateOrchestrationPlan(plan, team, { initialPlan: true, repositories: ['acme/fe', 'acme/be'] });
    expect(before.map(issue => issue.code)).toContain('review_dependency_missing');

    const { plan: corrected, corrections } = correctPlanSafely(plan, team);
    const added = corrected.tasks.find(item => item.kind === 'review' && item.repository === 'acme/be')!;
    expect(added).toMatchObject({ ownerAgentId: 'reviewer', dependsOn: ['details'], requirementIds: ['R2'], required: true });
    expect(corrected.tasks.find(item => item.id === 'review-site')!.dependsOn).toEqual(['site', 'site-2']);
    expect(corrections.join(' ')).toContain('Added independent review');
    const after = validateOrchestrationPlan(corrected, team, { initialPlan: true, repositories: ['acme/fe', 'acme/be'] });
    expect(after.filter(issue => /review/.test(issue.code))).toEqual([]);
  });
});

describe('one review and one audit of each kind per repository and milestone', () => {
  const monorepoAgents = [
    { id: 'backend', role: 'Backend Agent' },
    { id: 'frontend', role: 'Frontend Agent' },
    { id: 'reviewer', role: 'Security / Code Quality Agent' },
    { id: 'tester', role: 'Validation / Checking Agent' }
  ];
  const audit = (purpose: string) => ({ scanner: 'npm', purpose, level: 'low' });
  /** Probe A: "fix npm vulnerabilities" on apps/api + apps/web, planned per app. */
  function perAppAuditPlan(): OrchestrationPlan {
    const repository = 'acme/hotel';
    return {
      schemaVersion: 1, goal: 'Check and fix any npm dependency vulnerabilities in this project.', exclusions: [],
      requirements: [{ id: 'R1', description: 'No dependency vulnerabilities remain.' }],
      tasks: [
        task({ id: 'api-baseline', kind: 'audit', ownerAgentId: 'reviewer', repository, requirementIds: ['R1'], dependencyAudit: audit('baseline'), scope: { includePaths: ['apps/api/**'], excludePaths: [] } }),
        task({ id: 'web-baseline', kind: 'audit', ownerAgentId: 'reviewer', repository, requirementIds: ['R1'], dependencyAudit: audit('baseline'), scope: { includePaths: ['apps/web/**'], excludePaths: [] } }),
        task({ id: 'api-fix', kind: 'backend', ownerAgentId: 'backend', repository, requirementIds: ['R1'], dependsOn: ['api-baseline'], requiredChecks: ['test'], scope: { includePaths: ['apps/api/**'], excludePaths: [] } }),
        task({ id: 'web-fix', kind: 'frontend', ownerAgentId: 'frontend', repository, requirementIds: ['R1'], dependsOn: ['web-baseline'], requiredChecks: ['test'], scope: { includePaths: ['apps/web/**'], excludePaths: [] } }),
        task({ id: 'api-review', kind: 'review', ownerAgentId: 'reviewer', repository, requirementIds: ['R1'], dependsOn: ['api-fix'], dependencyAudit: audit('verification'), scope: { includePaths: ['apps/api/**'], excludePaths: [] } }),
        task({ id: 'web-review', kind: 'review', ownerAgentId: 'reviewer', repository, requirementIds: ['R1'], dependsOn: ['web-fix'], dependencyAudit: { ...audit('verification'), level: 'moderate' }, scope: { includePaths: ['apps/web/**'], excludePaths: [] } }),
        task({ id: 'api-validate', kind: 'validation', ownerAgentId: 'tester', repository, requirementIds: ['R1'], dependsOn: ['api-review'], requiredChecks: ['test'], scope: { includePaths: [], excludePaths: [] } }),
        task({ id: 'web-validate', kind: 'validation', ownerAgentId: 'tester', repository, requirementIds: ['R1'], dependsOn: ['web-review'], requiredChecks: ['test'], scope: { includePaths: [], excludePaths: [] } })
      ]
    } as unknown as OrchestrationPlan;
  }
  const check = (plan: OrchestrationPlan) => validateOrchestrationPlan(plan, monorepoAgents as unknown as Parameters<typeof validateOrchestrationPlan>[1], { initialPlan: true, repositories: ['acme/hotel'], maxTaskCount: 12 });

  it('merges per-app reviews and audits so a monorepo vulnerability plan passes the plan check', () => {
    const original = perAppAuditPlan();
    expect(check(original).map(issue => issue.detail)).toContain('Use one initial independent review task per repository and milestone; Alpha will create bounded follow-up reviews when corrections are needed.');
    const { plan, corrections } = correctPlanSafely(original, monorepoAgents, () => ['test']);
    expect(plan.tasks.map(item => item.id)).toEqual(['api-baseline', 'api-fix', 'web-fix', 'api-review', 'api-validate', 'web-validate']);
    const review = plan.tasks.find(item => item.id === 'api-review')!;
    expect(review.dependsOn).toEqual(['api-fix', 'web-fix']);
    expect(review.scope.includePaths).toEqual(['apps/api/**', 'apps/web/**']);
    // The stricter threshold of the two stays.
    expect(review.dependencyAudit?.level).toBe('low');
    expect(plan.tasks.find(item => item.id === 'web-fix')!.dependsOn).toEqual(['api-baseline']);
    expect(plan.tasks.find(item => item.id === 'web-validate')!.dependsOn).toEqual(['api-review']);
    expect(corrections.some(note => note.startsWith('Merged web-baseline into api-baseline'))).toBe(true);
    expect(check(plan)).toEqual([]);
  });

  it('leaves a plan alone when one review would have to check its own owner\'s code', () => {
    const original = perAppAuditPlan();
    const selfReviewing = { ...original, tasks: original.tasks.map(item => item.id === 'web-fix' ? { ...item, ownerAgentId: 'reviewer' } : item) } as OrchestrationPlan;
    const { plan } = correctPlanSafely(selfReviewing, [...monorepoAgents], () => ['test']);
    expect(plan.tasks.some(item => item.id === 'web-review')).toBe(true);
  });
});

