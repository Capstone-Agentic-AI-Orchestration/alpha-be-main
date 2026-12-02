import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Sql, TransactionalSql } from '../store/database.js';
import type { TicketSubject } from '../store/ticketCommandStore.js';
import { TicketWorkflowError } from '../ticketing/workflow.js';
import {
  finalBuildHash, loadStageSummary, lockStageRow, pinnedBuildHash, type PinnedBuild, type StageSummary, type StageThread,
} from '../store/clientProjectStageStore.js';
import {
  canTransition, contentHash, INCLUDED_REVISION_ROUNDS, revisionsUsed, roundCounts, roundIsExtra, type ProjectStage,
} from './projectStageRules.js';
import type { PostgresClientProjectPortal, ProjectTarget } from './clientProjectPortal.js';
import type { ProjectUatBuilds } from './projectUatBuilds.js';
import { insertSlaVersion, loadSlaDefaults, slaTermsSchema, type SlaTerms } from './projectSla.js';

/**
 * A project's stages in the PM–client conversation: POC → Development →
 * Completed (see projectStageRules.ts and the migrations
 * 20261125120000_client_project_stages.sql, 20261126200000_client_project_contract_in_person.sql,
 * 20261201130000_stage_rounds_pinned_and_closable.sql and 20261201130200_client_project_poc_mockups.sql).
 *
 * The POC is a mockup preview of the whole concept. The PM shares the project's
 * current verified UAT build as POC mockup v1, v2…; the client approves a
 * version or asks for changes, as often as needed. The development contract is
 * drafted and signed in person, outside Alpha; once a mockup is approved and the
 * contract is signed, the PM starts development. Development includes exactly
 * three revision rounds. Every build the client is shown (a mockup, a feedback
 * round, the final delivery) is pinned to its deployment. Projects that reached
 * the old in-app Contract stage start development without a mockup; contracts
 * already signed in Alpha are kept and shown read-only.
 *
 * Every call authorizes through the project conversation's own rule
 * (`authorizeThread`), so a stage is visible to exactly the people who can read
 * that conversation. Every write is one transaction that locks the thread's
 * stage row, replays a repeated operation from its receipt, checks the stage,
 * acts, records one stage event (which the conversation timeline shows) and
 * returns the new summary.
 */

const id = z.string().min(1).max(200).refine(v => v.trim() === v);
const text = (max: number) => z.string().trim().max(max);
const fullName = z.string().trim().min(2).max(200);
const command = z.object({ schemaVersion: z.literal(1), operationId: id });
const hash = z.string().regex(/^[a-f0-9]{64}$/);
/** Rounds are fixed at three; a `revisionLimit` an older frontend still sends is accepted and ignored. */
const ignoredLimit = z.number().int().min(0).max(20).optional();
const startingStageSchema = command.extend({
  stage: z.enum(['poc', 'development', 'completed']),
  revisionsUsed: z.number().int().min(0).max(20).default(0),
  revisionLimit: ignoredLimit,
}).strict();
/** `sla`: the service levels in the contract signed in person. Older frontends leave it out. */
const startDevelopmentSchema = command.extend({ revisionLimit: ignoredLimit, sla: slaTermsSchema.optional() }).strict();
const amendSlaSchema = command.extend({ sla: slaTermsSchema }).strict();
const shareBuildSchema = command.extend({ note: text(4000).default('') }).strict();
const pocChangesSchema = command.extend({ note: z.string().trim().min(1).max(4000) }).strict();
const approvePocSchema = command.extend({ buildHash: hash, fullName, consent: z.literal(true) }).strict();
const roundItemsSchema = z.object({ items: z.array(z.string().trim().min(1).max(4000)).max(50) }).strict();
const submitRoundSchema = command.extend({ acknowledgeExtra: z.boolean().default(false) }).strict();
const classifySchema = command.extend({
  items: z.array(z.object({ id, classification: z.enum(['revision', 'fix', 'out_of_scope']), pmNote: text(2000).default('') }).strict()).min(1).max(50),
}).strict();
/** `rating`: the client's optional 1–5 satisfaction rating, with an optional comment. */
const acceptFinalSchema = command.extend({
  fullName, consent: z.literal(true), buildHash: hash.optional(),
  rating: z.number().int().min(1).max(5).optional(), ratingComment: text(2000).optional(),
}).strict();
const changeRequestSchema = command.extend({ title: z.string().trim().min(1).max(300), description: text(8000).default('') }).strict();
const answerRequestSchema = command.extend({ decision: z.enum(['will_do', 'wont_do']), reply: text(4000).default('') }).strict();
const shortTitle = (body: string) => { const line = body.split(/\s+/).join(' '); return line.length > 120 ? line.slice(0, 119) + '…' : line; };

