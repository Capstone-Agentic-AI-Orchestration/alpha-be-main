import type { PublicTicketInquiryInput } from '../ticketing/intake.js';
import type { TicketSubject } from './ticketCommandStore.js';

export interface CentralIntakeCursor { submittedAt: string; id: string }
export interface CentralIntakeClarificationMessage {
  id: string; author: 'pm' | 'client'; body: string; createdAt: string;
}
export interface CentralIntakeItem {
  kind?: 'public_inquiry' | 'project_proposal';
  id: string; publicReference: string; fullName: string; email: string; company: string | null; title: string;
  description: string; requestedDeadline: string | null; submittedAt: string;
  /** When the sender proved they read this address with the emailed code; null for older inquiries. */
  emailConfirmedAt?: string | null;
  status?: 'pending' | 'awaiting_client' | 'accepted' | 'declined';
  clarificationMessages?: CentralIntakeClarificationMessage[];
  handledAt?: string | null;
  outcomeEmailStatus?: 'pending' | 'retry' | 'leased' | 'delivered' | 'dead' | null;
  /** Accepted into the asking workspace: the request it became, and that request's project once linked. */
  acceptedTicketId?: string; acceptedTicketReference?: string;
  acceptedProjectId?: string | null; acceptedProjectName?: string | null;
}
/** Store cursor stays structured; the service encodes it at the HTTP boundary. */
export interface CentralIntakePage { items: CentralIntakeItem[]; nextCursor: CentralIntakeCursor | null }
export interface CentralIntakeRatePolicy {
  perSourceMax: number; perOrganizationMax: number; windowSeconds: number;
}
export interface CentralIntakeFingerprint { keyId: string; fingerprint: string }
export interface CentralIntakeAcceptance {
  ticketId: string; workspaceId: string; reference: string; operationId: string;
}
export type CentralIntakeAcceptOutcome = CentralIntakeAcceptance | 'not_found' | 'already_handled' | 'workspace_unavailable'
  | 'client_access_unavailable' | 'forbidden' | 'operation_conflict' | 'invalid_discovery_summary';
export interface CentralIntakeDeclineReceipt { intakeId: string; operationId: string; status: 'declined' }
export interface CentralIntakeClarifyReceipt { intakeId: string; operationId: string; status: 'awaiting_client' }
/** A PM fixed a mistyped email. `invitationCancelled`: a pending invite to the old address was stopped. */
export interface CentralIntakeEmailCorrection { intakeId: string; email: string; invitationCancelled: boolean }
export type CentralIntakeEmailCorrectionOutcome = CentralIntakeEmailCorrection
  | 'not_found' | 'not_correctable' | 'already_handled' | 'client_linked' | 'forbidden';

/** Start an inquiry as 'unconfirmed' with this code instead of sending it to the PM right away. */
export interface CentralIntakeConfirmationSeed {
  browserTokenHash: string;
  /** The code's keyed hash; it depends on the inquiry's id. */
  codeHash: (intakeId: string) => string;
  codeExpiresAt: string; expiresAt: string;
}
export interface CentralIntakeReceived {
  kind: 'received'; publicReference: string; intakeId: string; email: string;
  status: 'pending' | 'unconfirmed' | 'other';
  /** False for a retry of a submission already saved. */
  created: boolean;
}
/** Who is confirming: the submitting browser (its token), or the email link (the inquiry's id). */
export type CentralIntakeConfirmationLookup = { browserTokenHash: string } | { intakeId: string };
export type CentralIntakeConfirmOutcome = { kind: 'confirmed'; publicReference: string }
  | 'wrong_code' | 'locked' | 'code_expired' | 'unavailable';
export type CentralIntakeReissueOutcome = { kind: 'reissued'; intakeId: string; email: string; publicReference: string }
  | { kind: 'wait'; retryAfterSeconds: number } | 'limit' | 'unavailable';

export interface TicketCentralIntakeStore {
  consumeAttempt(organizationKey: string, sourceHash: string, occurredAt: string,
    policy: CentralIntakeRatePolicy): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;
  submit(organizationKey: string, id: string, publicReference: string, input: PublicTicketInquiryInput,
    fingerprints: readonly CentralIntakeFingerprint[], occurredAt: string,
    confirmation?: CentralIntakeConfirmationSeed): Promise<CentralIntakeReceived | { kind: 'conflict' }>;
  /** Check a code; the right one moves the inquiry to the PM inbox. */
  confirmEmail?(input: {
    organizationKey: string; lookup: CentralIntakeConfirmationLookup; codeHash: (intakeId: string) => string;
    occurredAt: string; maxFailedAttempts: number;
  }): Promise<CentralIntakeConfirmOutcome>;
  /** Replace the code (and optionally the address) of an unconfirmed inquiry, within the send limits. */
  reissueCode?(input: {
    organizationKey: string; browserTokenHash: string; codeHash: (intakeId: string) => string;
    email: string | null; occurredAt: string; codeExpiresAt: string;
    limits: { maxSends: number; maxEmailChanges: number; resendWaitMs: number };
  }): Promise<CentralIntakeReissueOutcome>;
  /** PM-only. `clientUserId` narrows the page to that client account's project proposals. */
  listPending(organizationKey: string, workspaceId: string, subject: TicketSubject,
    cursor: CentralIntakeCursor | null, limit: number, filter?: 'pending' | 'handled', clientUserId?: string | null): Promise<CentralIntakePage | 'forbidden'>;
  clarify?(input: {
    organizationKey: string; intakeId: string; workspaceId: string; subject: TicketSubject;
    operationId: string; body: string; occurredAt: string;
  }): Promise<CentralIntakeClarifyReceipt | 'not_found' | 'already_handled' | 'operation_conflict' | 'forbidden'>;
  accept(input: {
    organizationKey: string; intakeId: string; workspaceId: string; subject: TicketSubject;
    operationId: string; ticketId: string; reference: string; occurredAt: string; discoverySummary?: string;
  }): Promise<CentralIntakeAcceptOutcome>;
  /**
   * PM-only. Fix the email on a website inquiry, before or after it is accepted,
   * as long as nobody has signed up from it yet. An accepted inquiry's request
   * gets a new contact record and any pending invitation is expired, so the old
   * address can never be used to claim the request.
   */
  correctEmail?(input: {
    organizationKey: string; intakeId: string; workspaceId: string; subject: TicketSubject;
    email: string; occurredAt: string;
  }): Promise<CentralIntakeEmailCorrectionOutcome>;
  decline(input: {
    organizationKey: string; intakeId: string; workspaceId: string; subject: TicketSubject;
    operationId: string; reason: string | null; occurredAt: string;
  }): Promise<CentralIntakeDeclineReceipt | 'not_found' | 'already_handled' | 'forbidden'>;
}
