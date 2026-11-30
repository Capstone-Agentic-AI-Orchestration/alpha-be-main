import { describe, expect, it, vi } from 'vitest';
import { OrchestrationDeliveryService, type DevSyncRunner } from './orchestrationDeliveryService.js';
import type { DeliveryRecord } from './orchestrationDelivery.js';
import type { DeliveryGithub, DeliveryPull } from './orchestrationDeliveryGithub.js';
import type { OrchestrationSnapshot } from './orchestrationStateMachine.js';
import type { SQLiteService } from './sqliteService.js';
import type { WorkspaceContext } from './workspaceRegistry.js';

/**
 * Agents deliver approved builds into dev themselves: approving a build grants the merge of those
 * exact commits into dev, Alpha brings dev in when it moved on, and conflicts go to the owners in
 * a follow-up build. Promotion to UAT keeps its own grant.
 */
const sha = (char: string) => char.repeat(40);
const person = { workspaceId: 'ws', userId: 'person', role: 'dev' } as WorkspaceContext;
const BRANCH = 'alpha/cart-totals-1234abcd';

function fixture() {
  const snapshot = {
    run: { id: 'build', workspaceId: 'ws', projectId: 'project', createdBy: 'person', repository: 'acme/shop', status: 'completed',
      repositoryWorkspaces: [{ repository: 'acme/shop' }], plan: { goal: 'Fix cart totals' },
      publications: [{ repository: 'acme/shop', branchName: BRANCH, baseBranch: 'dev', resultCommit: sha('a'), pullRequestUrl: 'https://github.com/acme/shop/pull/1' }] },
    tasks: [
      { id: 'code', kind: 'backend', ownerAgentId: 'coder', status: 'accepted', repository: 'acme/shop' },
      { id: 'review', kind: 'review', ownerAgentId: 'security', status: 'accepted', repository: 'acme/shop' },
      { id: 'validate', kind: 'validation', ownerAgentId: 'validator', status: 'accepted', repository: 'acme/shop' }
    ],
    attempts: ['code', 'review', 'validate'].map((taskId, order) => ({ taskId, status: 'accepted', createdAt: '2026-11-30T00:00:0' + order + '.000Z', completedAt: '2026-11-30T00:00:0' + order + '.000Z' })),
    findings: [], artifacts: []
  } as unknown as OrchestrationSnapshot;
  let saved: DeliveryRecord | undefined;
  const store = {
    getOrchestrationSnapshot: () => snapshot,
    getOrchestrationDelivery: () => saved && structuredClone(saved),
    listAllOrchestrationDeliveries: () => saved ? [saved] : [],
    hasOrchestrationDeliveryAction: (_runId: string, action: string) => saved?.history.some(event => event.action === action) ?? false,
    saveOrchestrationDelivery: (record: DeliveryRecord) => { saved = structuredClone(record); return structuredClone(saved); }
  } as unknown as SQLiteService;
  const pull: DeliveryPull = { number: 1, html_url: 'https://github.com/acme/shop/pull/1', state: 'open', merged: false, mergeable: true, mergeable_state: 'clean',
    merge_commit_sha: sha('m'), head: { sha: sha('a'), ref: BRANCH, repo: { full_name: 'acme/shop' } }, base: { sha: sha('d'), ref: 'dev', repo: { full_name: 'acme/shop' } } };
  const github = {
    pull: vi.fn(async () => structuredClone(pull)),
    branch: vi.fn(async () => sha('d')),
    required: vi.fn(async () => ['CI']),
    checks: vi.fn(async () => ({ required: ['CI'], checks: [{ name: 'CI', state: 'passed' }], state: 'passed' })),
    assertScope: vi.fn(async () => {}),
    merge: vi.fn(async () => { pull.merged = true; pull.state = 'closed'; pull.merge_commit_sha = sha('e'); return sha('e'); }),
    prepareUat: vi.fn(),
    deleteBuildBranch: vi.fn(async () => undefined)
  };
  const devSync: DevSyncRunner = { sync: vi.fn(), startConflictRepair: vi.fn(async () => 'conflict-build') };
  const service = new OrchestrationDeliveryService(store, github as unknown as DeliveryGithub, vi.fn(), vi.fn(), devSync);
  service.ensure(snapshot, 'person');
  return { service, github, pull, devSync, record: () => saved!, refresh: () => service.refresh('ws', 'build'), advance: () => service.advanceAuthorized(person, 'build') };
}