function invalid(): never { throw new TicketWorkflowError(400, 'invalid_stage_input', 'Check the details and try again.'); }
function missing(): never { throw new TicketWorkflowError(404, 'client_conversation_unavailable', 'This conversation is unavailable.'); }
/** The stages a project starts development from: the POC, or the in-app Contract stage some projects reached before it was removed. */
const BEFORE_DEVELOPMENT: readonly ProjectStage[] = ['poc', 'contract'];
export function parseStageInput<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) invalid();
  return result.data;
}
function stageMismatch(message: string): never { throw new TicketWorkflowError(409, 'stage_mismatch', message); }

export type StageAction =
  | 'stage_set' | 'poc_published' | 'poc_changes_requested' | 'poc_approved' | 'development_started'
  | 'build_shared' | 'round_submitted' | 'round_classified' | 'round_closed'
  | 'request_made' | 'request_answered' | 'request_completed'
  | 'final_delivered' | 'final_accepted' | 'sla_amended';

/** "1 included revision round is" / "3 included revision rounds are". */
export function includedRounds(limit: number): string {
  return limit === 1 ? '1 included revision round is' : `${limit} included revision rounds are`;
}

export interface StageReceipt { operationId: string; action: StageAction; refId: string | null; version: number }
export interface StageResult { receipt: StageReceipt; stage: StageSummary }

/** What one write did: the event to record, and the stage to move to, if any. */
export interface StageChange { refId: string | null; body?: string | null; metadata?: Record<string, unknown>; moveTo?: ProjectStage }
export interface StageContext { sql: Sql; thread: StageThread; stage: ProjectStage; subject: TicketSubject; actor: 'pm' | 'client' }

export class ClientProjectStages {
  /** `builds` verifies the project's UAT build; without it nothing can be shown to the client (mockups, rounds, final delivery). */
  constructor(protected readonly db: TransactionalSql, protected readonly portal: PostgresClientProjectPortal,
    protected readonly builds: Pick<ProjectUatBuilds, 'resolve'> | null = null) {}

  /** The stage track, as the reader may see it. */
  async summary(target: ProjectTarget, subject: TicketSubject, clientId?: unknown): Promise<StageSummary> {
    return this.db.transaction(async sql => {
      const client = await this.portal.authorizeThread(sql, target, subject, clientId, false);
      return loadStageSummary(sql, { ...target, clientId: client }, audience(subject));
    });
  }

  /** Look up an earlier write by its operation id (after a lost response). */
  async operation(target: ProjectTarget, subject: TicketSubject, operationId: unknown, clientId?: unknown): Promise<StageResult> {
    const operation = parseStageInput(id, operationId);
    return this.db.transaction(async sql => {
      const client = await this.portal.authorizeThread(sql, target, subject, clientId, false);
      const thread = { ...target, clientId: client };
      const { rows } = await sql.query<{ receipt: StageReceipt }>(`select receipt from alpha_private.client_project_stage_events
        where workspace_id=$1 and project_id=$2 and client_user_id=$3 and actor_kind=$4 and actor_id=$5 and operation_id=$6`,
      [thread.workspaceId, thread.projectId, thread.clientId, audience(subject), subject.userId, operation]);
      if (!rows[0]) missing();
      return { receipt: rows[0].receipt, stage: await loadStageSummary(sql, thread, audience(subject)) };
    });
  }

  /** PM: where a project that predates stages starts. Only once, while it is unset. */
  async setStartingStage(target: ProjectTarget, subject: TicketSubject, input: unknown, clientId?: unknown) {
    const value = parseStageInput(startingStageSchema, input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'stage_set', value, async ({ sql, thread, stage }) => {
      if (stage !== 'unset') stageMismatch('This project’s stage is already set.');
      await sql.query(`update alpha_private.client_project_stages set revision_limit=$4,revisions_offset=$5
        where workspace_id=$1 and project_id=$2 and client_user_id=$3`,
      [thread.workspaceId, thread.projectId, thread.clientId, INCLUDED_REVISION_ROUNDS, value.stage === 'development' ? value.revisionsUsed : 0]);
      return { refId: null, metadata: { stage: value.stage }, moveTo: value.stage };
    });
  }

