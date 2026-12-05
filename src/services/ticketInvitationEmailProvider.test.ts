import { describe, expect, it, vi } from 'vitest';

import {
  createGmailTicketInvitationEmailProvider, createTicketInvitationEmailProvider, TicketInvitationEmailError,
  TICKET_INVITATION_EMAIL_SUBJECT, TICKET_INVITATION_EMAIL_TEXT,
} from './ticketInvitationEmailProvider.js';

const config = { apiKey: 'test-key', senderEmail: 'onboarding@resend.dev', senderName: 'Alpha',
  testRecipient: 'approved@example.test' };
const gmailConfig = { clientId: 'client-id', clientSecret: 'client-secret', refreshToken: 'refresh-token',
  senderEmail: 'sender@example.test', senderName: 'Alphaexplora' };
const emailId = '2bd5f42c-1a8e-4bd4-afc5-b2a01b055f88';

describe('ticket invitation email provider', () => {
  it('requires existing Resend settings and a fixed recipient for the Resend test sender', () => {
    expect(createTicketInvitationEmailProvider({ ...config, apiKey: '' })).toBeNull();
    expect(createTicketInvitationEmailProvider({ ...config, testRecipient: '' })).toBeNull();
  });

  it('sends only to the configured test recipient with a stable idempotency key', async () => {
    const send = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) =>
      new Response(JSON.stringify({ id: emailId }), { status: 200 }));
    const provider = createTicketInvitationEmailProvider(config, send as typeof fetch)!;
    await provider.send('APPROVED@example.test', 'client-invitation/delivery-1');
    expect(send).toHaveBeenCalledOnce();
    const [url, init] = send.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(new Headers(init?.headers).get('Idempotency-Key')).toBe('client-invitation/delivery-1');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      to: ['approved@example.test'], subject: TICKET_INVITATION_EMAIL_SUBJECT,
      text: TICKET_INVITATION_EMAIL_TEXT,
    });
  });

  it('sends server-authored dynamic activation content through the same guarded Resend transport', async () => {
    const send = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) =>
      new Response(JSON.stringify({ id: emailId }), { status: 200 }));
    const provider = createTicketInvitationEmailProvider(config, send as typeof fetch)!;
    await provider.sendContent('approved@example.test', 'Activate Alpha access', 'One-time link: https://example.test', 'activation-1');
    expect(send).toHaveBeenCalledOnce();
    const init = send.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toMatchObject({
      to: ['approved@example.test'], subject: 'Activate Alpha access', text: 'One-time link: https://example.test',
    });
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('html');
  });

  it('sends the branded HTML part beside the text when one is given', async () => {
    const send = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) =>
      new Response(JSON.stringify({ id: emailId }), { status: 200 }));
    const provider = createTicketInvitationEmailProvider(config, send as typeof fetch)!;
    await provider.sendContent('approved@example.test', 'Activate Alpha access', 'Plain', 'activation-2', '<html>Branded</html>');
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject({ text: 'Plain', html: '<html>Branded</html>' });
    await expect(provider.sendContent('approved@example.test', 'Activate Alpha access', 'Plain', 'activation-3', ' '))
      .rejects.toBeInstanceOf(TicketInvitationEmailError);
  });

  it('refuses a non-test recipient before calling Resend', async () => {
    const send = vi.fn();
    const provider = createTicketInvitationEmailProvider(config, send as typeof fetch)!;
    await expect(provider.send('client@example.test', 'client-invitation/delivery-2'))
      .rejects.toMatchObject({ retryable: false });
    expect(send).not.toHaveBeenCalled();
  });

  it('preflights the recipient restriction without sending email or exposing its address', () => {
    const send = vi.fn();
    const provider = createTicketInvitationEmailProvider(config, send as typeof fetch)!;
    expect(provider.canSendTo!(' APPROVED@example.test ')).toBe(true);
    expect(provider.canSendTo!('client@example.test')).toBe(false);
    expect(provider.canSendTo!('invalid-address')).toBe(false);
    expect(provider).not.toHaveProperty('testRecipient');
    expect(send).not.toHaveBeenCalled();
  });

  it('accepts other valid recipients only when the verified sender has no test restriction', () => {
    const provider = createTicketInvitationEmailProvider({
      ...config, senderEmail: 'support@alpha.example', testRecipient: '',
    }, vi.fn() as typeof fetch)!;
    expect(provider.canSendTo!('client@example.test')).toBe(true);
    expect(provider.canSendTo!('invalid-address')).toBe(false);
  });

  it('retries provider timeouts and concurrent idempotent requests, but not invalid requests', async () => {
    const timeout = createTicketInvitationEmailProvider(config, vi.fn(async () => { throw new Error('network'); }) as typeof fetch)!;
    await expect(timeout.send('approved@example.test', 'key')).rejects.toBeInstanceOf(TicketInvitationEmailError);
    await expect(timeout.send('approved@example.test', 'key')).rejects.toMatchObject({ retryable: true });

    const concurrent = createTicketInvitationEmailProvider(config, vi.fn(async () => new Response(
      JSON.stringify({ name: 'concurrent_idempotent_requests' }), { status: 409 },
    )) as typeof fetch)!;
    await expect(concurrent.send('approved@example.test', 'key')).rejects.toMatchObject({ retryable: true });

    const changed = createTicketInvitationEmailProvider(config, vi.fn(async () => new Response(
      JSON.stringify({ name: 'invalid_idempotent_request' }), { status: 409 },
    )) as typeof fetch)!;
    await expect(changed.send('approved@example.test', 'key')).rejects.toMatchObject({ retryable: false });
  });
});

describe('Gmail client-access email provider', () => {
  it('allows the real inquiry recipient and sends dynamic account-access content through Gmail OAuth', async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'access-token', expires_in: 3600 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'gmail-message-id' }), { status: 200 }));
    const provider = createGmailTicketInvitationEmailProvider(gmailConfig, send)!;
    expect(provider.canSendTo!('Client@example.test')).toBe(true);
    expect(provider.canSendTo!('invalid-address')).toBe(false);
    await provider.sendContent('Client@example.test', 'Activate your account',
      'Verify your email and choose your password: https://example.test/activate', 'activation/workspace/invitation');
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      'https://oauth2.googleapis.com/token', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
    ]);
    const request = JSON.parse(String(send.mock.calls[1][1]?.body)) as { raw: string };
    const message = Buffer.from(request.raw, 'base64url').toString('utf8');
    expect(message).toContain('To: client@example.test');
    expect(Buffer.from(message.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString())
      .toContain('Verify your email and choose your password');
  });

  it('requires all OAuth and sender settings and refuses injected email content', async () => {
    expect(createGmailTicketInvitationEmailProvider({ ...gmailConfig, clientSecret: '' })).toBeNull();
    const send = vi.fn<typeof fetch>();
    const provider = createGmailTicketInvitationEmailProvider(gmailConfig, send)!;
    await expect(provider.sendContent('client@example.test', 'Subject\r\nBcc: attacker@example.test', 'Body', 'key'))
      .rejects.toMatchObject({ retryable: false });
    expect(send).not.toHaveBeenCalled();
  });
});
