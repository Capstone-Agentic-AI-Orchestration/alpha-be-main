import { describe, expect, it, vi } from 'vitest';

import type { DeliveryRecord } from './orchestrationDelivery.js';
import { deliverToUatFromChat, mergeFromChat, type ChatMergeDeps } from './orchestrationChatMerge.js';
import type { OrchestrationSnapshot } from './orchestrationStateMachine.js';
import type { WorkspaceContext } from './workspaceRegistry.js';

/**
 * "Merge it" in a project chat. The Orchestrator merges through delivery, with its guards;
 * agents still cannot merge. A refusal is always a plain reply, never a thrown error.
 */
const dev = { workspaceId: 'ws', userId: 'lloyd', role: 'dev' } as WorkspaceContext;
const build = (status: string) => ({ run: { id: 'build-1', status } }) as unknown as OrchestrationSnapshot;
const record = (stage: DeliveryRecord['stage'], reason = 'Required checks passed.') => ({
  runId: 'build-1', revision: 3, stage, reason,
  repositories: [{ repository: 'acme/project-a-fe', prNumber: 1 }]
}) as unknown as DeliveryRecord;

function deps(over: Partial<ChatMergeDeps> & { stage?: DeliveryRecord['stage']; status?: string } = {}) {
  const act = vi.fn(async (input: { expectedRevision: number; key: string }) => record('dev_checks'));
  const value: ChatMergeDeps = {
    latestBuild: () => build(over.status ?? 'completed'),
    delivery: {
      ensure: () => record('pr_checks'),
      refresh: async () => record(over.stage ?? 'dev_approval', over.stage === 'pr_checks' ? 'Waiting for required CI checks on the published PR commits.' : 'Required checks passed.'),
      act: act as unknown as ChatMergeDeps['delivery']['act']
    },
    canPromote: () => true,
    ...over
  };
  return { value, act };
}

const ask = (d: ChatMergeDeps, context = dev) => mergeFromChat({ context, projectId: 'p', threadId: 'chat-1', messageId: 'm1' }, d);

describe('merging from chat', () => {
  it('merges into dev through delivery, as the person, keyed by their message', async () => {
    const { value, act } = deps();
    expect(await ask(value)).toBe('Merged project-a-fe pull request #1 into dev. CI runs on dev next; promotion to UAT is a separate step.');
    expect(act).toHaveBeenCalledWith(expect.objectContaining({ context: dev, action: 'merge_dev', expectedRevision: 3, key: 'chat-merge-m1' }));
  });

  it('says why it cannot merge yet, without trying', async () => {
    const { value, act } = deps({ stage: 'pr_checks' });
    expect(await ask(value)).toBe("I can't merge it yet: Waiting for required CI checks on the published PR commits.");
    expect(act).not.toHaveBeenCalled();
  });

  it('says the pull requests are already in dev instead of merging again', async () => {
    const { value, act } = deps();
    value.delivery.refresh = async () => ({ ...record('uat_prepare', 'Dev CI passed. Delivery can prepare the dev → uat promotion PRs.'),
      repositories: [{ repository: 'acme/shop-fe', prNumber: 1, devHead: 'abc' }, { repository: 'acme/shop-be', prNumber: 5, devHead: 'def' }],
      authorization: { actorId: 'lloyd', grantedAt: '', paused: false, scope: 'dev', sources: [] } }) as unknown as DeliveryRecord;
    expect(await ask(value)).toBe('shop-fe pull request #1 and shop-be pull request #5 are already merged into dev. ' +
      "Dev CI passed. Delivery can prepare the dev → uat promotion PRs. To promote them to UAT, ask me here, or use Deliver to UAT automatically in the project's Delivery panel.");
    expect(act).not.toHaveBeenCalled();
  });

  it('turns a delivery refusal into a reply', async () => {
    const { value } = deps();
    value.delivery.act = async () => { throw new Error('Current PR checks or mergeability do not permit this merge.'); };
    expect(await ask(value)).toBe("I can't merge it: Current PR checks or mergeability do not permit this merge.");
  });

  it('has nothing to merge before the pull request exists or without a build', async () => {
    expect(await ask(deps({ status: 'awaiting_approval' }).value)).toMatch(/Approve the build first/);
    expect(await ask(deps({ latestBuild: () => undefined }).value)).toMatch(/no finished build/);
    expect(await ask(deps({ delivery: { ...deps().value.delivery, ensure: () => undefined } }).value)).toMatch(/changed no repository/);
  });

  it('is refused for a role that cannot promote builds', async () => {
    const { value, act } = deps({ canPromote: () => false });
    expect(await ask(value, { ...dev, role: 'client' } as WorkspaceContext)).toMatch(/cannot merge builds/);
    expect(act).not.toHaveBeenCalled();
  });
});