  /**
   * PM: share the project's current verified build with the client as the next
   * POC mockup version. It replaces any earlier version, including an approved
   * one: the client then approves the new version.
   */
  async publishPoc(target: ProjectTarget, subject: TicketSubject, input: unknown, clientId?: unknown) {
    const value = parseStageInput(shareBuildSchema, input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'poc_published', { note: value.note }, async ({ sql, thread, stage, subject: pm }) => {
      if (stage !== 'poc') stageMismatch('POC mockups are shared before development starts.');
      const build = await this.pinSharedBuild(sql, thread);
      await sql.query(`update alpha_private.client_project_poc_mockups set status='superseded'
        where workspace_id=$1 and project_id=$2 and client_user_id=$3 and status<>'superseded'`, threadParams(thread));
      const { rows: last } = await sql.query<{ number: number | null }>(`select max(number) as number from alpha_private.client_project_poc_mockups
        where workspace_id=$1 and project_id=$2 and client_user_id=$3`, threadParams(thread));
      const number = (last[0]?.number ?? 0) + 1;
      const pocId = randomUUID();
      await sql.query(`insert into alpha_private.client_project_poc_mockups
          (workspace_id,project_id,client_user_id,id,number,status,note,build,build_hash,published_by)
        values ($1,$2,$3,$4,$5,'published',$6,$7::jsonb,$8,$9)`,
      [...threadParams(thread), pocId, number, value.note, JSON.stringify(build), pinnedBuildHash(build, { number, note: value.note }), pm.userId]);
      return { refId: pocId, body: value.note || null, metadata: { number } };
    });
  }

  /** Client: ask for changes to the POC mockup being reviewed. There is no limit on how often. */
  async requestPocChanges(target: ProjectTarget, subject: TicketSubject, pocId: unknown, input: unknown) {
    const poc = parseStageInput(id, pocId);
    const value = parseStageInput(pocChangesSchema, input);
    return this.mutate(target, subject, undefined, 'client', value.operationId, 'poc_changes_requested', { poc, note: value.note },
      async ({ sql, thread, stage }) => {
        if (stage !== 'poc') stageMismatch('Development has already started for this project.');
        const current = await this.mockupIn(sql, thread, poc);
        await sql.query(`update alpha_private.client_project_poc_mockups set status='changes_requested',client_note=$5,responded_at=now()
          where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4`, [...threadParams(thread), poc, value.note]);
        return { refId: poc, body: value.note, metadata: { number: current.number } };
      });
  }

  /** Client: approve exactly the POC mockup version they reviewed (its hash must still match). */
  async approvePoc(target: ProjectTarget, subject: TicketSubject, pocId: unknown, input: unknown) {
    const poc = parseStageInput(id, pocId);
    const value = parseStageInput(approvePocSchema, input);
    return this.mutate(target, subject, undefined, 'client', value.operationId, 'poc_approved', { poc, buildHash: value.buildHash, fullName: value.fullName },
      async ({ sql, thread, stage }) => {
        if (stage !== 'poc') stageMismatch('Development has already started for this project.');
        const current = await this.mockupIn(sql, thread, poc);
        if (current.build_hash !== value.buildHash) {
          throw new TicketWorkflowError(409, 'poc_changed', 'This mockup changed while you were reviewing it. Refresh to see the latest version.');
        }
        await sql.query(`update alpha_private.client_project_poc_mockups set status='approved',approved_name=$5,approved_at=now(),responded_at=now()
          where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4`, [...threadParams(thread), poc, value.fullName]);
        return { refId: poc, metadata: { number: current.number, name: value.fullName } };
      });
  }

  /**
   * PM: the client approved a POC mockup and the contract was signed in person;
   * development starts, with the three included revision rounds. The service
   * levels in that contract (`sla`) are recorded as its SLA version 1.
   */
  async startDevelopment(target: ProjectTarget, subject: TicketSubject, input: unknown, clientId?: unknown) {
    const value = parseStageInput(startDevelopmentSchema, input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'development_started', value.sla ? { sla: value.sla } : {},
      async ({ sql, thread, stage, subject: pm }) => {
        if (!BEFORE_DEVELOPMENT.includes(stage)) stageMismatch('Development has already started for this project.');
        if (stage === 'poc') {
          const { rows } = await sql.query(`select 1 from alpha_private.client_project_poc_mockups
            where workspace_id=$1 and project_id=$2 and client_user_id=$3 and status='approved'`, threadParams(thread));
          if (!rows.length) throw new TicketWorkflowError(409, 'poc_not_approved', 'The client hasn’t approved a POC mockup yet.');
        }
        await sql.query(`update alpha_private.client_project_stages set revision_limit=$4
          where workspace_id=$1 and project_id=$2 and client_user_id=$3`, [...threadParams(thread), INCLUDED_REVISION_ROUNDS]);
        const slaVersion = value.sla ? await insertSlaVersion(sql, thread, value.sla, pm.userId) : null;
        return {
          refId: null, metadata: slaVersion ? { revisionLimit: INCLUDED_REVISION_ROUNDS, slaVersion } : { revisionLimit: INCLUDED_REVISION_ROUNDS },
          moveTo: 'development',
        };
      });
  }

