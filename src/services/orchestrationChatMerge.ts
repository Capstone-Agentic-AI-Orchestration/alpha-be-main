import type { DeliveryRecord } from './orchestrationDelivery.js';
import { mergedIntoDev } from './orchestrationDelivery.js';
import type { OrchestrationSnapshot } from './orchestrationStateMachine.js';
import type { WorkspaceContext } from './workspaceRegistry.js';
import { reasonForPerson } from './domainRefusal.js';

/**
 * "Merge it" in a project chat: the Orchestrator merges the build's reviewed pull
 * request(s) into dev, through the same delivery step as the project's delivery panel.
 *
 * Agents never merge. Their GitHub access cannot, and that stays: the merge is the
 * Orchestrator's, on a person's explicit request, and only with every delivery guard
 * holding (checks passed, pull request mergeable, commits unchanged since review,
 * independent review and validation accepted). Promotion to UAT and anything beyond
 * stay separate steps.
 */
export interface ChatMergeDeps {
  latestBuild(projectId: string, threadId: string): OrchestrationSnapshot | undefined;
  delivery: {
    ensure(snapshot: OrchestrationSnapshot): DeliveryRecord | undefined;
    refresh(workspaceId: string, runId: string): Promise<DeliveryRecord>;
    act(input: { context: WorkspaceContext; runId: string; projectId: string; expectedRevision: number; action: 'merge_dev' | 'enable_uat'; key: string }): Promise<DeliveryRecord>;
    /** Take the next authorized step now, as the delivery monitor would on its next pass. */
    advanceAuthorized?(context: WorkspaceContext, runId: string): Promise<DeliveryRecord | undefined>;
  };
  canPromote(context: WorkspaceContext): boolean;
}

const repoName = (repository: string) => repository.split('/').pop() || repository;

/**
 * "shop-fe pull request #1 is already merged into dev. Dev CI passed. …", with what comes next.
 * Said instead of asking the person to merge something that is already in dev.
 */
export function alreadyMergedReply(record: DeliveryRecord): string {
  const names = record.repositories.map(repo => `${repoName(repo.repository)} pull request #${repo.prNumber}`);
  const subject = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are` : `${names[0] ?? 'The pull request'} is`;
  const grant = record.authorization;
  const them = names.length > 1 ? 'them' : 'it';
  let next = '';
  if (record.stage === 'dev_checks') next = ' The build card shows the result when CI finishes.';
  if (record.stage === 'uat_prepare' && (!grant || grant.paused || grant.scope === 'dev')) {
    next = ` To promote ${them} to UAT, ask me here, or use Deliver to UAT automatically in the project's Delivery panel.`;
  }
  return `${subject} already merged into dev. ${record.reason}${next}`;
}

const nameList = (record: DeliveryRecord) => {
  const names = record.repositories.map(repo => repoName(repo.repository));
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? 'the build';
};

/** What Alpha did after a UAT request, from the delivery it left behind. */
export function uatStartedReply(record: DeliveryRecord): string {
  const names = nameList(record);
  const them = record.repositories.length > 1 ? 'them' : 'it';
  const progress = ' The card under the build shows the progress.';
  if ((record.authorization?.failures ?? 0) > 0 || record.authorization?.paused) {
    return `Delivery to UAT is on for ${names}, but the next step did not finish: ${record.reason}`;
  }
  if (record.repositories.every(repo => repo.uatHead)) {
    return `${names} ${record.repositories.length > 1 ? 'are' : 'is'} merged into UAT. Alpha is checking the UAT deployment.${progress}`;
  }
  if (record.repositories.every(repo => repo.uatPrNumber)) {
    return `Opened the dev → uat promotion for ${names}. Alpha merges ${them} into UAT once the required checks pass, then checks the UAT deployment.${progress}`;
  }
  if (mergedIntoDev(record)) {
    return `Delivery to UAT is on for ${names}. Alpha opens the dev → uat promotion once dev CI passes, merges it after the required checks, then checks the UAT deployment.${progress}`;
  }
  return `Delivery to UAT is on for ${names}. Alpha merges ${them} into dev once the checks pass, then promotes to UAT and checks the deployment.${progress}`;
}

/**
 * "Promote it to UAT" in a project chat: the same grant as Deliver to UAT automatically in the
 * Delivery panel, given by the person who asked. It covers merging into dev first when needed.
 * Every delivery guard still holds: required checks, unchanged reviewed commits, independent review.
 */
