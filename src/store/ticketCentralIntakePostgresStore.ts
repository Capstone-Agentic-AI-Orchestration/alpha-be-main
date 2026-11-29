import { createHash, randomUUID } from 'node:crypto';
import type { Sql, TransactionalSql } from './database.js';
import type { TicketSubject } from './ticketCommandStore.js';
import type {
  CentralIntakeAcceptOutcome, CentralIntakeClarificationMessage, CentralIntakeClarifyReceipt,
  CentralIntakeConfirmationLookup, CentralIntakeConfirmationSeed, CentralIntakeConfirmOutcome,
  CentralIntakeCursor, CentralIntakeDeclineReceipt, CentralIntakeEmailCorrectionOutcome, CentralIntakeFingerprint, CentralIntakeItem,
  CentralIntakePage, CentralIntakeRatePolicy, CentralIntakeReceived, CentralIntakeReissueOutcome, TicketCentralIntakeStore,
} from './ticketCentralIntakeStore.js';

interface ConfirmationDbRow {
  intake_id: string; code_hash: string; code_expires_at: Date | string; failed_attempts: number;
  expires_at: Date | string; status: string; public_reference: string;
}
function receivedStatus(status: string): CentralIntakeReceived['status'] {
  return status === 'pending' || status === 'unconfirmed' ? status : 'other';
}
import { PostgresTicketAuthorization } from './ticketPostgresAuthorization.js';
import { newTicketWorkflow } from '../ticketing/workflow.js';
import { decodeTicketWorkflow } from './ticketPostgresCodec.js';

interface CentralIntakeDbRow {
  kind: 'public_inquiry' | 'project_proposal';
  id: string; public_reference: string; full_name: string; email: string; company: string | null; title: string;
  description: string; requested_deadline: string | null; submitted_at: Date | string;
  status: 'pending' | 'awaiting_client' | 'accepted' | 'declined'; handled_at: Date | string | null;
  email_confirmed_at: Date | string | null;
  outcome_email_status: CentralIntakeItem['outcomeEmailStatus'];
  clarification_messages: unknown;
  accepted_ticket_id?: string | null; accepted_ticket_reference?: string | null;
  accepted_project_id?: string | null; accepted_project_name?: string | null;
}
interface SavedOperationDbRow {
  kind: string; client_user_id: string | null; email: string;
  id: string; fingerprint: string; fingerprint_key_id: string; status: string;
  accepted_by: string | null; accepted_workspace_id: string | null; accepted_ticket_id: string | null;
  acceptance_operation_id: string | null; reference?: string | null;
}

function iso(value: Date | string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error('Invalid central inquiry timestamp.');
  return parsed.toISOString();
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;
}
function clarificationMessages(value: unknown): CentralIntakeClarificationMessage[] {
  let messages = value;
  if (typeof messages === 'string') {
    try { messages = JSON.parse(messages) as unknown; } catch { throw new Error('Central proposal messages are invalid.'); }
  }
  if (messages == null) return [];
  if (!Array.isArray(messages) || messages.length > 100) throw new Error('Central proposal messages are invalid.');
  return messages.map((raw): CentralIntakeClarificationMessage => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Central proposal message is invalid.');
    const row = raw as Record<string, unknown>;
    if (!text(row.id) || (row.author !== 'pm' && row.author !== 'client')
      || typeof row.body !== 'string' || !row.body.trim() || row.body.length > 4000
      || typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt))) {
      throw new Error('Central proposal message is invalid.');
    }
    return { id: row.id, author: row.author, body: row.body, createdAt: iso(row.createdAt) };
  });
}
function mapItem(row: CentralIntakeDbRow): CentralIntakeItem {
  if (!text(row.id) || typeof row.public_reference !== 'string' || !/^INQ-[A-F0-9]{32}$/.test(row.public_reference)
    || typeof row.full_name !== 'string' || !row.full_name.trim() || row.full_name.length > 160
    || typeof row.email !== 'string' || !row.email.trim() || row.email.length > 254
    || (row.company !== null && (typeof row.company !== 'string' || row.company.length > 160))
    || typeof row.title !== 'string' || !row.title.trim() || row.title.length > 160
    || typeof row.description !== 'string' || !row.description.trim() || row.description.length > 6000
    || (row.requested_deadline !== null && !/^\d{4}-\d{2}-\d{2}$/.test(row.requested_deadline))) {
    throw new Error('Central inquiry row is invalid.');
  }
  return { kind: row.kind, id: row.id, publicReference: row.public_reference, fullName: row.full_name, email: row.email, company: row.company, title: row.title,
    description: row.description, requestedDeadline: row.requested_deadline, submittedAt: iso(row.submitted_at),
    status: row.status, clarificationMessages: clarificationMessages(row.clarification_messages),
    handledAt: row.handled_at ? iso(row.handled_at) : null, outcomeEmailStatus: row.outcome_email_status ?? null,
    emailConfirmedAt: row.email_confirmed_at ? iso(row.email_confirmed_at) : null,
    // Only for an inquiry accepted into the workspace asking: what it became, and its project once linked.
    ...(text(row.accepted_ticket_id) && text(row.accepted_ticket_reference) ? {
      acceptedTicketId: row.accepted_ticket_id, acceptedTicketReference: row.accepted_ticket_reference,
      acceptedProjectId: text(row.accepted_project_id) ? row.accepted_project_id : null,
      acceptedProjectName: text(row.accepted_project_id) && text(row.accepted_project_name) ? row.accepted_project_name : null,
    } : {}) };
}