  /** PM: the service levels a project starts from — the workspace standard, or sensible values where none is set. */
  async slaDefaults(target: ProjectTarget, subject: TicketSubject, clientId?: unknown): Promise<SlaTerms> {
    requireActor(subject, 'pm');
    return this.db.transaction(async sql => {
      await this.portal.authorizeThread(sql, target, subject, clientId, false);
      return loadSlaDefaults(sql, target.workspaceId);
    });
  }

  /**
   * PM: the client and PM amended the service levels (or a project that started
   * development before SLAs were recorded gets its first one). Adds a version in
   * force from now; earlier versions stay, so past tickets keep their targets.
   */
  async amendSla(target: ProjectTarget, subject: TicketSubject, input: unknown, clientId?: unknown) {
    const value = parseStageInput(amendSlaSchema, input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'sla_amended', { sla: value.sla },
      async ({ sql, thread, stage, subject: pm }) => {
        if (stage !== 'development' && stage !== 'completed') stageMismatch('Service levels are recorded once development starts.');
        const version = await insertSlaVersion(sql, thread, value.sla, pm.userId);
        return { refId: null, metadata: { number: version } };
      });
  }

  /**
   * PM: share a build for feedback. Opens the next feedback round on the
   * project's current verified build, pinned to its deployment. Sharing a build
   * while a final delivery waits for acceptance takes that delivery back.
   */
  async shareBuild(target: ProjectTarget, subject: TicketSubject, input: unknown, clientId?: unknown) {
    const value = parseStageInput(shareBuildSchema, input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'build_shared', { note: value.note }, async ({ sql, thread, stage, subject: pm }) => {
      if (stage !== 'development') stageMismatch('Builds are shared during development.');
      if (await this.activeRound(sql, thread)) stageMismatch('The client is still working on the last feedback round.');
      const build = await this.pinSharedBuild(sql, thread);
      const roundId = randomUUID();
      const { rows } = await sql.query<{ number: number }>(`insert into alpha_private.client_project_revision_rounds
          (workspace_id,project_id,client_user_id,id,number,status,build_note,preview_url,build,opened_by)
        select $1,$2,$3,$4,coalesce(max(number),0)+1,'open',$5,$6,$7::jsonb,$8 from alpha_private.client_project_revision_rounds
        where workspace_id=$1 and project_id=$2 and client_user_id=$3 returning number`,
      [...threadParams(thread), roundId, value.note, build.url, JSON.stringify(build), pm.userId]);
      await sql.query(`update alpha_private.client_project_stages set final_delivered_at=null,final_delivered_note=null,final_delivered_build=null
        where workspace_id=$1 and project_id=$2 and client_user_id=$3 and final_accepted_at is null`, threadParams(thread));
      return { refId: roundId, metadata: { number: rows[0]!.number } };
    });
  }

  /** PM: close a feedback round the client never sent, so the next build can be shared. It never counts. */
  async closeRound(target: ProjectTarget, subject: TicketSubject, roundId: unknown, input: unknown, clientId?: unknown) {
    const round = parseStageInput(id, roundId);
    const value = parseStageInput(command.strict(), input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'round_closed', { round }, async ({ sql, thread, stage }) => {
      if (stage !== 'development') stageMismatch('Feedback rounds are part of development.');
      const current = await this.roundIn(sql, thread, round, ['open'], 'Only a round the client hasn’t sent can be closed.');
      await sql.query(`update alpha_private.client_project_revision_rounds set status='closed',closed_at=now()
        where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4`, [...threadParams(thread), round]);
      return { refId: round, metadata: { number: current.number } };
    });
  }

