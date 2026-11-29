import { Router, type Request, type Response } from 'express';

import { route } from './asyncRoute.js';
import { pmTicketSubject, relayPmTicketRequest } from './ticketRequestAuth.js';
import type { PmNotifications } from '../services/pmNotifications.js';
import { TicketReadInvariantError } from '../ticketing/readModels.js';

/**
 * The project manager's bell notices, under /api/tickets. Cloud only; a desktop relays.
 *
 *   GET  /notifications                          -> { items: PmNotification[] }
 *   POST /notifications/read-all                 -> { ok: true }
 *   POST /notifications/:notificationId/read     -> { ok: true }
 *   POST /notifications/:notificationId/archive  -> { ok: true }
 */
export function createPmNotificationRouter(
  app: Pick<PmNotifications, 'list' | 'markRead' | 'archive' | 'markAllRead'>,
  relayRequest: typeof relayPmTicketRequest = relayPmTicketRequest,
): Router {
  const router = Router({ caseSensitive: true, strict: true });

  const caller = (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const subject = pmTicketSubject(req, res);
    if (!subject) return null;
    if (!req.workspace) throw new TicketReadInvariantError();
    return { subject, workspaceId: req.workspace.workspaceId };
  };

  router.get('/notifications', route(async (req, res) => {
    if (await relayRequest(req, res)) return;
    const found = caller(req, res);
    if (!found) return;
    return res.json({ items: await app.list(found.workspaceId, found.subject) });
  }));

  router.post('/notifications/read-all', route(async (req, res) => {
    if (await relayRequest(req, res)) return;
    const found = caller(req, res);
    if (!found) return;
    await app.markAllRead(found.workspaceId, found.subject);
    return res.json({ ok: true });
  }));

  router.post('/notifications/:notificationId/read', route(async (req, res) => {
    if (await relayRequest(req, res)) return;
    const found = caller(req, res);
    if (!found) return;
    await app.markRead(found.workspaceId, found.subject, req.params.notificationId);
    return res.json({ ok: true });
  }));

  router.post('/notifications/:notificationId/archive', route(async (req, res) => {
    if (await relayRequest(req, res)) return;
    const found = caller(req, res);
    if (!found) return;
    await app.archive(found.workspaceId, found.subject, req.params.notificationId);
    return res.json({ ok: true });
  }));

  return router;
}
