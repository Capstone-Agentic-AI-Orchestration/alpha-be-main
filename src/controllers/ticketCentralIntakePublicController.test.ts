import { describe, expect, it } from 'vitest';
import { PublicTicketIntakeError } from '../ticketing/publicIntake.js';
import { createTicketCentralIntakePublicRouter, type TicketCentralIntakePublicApplication } from './ticketCentralIntakePublicController.js';

const reference = `INQ-${'A'.repeat(32)}`;

function call(application: TicketCentralIntakePublicApplication, path: string, body: unknown) {
  const router = createTicketCentralIntakePublicRouter(application, () => '192.0.2.10', true);
  const handler = (router as any).stack.find((layer: any) => layer.route?.path === path && layer.route.methods.post).route.stack[0].handle;
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const res = {
      statusCode: 200,
      setHeader() { /* headers are not under test */ },
      status(status: number) { this.statusCode = status; return this; },
      json(payload: unknown) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    const req = { body, is: () => true, get: () => 'https://alpha.example.test', socket: {} };
    handler(req, res, (error: unknown) => (error ? reject(error) : resolve({ status: 0, body: null })));
  });
}

describe('public inquiry email-code routes', () => {
  const base: TicketCentralIntakePublicApplication = { async submit() { return { received: true, publicReference: reference }; } };

  it('returns the browser token and only the code receipt fields after a submission', async () => {
    const result = await call({ async submit() {
      return { received: true, publicReference: reference,
        confirmation: { token: 't'.repeat(43), email: 'a@example.test', emailSent: true, extra: 'dropped' } as never };
    } }, '/', { inquiry: {} });
    expect(result).toEqual({ status: 202, body: { received: true, publicReference: reference,
      confirmation: { token: 't'.repeat(43), email: 'a@example.test', emailSent: true } } });
  });

  it('confirms, resends and changes the email through their own routes', async () => {
    const application: TicketCentralIntakePublicApplication = { ...base,
      async confirm() { return { confirmed: true, publicReference: reference }; },
      async resendCode() { return { email: 'a@example.test', emailSent: true }; },
      async changeEmail() { return { email: 'b@example.test', emailSent: false }; },
    };
    await expect(call(application, '/confirmation/code', {})).resolves.toEqual({ status: 200, body: { confirmed: true, publicReference: reference } });
    await expect(call(application, '/confirmation/resend', {})).resolves.toEqual({ status: 200, body: { email: 'a@example.test', emailSent: true } });
    await expect(call(application, '/confirmation/email', {})).resolves.toEqual({ status: 200, body: { email: 'b@example.test', emailSent: false } });
  });

  it('says confirmation is unavailable where the server has no code flow', async () => {
    await expect(call(base, '/confirmation/code', {})).rejects.toBeInstanceOf(PublicTicketIntakeError);
    await expect(call(base, '/confirmation/code', {})).rejects.toMatchObject({ code: 'confirmation_unavailable' });
  });
});