  /** Client: replace the open round's notes (a draft; nothing is sent until the round is submitted). */
  async saveRoundItems(target: ProjectTarget, subject: TicketSubject, roundId: unknown, input: unknown): Promise<StageSummary> {
    requireActor(subject, 'client');
    const round = parseStageInput(id, roundId);
    const value = parseStageInput(roundItemsSchema, input);
    return this.db.transaction(async sql => {
      const client = await this.portal.authorizeThread(sql, target, subject, undefined, true);
      const thread = { ...target, clientId: client };
      const row = await lockStageRow(sql, thread, true);
      if (row.stage !== 'development') stageMismatch('Feedback rounds are part of development.');
      await this.roundIn(sql, thread, round, ['open'], 'This round was already sent. Refresh to see it.');
      await sql.query(`delete from alpha_private.client_project_revision_items
        where workspace_id=$1 and project_id=$2 and client_user_id=$3 and round_id=$4`, [...threadParams(thread), round]);
      for (const [position, body] of value.items.entries()) {
        await sql.query(`insert into alpha_private.client_project_revision_items(workspace_id,project_id,client_user_id,round_id,id,position,body)
          values ($1,$2,$3,$4,$5,$6,$7)`, [...threadParams(thread), round, randomUUID(), position, body]);
      }
      await bumpVersion(sql, thread);
      return loadStageSummary(sql, thread, 'client');
    });
  }

  /**
   * Client: send the round to the PM. Once the included rounds are used, the
   * round is extra: the client must confirm (`acknowledgeExtra`) that it costs
   * additional. Nothing is charged in Alpha.
   */
  async submitRound(target: ProjectTarget, subject: TicketSubject, roundId: unknown, input: unknown) {
    const round = parseStageInput(id, roundId);
    const value = parseStageInput(submitRoundSchema, input);
    return this.mutate(target, subject, undefined, 'client', value.operationId, 'round_submitted', { round, acknowledgeExtra: value.acknowledgeExtra },
      async ({ sql, thread, stage }) => {
        if (stage !== 'development') stageMismatch('Feedback rounds are part of development.');
        const current = await this.roundIn(sql, thread, round, ['open'], 'This round was already sent. Refresh to see it.');
        const { rows: items } = await sql.query<{ body: string }>(`select body from alpha_private.client_project_revision_items
          where workspace_id=$1 and project_id=$2 and client_user_id=$3 and round_id=$4 order by position`, [...threadParams(thread), round]);
        if (!items.length) throw new TicketWorkflowError(400, 'round_empty', 'Add at least one change before sending the round.');
        const row = await lockStageRow(sql, thread, true);
        const { rows: rounds } = await sql.query<{ counts: boolean | null }>(`select counts from alpha_private.client_project_revision_rounds
          where workspace_id=$1 and project_id=$2 and client_user_id=$3`, threadParams(thread));
        const extra = roundIsExtra(revisionsUsed(rounds, row.revisions_offset), row.revision_limit);
        if (extra && !value.acknowledgeExtra) {
          throw new TicketWorkflowError(409, 'extra_round_unconfirmed',
            `Your ${includedRounds(row.revision_limit)} used. This round costs additional; confirm to send it.`);
        }
        await sql.query(`update alpha_private.client_project_revision_rounds set status='submitted',submitted_at=now(),extra=$5
          where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4`, [...threadParams(thread), round, extra]);
        return { refId: round, metadata: extra ? { number: current.number, extra: true } : { number: current.number } };
      });
  }

