import { Router, type Request, type Response } from 'express';
import type { ClientProjectStages } from '../services/clientProjectStages.js';
import type { ProjectTarget } from '../services/clientProjectPortal.js';
import { TicketWorkflowError } from '../ticketing/workflow.js';
import { route } from './asyncRoute.js';
import { pmTicketSubject, relayPmTicketRequest } from './ticketRequestAuth.js';

/**
 * PM side of a project's stages (Proof of concept, Development, Completed).
 * The client is picked with `?clientId=`, as in the project conversation; the
 * workspace comes only from the authenticated PM middleware.
 */
export function createPmProjectStageRouter(app: ClientProjectStages, relay = relayPmTicketRequest) {
  const router = Router();
  type Subject = NonNullable<ReturnType<typeof pmTicketSubject>>;
  const handle = (work: (req: Request, subject: Subject, target: ProjectTarget, clientId: unknown) => Promise<unknown>) =>
    route(async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (await relay(req, res)) return;
      const subject = pmTicketSubject(req, res);
      if (!subject) return;
      return res.json(await work(req, subject, { workspaceId: req.workspace!.workspaceId, projectId: req.params.projectId }, req.query.clientId));
    });
  const base = '/projects/:projectId/stage';

  router.get(base, handle((_req, subject, target, clientId) => app.summary(target, subject, clientId)));
  router.get(base + '/operations/:operationId', handle((req, subject, target, clientId) =>
    app.operation(target, subject, req.params.operationId, clientId)));
  router.post(base + '/move', handle((req, subject, target, clientId) => app.setStage(target, subject, req.body, clientId)));
  // What frontends from before the stage became a plain setting still call.
  router.post(base + '/starting-stage', handle((req, subject, target, clientId) => app.setStage(target, subject, req.body, clientId)));
  router.post(base + '/development/start', handle((req, subject, target, clientId) =>
    app.setStage(target, subject, { ...(req.body ?? {}), stage: 'development' }, clientId)));
  router.post(base + '/poc', handle(async () => { throw pocMockupsRemoved(); }));
  router.get(base + '/sla/defaults', handle((_req, subject, target, clientId) => app.slaDefaults(target, subject, clientId)));
  router.post(base + '/sla', handle((req, subject, target, clientId) => app.amendSla(target, subject, req.body, clientId)));
  router.post(base + '/rounds', handle((req, subject, target, clientId) => app.shareBuild(target, subject, req.body, clientId)));
  router.post(base + '/rounds/:roundId/classify', handle((req, subject, target, clientId) =>
    app.classifyRound(target, subject, req.params.roundId, req.body, clientId)));
  router.post(base + '/rounds/:roundId/close', handle((req, subject, target, clientId) =>
    app.closeRound(target, subject, req.params.roundId, req.body, clientId)));
  router.post(base + '/final', handle((req, subject, target, clientId) => app.markFinalDelivery(target, subject, req.body, clientId)));
  router.post(base + '/requests/:requestId/answer', handle((req, subject, target, clientId) =>
    app.answerRequest(target, subject, req.params.requestId, req.body, clientId)));
  router.post(base + '/requests/:requestId/done', handle((req, subject, target, clientId) =>
    app.completeRequest(target, subject, req.params.requestId, req.body, clientId)));
  return router;
}

/** POC mockups were removed: an older page that still offers them gets a clear answer. */
export function pocMockupsRemoved() {
  return new TicketWorkflowError(409, 'poc_mockups_removed', 'POC mockups were removed. Refresh the page.');
}
