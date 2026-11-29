import { Router, type Request, type Response } from 'express';
import type { PublicTicketIntakeRequestContext } from '../ticketing/publicIntake.js';
import { PublicTicketIntakeError } from '../ticketing/publicIntake.js';
import { route } from './asyncRoute.js';

type EmailCodeReceipt = { email: string; emailSent: boolean };
export interface TicketCentralIntakePublicApplication {
  submit(input: unknown, request: PublicTicketIntakeRequestContext): Promise<{
    received: true; publicReference: string; confirmation?: { token: string } & EmailCodeReceipt;
  }>;
  /** Present when inquiries confirm their email with a code before reaching the PM. */
  confirm?(input: unknown): Promise<{ confirmed: true; publicReference: string }>;
  resendCode?(input: unknown): Promise<EmailCodeReceipt>;
  changeEmail?(input: unknown): Promise<EmailCodeReceipt>;
}

const REFERENCE = /^INQ-[A-F0-9]{32}$/;

function privateHeaders(res: Response) {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function jsonBody(req: Request): Record<string, unknown> {
  return req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
}

/** Explicit allowlist: a code receipt carries only the address and whether the email went out. */
function codeReceipt(value: EmailCodeReceipt): EmailCodeReceipt {
  if (!value || typeof value.email !== 'string' || !value.email || value.email.length > 254 || typeof value.emailSent !== 'boolean') {
    throw new PublicTicketIntakeError('unavailable');
  }
  return { email: value.email, emailSent: value.emailSent };
}

export function createTicketCentralIntakePublicRouter(
  application: TicketCentralIntakePublicApplication,
  resolveRemoteAddress: (req: Request) => string | null,
  enabled: boolean,
): Router {
  const router = Router({ caseSensitive: true, strict: true });
  router.get('/config', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.json({ enabled });
  });
  router.post('/', route(async (req, res) => {
    privateHeaders(res);
    if (!enabled || !req.is('application/json')) throw new PublicTicketIntakeError('writes_disabled');
    let remoteAddress = '';
    try { remoteAddress = resolveRemoteAddress(req) ?? ''; } catch { /* fail closed */ }
    let result: Awaited<ReturnType<TicketCentralIntakePublicApplication['submit']>>;
    try {
      result = await application.submit(jsonBody(req).inquiry, {
        origin: req.get('Origin') ?? null, remoteAddress,
      });
    } catch (error) {
      if (error instanceof PublicTicketIntakeError) throw error;
      throw new PublicTicketIntakeError('unavailable');
    }
    if (result?.received !== true || typeof result.publicReference !== 'string' || !REFERENCE.test(result.publicReference)) {
      throw new PublicTicketIntakeError('unavailable');
    }
    const pending = result.confirmation;
    if (pending !== undefined && (typeof pending.token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(pending.token))) {
      throw new PublicTicketIntakeError('unavailable');
    }
    return res.status(202).json({ received: true, publicReference: result.publicReference,
      ...(pending ? { confirmation: { token: pending.token, ...codeReceipt(pending) } } : {}) });
  }));

  // Two path segments, so no published inquiry slug (`POST /:slug`) can shadow them.
  const codeRoute = (path: string, handle: (body: unknown) => Promise<unknown>) => router.post(path, route(async (req, res) => {
    privateHeaders(res);
    if (!enabled || !req.is('application/json')) throw new PublicTicketIntakeError('writes_disabled');
    try { return res.json(await handle(jsonBody(req))); }
    catch (error) {
      if (error instanceof PublicTicketIntakeError) throw error;
      throw new PublicTicketIntakeError('unavailable');
    }
  }));
  codeRoute('/confirmation/code', async body => {
    if (!application.confirm) throw new PublicTicketIntakeError('confirmation_unavailable');
    const result = await application.confirm(body);
    if (result?.confirmed !== true || typeof result.publicReference !== 'string' || !REFERENCE.test(result.publicReference)) {
      throw new PublicTicketIntakeError('unavailable');
    }
    return { confirmed: true, publicReference: result.publicReference };
  });
  codeRoute('/confirmation/resend', async body => {
    if (!application.resendCode) throw new PublicTicketIntakeError('confirmation_unavailable');
    return codeReceipt(await application.resendCode(body));
  });
  codeRoute('/confirmation/email', async body => {
    if (!application.changeEmail) throw new PublicTicketIntakeError('confirmation_unavailable');
    return codeReceipt(await application.changeEmail(body));
  });
  return router;
}