  /**
   * PM: label each note of a submitted round. The round counts against the
   * included rounds only if a note is a revision; each out-of-scope note
   * becomes a change request for the PM to answer.
   */
  async classifyRound(target: ProjectTarget, subject: TicketSubject, roundId: unknown, input: unknown, clientId?: unknown) {
    const round = parseStageInput(id, roundId);
    const value = parseStageInput(classifySchema, input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'round_classified', { round, items: value.items },
      async ({ sql, thread, stage }) => {
        if (stage !== 'development') stageMismatch('Feedback rounds are part of development.');
        const current = await this.roundIn(sql, thread, round, ['submitted'], 'This round is not waiting for review.');
        const { rows: items } = await sql.query<{ id: string; body: string }>(`select id,body from alpha_private.client_project_revision_items
          where workspace_id=$1 and project_id=$2 and client_user_id=$3 and round_id=$4 order by position for update`, [...threadParams(thread), round]);
        const labels = new Map(value.items.map(item => [item.id, item]));
        if (labels.size !== value.items.length || items.length !== labels.size || items.some(item => !labels.has(item.id))) {
          throw new TicketWorkflowError(400, 'round_classification_incomplete', 'Label every change in the round.');
        }
        for (const item of items) {
          const label = labels.get(item.id)!;
          await sql.query(`update alpha_private.client_project_revision_items set classification=$6,pm_note=$7
            where workspace_id=$1 and project_id=$2 and client_user_id=$3 and round_id=$4 and id=$5`,
          [...threadParams(thread), round, item.id, label.classification, label.pmNote]);
          if (label.classification === 'out_of_scope') {
            await sql.query(`insert into alpha_private.client_project_requests(workspace_id,project_id,client_user_id,id,round_id,title,description,
                status,requested_by_kind) values ($1,$2,$3,$4,$5,$6,$7,'open','pm')`,
            [...threadParams(thread), randomUUID(), round, shortTitle(item.body), item.body]);
          }
        }
        const counts = roundCounts(value.items.map(item => item.classification));
        await sql.query(`update alpha_private.client_project_revision_rounds set status='classified',classified_at=now(),counts=$5
          where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4`, [...threadParams(thread), round, counts]);
        return { refId: round, metadata: { number: current.number, counts } };
      });
  }

  /**
   * PM: the agreed deliverables are done; the client is asked to accept them,
   * on the project's current verified build, pinned to its deployment.
   */
  async markFinalDelivery(target: ProjectTarget, subject: TicketSubject, input: unknown, clientId?: unknown) {
    const value = parseStageInput(shareBuildSchema, input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'final_delivered', { note: value.note }, async ({ sql, thread, stage }) => {
      if (stage !== 'development') stageMismatch('The final delivery is part of development.');
      if (await this.activeRound(sql, thread)) stageMismatch('Finish the open feedback round first.');
      const row = await lockStageRow(sql, thread, true);
      if (row.final_delivered_at) stageMismatch('The final delivery is already waiting for the client.');
      const build = await this.pinSharedBuild(sql, thread);
      await sql.query(`update alpha_private.client_project_stages set final_delivered_at=now(),final_delivered_note=$4,final_delivered_build=$5::jsonb
        where workspace_id=$1 and project_id=$2 and client_user_id=$3`, [...threadParams(thread), value.note, JSON.stringify(build)]);
      return { refId: null };
    });
  }

  /**
   * Client: accept the final delivery. The contract closes. When the delivery
   * names a build, the client accepts exactly that build: its hash must match.
   */
  async acceptFinal(target: ProjectTarget, subject: TicketSubject, input: unknown) {
    const value = parseStageInput(acceptFinalSchema, input);
    const rated = value.rating === undefined ? {} : { rating: value.rating, ratingComment: value.ratingComment ?? '' };
    return this.mutate(target, subject, undefined, 'client', value.operationId, 'final_accepted', { fullName: value.fullName, buildHash: value.buildHash ?? null, ...rated },
      async ({ sql, thread, stage }) => {
        if (stage !== 'development') stageMismatch('There is no final delivery waiting for you.');
        const row = await lockStageRow(sql, thread, true);
        if (!row.final_delivered_at || row.final_accepted_at) stageMismatch('There is no final delivery waiting for you.');
        const expected = row.final_delivered_build ? finalBuildHash(row.final_delivered_build, row.final_delivered_at) : null;
        if (expected && value.buildHash !== expected) {
          throw new TicketWorkflowError(409, 'final_changed', 'The final delivery changed while you were reviewing it. Refresh to see it.');
        }
        await sql.query(`update alpha_private.client_project_stages set final_accepted_at=now(),final_accepted_name=$4,final_accepted_hash=$5,
            final_rating=$6,final_rating_comment=$7
          where workspace_id=$1 and project_id=$2 and client_user_id=$3`,
        [...threadParams(thread), value.fullName, expected, value.rating ?? null, value.rating ? (value.ratingComment || null) : null]);
        return { refId: null, metadata: value.rating ? { name: value.fullName, rating: value.rating } : { name: value.fullName }, moveTo: 'completed' };
      });
  }

