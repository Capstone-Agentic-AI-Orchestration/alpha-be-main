import { Router, type Request, type Response } from 'express';
import type { TicketSubject } from '../store/ticketCommandStore.js';
import { TicketReadInvariantError } from '../ticketing/readModels.js';
import { TicketWorkflowError } from '../ticketing/workflow.js';
import { route } from './asyncRoute.js';
import { pmTicketSubject, relayPmTicketRequest } from './ticketRequestAuth.js';
import { requireWorkspaceCapability } from './workspaceContext.js';

export interface TicketCentralIntakeApplication {
  listPending(workspaceId: string, subject: TicketSubject, input: { after?: unknown; limit?: unknown; filter?: unknown; client?: unknown }): Promise<unknown>;
  accept(intakeId: string, workspaceId: string, subject: TicketSubject, input: unknown): Promise<unknown>;
  clarify?(intakeId: string, workspaceId: string, subject: TicketSubject, input: unknown): Promise<unknown>;
  decline(intakeId: string, workspaceId: string, subject: TicketSubject, input: unknown): Promise<unknown>;
  /** Fix a mistyped email on a website inquiry. */
  correctEmail?(intakeId: string, workspaceId: string, subject: TicketSubject, input: unknown): Promise<unknown>;
  /** Accept, create or pick the project, and link them, in one retry-safe PM action. */
  startProject?(intakeId: string, workspaceId: string, subject: TicketSubject, input: unknown): Promise<unknown>;
}

/** Explicit allowlist for the start-project response. */
function safeStartedProject(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TicketReadInvariantError();
  const row = value as Record<string, unknown>;
  const text = (field: unknown) => typeof field === 'string' && field.trim().length > 0 && field.length <= 200;
  if (!text(row.ticketId) || typeof row.reference !== 'string' || !/^TKT-[A-F0-9]{32}$/.test(row.reference)
    || !text(row.projectId) || !text(row.projectName) || !text(row.projectKey)
    || typeof row.created !== 'boolean' || typeof row.clientVisible !== 'boolean') throw new TicketReadInvariantError();
  return { ticketId: row.ticketId, reference: row.reference, projectId: row.projectId, projectName: row.projectName,
    projectKey: row.projectKey, created: row.created, clientVisible: row.clientVisible };
}

/** What an accepted inquiry became, allowlisted: its request, and that request's project once linked. */
function acceptedOutcome(row: Record<string, unknown>) {
  if (row.acceptedTicketId === undefined) return {};
  const text = (field: unknown) => typeof field === 'string' && field.trim().length > 0 && field.length <= 200;
  if (!text(row.acceptedTicketId) || typeof row.acceptedTicketReference !== 'string' || !/^TKT-[A-F0-9]{32}$/.test(row.acceptedTicketReference)
    || (row.acceptedProjectId !== null && !text(row.acceptedProjectId))
    || (row.acceptedProjectName !== null && !text(row.acceptedProjectName))) throw new TicketReadInvariantError();
  return { acceptedTicketId: row.acceptedTicketId, acceptedTicketReference: row.acceptedTicketReference,
    acceptedProjectId: row.acceptedProjectId, acceptedProjectName: row.acceptedProjectName };
}