/** "Promote it to UAT" in chat: the Delivery panel's Deliver to UAT grant, given by the person who asked. */
describe('promoting to UAT from chat', () => {
  const inDev = (over: Record<string, unknown> = {}) => ({ runId: 'build-1', revision: 4, stage: 'uat_prepare', reason: 'Dev CI passed.',
    authorization: { actorId: 'lloyd', grantedAt: '', paused: false, scope: 'dev', sources: [] },
    repositories: [{ repository: 'acme/shop-fe', prNumber: 1, devHead: 'a' }, { repository: 'acme/shop-be', prNumber: 5, devHead: 'b' }], ...over }) as unknown as DeliveryRecord;
  function uatDeps(current: DeliveryRecord, advanced?: DeliveryRecord, canPromote = true) {
    const act = vi.fn(async () => ({ ...current, authorization: { actorId: 'lloyd', grantedAt: '', paused: false, sources: [] } }) as DeliveryRecord);
    const advanceAuthorized = vi.fn(async () => advanced);
    const value: ChatMergeDeps = { latestBuild: () => build('completed'), canPromote: () => canPromote,
      delivery: { ensure: () => current, refresh: async () => current, act: act as unknown as ChatMergeDeps['delivery']['act'], advanceAuthorized } };
    return { value, act, advanceAuthorized };
  }
  const askUat = (d: ChatMergeDeps, context = dev) => deliverToUatFromChat({ context, projectId: 'p', threadId: 'chat-1', messageId: 'm2' }, d);

  it('grants UAT delivery as the person, then opens the promotion straight away', async () => {
    const opened = inDev({ stage: 'uat_checks', authorization: { actorId: 'lloyd', grantedAt: '', paused: false, sources: [] },
      repositories: [{ repository: 'acme/shop-fe', prNumber: 1, devHead: 'a', uatPrNumber: 3 }, { repository: 'acme/shop-be', prNumber: 5, devHead: 'b', uatPrNumber: 7 }] });
    const { value, act, advanceAuthorized } = uatDeps(inDev(), opened);
    expect(await askUat(value)).toBe('Opened the dev → uat promotion for shop-fe and shop-be. Alpha merges them into UAT once the required checks pass, ' +
      'then checks the UAT deployment. The card under the build shows the progress.');
    expect(act).toHaveBeenCalledWith(expect.objectContaining({ context: dev, action: 'enable_uat', expectedRevision: 4, key: 'chat-uat-m2' }));
    expect(advanceAuthorized).toHaveBeenCalledWith(dev, 'build-1');
  });

  it('merges into dev first when the build is not there yet', async () => {
    const { value, act } = uatDeps(inDev({ stage: 'pr_checks', authorization: undefined, repositories: [{ repository: 'acme/shop-fe', prNumber: 1 }] }));
    expect(await askUat(value)).toBe('Delivery to UAT is on for shop-fe. Alpha merges it into dev once the checks pass, then promotes to UAT and checks the deployment. ' +
      'The card under the build shows the progress.');
    expect(act).toHaveBeenCalledTimes(1);
  });

  it('does not grant again when UAT delivery is already on, and says when the next step stopped', async () => {
    const on = inDev({ authorization: { actorId: 'lloyd', grantedAt: '', paused: false, sources: [] } });
    const stopped = inDev({ reason: 'acme/shop-fe: uat required checks must also apply to administrators.',
      authorization: { actorId: 'lloyd', grantedAt: '', paused: false, failures: 1, sources: [] } });
    const { value, act } = uatDeps(on, stopped);
    expect(await askUat(value)).toBe('Delivery to UAT is on for shop-fe and shop-be, but the next step did not finish: acme/shop-fe: uat required checks must also apply to administrators.');
    expect(act).not.toHaveBeenCalled();
  });

  it('says why not when CI needs repair or it is already in UAT, and refuses a role that cannot promote', async () => {
    const repair = uatDeps(inDev({ stage: 'repair_required', reason: 'CI failed: Unit tests (shop-fe).' }));
    expect(await askUat(repair.value)).toBe("I can't promote it to UAT yet: CI failed: Unit tests (shop-fe).");
    expect(repair.act).not.toHaveBeenCalled();
    expect(await askUat(uatDeps(inDev({ stage: 'uat_ready', reason: 'Ready for PM review.' })).value)).toBe('shop-fe and shop-be are already in UAT. Ready for PM review.');
    const client = uatDeps(inDev(), undefined, false);
    expect(await askUat(client.value, { ...dev, role: 'client' } as WorkspaceContext)).toMatch(/cannot promote builds to UAT/);
    expect(client.act).not.toHaveBeenCalled();
  });
});