  /** Client: ask for new work outside the contract. The client is told it costs additional; the PM answers. */
  async requestChange(target: ProjectTarget, subject: TicketSubject, input: unknown) {
    const value = parseStageInput(changeRequestSchema, input);
    return this.mutate(target, subject, undefined, 'client', value.operationId, 'request_made', { title: value.title, description: value.description },
      async ({ sql, thread, stage }) => {
        if (stage !== 'development' && stage !== 'completed') stageMismatch('Change requests start once development has begun.');
        const request = randomUUID();
        await sql.query(`insert into alpha_private.client_project_requests(workspace_id,project_id,client_user_id,id,title,description,status,requested_by_kind)
          values ($1,$2,$3,$4,$5,$6,'open','client')`, [...threadParams(thread), request, value.title, value.description]);
        // The conversation shows what was asked; the full description stays on the request.
        return { refId: request, body: (value.description ? `${value.title}\n\n${value.description}` : value.title).slice(0, 4000) };
      });
  }

  /** PM: answer a change request with "will do" or "won't do", and an optional reply the client sees. */
  async answerRequest(target: ProjectTarget, subject: TicketSubject, requestId: unknown, input: unknown, clientId?: unknown) {
    const request = parseStageInput(id, requestId);
    const value = parseStageInput(answerRequestSchema, input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'request_answered', { request, decision: value.decision, reply: value.reply },
      async ({ sql, thread, subject: pm }) => {
        const { rows } = await sql.query<{ title: string; status: string }>(`select title,status from alpha_private.client_project_requests
          where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4 for update`, [...threadParams(thread), request]);
        if (!rows[0] || rows[0].status !== 'open') stageMismatch('This request was already answered.');
        await sql.query(`update alpha_private.client_project_requests set status=$5,reply=$6,answered_by=$7,answered_at=now()
          where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4`,
        [...threadParams(thread), request, value.decision, value.reply, pm.userId]);
        return { refId: request, body: value.reply || null, metadata: { decision: value.decision, title: rows[0].title } };
      });
  }

  /** PM: a "will do" change request is finished. */
  async completeRequest(target: ProjectTarget, subject: TicketSubject, requestId: unknown, input: unknown, clientId?: unknown) {
    const request = parseStageInput(id, requestId);
    const value = parseStageInput(command.strict(), input);
    return this.mutate(target, subject, clientId, 'pm', value.operationId, 'request_completed', { request }, async ({ sql, thread }) => {
      const { rows } = await sql.query<{ title: string; status: string }>(`select title,status from alpha_private.client_project_requests
        where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4 for update`, [...threadParams(thread), request]);
      if (!rows[0] || rows[0].status !== 'will_do') stageMismatch('Only a request you said you will do can be marked done.');
      await sql.query(`update alpha_private.client_project_requests set status='done',done_at=now()
        where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4`, [...threadParams(thread), request]);
      return { refId: request, metadata: { title: rows[0].title } };
    });
  }

  /** The thread's round that is open or sent and not yet labelled, if any. */
  protected async activeRound(sql: Sql, thread: StageThread): Promise<boolean> {
    const { rows } = await sql.query(`select id from alpha_private.client_project_revision_rounds
      where workspace_id=$1 and project_id=$2 and client_user_id=$3 and status in ('open','submitted') for update`, threadParams(thread));
    return rows.length > 0;
  }

  /** The POC mockup the client is reviewing, locked; anything else is a stage mismatch. */
  protected async mockupIn(sql: Sql, thread: StageThread, poc: string) {
    const { rows } = await sql.query<{ number: number; status: string; build_hash: string }>(`select number,status,build_hash
      from alpha_private.client_project_poc_mockups
      where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4 for update`, [...threadParams(thread), poc]);
    if (!rows[0] || rows[0].status !== 'published') stageMismatch('This mockup is no longer waiting for your review. Refresh to see the latest version.');
    return rows[0];
  }

  /**
   * The project's shared preview, verified as its current UAT build and pinned
   * to that deployment. Nothing is shown to the client without one.
   */
  protected async pinSharedBuild(sql: Sql, thread: StageThread): Promise<PinnedBuild> {
    const { rows } = await sql.query<{ repository: string | null; url: string | null }>(`select repository,url
      from alpha_private.client_project_previews where workspace_id=$1 and project_id=$2`, [thread.workspaceId, thread.projectId]);
    const shared = rows[0];
    if (!shared?.repository || !shared.url) {
      throw new TicketWorkflowError(409, 'preview_not_shared', 'Share a preview with the client first, then try again.');
    }
    if (!this.builds) throw new TicketWorkflowError(503, 'uat_provider_unavailable', 'UAT builds can’t be verified right now. Try again later.');
    const build = await this.builds.resolve({ workspaceId: thread.workspaceId, projectId: thread.projectId }, shared.repository);
    if (build.frontend.repository !== shared.repository || new URL(build.frontend.url).origin !== new URL(shared.url).origin) {
      throw new TicketWorkflowError(409, 'uat_build_changed', 'A newer UAT build is ready. Share the current preview first, then try again.');
    }
    const { repository, deploymentId, commitSha, url } = build.frontend;
    const backends = build.backends.map(part => ({ repository: part.repository, deploymentId: part.deploymentId, commitSha: part.commitSha, url: part.url }));
    return { repository, branch: 'uat', deploymentId, commitSha, url, verifiedAt: build.verifiedAt, backends };
  }