describe('agents merging approved builds into dev', () => {
  it('merges an approved build into dev once checks pass, deletes its branch, and stops before UAT', async () => {
    const f = fixture();
    expect(f.record().authorization).toMatchObject({ actorId: 'person', scope: 'dev', sources: [{ repository: 'acme/shop', head: sha('a') }] });
    expect((await f.refresh()).stage).toBe('dev_approval');
    await f.advance();
    expect(f.github.merge).toHaveBeenCalledTimes(1);
    expect(f.github.deleteBuildBranch).toHaveBeenCalledWith('acme/shop', BRANCH);
    // Dev CI then passes; promotion to UAT needs its own grant, so nothing more happens.
    f.github.branch.mockResolvedValue(sha('e'));
    expect((await f.refresh()).stage).toBe('uat_prepare');
    await f.advance();
    expect(f.github.prepareUat).not.toHaveBeenCalled();
  });

  it('names the checks that failed instead of a bare "CI failed"', async () => {
    const f = fixture();
    f.github.checks.mockResolvedValue({ required: ['CI'], state: 'failed', checks: [
      { name: 'CI', state: 'failed' }, { name: 'api-docker', state: 'skipped' }
    ] } as never);
    const record = await f.refresh();
    expect(record.stage).toBe('repair_required');
    expect(record.reason).toContain('CI failed: CI (shop).');
    expect(record.reason).not.toContain('api-docker');
  });

  it('brings a dev that moved on into the branch, then merges the updated pull request', async () => {
    const f = fixture();
    f.pull.mergeable_state = 'behind';
    vi.mocked(f.devSync.sync).mockImplementation(async () => {
      f.pull.head.sha = sha('b'); f.pull.mergeable_state = 'clean';
      return { kind: 'synced', head: sha('b'), detail: 'Verification passed: npm test.' };
    });
    expect((await f.refresh()).stage).toBe('dev_sync');
    await f.advance();
    expect(f.record().repositories[0]).toMatchObject({ head: sha('b'), syncedFrom: sha('a') });
    expect(f.record().authorization?.sources).toEqual([{ repository: 'acme/shop', head: sha('b') }]);
    expect((await f.refresh()).stage).toBe('dev_approval');
    await f.advance();
    expect(f.github.merge).toHaveBeenCalledWith('acme/shop', expect.anything(), sha('b'), sha('d'));
  });

  it('gives conflicts to the owning agents in a follow-up build instead of stopping', async () => {
    const f = fixture();
    f.pull.mergeable = false; f.pull.mergeable_state = 'dirty';
    vi.mocked(f.devSync.sync).mockResolvedValue({ kind: 'conflicts', dev: sha('d'), files: ['src/cart.ts'], conflictCommit: sha('c') });
    await f.refresh();
    await f.advance();
    expect(f.devSync.startConflictRepair).toHaveBeenCalledWith(expect.anything(), expect.anything(), person, expect.objectContaining({ repository: 'acme/shop' }),
      expect.objectContaining({ files: ['src/cart.ts'] }));
    expect(f.record()).toMatchObject({ stage: 'repair_required', repairKind: 'conflicts', repairRunId: 'conflict-build', repairAttempts: 1 });
    expect((await f.refresh()).reason).toMatch(/agents that own the conflicting files/);
    expect(f.github.merge).not.toHaveBeenCalled();
  });

  it('pushes nothing when the merged checks fail, and does not retry until dev moves', async () => {
    const f = fixture();
    f.pull.mergeable_state = 'behind';
    vi.mocked(f.devSync.sync).mockResolvedValue({ kind: 'checks_failed', dev: sha('d'), detail: 'Verification failed: npm test (exit 1).' });
    await f.refresh();
    await f.advance();
    expect(f.record()).toMatchObject({ stage: 'repair_required' });
    expect((await f.refresh()).stage).toBe('repair_required');
    await f.advance();
    expect(f.devSync.sync).toHaveBeenCalledTimes(1);
    f.github.branch.mockResolvedValue(sha('9'));
    expect((await f.refresh()).stage).toBe('dev_sync');
  });

  it('leaves a build nobody approved for automatic delivery to a person', async () => {
    const f = fixture();
    const unapproved = new OrchestrationDeliveryService({ ...(f.service as any).store, getOrchestrationDelivery: () => ({ ...f.record(), authorization: undefined }) } as any,
      f.github as unknown as DeliveryGithub);
    await unapproved.advanceAuthorized(person, 'build');
    expect(f.github.merge).not.toHaveBeenCalled();
  });

  it('resumes a paused dev grant as dev only, and widens to UAT only when a person enables it', async () => {
    const f = fixture();
    await f.refresh();
    const act = (action: 'pause_delivery' | 'resume_delivery' | 'enable_uat') => f.service.act({ context: person, runId: 'build', projectId: 'project', expectedRevision: f.record().revision, action, key: action + f.record().revision });
    await act('pause_delivery');
    await act('resume_delivery');
    expect(f.record().authorization).toMatchObject({ paused: false, scope: 'dev' });
    await act('enable_uat');
    expect(f.record().authorization?.scope).toBeUndefined();
  });
});