function safePage(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TicketReadInvariantError();
  const page = value as Record<string, unknown>;
  if (!Array.isArray(page.items) || page.items.length > 100
    || (page.nextCursor !== null && (typeof page.nextCursor !== 'string' || !page.nextCursor.trim()))) {
    throw new TicketReadInvariantError();
  }
  const items = page.items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TicketReadInvariantError();
    const row = item as Record<string, unknown>;
    if (row.kind !== undefined && row.kind !== 'public_inquiry' && row.kind !== 'project_proposal') throw new TicketReadInvariantError();
    if ((row.status !== undefined && !['pending','awaiting_client','accepted','declined'].includes(String(row.status)))
      || (row.handledAt != null && (typeof row.handledAt !== 'string' || !Number.isFinite(Date.parse(row.handledAt))))
      || (row.outcomeEmailStatus != null && !['pending','retry','leased','delivered','dead'].includes(String(row.outcomeEmailStatus)))) throw new TicketReadInvariantError();
    if (typeof row.id !== 'string' || !row.id.trim() || row.id.length > 200
      || typeof row.publicReference !== 'string' || !/^INQ-[A-F0-9]{32}$/.test(row.publicReference)
      || typeof row.fullName !== 'string' || !row.fullName.trim() || row.fullName.length > 160
      || typeof row.email !== 'string' || !row.email.trim() || row.email.length > 254
      || (row.company !== null && (typeof row.company !== 'string' || row.company.length > 160))
      || typeof row.title !== 'string' || !row.title.trim() || row.title.length > 160
      || typeof row.description !== 'string' || !row.description.trim() || row.description.length > 6000
      || (row.requestedDeadline !== null && (typeof row.requestedDeadline !== 'string'
        || !/^\d{4}-\d{2}-\d{2}$/.test(row.requestedDeadline)))
      || typeof row.submittedAt !== 'string' || !Number.isFinite(Date.parse(row.submittedAt))) {
      throw new TicketReadInvariantError();
    }
    // Explicit client-data allowlist for the PM-only intake response.
    const clarificationMessages = row.clarificationMessages ?? [];
    if (!Array.isArray(clarificationMessages) || clarificationMessages.length > 100) throw new TicketReadInvariantError();
    const safeClarificationMessages = clarificationMessages.map(message => {
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new TicketReadInvariantError();
      const entry = message as Record<string, unknown>;
      if (typeof entry.id !== 'string' || !entry.id.trim() || entry.id.length > 200
        || (entry.author !== 'pm' && entry.author !== 'client')
        || typeof entry.body !== 'string' || !entry.body.trim() || entry.body.length > 4000
        || typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt))) throw new TicketReadInvariantError();
      return { id: entry.id, author: entry.author, body: entry.body, createdAt: entry.createdAt };
    });
    return { kind: row.kind ?? 'public_inquiry', id: row.id, publicReference: row.publicReference, fullName: row.fullName, email: row.email, company: row.company,
      title: row.title, description: row.description, requestedDeadline: row.requestedDeadline,
      submittedAt: row.submittedAt, clarificationMessages: safeClarificationMessages,
      status: row.status ?? 'pending', handledAt: row.handledAt ?? null, outcomeEmailStatus: row.outcomeEmailStatus ?? null,
      emailConfirmedAt: typeof row.emailConfirmedAt === 'string' && Number.isFinite(Date.parse(row.emailConfirmedAt)) ? row.emailConfirmedAt : null,
      ...acceptedOutcome(row) };
  });
  return { items, nextCursor: page.nextCursor };
}

function safeAcceptance(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TicketReadInvariantError();
  const row = value as Record<string, unknown>;
  if (typeof row.ticketId !== 'string' || !row.ticketId.trim() || row.ticketId.length > 200
    || typeof row.workspaceId !== 'string' || !row.workspaceId.trim() || row.workspaceId.length > 200
    || typeof row.reference !== 'string' || !/^TKT-[A-F0-9]{32}$/.test(row.reference)
    || typeof row.operationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(row.operationId)) {
    throw new TicketReadInvariantError();
  }
  return { ticketId: row.ticketId, workspaceId: row.workspaceId, reference: row.reference, operationId: row.operationId };
}

function safeDecline(value: unknown, intakeId: string, operationId: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TicketReadInvariantError();
  const row = value as Record<string, unknown>;
  if (row.intakeId !== intakeId || row.operationId !== operationId || row.status !== 'declined') {
    throw new TicketReadInvariantError();
  }
  return { intakeId, operationId, status: 'declined' as const };
}

function pageInput(req: Request): { after?: unknown; limit?: unknown; filter?: unknown; client?: unknown } {
  const query = req.query as Record<string, unknown>;
  const keys = Object.keys(query);
  if (keys.some(key => key !== 'after' && key !== 'limit' && key !== 'filter' && key !== 'client')) {
    throw new TicketWorkflowError(400, 'central_intake_page_invalid', 'The inquiry page is invalid.');
  }
  return { after: query.after, limit: query.limit, filter: query.filter, ...(query.client === undefined ? {} : { client: query.client }) };
}

/** PM-only view of pre-ticket inquiries. Workspace selection comes from the
 * authenticated Alpha context and is never accepted from the request body. */