  /** Round `round`, locked, when its status is one of `statuses`; otherwise a stage mismatch. */
  protected async roundIn(sql: Sql, thread: StageThread, round: string, statuses: string[], message: string) {
    const { rows } = await sql.query<{ number: number; status: string }>(`select number,status from alpha_private.client_project_revision_rounds
      where workspace_id=$1 and project_id=$2 and client_user_id=$3 and id=$4 for update`, [...threadParams(thread), round]);
    if (!rows[0] || !statuses.includes(rows[0].status)) stageMismatch(message);
    return rows[0];
  }

  /**
   * One stage write: authorize, lock, replay, act, record, return.
   * `request` is what makes two operations "the same" for replay.
   */
  protected async mutate(target: ProjectTarget, subject: TicketSubject, clientId: unknown, actor: 'pm' | 'client', operationId: string,
    action: StageAction, request: unknown, work: (context: StageContext) => Promise<StageChange>): Promise<StageResult> {
    requireActor(subject, actor);
    const fingerprint = contentHash({ action, request });
    return this.db.transaction(async sql => {
      const client = await this.portal.authorizeThread(sql, target, subject, clientId, true);
      const thread = { ...target, clientId: client };
      const row = await lockStageRow(sql, thread, true);
      const { rows: saved } = await sql.query<{ fingerprint: string; receipt: StageReceipt }>(`select fingerprint,receipt
        from alpha_private.client_project_stage_events
        where workspace_id=$1 and project_id=$2 and client_user_id=$3 and actor_kind=$4 and actor_id=$5 and operation_id=$6`,
      [...threadParams(thread), actor, subject.userId, operationId]);
      if (saved[0]) {
        if (saved[0].fingerprint !== fingerprint) {
          throw new TicketWorkflowError(409, 'stage_operation_conflict', 'This operation was already used for something else.');
        }
        return { receipt: saved[0].receipt, stage: await loadStageSummary(sql, thread, actor) };
      }
      const change = await work({ sql, thread, stage: row.stage, subject, actor });
      if (change.moveTo && !canTransition(row.stage, change.moveTo)) stageMismatch('The project cannot move to that stage from here.');
      const version = row.version + 1;
      await sql.query(`update alpha_private.client_project_stages set version=$4,updated_at=now(),
          stage=coalesce($5,stage),stage_changed_at=case when $5::text is null then stage_changed_at else now() end
        where workspace_id=$1 and project_id=$2 and client_user_id=$3`, [...threadParams(thread), version, change.moveTo ?? null]);
      const receipt: StageReceipt = { operationId, action, refId: change.refId, version };
      await sql.query(`insert into alpha_private.client_project_stage_events(workspace_id,project_id,client_user_id,id,actor_kind,actor_id,
          action,ref_id,body,metadata,operation_id,fingerprint,receipt)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13::jsonb)`,
      [...threadParams(thread), randomUUID(), actor, subject.userId, action, change.refId, change.body ?? null,
        JSON.stringify(change.metadata ?? {}), operationId, fingerprint, JSON.stringify(receipt)]);
      return { receipt, stage: await loadStageSummary(sql, thread, actor) };
    });
  }
}

export function audience(subject: TicketSubject): 'client' | 'pm' { return subject.kind === 'client' ? 'client' : 'pm'; }
export function threadParams(thread: StageThread) { return [thread.workspaceId, thread.projectId, thread.clientId]; }
export function requireActor(subject: TicketSubject, actor: 'pm' | 'client') {
  if (audience(subject) !== actor) {
    throw new TicketWorkflowError(403, 'stage_action_not_allowed', actor === 'pm'
      ? 'Only the project manager can do this.' : 'Only the client can do this.');
  }
}
export async function bumpVersion(sql: Sql, thread: StageThread) {
  await sql.query(`update alpha_private.client_project_stages set version=version+1,updated_at=now()
    where workspace_id=$1 and project_id=$2 and client_user_id=$3`, threadParams(thread));
}