export async function deliverToUatFromChat(input: { context: WorkspaceContext; projectId: string; threadId: string; messageId: string }, deps: ChatMergeDeps): Promise<string> {
  if (!deps.canPromote(input.context)) {
    return 'Your workspace role cannot promote builds to UAT. A developer, PM, or admin can ask me to.';
  }
  const build = deps.latestBuild(input.projectId, input.threadId);
  if (!build || build.run.status !== 'completed') {
    return build && ['awaiting_approval', 'publishing'].includes(build.run.status)
      ? 'There is nothing to promote yet. Approve the build first, and I will open the pull request.'
      : 'There is no finished build with a pull request in this conversation to promote.';
  }
  if (!deps.delivery.ensure(build)) return 'This build changed no repository, so there is nothing to promote to UAT.';
  try {
    let current = await deps.delivery.refresh(input.context.workspaceId, build.run.id);
    if (current.stage === 'uat_ready') return `${nameList(current)} ${current.repositories.length > 1 ? 'are' : 'is'} already in UAT. ${current.reason}`;
    if (['blocked', 'repair_required', 'superseded'].includes(current.stage)) return `I can't promote it to UAT yet: ${current.reason}`;
    const grant = current.authorization;
    if (!grant || grant.paused || grant.scope === 'dev') {
      current = await deps.delivery.act({ context: input.context, runId: build.run.id, projectId: input.projectId,
        expectedRevision: current.revision, action: 'enable_uat', key: `chat-uat-${input.messageId}` });
    }
    // Take the next step now rather than on the monitor's next pass; it records its own failures.
    const advanced = await deps.delivery.advanceAuthorized?.(input.context, build.run.id);
    return uatStartedReply(advanced ?? current);
  } catch (error) {
    const reason = reasonForPerson(error);
    if (reason.unexpected) void import('../utils/logger.js').then(({ logError }) => logError('UAT delivery from chat failed unexpectedly:', error instanceof Error ? error.stack ?? error.message : String(error))).catch(() => undefined);
    return `I can't promote it to UAT: ${reason.text}`;
  }
}

/** What the Orchestrator says after a merge request in chat. Never throws: a refusal is a reply. */
export async function mergeFromChat(input: { context: WorkspaceContext; projectId: string; threadId: string; messageId: string }, deps: ChatMergeDeps): Promise<string> {
  if (!deps.canPromote(input.context)) {
    return 'Your workspace role cannot merge builds. A developer, PM, or admin can ask me to merge it.';
  }
  const build = deps.latestBuild(input.projectId, input.threadId);
  if (!build || build.run.status !== 'completed') {
    return build && ['awaiting_approval', 'publishing'].includes(build.run.status)
      ? 'There is no pull request to merge yet. Approve the build first, and I will open the pull request.'
      : 'There is no finished build with a pull request in this conversation to merge.';
  }
  const existing = deps.delivery.ensure(build);
  if (!existing) return 'This build has no pull request to merge; it changed no repository.';
  try {
    const current = await deps.delivery.refresh(input.context.workspaceId, build.run.id);
    if (mergedIntoDev(current)) return alreadyMergedReply(current);
    if (current.stage !== 'dev_approval') return `I can't merge it yet: ${current.reason}`;
    const merged = await deps.delivery.act({ context: input.context, runId: build.run.id, projectId: input.projectId,
      expectedRevision: current.revision, action: 'merge_dev', key: `chat-merge-${input.messageId}` });
    const names = merged.repositories.map(repo => `${repoName(repo.repository)} pull request #${repo.prNumber}`).join(', ');
    return `Merged ${names} into dev. CI runs on dev next; promotion to UAT is a separate step.`;
  } catch (error) {
    const reason = reasonForPerson(error);
    if (reason.unexpected) void import('../utils/logger.js').then(({ logError }) => logError('Merge from chat failed unexpectedly:', error instanceof Error ? error.stack ?? error.message : String(error))).catch(() => undefined);
    return `I can't merge it: ${reason.text}`;
  }
}

/** The real stores and delivery service, loaded only when a merge is actually asked for. */
export async function defaultChatMergeDeps(): Promise<ChatMergeDeps> {
  const [{ sqliteService }, { orchestrationDeliveryService }, { workspaceRegistry }] = await Promise.all([
    import('./sqliteService.js'), import('./orchestrationDeliveryRuntime.js'), import('./workspaceRegistry.js')
  ]);
  return {
    latestBuild: (projectId, threadId) => sqliteService.getLatestOrchestrationSnapshot(projectId, threadId),
    delivery: orchestrationDeliveryService,
    canPromote: context => workspaceRegistry.can(context.role, 'project.promote_uat') && ['dev', 'pm', 'admin'].includes(context.role)
  };
}
