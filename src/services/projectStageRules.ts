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
/** A POC mockup version: shared, sent back with changes, replaced by a newer one, or approved. */
export type PocStatus = 'published' | 'changes_requested' | 'superseded' | 'approved';

/** Development includes exactly three revision rounds; later rounds cost extra. The PM cannot change it. */
export const INCLUDED_REVISION_ROUNDS = 3;

/**
 * `contract` is the in-app contract stage some projects reached before the
 * contract moved offline. It reads as the end of the POC: the next step for
 * both is starting development.
 */
export const STAGE_LABEL: Record<ProjectStage, string> = {
  unset: 'Stage not set', poc: 'Proof of concept', contract: 'Proof of concept', development: 'Development', completed: 'Completed',
};

const MOVES: Record<ProjectStage, readonly ProjectStage[]> = {
  unset: ['poc', 'development', 'completed'],
  poc: ['development'],
  contract: ['development'],
  development: ['completed'],
  completed: [],
};

/** Stages only move forward, one step at a time; a legacy project picks where it starts. */
export function canTransition(from: ProjectStage, to: ProjectStage): boolean {
  return MOVES[from].includes(to);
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
  /** The latest POC mockup that is not superseded, if any. */
  poc?: { status: PocStatus; number: number } | null;
  round: { status: RoundStatus; number: number } | null;
  finalDelivered: boolean;
  requests: ReadonlyArray<{ status: RequestStatus }>;
}

export type NextActionKind =
  | 'set_stage' | 'share_poc' | 'review_poc' | 'start_development'
  | 'answer_request' | 'share_build' | 'submit_round' | 'classify_round' | 'accept_final';
export interface NextAction { who: 'client' | 'pm'; kind: NextActionKind; label: string }

function requestAction(requests: StageState['requests']): NextAction | null {
  return requests.some(request => request.status === 'open') ? { who: 'pm', kind: 'answer_request', label: 'Answer a change request' } : null;
}

/** Once the client approves a POC mockup and the contract is signed in person, the PM starts development. */
const START_ACTION: NextAction = { who: 'pm', kind: 'start_development', label: 'Start development after signing in person' };

/** The POC: the PM shares a mockup, the client approves it or asks for changes (as often as needed), then development can start. */
function pocAction(poc: StageState['poc']): NextAction {
  if (!poc) return { who: 'pm', kind: 'share_poc', label: 'Share the POC mockup' };
  if (poc.status === 'published') return { who: 'client', kind: 'review_poc', label: `Review POC mockup v${poc.number}` };
  if (poc.status === 'changes_requested') return { who: 'pm', kind: 'share_poc', label: 'Share an updated POC mockup' };
  return START_ACTION;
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
    case 'poc': return pocAction(state.poc ?? null);
    // A project left in the old in-app Contract stage already had its POC approved in writing.
    case 'contract': return START_ACTION;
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
