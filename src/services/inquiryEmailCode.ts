import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { renderClientEmail } from './clientEmailLayout.js';

/**
 * Confirming a website inquiry's email with a 6-digit code before the PM sees it.
 * The numbers here are the whole policy; the store enforces them.
 */
export const INQUIRY_CODE_POLICY = {
  /** How long one code works. */
  codeTtlMs: 15 * 60_000,
  /** How long an unconfirmed inquiry can still be confirmed at all. */
  inquiryTtlMs: 24 * 60 * 60_000,
  /** Wrong codes allowed before a new code is needed. */
  maxFailedAttempts: 5,
  /** Codes sent per inquiry, the first included. */
  maxSends: 5,
  /** Times the sender can change the address before confirming. */
  maxEmailChanges: 3,
  /** Minimum wait between two codes. */
  resendWaitMs: 30_000,
} as const;

/** What sends the code email. The client-access Resend provider satisfies it. */
export interface InquiryCodeMailer {
  /** False when the sender is restricted to a test address; such inquiries skip the code. Missing means any address. */
  canSendTo?(recipient: string): boolean;
  sendContent(recipient: string, subject: string, text: string, idempotencyKey: string, html?: string): Promise<void>;
}

export function newInquiryCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function newBrowserToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Keyed hashes, so a database copy alone cannot be used to guess a code or token. */
export function inquiryCodeHashes(key: Uint8Array) {
  return {
    token: (token: string) => createHmac('sha256', key).update(`token:${token}`).digest('hex'),
    code: (intakeId: string, code: string) => createHmac('sha256', key).update(`code:${intakeId}:${code}`).digest('hex'),
  };
}

/** The short reference people read aloud, as on the success screen and in the PM inbox. */
function shortReference(publicReference: string): string {
  return publicReference.slice(0, 'INQ-'.length + 8);
}

export function inquiryCodeEmail(input: {
  code: string; publicReference: string; confirmUrl: string | null; webOrigin?: string | null;
}) {
  const minutes = INQUIRY_CODE_POLICY.codeTtlMs / 60_000;
  const reference = shortReference(input.publicReference);
  return {
    subject: `Your Alphaexplora inquiry code: ${input.code}`,
    ...renderClientEmail({
      preheader: `Enter ${input.code} to send your inquiry to the project manager.`,
      eyebrow: 'Inquiry confirmation',
      heading: 'Confirm your inquiry',
      blocks: [
        { kind: 'paragraph', text: 'Enter this code on the inquiry page to send your inquiry to the project manager.' },
        { kind: 'code', label: 'Your confirmation code', value: input.code,
          text: `Your confirmation code is ${input.code}` },
        { kind: 'facts', rows: [{ label: 'Inquiry', value: reference }, { label: 'Code works for', value: `${minutes} minutes` }],
          text: `Enter it on the inquiry page to send your inquiry (${reference}) to the project manager. The code works for ${minutes} minutes.` },
        ...(input.confirmUrl
          ? [{ kind: 'button' as const, lead: 'Prefer one click? Confirm with this link:', label: 'Confirm my inquiry', url: input.confirmUrl }]
          : []),
      ],
      notes: ['If you did not send an inquiry, ignore this email. Nothing reaches the project manager until the code is entered.'],
    }, input.webOrigin),
  };
}

/** Link back to the web app's confirm page, or null when the app's address is not configured. */
export function inquiryConfirmUrl(webOrigin: string | null, intakeId: string, code: string): string | null {
  if (!webOrigin) return null;
  try {
    const url = new URL('/', webOrigin);
    url.hash = `/inquiry/confirm?${new URLSearchParams({ inquiry: intakeId, code }).toString()}`;
    return url.toString();
  } catch { return null; }
}
