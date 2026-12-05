import { createHash, createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isTransactionOutcomeUnknown } from '../store/transactionOutcome.js';
import type { PublicTicketIntakeGuard } from '../store/ticketPublicIntakeStore.js';
import type { CentralIntakeConfirmOutcome, CentralIntakeCursor, CentralIntakeFingerprint, CentralIntakeRatePolicy,
  CentralIntakeReissueOutcome, TicketCentralIntakeStore } from '../store/ticketCentralIntakeStore.js';
import { INQUIRY_CODE_POLICY, inquiryCodeEmail, inquiryCodeHashes, inquiryConfirmUrl, newBrowserToken, newInquiryCode,
  type InquiryCodeMailer } from './inquiryEmailCode.js';
import { parsePublicTicketInquiry, type PublicTicketInquiryInput } from '../ticketing/intake.js';
import { PublicTicketIntakeError, type PublicTicketIntakeRequestContext } from '../ticketing/publicIntake.js';
import { TicketWorkflowError } from '../ticketing/workflow.js';
import type { TicketSubject } from '../store/ticketCommandStore.js';

const opaque = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 200 && value.trim() === value;
const operationSchema = z.string().uuid();
const cursorSchema = z.object({ submittedAt: z.string().datetime(), id: z.string().min(1).max(200) }).strict();
const ratePolicy: CentralIntakeRatePolicy = { perSourceMax: 8, perOrganizationMax: 500, windowSeconds: 3600 };

function parseCursor(value: unknown): CentralIntakeCursor | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 1024) throw new TicketWorkflowError(400, 'central_intake_page_invalid', 'The inquiry page is invalid.');
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
    if (!parsed.success || Buffer.from(value, 'base64url').toString('base64url') !== value) throw new Error();
    return parsed.data;
  } catch { throw new TicketWorkflowError(400, 'central_intake_page_invalid', 'The inquiry page is invalid.'); }
}