/** Server-only global intake persistence. Ticket rows are created only when a PM accepts. */
export class PostgresTicketCentralIntakeStore implements TicketCentralIntakeStore {
  constructor(private readonly db: TransactionalSql) {}

  async consumeAttempt(organizationKey: string, sourceHash: string, occurredAt: string,
    policy: CentralIntakeRatePolicy): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
    if (!text(organizationKey) || !/^[a-f0-9]{64}$/.test(sourceHash)
      || !Number.isSafeInteger(policy.perSourceMax) || policy.perSourceMax < 1
      || !Number.isSafeInteger(policy.perOrganizationMax) || policy.perOrganizationMax < 1
      || !Number.isSafeInteger(policy.windowSeconds) || policy.windowSeconds < 1 || policy.windowSeconds > 86400) {
      throw new Error('Central intake rate policy is invalid.');
    }
    const timestamp = Date.parse(occurredAt);
    if (!Number.isFinite(timestamp)) throw new Error('Central intake timestamp is invalid.');
    const nowSeconds = timestamp / 1000;
    const windowStartSeconds = Math.floor(nowSeconds / policy.windowSeconds) * policy.windowSeconds;
    const windowStartedAt = new Date(windowStartSeconds * 1000).toISOString();
    const retryAfterSeconds = Math.max(1, Math.min(policy.windowSeconds,
      Math.ceil(windowStartSeconds + policy.windowSeconds - nowSeconds)));
    const organizationHash = createHash('sha256').update(organizationKey).digest('hex');
    try {
      await this.db.transaction(async tx => {
        // The organization row serializes both limits. If either is denied,
        // the transaction rolls back both counters; failed writes still count.
        await tx.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [`central-intake-rate:${organizationKey}:${windowStartedAt}`]);
        for (const bucket of [
          { kind: 'source' as const, hash: sourceHash, maximum: policy.perSourceMax },
          { kind: 'organization' as const, hash: organizationHash, maximum: policy.perOrganizationMax },
        ]) {
          const { rows } = await tx.query<{ attempts: number }>(
            `insert into alpha_private.ticket_central_intake_rate_buckets
               (organization_key,bucket_kind,subject_hash,window_started_at,window_seconds,attempts,updated_at)
             values ($1,$2,$3,$4,$5,1,$6)
             on conflict (organization_key,bucket_kind,subject_hash,window_started_at)
             do update set attempts=alpha_private.ticket_central_intake_rate_buckets.attempts+1,
                           window_seconds=excluded.window_seconds,updated_at=excluded.updated_at
             where alpha_private.ticket_central_intake_rate_buckets.attempts<$7
             returning attempts`,
            [organizationKey, bucket.kind, bucket.hash, windowStartedAt, policy.windowSeconds, occurredAt, bucket.maximum],
          );
          if (rows.length !== 1) throw new Error('Central inquiry rate limit reached.');
        }
      });
      return { allowed: true };
    } catch (error) {
      if (error instanceof Error && error.message === 'Central inquiry rate limit reached.') {
        return { allowed: false, retryAfterSeconds };
      }
      throw error;
    }
  }

  async submit(organizationKey: string, id: string, publicReference: string, input: import('../ticketing/intake.js').PublicTicketInquiryInput,
    fingerprints: readonly CentralIntakeFingerprint[], occurredAt: string,
    confirmation?: CentralIntakeConfirmationSeed): Promise<CentralIntakeReceived | { kind: 'conflict' }> {
    if (!text(organizationKey) || !text(id) || !/^INQ-[A-F0-9]{32}$/.test(publicReference)
      || !Number.isFinite(Date.parse(occurredAt)) || fingerprints.length === 0) {
      throw new Error('Central inquiry submission is invalid.');
    }
    return this.db.transaction(async tx => {
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1,0))',
        [`central-intake-submit:${organizationKey}:${input.operationId}`]);
      const existing = await tx.query<{ id: string; email: string; status: string; fingerprint: string; fingerprint_key_id: string; public_reference: string }>(
        `select id,email,status,fingerprint,fingerprint_key_id,public_reference from alpha_private.ticket_central_intakes
         where organization_key=$1 and operation_id=$2 for update`, [organizationKey, input.operationId]);
      if (existing.rows[0]) {
        const saved = existing.rows[0];
        const candidate = fingerprints.find(item => item.keyId === saved.fingerprint_key_id);
        if (!candidate || saved.fingerprint !== candidate.fingerprint) return { kind: 'conflict' as const };
        // A retry from the submitting browser: it gets a fresh token for the code it was already sent.
        if (confirmation && saved.status === 'unconfirmed') {
          await tx.query(`update alpha_private.ticket_central_intake_confirmations set browser_token_hash=$3
            where organization_key=$1 and intake_id=$2`, [organizationKey, saved.id, confirmation.browserTokenHash]);
        }
        return { kind: 'received' as const, publicReference: saved.public_reference, intakeId: saved.id, email: saved.email,
          status: receivedStatus(saved.status), created: false };
      }
      const fingerprint = fingerprints[0];
      if (!fingerprint || !text(fingerprint.keyId) || !/^[a-f0-9]{64}$/.test(fingerprint.fingerprint)) {
        throw new Error('Central inquiry fingerprint is invalid.');
      }
      const status = confirmation ? 'unconfirmed' : 'pending';
      await tx.query(
        `insert into alpha_private.ticket_central_intakes
           (organization_key,id,operation_id,fingerprint,fingerprint_key_id,public_reference,full_name,email,company,title,description,requested_deadline,submitted_at,status)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [organizationKey, id, input.operationId, fingerprint.fingerprint, fingerprint.keyId, publicReference, input.fullName,
          input.email, input.company, input.title, input.description, input.requestedDeadline, occurredAt, status]);
      await tx.query(
        `insert into alpha_private.ticket_central_intake_events
           (id,organization_key,intake_id,event_type,actor_kind,occurred_at,metadata)
         values ($1,$2,$3,'inquiry_received','anonymous',$4,$5::jsonb)`,
        [randomUUID(), organizationKey, id, occurredAt, JSON.stringify({ operationId: input.operationId })]);
      if (confirmation) {
        // The code email is the receipt, so no separate acknowledgment is queued.
        await tx.query(
          `insert into alpha_private.ticket_central_intake_confirmations
             (organization_key,intake_id,browser_token_hash,code_hash,code_expires_at,last_sent_at,expires_at,created_at)
           values ($1,$2,$3,$4,$5,$6,$7,$6)`,
          [organizationKey, id, confirmation.browserTokenHash, confirmation.codeHash(id), confirmation.codeExpiresAt,
            occurredAt, confirmation.expiresAt]);
      } else {
        await tx.query(
          `insert into alpha_private.ticket_central_intake_acknowledgments
             (organization_key,intake_id,idempotency_key,status,available_at,created_at)
           values ($1,$2,$3,'pending',$4,$4)`,
          [organizationKey, id, input.operationId, occurredAt]);
      }
      return { kind: 'received', publicReference, intakeId: id, email: input.email, status, created: true };
    });
  }

  async confirmEmail(input: {
    organizationKey: string; lookup: CentralIntakeConfirmationLookup; codeHash: (intakeId: string) => string;
    occurredAt: string; maxFailedAttempts: number;
  }): Promise<CentralIntakeConfirmOutcome> {
    const byToken = 'browserTokenHash' in input.lookup ? input.lookup.browserTokenHash : null;
    const byId = 'intakeId' in input.lookup ? input.lookup.intakeId : null;
    return this.db.transaction(async tx => {
      const { rows } = await tx.query<ConfirmationDbRow>(
        `select c.intake_id,c.code_hash,c.code_expires_at,c.failed_attempts,c.expires_at,i.status,i.public_reference
           from alpha_private.ticket_central_intake_confirmations c
           join alpha_private.ticket_central_intakes i on i.organization_key=c.organization_key and i.id=c.intake_id
          where c.organization_key=$1 and (($2::text is not null and c.browser_token_hash=$2) or ($3::text is not null and c.intake_id=$3))
          for update of c, i`,
        [input.organizationKey, byToken, byId]);
      const row = rows[0];
      const now = Date.parse(input.occurredAt);
      if (!row || row.status !== 'unconfirmed' || Date.parse(iso(row.expires_at)) <= now) return 'unavailable';
      if (row.failed_attempts >= input.maxFailedAttempts) return 'locked';
      if (Date.parse(iso(row.code_expires_at)) <= now) return 'code_expired';
      if (row.code_hash !== input.codeHash(row.intake_id)) {
        await tx.query(`update alpha_private.ticket_central_intake_confirmations set failed_attempts=failed_attempts+1
          where organization_key=$1 and intake_id=$2`, [input.organizationKey, row.intake_id]);
        return row.failed_attempts + 1 >= input.maxFailedAttempts ? 'locked' : 'wrong_code';
      }
      await tx.query(`update alpha_private.ticket_central_intakes set status='pending',email_confirmed_at=$3
        where organization_key=$1 and id=$2 and status='unconfirmed'`, [input.organizationKey, row.intake_id, input.occurredAt]);
      await tx.query(`delete from alpha_private.ticket_central_intake_confirmations where organization_key=$1 and intake_id=$2`,
        [input.organizationKey, row.intake_id]);
      await tx.query(
        `insert into alpha_private.ticket_central_intake_events
           (id,organization_key,intake_id,event_type,actor_kind,occurred_at,metadata)
         values ($1,$2,$3,'inquiry_email_confirmed','anonymous',$4,'{}'::jsonb)`,
        [randomUUID(), input.organizationKey, row.intake_id, input.occurredAt]);
      return { kind: 'confirmed', publicReference: row.public_reference };
    });
  }

  async reissueCode(input: {
    organizationKey: string; browserTokenHash: string; codeHash: (intakeId: string) => string;
    email: string | null; occurredAt: string; codeExpiresAt: string;
    limits: { maxSends: number; maxEmailChanges: number; resendWaitMs: number };
  }): Promise<CentralIntakeReissueOutcome> {
    return this.db.transaction(async tx => {
      const { rows } = await tx.query<ConfirmationDbRow & { email: string; sends: number; email_changes: number; last_sent_at: Date | string }>(
        `select c.intake_id,c.code_hash,c.code_expires_at,c.failed_attempts,c.expires_at,c.sends,c.email_changes,c.last_sent_at,
                i.status,i.public_reference,i.email
           from alpha_private.ticket_central_intake_confirmations c
           join alpha_private.ticket_central_intakes i on i.organization_key=c.organization_key and i.id=c.intake_id
          where c.organization_key=$1 and c.browser_token_hash=$2
          for update of c, i`, [input.organizationKey, input.browserTokenHash]);
      const row = rows[0];
      const now = Date.parse(input.occurredAt);
      if (!row || row.status !== 'unconfirmed' || Date.parse(iso(row.expires_at)) <= now) return 'unavailable';
      const changing = input.email !== null && input.email !== row.email;
      if (row.sends >= input.limits.maxSends || (changing && row.email_changes >= input.limits.maxEmailChanges)) return 'limit';
      const waitMs = Date.parse(iso(row.last_sent_at)) + input.limits.resendWaitMs - now;
      if (waitMs > 0) return { kind: 'wait', retryAfterSeconds: Math.ceil(waitMs / 1000) };
      await tx.query(
        `update alpha_private.ticket_central_intake_confirmations
            set code_hash=$3,code_expires_at=$4,failed_attempts=0,sends=sends+1,last_sent_at=$5,email_changes=email_changes+$6
          where organization_key=$1 and intake_id=$2`,
        [input.organizationKey, row.intake_id, input.codeHash(row.intake_id), input.codeExpiresAt, input.occurredAt, changing ? 1 : 0]);
      if (changing) {
        await tx.query(`update alpha_private.ticket_central_intakes set email=$3 where organization_key=$1 and id=$2 and status='unconfirmed'`,
          [input.organizationKey, row.intake_id, input.email]);
      }
      return { kind: 'reissued', intakeId: row.intake_id, email: changing ? input.email! : row.email, publicReference: row.public_reference };
    });
  }

  async listPending(organizationKey: string, workspaceId: string, subject: TicketSubject,
    cursor: CentralIntakeCursor | null, limit: number, filter: 'pending' | 'handled' = 'pending',
    clientUserId: string | null = null): Promise<CentralIntakePage | 'forbidden'> {
    if (!text(organizationKey) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Central inquiry page is invalid.');
    return this.db.transaction(async tx => {
      const scope = await new PostgresTicketAuthorization(tx).lockQueueScope(workspaceId, subject);
      if (!scope || scope.principal.kind !== 'pm') return 'forbidden';
      const { rows } = await tx.query<CentralIntakeDbRow>(
        `select i.kind,i.id,i.public_reference,i.full_name,i.email,i.company,i.title,i.description,i.requested_deadline,i.submitted_at,
                i.status,coalesce(i.accepted_at,i.declined_at) as handled_at,o.status as outcome_email_status,i.email_confirmed_at,
                t.id as accepted_ticket_id,t.reference as accepted_ticket_reference,
                t.project_id as accepted_project_id,t.project_display_name as accepted_project_name,
                coalesce((select jsonb_agg(jsonb_build_object('id',e.id,'author',e.actor_kind,'body',e.metadata->>'body','createdAt',e.occurred_at)
                    order by e.occurred_at,e.id)
                  from alpha_private.ticket_central_intake_events e
                 where e.organization_key=i.organization_key and e.intake_id=i.id
                   and e.event_type in ('proposal_clarification_requested','proposal_clarification_replied')),'[]'::jsonb) as clarification_messages
           from alpha_private.ticket_central_intakes i
           left join alpha_private.ticket_central_intake_outcomes o on o.organization_key=i.organization_key and o.intake_id=i.id
           left join alpha_private.tickets t on i.status='accepted' and i.accepted_workspace_id=$7
             and t.workspace_id=i.accepted_workspace_id and t.id=i.accepted_ticket_id
          where i.organization_key=$1 and (($5='pending' and i.status in ('pending','awaiting_client')) or ($5='handled' and i.status in ('accepted','declined')))
            and ($6::text is null or (i.kind='project_proposal' and i.client_user_id=$6::text))
            and ($2::timestamptz is null or (i.submitted_at,i.id collate "C")<($2::timestamptz,$3::text collate "C"))
          order by i.submitted_at desc,i.id collate "C" desc limit $4`,
        [organizationKey, cursor?.submittedAt ?? null, cursor?.id ?? null, limit + 1, filter, clientUserId, workspaceId]);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map(mapItem);
      const last = items.at(-1);
      return { items, nextCursor: hasMore && last ? { submittedAt: last.submittedAt, id: last.id } : null };
    });
  }

  async clarify(input: {
    organizationKey: string; intakeId: string; workspaceId: string; subject: TicketSubject;
    operationId: string; body: string; occurredAt: string;
  }): Promise<CentralIntakeClarifyReceipt | 'not_found' | 'already_handled' | 'operation_conflict' | 'forbidden'> {
    return this.db.transaction(async tx => {
      const scope = await new PostgresTicketAuthorization(tx).lockQueueScope(input.workspaceId, input.subject);
      if (!scope || scope.principal.kind !== 'pm') return 'forbidden';
      const { rows } = await tx.query<{ kind: string; status: string }>(
        `select kind,status from alpha_private.ticket_central_intakes
          where organization_key=$1 and id=$2 for update`, [input.organizationKey, input.intakeId]);
      const existing = rows[0];
      if (!existing || existing.kind !== 'project_proposal') return 'not_found';
      const prior = await tx.query<{ event_type: string; actor_id: string | null; workspace_id: string | null; body: string | null }>(
        `select event_type,actor_id,workspace_id,metadata->>'body' as body
           from alpha_private.ticket_central_intake_events
          where organization_key=$1 and intake_id=$2 and metadata->>'operationId'=$3`,
        [input.organizationKey, input.intakeId, input.operationId]);
      if (prior.rows[0]) {
        const row = prior.rows[0];
        return row.event_type === 'proposal_clarification_requested' && row.actor_id === input.subject.userId
          && row.workspace_id === input.workspaceId && row.body === input.body
          ? { intakeId: input.intakeId, operationId: input.operationId, status: 'awaiting_client' }
          : 'operation_conflict';
      }
      if (existing.status !== 'pending') return 'already_handled';
      const updated = await tx.query<{ id: string }>(
        `update alpha_private.ticket_central_intakes set status='awaiting_client'
          where organization_key=$1 and id=$2 and kind='project_proposal' and status='pending' returning id`,
        [input.organizationKey, input.intakeId]);
      if (updated.rows.length !== 1) return 'already_handled';
      await tx.query(
        `insert into alpha_private.ticket_central_intake_events
          (id,organization_key,intake_id,event_type,actor_kind,actor_id,workspace_id,occurred_at,metadata)
         values ($1,$2,$3,'proposal_clarification_requested','pm',$4,$5,$6,$7::jsonb)`,
        [randomUUID(), input.organizationKey, input.intakeId, input.subject.userId, input.workspaceId,
          input.occurredAt, JSON.stringify({ operationId: input.operationId, body: input.body })]);
      return { intakeId: input.intakeId, operationId: input.operationId, status: 'awaiting_client' };
    });
  }

  async accept(input: {
    organizationKey: string; intakeId: string; workspaceId: string; subject: TicketSubject;
    operationId: string; ticketId: string; reference: string; occurredAt: string; discoverySummary?: string;
  }): Promise<CentralIntakeAcceptOutcome> {
    return this.db.transaction(async tx => {
      const authorization = new PostgresTicketAuthorization(tx);
      const scope = await authorization.lockQueueScope(input.workspaceId, input.subject);
      if (!scope || scope.principal.kind !== 'pm') return 'forbidden';
      if (scope.mode !== 'enabled') return 'workspace_unavailable';
      const { rows } = await tx.query<SavedOperationDbRow>(
        `select intake.kind,intake.client_user_id,intake.email,intake.id,intake.status,intake.accepted_by,intake.accepted_workspace_id,
                intake.accepted_ticket_id,intake.acceptance_operation_id,ticket.reference
           from alpha_private.ticket_central_intakes intake
           left join alpha_private.tickets ticket
             on ticket.workspace_id=intake.accepted_workspace_id and ticket.id=intake.accepted_ticket_id
          where intake.organization_key=$1 and intake.id=$2 for update of intake`,
        [input.organizationKey, input.intakeId]);
      const existing = rows[0];
      if (!existing) return 'not_found';
      if (input.discoverySummary !== undefined && existing.kind !== 'project_proposal') return 'invalid_discovery_summary';
      if (existing.status === 'accepted') {
        if (existing.accepted_by === input.subject.userId && existing.accepted_workspace_id === input.workspaceId
          && existing.acceptance_operation_id === input.operationId && text(existing.accepted_ticket_id)
          && text(existing.reference)) {
          const event = await tx.query<{ discovery_summary: string | null }>(
            `select metadata->>'discoverySummary' as discovery_summary from alpha_private.ticket_central_intake_events
             where organization_key=$1 and intake_id=$2 and event_type='inquiry_accepted' and ticket_id=$3`,
            [input.organizationKey, input.intakeId, existing.accepted_ticket_id]);
          if ((event.rows[0]?.discovery_summary ?? undefined) !== input.discoverySummary) return 'operation_conflict';
          return { ticketId: existing.accepted_ticket_id, workspaceId: input.workspaceId,
            reference: existing.reference, operationId: input.operationId };
        }
        return 'already_handled';
      }
      if (existing.status === 'declined') return 'already_handled';
      if (existing.status !== 'pending') throw new Error('Central inquiry state is invalid.');

      const workspace = await tx.query<{ name: string; write_mode: string | null }>(
        `select name,settings_json->>'ticketing_write_mode' as write_mode
           from public.workspaces where id=$1 and status='active' for share`, [input.workspaceId]);
      const workspaceRow = workspace.rows[0];
      if (!workspaceRow || workspaceRow.write_mode !== 'enabled') return 'workspace_unavailable';
      if (!text(workspaceRow.name)) throw new Error('Workspace display name is invalid.');

      const proposal = existing.kind === 'project_proposal';
      if (proposal) {
        await tx.query('select pg_advisory_xact_lock(hashtextextended($1,0))',
          [`proposal-grant:${input.workspaceId}:${existing.client_user_id}`]);
        await tx.query(`insert into alpha_private.ticket_service_grants
          (id,workspace_id,client_user_id,status,display_name,created_at)
          values($1,$2,$3,'active',$4,$5) on conflict(workspace_id,client_user_id) do nothing`,
          [randomUUID(),input.workspaceId,existing.client_user_id,existing.email.slice(0,160),input.occurredAt]);
        const grant = await tx.query<{status:string;write_mode:string;revoked_at:Date|null}>(`select status,write_mode,revoked_at
          from alpha_private.ticket_service_grants where workspace_id=$1 and client_user_id=$2 for update`,
          [input.workspaceId,existing.client_user_id]);
        const grantRow = grant.rows[0];
        if (grantRow?.status !== 'active' || grantRow.revoked_at != null) return 'client_access_unavailable';
        // Client activation provisions an active grant in disabled mode until a
        // PM accepts a proposal or otherwise enables the client's ticket access.
        // Acceptance is that explicit PM decision, so promote only this safe
        // disabled state. Suspended, revoked, and maintenance grants remain
        // unavailable and must be changed through their own access controls.
        if (grantRow.write_mode === 'disabled') {
          const enabled = await tx.query(
            `update alpha_private.ticket_service_grants
                set write_mode='enabled'
              where workspace_id=$1 and client_user_id=$2
                and status='active' and revoked_at is null and write_mode='disabled'
              returning workspace_id`,
            [input.workspaceId, existing.client_user_id],
          );
          if (enabled.rows.length !== 1) return 'client_access_unavailable';
          grantRow.write_mode = 'enabled';
        }
        if (grantRow.write_mode !== 'enabled') return 'client_access_unavailable';
      }
      const contact = await tx.query<{ id: string }>(
        `insert into alpha_private.ticket_contacts
           (id,workspace_id,full_name,email,company,email_verified,created_at)
         select $1,$2,full_name,email,company,kind='project_proposal',$3
           from alpha_private.ticket_central_intakes where organization_key=$4 and id=$5 and status='pending'
         returning id`, [randomUUID(), input.workspaceId, input.occurredAt, input.organizationKey, input.intakeId]);
      const contactId = contact.rows[0]?.id;
      if (!text(contactId)) throw new Error('The inquiry contact could not be created.');

      const initial = newTicketWorkflow(input.ticketId, input.workspaceId, proposal ? existing.client_user_id : null);
      // The PM has reviewed this proposal in intake; scope discussion can start immediately.
      const state = proposal ? { ...initial, status: 'under_review' as const } : initial;
      const workflow = decodeTicketWorkflow(state);
      await tx.query(
        `insert into alpha_private.tickets
           (id,workspace_id,reference,title,description,client_safe_company_label,source,status,version,workflow_state,
            client_user_id,contact_id,project_id,project_display_name,project_client_visible,related_ticket_id,
            created_at,client_updated_at,internal_updated_at,closed_at)
         select $1,$2,$3,title,description,$4,case when kind='project_proposal' then 'authenticated_client' else 'public_inquiry' end,$5,$6,$7::jsonb,client_user_id,$8,null,null,false,null,$9,$9,$9,null
           from alpha_private.ticket_central_intakes where organization_key=$10 and id=$11 and status='pending'`,
        [state.id, input.workspaceId, input.reference, workspaceRow.name, state.status, state.version,
          JSON.stringify(workflow), contactId, input.occurredAt, input.organizationKey, input.intakeId]);
      await tx.query(
        `insert into alpha_private.ticket_requests
           (workspace_id,ticket_id,source,intake_context_id,intake_entry_id,project_preference,
            preferred_project_id,requested_project_label,requested_deadline,contact_id,submitted_at)
         select $1,$2,case when kind='project_proposal' then 'authenticated_client' else 'public_inquiry' end,null,null,case when kind='project_proposal' then 'new_project' else 'not_sure' end,null,null,requested_deadline,$3,submitted_at
           from alpha_private.ticket_central_intakes where organization_key=$4 and id=$5`,
        [input.workspaceId, state.id, contactId, input.organizationKey, input.intakeId]);
      if (proposal) {
        const grant = await tx.query(`insert into alpha_private.ticket_client_grants
          (workspace_id,ticket_id,client_user_id,active,created_at)
          select t.workspace_id,t.id,t.client_user_id,true,$4
          from alpha_private.tickets t join alpha_private.ticket_service_grants sg
            on sg.workspace_id=t.workspace_id and sg.client_user_id=t.client_user_id
           and sg.status='active' and sg.revoked_at is null and sg.write_mode='enabled'
          where t.workspace_id=$1 and t.id=$2 and t.client_user_id=$3 returning ticket_id`,
          [input.workspaceId,state.id,existing.client_user_id,input.occurredAt]);
        if (grant.rows.length !== 1) throw new Error('Proposal ticket access could not be granted.');
      }
      await tx.query(
        `insert into alpha_private.ticket_audit_events
           (id,workspace_id,ticket_id,actor_kind,actor_id,event_type,occurred_at,metadata)
         values ($1,$2,$3,$9,$10,$11,$4,$5::jsonb),
                ($6,$2,$3,'pm',$7,'inquiry_accepted',$4,$8::jsonb)`,
        [randomUUID(), input.workspaceId, state.id, input.occurredAt,
          JSON.stringify({ centralIntakeId: input.intakeId }), randomUUID(), input.subject.userId,
          JSON.stringify({ centralIntakeId: input.intakeId, operationId: input.operationId }),
          proposal ? 'client' : 'anonymous', proposal ? existing.client_user_id : null,
          proposal ? 'project_proposal_received' : 'inquiry_received']);
      await tx.query(
        `insert into alpha_private.ticket_outbox_events
           (id,workspace_id,ticket_id,event_type,dedupe_key,payload,status,available_at,created_at)
         values ($1,$2,$3,'ticket_created',$4,$5::jsonb,'pending',$6,$6)`,
        [randomUUID(), input.workspaceId, state.id, `central-intake:${input.organizationKey}:${input.intakeId}`,
          JSON.stringify({ source: proposal ? 'authenticated_client' : 'public_inquiry', centralIntakeId: input.intakeId }), input.occurredAt]);
      const updated = await tx.query(
        `update alpha_private.ticket_central_intakes
            set status='accepted',accepted_by=$3,accepted_workspace_id=$4,accepted_ticket_id=$5,
                acceptance_operation_id=$6,accepted_at=$7
          where organization_key=$1 and id=$2 and status='pending'
          returning id`,
        [input.organizationKey, input.intakeId, input.subject.userId, input.workspaceId,
          state.id, input.operationId, input.occurredAt]);
      if (updated.rows.length !== 1) throw new Error('Central inquiry could not be atomically accepted.');
      await tx.query(
        `insert into alpha_private.ticket_central_intake_events
           (id,organization_key,intake_id,event_type,actor_kind,actor_id,workspace_id,ticket_id,occurred_at,metadata)
         values ($1,$2,$3,'inquiry_accepted','pm',$4,$5,$6,$7,$8::jsonb)`,
        [randomUUID(), input.organizationKey, input.intakeId, input.subject.userId, input.workspaceId,
          state.id, input.occurredAt, JSON.stringify({ operationId: input.operationId, discoverySummary: input.discoverySummary })]);
      return { ticketId: state.id, workspaceId: input.workspaceId, reference: input.reference, operationId: input.operationId };
    });
  }

  async correctEmail(input: {
    organizationKey: string; intakeId: string; workspaceId: string; subject: TicketSubject;
    email: string; occurredAt: string;
  }): Promise<CentralIntakeEmailCorrectionOutcome> {
    return this.db.transaction(async tx => {
      const scope = await new PostgresTicketAuthorization(tx).lockQueueScope(input.workspaceId, input.subject);
      if (!scope || scope.principal.kind !== 'pm') return 'forbidden';
      const { rows } = await tx.query<{
        kind: string; status: string; email: string; accepted_workspace_id: string | null; accepted_ticket_id: string | null;
      }>(
        `select kind,status,email,accepted_workspace_id,accepted_ticket_id
           from alpha_private.ticket_central_intakes
          where organization_key=$1 and id=$2 for update`,
        [input.organizationKey, input.intakeId]);
      const intake = rows[0];
      if (!intake) return 'not_found';
      // A project proposal comes from a signed-in account whose email is already proven.
      if (intake.kind !== 'public_inquiry') return 'not_correctable';
      if (intake.status === 'declined') return 'already_handled';
      // Same address again: a retry, or nothing to change.
      if (intake.email === input.email) return { intakeId: input.intakeId, email: input.email, invitationCancelled: false };

      let ticketId: string | null = null;
      let invitationCancelled = false;
      if (intake.status === 'accepted') {
        if (intake.accepted_workspace_id !== input.workspaceId || !text(intake.accepted_ticket_id)) return 'forbidden';
        ticketId = intake.accepted_ticket_id;
        const moved = await this.moveRequestContact(tx, { ...input, ticketId });
        if (moved === 'client_linked') return moved;
        invitationCancelled = moved.invitationCancelled;
      } else if (intake.status !== 'pending' && intake.status !== 'awaiting_client') {
        throw new Error('Central inquiry state is invalid.');
      }

      // A PM-typed address is not one the sender has proven, so it is no longer "confirmed".
      await tx.query(`update alpha_private.ticket_central_intakes set email=$3,email_confirmed_at=null where organization_key=$1 and id=$2`,
        [input.organizationKey, input.intakeId, input.email]);
      // The address the sender typed stays in the history.
      await tx.query(
        `insert into alpha_private.ticket_central_intake_events
           (id,organization_key,intake_id,event_type,actor_kind,actor_id,workspace_id,ticket_id,occurred_at,metadata)
         values ($1,$2,$3,'inquiry_email_corrected','pm',$4,$5,$6,$7,$8::jsonb)`,
        [randomUUID(), input.organizationKey, input.intakeId, input.subject.userId, input.workspaceId, ticketId,
          input.occurredAt, JSON.stringify({ previousEmail: intake.email })]);
      return { intakeId: input.intakeId, email: input.email, invitationCancelled };
    });
  }

  /**
   * Point an accepted inquiry's request at a new contact with the corrected email and
   * expire its pending invitations. Refused once someone has signed up from it.
   */
  private async moveRequestContact(tx: Sql, input: {
    intakeId: string; workspaceId: string; ticketId: string; subject: TicketSubject; email: string; occurredAt: string;
  }): Promise<{ invitationCancelled: boolean } | 'client_linked'> {
    const { rows } = await tx.query<{ client_user_id: string | null; contact_id: string | null }>(
      `select client_user_id,contact_id from alpha_private.tickets
        where workspace_id=$1 and id=$2 for update`, [input.workspaceId, input.ticketId]);
    const ticket = rows[0];
    if (!ticket || !text(ticket.contact_id)) throw new Error('The accepted inquiry request is invalid.');
    // Someone already signed up from an invitation: their account owns the request now.
    const used = await tx.query(
      `select 1 from alpha_private.ticket_invitations
        where workspace_id=$1 and ticket_id=$2 and status='consumed' limit 1`, [input.workspaceId, input.ticketId]);
    if (ticket.client_user_id !== null || used.rows.length > 0) return 'client_linked';
    // A new contact record, so an invitation bound to the old one can no longer be delivered or used.
    const contact = await tx.query<{ id: string }>(
      `insert into alpha_private.ticket_contacts (id,workspace_id,full_name,email,company,email_verified,created_at)
       select $1,workspace_id,full_name,$2,company,false,$3 from alpha_private.ticket_contacts
        where workspace_id=$4 and id=$5 returning id`,
      [randomUUID(), input.email, input.occurredAt, input.workspaceId, ticket.contact_id]);
    const contactId = contact.rows[0]?.id;
    if (!text(contactId)) throw new Error('The corrected contact could not be created.');
    await tx.query(`update alpha_private.tickets set contact_id=$3,internal_updated_at=$4 where workspace_id=$1 and id=$2`,
      [input.workspaceId, input.ticketId, contactId, input.occurredAt]);
    await tx.query(`update alpha_private.ticket_requests set contact_id=$3 where workspace_id=$1 and ticket_id=$2`,
      [input.workspaceId, input.ticketId, contactId]);
    const expired = await tx.query<{ id: string }>(
      `update alpha_private.ticket_invitations set status='expired'
        where workspace_id=$1 and ticket_id=$2 and status='pending' returning id`, [input.workspaceId, input.ticketId]);
    const audits = [
      { type: 'client_contact_email_corrected', metadata: { centralIntakeId: input.intakeId } },
      ...expired.rows.map(row => ({ type: 'client_invitation_expired', metadata: { invitationId: row.id, reason: 'email_corrected' } })),
    ];
    for (const audit of audits) {
      await tx.query(
        `insert into alpha_private.ticket_audit_events (id,workspace_id,ticket_id,actor_kind,actor_id,event_type,occurred_at,metadata)
         values ($1,$2,$3,'pm',$4,$5,$6,$7::jsonb)`,
        [randomUUID(), input.workspaceId, input.ticketId, input.subject.userId, audit.type, input.occurredAt, JSON.stringify(audit.metadata)]);
    }
    return { invitationCancelled: expired.rows.length > 0 };
  }

  async decline(input: {
    organizationKey: string; intakeId: string; workspaceId: string; subject: TicketSubject;
    operationId: string; reason: string | null; occurredAt: string;
  }): Promise<CentralIntakeDeclineReceipt | 'not_found' | 'already_handled' | 'forbidden'> {
    return this.db.transaction(async tx => {
      const scope = await new PostgresTicketAuthorization(tx).lockQueueScope(input.workspaceId, input.subject);
      if (!scope || scope.principal.kind !== 'pm') return 'forbidden';
      const { rows } = await tx.query<{
        kind: string; status: string; declined_by: string | null; declined_workspace_id: string | null;
        decline_operation_id: string | null; decline_reason: string | null;
      }>(
        `select kind,status,declined_by,declined_workspace_id,decline_operation_id,decline_reason
           from alpha_private.ticket_central_intakes
          where organization_key=$1 and id=$2 for update`,
        [input.organizationKey, input.intakeId]);
      const existing = rows[0];
      if (!existing) return 'not_found';
      if (existing.status === 'declined') {
        return existing.declined_by === input.subject.userId
          && existing.declined_workspace_id === input.workspaceId
          && existing.decline_operation_id === input.operationId
          && existing.decline_reason === input.reason
          ? { intakeId: input.intakeId, operationId: input.operationId, status: 'declined' }
          : 'already_handled';
      }
      if (existing.status !== 'pending') return 'already_handled';
      const { rows: updated } = await tx.query<{ id: string }>(
        `update alpha_private.ticket_central_intakes
            set status='declined',declined_by=$3,declined_workspace_id=$4,decline_operation_id=$5,
                declined_at=$6,decline_reason=$7
          where organization_key=$1 and id=$2 and status='pending'
          returning id`,
        [input.organizationKey, input.intakeId, input.subject.userId, input.workspaceId,
          input.operationId, input.occurredAt, input.reason]);
      if (updated.length !== 1) throw new Error('Central inquiry could not be atomically declined.');
      if (existing.kind !== 'project_proposal') await tx.query(`insert into alpha_private.ticket_central_intake_outcomes
        (organization_key,intake_id,idempotency_key,status,available_at,created_at)
        values($1,$2,$3,'pending',$4,$4)`, [input.organizationKey,input.intakeId,randomUUID(),input.occurredAt]);
      await tx.query(
        `insert into alpha_private.ticket_central_intake_events
           (id,organization_key,intake_id,event_type,actor_kind,actor_id,workspace_id,ticket_id,occurred_at,metadata)
         values ($1,$2,$3,'inquiry_declined','pm',$4,$5,null,$6,$7::jsonb)`,
        [randomUUID(), input.organizationKey, input.intakeId, input.subject.userId, input.workspaceId,
          input.occurredAt, JSON.stringify({ operationId: input.operationId, reason: input.reason })]);
      return { intakeId: input.intakeId, operationId: input.operationId, status: 'declined' };
    });
  }
}