export function createTicketCentralIntakeRouter(
  application: TicketCentralIntakeApplication,
  relayRequest: typeof relayPmTicketRequest = relayPmTicketRequest,
): Router {
  const router = Router();
  router.get('/intakes', route(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    if (await relayRequest(req, res)) return;
    const subject = pmTicketSubject(req, res);
    if (!subject) return;
    const workspaceId = req.workspace?.workspaceId;
    if (!workspaceId) throw new TicketReadInvariantError();
    const result = await application.listPending(workspaceId, subject, pageInput(req));
    return res.json(safePage(result));
  }));

  router.post('/intakes/:intakeId/accept', route(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    if (await relayRequest(req, res)) return;
    const subject = pmTicketSubject(req, res);
    if (!subject) return;
    const workspaceId = req.workspace?.workspaceId;
    if (!workspaceId) throw new TicketReadInvariantError();
    const accepted = safeAcceptance(await application.accept(req.params.intakeId ?? '', workspaceId, subject, req.body));
    if (accepted.workspaceId !== workspaceId) throw new TicketReadInvariantError();
    return res.status(201).json(accepted);
  }));
  router.post('/intakes/:intakeId/start-project', route(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    if (await relayRequest(req, res)) return;
    const subject = pmTicketSubject(req, res);
    if (!subject) return;
    // It creates a project, so it needs the same permission as creating one from All Projects.
    if (!requireWorkspaceCapability(req, res, 'project.create')) return;
    const workspaceId = req.workspace?.workspaceId;
    if (!workspaceId) throw new TicketReadInvariantError();
    if (!application.startProject) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'Starting a project from an inquiry is unavailable right now.');
    return res.status(201).json(safeStartedProject(await application.startProject(req.params.intakeId ?? '', workspaceId, subject, req.body)));
  }));
  router.post('/intakes/:intakeId/clarify', route(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    if (await relayRequest(req, res)) return;
    const subject = pmTicketSubject(req, res);
    if (!subject) return;
    const workspaceId = req.workspace?.workspaceId;
    if (!workspaceId) throw new TicketReadInvariantError();
    if (!application.clarify) throw new TicketReadInvariantError();
    const result = await application.clarify(req.params.intakeId ?? '', workspaceId, subject, req.body);
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new TicketReadInvariantError();
    const row = result as Record<string, unknown>;
    if (row.intakeId !== req.params.intakeId || typeof row.operationId !== 'string'
      || !/^[0-9a-f-]{36}$/i.test(row.operationId) || row.status !== 'awaiting_client') throw new TicketReadInvariantError();
    return res.json({ intakeId: row.intakeId, operationId: row.operationId, status: row.status });
  }));
  router.post('/intakes/:intakeId/email', route(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    if (await relayRequest(req, res)) return;
    const subject = pmTicketSubject(req, res);
    if (!subject) return;
    const workspaceId = req.workspace?.workspaceId;
    if (!workspaceId) throw new TicketReadInvariantError();
    if (!application.correctEmail) throw new TicketWorkflowError(503, 'central_intake_unavailable', 'Changing an inquiry email is unavailable right now.');
    const result = await application.correctEmail(req.params.intakeId ?? '', workspaceId, subject, req.body);
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new TicketReadInvariantError();
    const row = result as Record<string, unknown>;
    if (row.intakeId !== req.params.intakeId || typeof row.email !== 'string' || !row.email || row.email.length > 254
      || typeof row.invitationCancelled !== 'boolean') throw new TicketReadInvariantError();
    return res.json({ intakeId: row.intakeId, email: row.email, invitationCancelled: row.invitationCancelled });
  }));
  router.post('/intakes/:intakeId/decline', route(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    if (await relayRequest(req, res)) return;
    const subject = pmTicketSubject(req, res);
    if (!subject) return;
    const workspaceId = req.workspace?.workspaceId;
    if (!workspaceId) throw new TicketReadInvariantError();
    const body = req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body as Record<string, unknown> : {};
    if (typeof body.operationId !== 'string') throw new TicketWorkflowError(400, 'central_intake_decline_invalid', 'The inquiry could not be declined.');
    return res.json(safeDecline(
      await application.decline(req.params.intakeId ?? '', workspaceId, subject, req.body),
      req.params.intakeId ?? '', body.operationId,
    ));
  }));
  return router;
}
