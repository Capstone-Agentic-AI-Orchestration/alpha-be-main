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

export interface TicketCentralIntakeStore {
  consumeAttempt(organizationKey: string, sourceHash: string, occurredAt: string,
    policy: CentralIntakeRatePolicy): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;
  submit(organizationKey: string, id: string, publicReference: string, input: PublicTicketInquiryInput,
    fingerprints: readonly CentralIntakeFingerprint[], occurredAt: string): Promise<{ kind: 'received'; publicReference: string } | { kind: 'conflict' }>;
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