function encodeCursor(cursor: CentralIntakeCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

/** What the submitting browser needs to finish confirming its email. */
export interface InquiryConfirmationReceipt { token: string; email: string; emailSent: boolean }

export function createTicketCentralIntakeService(input: {
  store: TicketCentralIntakeStore; guard: PublicTicketIntakeGuard; organizationKey: string;
  fingerprintKeys: readonly { id: string; secret: Uint8Array }[]; maxRequestAgeMs: number;
  now?: () => Date; nextId?: () => string;
  /**
   * When set, a website inquiry stays 'unconfirmed' until its sender enters the
   * emailed 6-digit code. Without it (no email sender), inquiries go straight to the PM.
   */
  confirmation?: { key: Uint8Array; mailer: InquiryCodeMailer; webOrigin: string | null };
}) {
  let keys: { id: string; secret: Uint8Array }[] = [];
  try {
    if (Array.isArray(input.fingerprintKeys)) keys = input.fingerprintKeys.map(key => {
      if (!(key.secret instanceof Uint8Array)) throw new Error();
      return { id: key.id, secret: new Uint8Array(key.secret) };
    });
  } catch { keys = []; }
  const configured = opaque(input.organizationKey) && keys.length > 0
    && new Set(keys.map(key => key.id)).size === keys.length
    && keys.every(key => opaque(key.id) && key.secret.byteLength >= 32 && key.secret.byteLength <= 1024)
    && Number.isSafeInteger(input.maxRequestAgeMs) && input.maxRequestAgeMs > 0 && input.maxRequestAgeMs <= 3600000;
  const now = input.now ?? (() => new Date());
  const nextId = input.nextId ?? randomUUID;
  const confirmation = input.confirmation && input.confirmation.key.byteLength >= 32 ? input.confirmation : null;
  const hashes = confirmation ? inquiryCodeHashes(confirmation.key) : null;
  const later = (from: Date, ms: number) => new Date(from.getTime() + ms).toISOString();

  /** Email the code. A failed send is reported to the browser, which can ask for another. */
  async function sendCode(email: string, publicReference: string, code: string, intakeId: string): Promise<boolean> {
    if (!confirmation) return false;
    const message = inquiryCodeEmail({ code, publicReference, webOrigin: confirmation.webOrigin,
      confirmUrl: inquiryConfirmUrl(confirmation.webOrigin, intakeId, code) });
    try {
      await confirmation.mailer.sendContent(email, message.subject, message.text, `inquiry-code-${randomUUID()}`, message.html);
      return true;
    }
    catch { return false; }
  }

  /** A new code for an unconfirmed inquiry, optionally to a corrected address. */
  async function reissue(token: string, email: string | null): Promise<{ email: string; emailSent: boolean }> {
    if (!confirmation || !hashes) throw new PublicTicketIntakeError('confirmation_unavailable');
    if (email !== null && confirmation.mailer.canSendTo?.(email) === false) throw new PublicTicketIntakeError('invalid_request');
    const instant = now();
    const code = newInquiryCode();
    let result: CentralIntakeReissueOutcome | undefined;
    try {
      result = await input.store.reissueCode?.({ organizationKey: input.organizationKey, browserTokenHash: hashes.token(token),
        codeHash: id => hashes.code(id, code), email, occurredAt: instant.toISOString(),
        codeExpiresAt: later(instant, INQUIRY_CODE_POLICY.codeTtlMs), limits: INQUIRY_CODE_POLICY });
    } catch { throw new PublicTicketIntakeError('unavailable'); }
    if (!result || result === 'unavailable') throw new PublicTicketIntakeError('confirmation_unavailable');
    if (result === 'limit') throw new PublicTicketIntakeError('resend_limit');
    if (result.kind === 'wait') throw new PublicTicketIntakeError('resend_wait', result.retryAfterSeconds);
    return { email: result.email, emailSent: await sendCode(result.email, result.publicReference, code, result.intakeId) };
  }
  const tokenSchema = z.string().min(20).max(200).regex(/^[A-Za-z0-9_-]+$/);

  return {
    async submit(raw: unknown, request: PublicTicketIntakeRequestContext): Promise<{
      received: true; publicReference: string; confirmation?: InquiryConfirmationReceipt;
    }> {
      if (!configured) throw new PublicTicketIntakeError('unavailable');
      if (!request || typeof request.origin !== 'string' || typeof request.remoteAddress !== 'string'
        || request.origin.length < 1 || request.origin.length > 2048 || request.remoteAddress.length < 1
        || request.remoteAddress.length > 256 || request.origin.trim() !== request.origin
        || request.remoteAddress.trim() !== request.remoteAddress) throw new PublicTicketIntakeError('not_verified');

      const occurred = now(); const occurredAt = occurred.toISOString();
      if (!Number.isFinite(occurred.getTime())) throw new PublicTicketIntakeError('unavailable');
      const admission = await input.guard.admitRequest({ id: input.organizationKey }, request);
      if (!admission || admission.entryId !== input.organizationKey || !/^[a-f0-9]{64}$/.test(admission.rateSubjectKey)
        || !Number.isFinite(Date.parse(admission.issuedAt)) || !Number.isFinite(Date.parse(admission.expiresAt))
        || Date.parse(admission.issuedAt) > occurred.getTime()
        || occurred.getTime() - Date.parse(admission.issuedAt) > input.maxRequestAgeMs
        || Date.parse(admission.expiresAt) <= occurred.getTime()
        || Date.parse(admission.expiresAt) - Date.parse(admission.issuedAt) > input.maxRequestAgeMs) {
        throw new PublicTicketIntakeError('not_verified');
      }
      const budget = await input.store.consumeAttempt(input.organizationKey, admission.rateSubjectKey, occurredAt, ratePolicy);
      if (!budget.allowed) throw new PublicTicketIntakeError('rate_limited', budget.retryAfterSeconds);
      let parsed: PublicTicketInquiryInput;
      try { parsed = parsePublicTicketInquiry(raw); }
      catch { throw new PublicTicketIntakeError('invalid_request'); }
      parsed = { ...parsed, email: parsed.email.toLowerCase() };
      const fingerprints: CentralIntakeFingerprint[] = keys.map(key => ({
        keyId: key.id,
        fingerprint: createHmac('sha256', key.secret).update(JSON.stringify(parsed)).digest('hex'),
      }));
      const id = nextId();
      const publicReference = `INQ-${createHash('sha256').update(`${input.organizationKey}:${id}`).digest('hex').slice(0, 32).toUpperCase()}`;
      // Confirm by code only when a code can actually be emailed to this address.
      const token = confirmation && hashes && (confirmation.mailer.canSendTo?.(parsed.email) ?? true) ? newBrowserToken() : null;
      const code = token ? newInquiryCode() : null;
      const seed = token && code && hashes ? {
        browserTokenHash: hashes.token(token), codeHash: (intakeId: string) => hashes.code(intakeId, code),
        codeExpiresAt: later(occurred, INQUIRY_CODE_POLICY.codeTtlMs), expiresAt: later(occurred, INQUIRY_CODE_POLICY.inquiryTtlMs),
      } : undefined;
      const outcome = await input.store.submit(input.organizationKey, id, publicReference, parsed, fingerprints, occurredAt, seed);
      if (outcome.kind === 'conflict') throw new PublicTicketIntakeError('operation_conflict');
      if (!token || !code || outcome.status !== 'unconfirmed') return { received: true, publicReference: outcome.publicReference };
      // A retry keeps the code already sent; only a new inquiry gets its first code now.
      const emailSent = outcome.created ? await sendCode(outcome.email, outcome.publicReference, code, outcome.intakeId) : true;
      return { received: true, publicReference: outcome.publicReference, confirmation: { token, email: outcome.email, emailSent } };
    },

    /** The sender's code, typed on the inquiry page (with its token) or from the email link (with the inquiry's id). */
    async confirm(raw: unknown): Promise<{ confirmed: true; publicReference: string }> {
      if (!confirmation || !hashes || !input.store.confirmEmail) throw new PublicTicketIntakeError('confirmation_unavailable');
      const parsed = z.object({ schemaVersion: z.literal(1), code: z.string().regex(/^\d{6}$/),
        token: tokenSchema.optional(), inquiry: z.string().min(1).max(200).optional() }).strict().safeParse(raw);
      if (!parsed.success || Boolean(parsed.data.token) === Boolean(parsed.data.inquiry)) throw new PublicTicketIntakeError('invalid_request');
      const { code, token, inquiry } = parsed.data;
      let result: CentralIntakeConfirmOutcome;
      try {
        result = await input.store.confirmEmail({ organizationKey: input.organizationKey,
          lookup: token ? { browserTokenHash: hashes.token(token) } : { intakeId: inquiry! },
          codeHash: intakeId => hashes.code(intakeId, code), occurredAt: now().toISOString(),
          maxFailedAttempts: INQUIRY_CODE_POLICY.maxFailedAttempts });
      } catch { throw new PublicTicketIntakeError('unavailable'); }
      if (result === 'wrong_code') throw new PublicTicketIntakeError('code_invalid');
      if (result === 'locked') throw new PublicTicketIntakeError('code_locked');
      if (result === 'code_expired') throw new PublicTicketIntakeError('code_expired');
      if (result === 'unavailable') throw new PublicTicketIntakeError('confirmation_unavailable');
      return { confirmed: true, publicReference: result.publicReference };
    },

    async resendCode(raw: unknown): Promise<{ email: string; emailSent: boolean }> {
      const parsed = z.object({ schemaVersion: z.literal(1), token: tokenSchema }).strict().safeParse(raw);
      if (!parsed.success) throw new PublicTicketIntakeError('invalid_request');
      return reissue(parsed.data.token, null);
    },

    /** The sender fixes a mistyped address before confirming; a new code goes to the new address. */
    async changeEmail(raw: unknown): Promise<{ email: string; emailSent: boolean }> {
      const parsed = z.object({ schemaVersion: z.literal(1), token: tokenSchema, email: z.string().trim().max(254).email() }).strict().safeParse(raw);
      if (!parsed.success) throw new PublicTicketIntakeError('invalid_request');
      return reissue(parsed.data.token, parsed.data.email.toLowerCase());
    },

    async listPending(workspaceId: string, subject: TicketSubject, raw: { after?: unknown; limit?: unknown; filter?: unknown; client?: unknown }) {
      if (!configured) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The shared inquiry inbox is unavailable.');
      if (!opaque(workspaceId) || subject.kind !== 'internal' || !opaque(subject.userId)) {
        throw new TicketWorkflowError(403, 'ticket_action_forbidden', 'You cannot view the shared inquiry inbox.');
      }
      const limit = raw.limit === undefined ? 50 : Number(raw.limit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TicketWorkflowError(400, 'central_intake_page_invalid', 'The inquiry page is invalid.');
      const cursor = parseCursor(raw.after);
      const filter = raw.filter ?? 'pending';
      if (filter !== 'pending' && filter !== 'handled') throw new TicketWorkflowError(400, 'central_intake_page_invalid', 'Choose pending or handled inquiries.');
      // A client account: only that client's project proposals, for their page in Clients.
      if (raw.client !== undefined && !opaque(raw.client)) throw new TicketWorkflowError(400, 'central_intake_page_invalid', 'The inquiry page is invalid.');
      const clientUserId = raw.client === undefined ? null : raw.client as string;
      const page = await input.store.listPending(input.organizationKey, workspaceId, subject, cursor, limit, filter, clientUserId);
      if (page === 'forbidden') throw new TicketWorkflowError(403, 'ticket_action_forbidden', 'You cannot view the shared inquiry inbox.');
      return { items: page.items, nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null };
    },

    async accept(intakeId: string, workspaceId: string, subject: TicketSubject, raw: unknown, discoverySummary?: string) {
      if (!configured) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The shared inquiry inbox is unavailable.');
      const parsed = z.object({ schemaVersion: z.literal(1), operationId: operationSchema }).strict().safeParse(raw);
      if (!parsed.success || !opaque(intakeId) || !opaque(workspaceId) || subject.kind !== 'internal' || !opaque(subject.userId)) {
        throw new TicketWorkflowError(400, 'central_intake_accept_invalid', 'The inquiry could not be accepted.');
      }
      const instant = now();
      if (!Number.isFinite(instant.getTime())) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The inquiry could not be accepted right now.');
      const occurredAt = instant.toISOString();
      try {
        const result = await input.store.accept({ organizationKey: input.organizationKey, intakeId, workspaceId,
          subject, operationId: parsed.data.operationId, ticketId: nextId(),
          reference: `TKT-${nextId().replaceAll('-', '').toUpperCase()}`, occurredAt, discoverySummary });
        if (result === 'not_found') throw new TicketWorkflowError(404, 'central_intake_not_found', 'This inquiry is no longer available.');
        if (result === 'already_handled') throw new TicketWorkflowError(409, 'central_intake_already_handled', 'Another PM has already handled this inquiry. Refresh the inbox.');
        if (result === 'operation_conflict') throw new TicketWorkflowError(409, 'central_intake_operation_conflict', 'This acceptance already recorded a different discovery summary. Retry with the original summary.');
        if (result === 'invalid_discovery_summary') throw new TicketWorkflowError(400, 'central_intake_accept_invalid', 'Only signed-in project proposals can have a discovery summary.');
        if (result === 'workspace_unavailable') throw new TicketWorkflowError(503, 'ticket_writes_disabled', 'Ticket creation is unavailable in the selected workspace.');
        if (result === 'client_access_unavailable') throw new TicketWorkflowError(409, 'client_access_unavailable', 'Client access is suspended or unavailable in this workspace.');
        if (result === 'forbidden') throw new TicketWorkflowError(403, 'ticket_action_forbidden', 'You cannot accept inquiries in this workspace.');
        return result;
      } catch (error) {
        if (error instanceof TicketWorkflowError) throw error;
        if (isTransactionOutcomeUnknown(error)) throw new TicketWorkflowError(503, 'central_intake_outcome_unknown', 'The result is not confirmed. Retry with the same operation ID.');
        throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The inquiry could not be accepted right now.');
      }
    },

    async clarify(intakeId: string, workspaceId: string, subject: TicketSubject, raw: unknown) {
      if (!configured || !input.store.clarify) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The shared inquiry inbox is unavailable.');
      const parsed = z.object({
        schemaVersion: z.literal(1), operationId: operationSchema,
        body: z.string().trim().min(1).max(4000),
      }).strict().safeParse(raw);
      if (!parsed.success || !opaque(intakeId) || !opaque(workspaceId) || subject.kind !== 'internal' || !opaque(subject.userId)) {
        throw new TicketWorkflowError(400, 'central_intake_clarification_invalid', 'Add a question for the client before sending it.');
      }
      const instant = now();
      if (!Number.isFinite(instant.getTime())) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The question could not be sent right now.');
      try {
        const result = await input.store.clarify({ organizationKey: input.organizationKey, intakeId, workspaceId,
          subject, operationId: parsed.data.operationId, body: parsed.data.body, occurredAt: instant.toISOString() });
        if (result === 'not_found') throw new TicketWorkflowError(404, 'central_intake_not_found', 'This proposal is no longer available.');
        if (result === 'already_handled') throw new TicketWorkflowError(409, 'central_intake_already_handled', 'This proposal is no longer waiting for PM review. Refresh the inbox.');
        if (result === 'operation_conflict') throw new TicketWorkflowError(409, 'central_intake_operation_conflict', 'This question could not be retried with a different message. Refresh the inbox.');
        if (result === 'forbidden') throw new TicketWorkflowError(403, 'ticket_action_forbidden', 'You cannot message this client from the selected workspace.');
        return result;
      } catch (error) {
        if (error instanceof TicketWorkflowError) throw error;
        if (isTransactionOutcomeUnknown(error)) throw new TicketWorkflowError(503, 'central_intake_outcome_unknown', 'The result is not confirmed. Retry with the same operation ID.');
        throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The question could not be sent right now.');
      }
    },

    /** Fix a mistyped address on a website inquiry; see the store for what changes. */
    async correctEmail(intakeId: string, workspaceId: string, subject: TicketSubject, raw: unknown) {
      if (!configured || !input.store.correctEmail) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The shared inquiry inbox is unavailable.');
      const parsed = z.object({ schemaVersion: z.literal(1), email: z.string().trim().max(254).email() }).strict().safeParse(raw);
      if (!parsed.success || !opaque(intakeId) || !opaque(workspaceId) || subject.kind !== 'internal' || !opaque(subject.userId)) {
        throw new TicketWorkflowError(400, 'central_intake_email_invalid', 'Enter a valid email address.');
      }
      const instant = now();
      if (!Number.isFinite(instant.getTime())) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The email could not be changed right now.');
      try {
        const result = await input.store.correctEmail({ organizationKey: input.organizationKey, intakeId, workspaceId, subject,
          email: parsed.data.email.toLowerCase(), occurredAt: instant.toISOString() });
        if (result === 'not_found') throw new TicketWorkflowError(404, 'central_intake_not_found', 'This inquiry is no longer available.');
        if (result === 'not_correctable') throw new TicketWorkflowError(409, 'central_intake_email_locked', 'This email belongs to a signed-in client account and cannot be changed here.');
        if (result === 'already_handled') throw new TicketWorkflowError(409, 'central_intake_already_handled', 'This inquiry was declined. Its email can no longer be changed.');
        if (result === 'client_linked') throw new TicketWorkflowError(409, 'central_intake_email_locked', 'Someone already set up client access from this invitation. Its email can no longer be changed.');
        if (result === 'forbidden') throw new TicketWorkflowError(403, 'ticket_action_forbidden', 'You cannot change this inquiry from the selected workspace.');
        return result;
      } catch (error) {
        if (error instanceof TicketWorkflowError) throw error;
        if (isTransactionOutcomeUnknown(error)) throw new TicketWorkflowError(503, 'central_intake_outcome_unknown', 'The result is not confirmed. Refresh and check the email before trying again.');
        throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The email could not be changed right now.');
      }
    },

    async decline(intakeId: string, workspaceId: string, subject: TicketSubject, raw: unknown) {
      if (!configured) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The shared inquiry inbox is unavailable.');
      const parsed = z.object({
        schemaVersion: z.literal(1), operationId: operationSchema,
        reason: z.string().trim().min(1).max(1000).nullable().optional(),
      }).strict().safeParse(raw);
      if (!parsed.success || !opaque(intakeId) || !opaque(workspaceId) || subject.kind !== 'internal' || !opaque(subject.userId)) {
        throw new TicketWorkflowError(400, 'central_intake_decline_invalid', 'The inquiry could not be declined.');
      }
      const instant = now();
      if (!Number.isFinite(instant.getTime())) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The inquiry could not be declined right now.');
      try {
        const result = await input.store.decline({ organizationKey: input.organizationKey, intakeId, workspaceId,
          subject, operationId: parsed.data.operationId, reason: parsed.data.reason || null, occurredAt: instant.toISOString() });
        if (result === 'not_found') throw new TicketWorkflowError(404, 'central_intake_not_found', 'This inquiry is no longer available.');
        if (result === 'already_handled') throw new TicketWorkflowError(409, 'central_intake_already_handled', 'Another PM has already handled this inquiry. Refresh the inbox.');
        if (result === 'forbidden') throw new TicketWorkflowError(403, 'ticket_action_forbidden', 'You cannot decline inquiries from this workspace.');
        return result;
      } catch (error) {
        if (error instanceof TicketWorkflowError) throw error;
        if (isTransactionOutcomeUnknown(error)) throw new TicketWorkflowError(503, 'central_intake_outcome_unknown', 'The result is not confirmed. Retry with the same operation ID.');
        throw new TicketWorkflowError(503, 'central_intake_unavailable', 'The inquiry could not be declined right now.');
      }
    },
  };
}
