import { createHash } from 'node:crypto';

/**
 * The rules of a project's stages, with no database: which moves are allowed,
 * how revision rounds are counted, and whose turn it is. The stage service
 * (clientProjectStages.ts) applies them inside its transactions.
 */

export type ProjectStage = 'unset' | 'poc' | 'contract' | 'development' | 'completed';
export type ContractStatus = 'draft' | 'issued' | 'client_signed' | 'countersigned' | 'void';
/** `closed`: the PM closed a round the client never sent. It never counts. */
export type RoundStatus = 'open' | 'submitted' | 'classified' | 'closed';
export type RevisionClassification = 'revision' | 'fix' | 'out_of_scope';
/** A change request outside the contract. Alpha takes no payments: the client is reminded it costs extra, and the PM answers. `done`: a "will do" the PM finished. */
export type RequestStatus = 'open' | 'will_do' | 'wont_do' | 'done';

/** Development includes exactly three revision rounds; later rounds cost extra. The PM cannot change it. */
export const INCLUDED_REVISION_ROUNDS = 3;

/**
 * `contract` is the in-app contract stage some projects reached before the
 * contract moved offline. It reads as the Proof of concept.
 */
export const STAGE_LABEL: Record<ProjectStage, string> = {
  unset: 'Stage not set', poc: 'Proof of concept', contract: 'Proof of concept', development: 'Development', completed: 'Completed',
};

/** The stages a PM can put a project in. */
export const SETTABLE_STAGES = ['poc', 'development', 'completed'] as const;
export type SettableStage = (typeof SETTABLE_STAGES)[number];

/** The PM moves a project to any of the three stages, forward or back; never to the stage it already shows. */
export function canTransition(from: ProjectStage, to: ProjectStage): boolean {
  return (SETTABLE_STAGES as readonly ProjectStage[]).includes(to) && STAGE_LABEL[from] !== STAGE_LABEL[to];
}

/** A round counts against the included revisions when at least one of its notes is a revision. */
export function roundCounts(classifications: readonly RevisionClassification[]): boolean {
  return classifications.includes('revision');
}

/**
 * Rounds used: rounds used before stages existed, plus rounds that held a
 * revision. It can pass the limit; the rounds past it are extra.
 */
export function revisionsUsed(rounds: ReadonlyArray<{ counts: boolean | null }>, offset: number): number {
  return offset + rounds.filter(round => round.counts === true).length;
}

/**
 * Once the included rounds are used, the next round is extra: the client is
 * reminded it costs additional and confirms before sending it. Nothing is
 * charged in Alpha.
 */
export function roundIsExtra(used: number, limit: number): boolean {
  return used >= limit;
}

export interface StageState {
  stage: ProjectStage;
  round: { status: RoundStatus; number: number } | null;
  finalDelivered: boolean;
  requests: ReadonlyArray<{ status: RequestStatus }>;
}

export type NextActionKind =
  | 'set_stage' | 'answer_request' | 'share_build' | 'submit_round' | 'classify_round' | 'accept_final';
export interface NextAction { who: 'client' | 'pm'; kind: NextActionKind; label: string }

function requestAction(requests: StageState['requests']): NextAction | null {
  return requests.some(request => request.status === 'open') ? { who: 'pm', kind: 'answer_request', label: 'Answer a change request' } : null;
}

function developmentAction(state: StageState): NextAction {
  if (state.round?.status === 'open') return { who: 'client', kind: 'submit_round', label: `Send your feedback on build ${state.round.number}` };
  if (state.round?.status === 'submitted') return { who: 'pm', kind: 'classify_round', label: `Review feedback round ${state.round.number}` };
  const request = requestAction(state.requests);
  if (request) return request;
  if (state.finalDelivered) return { who: 'client', kind: 'accept_final', label: 'Review the final delivery' };
  return { who: 'pm', kind: 'share_build', label: 'Share the next build' };
}

/** Whose turn it is, and for what. Null when nothing is waiting. */
export function nextAction(state: StageState): NextAction | null {
  switch (state.stage) {
    case 'unset': return { who: 'pm', kind: 'set_stage', label: 'Choose this project’s stage' };
    // The POC is talked through in the conversation; the PM moves the project on when it is agreed.
    case 'poc': case 'contract': return null;
    case 'development': return developmentAction(state);
    case 'completed': return requestAction(state.requests);
  }
}

/** JSON with sorted keys, so the same content always hashes the same way. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}

/** sha256 of the canonical JSON: what a sign-off records as "exactly this content". */
export function contentHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
