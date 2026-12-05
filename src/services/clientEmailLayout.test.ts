import { describe, expect, it } from 'vitest';
import { clientEmailLogoUrl, renderClientEmail, type ClientEmail } from './clientEmailLayout.js';
import { inquiryCodeEmail } from './inquiryEmailCode.js';

const email = (overrides: Partial<ClientEmail> = {}): ClientEmail => ({
  preheader: 'Preview line',
  eyebrow: 'Client access',
  heading: 'Activate your client access',
  blocks: [
    { kind: 'paragraph', text: 'First paragraph.' },
    { kind: 'button', label: 'Verify email', url: 'https://app.example.test/#/client/activate?token=a&b=c', lead: 'Use this link:' },
    { kind: 'facts', rows: [{ label: 'Valid until', value: 'Sunday' }], text: 'Valid until Sunday.' },
  ],
  notes: ['Ignore this if unexpected.'],
  ...overrides,
});

describe('client email layout', () => {
  it('keeps the plain-text part in the same order, with the link on its own line', () => {
    const { text } = renderClientEmail(email(), 'https://app.example.test');
    expect(text.split('\n\n')).toEqual([
      'First paragraph.', 'Use this link:', 'https://app.example.test/#/client/activate?token=a&b=c',
      'Valid until Sunday.', 'Ignore this if unexpected.',
    ]);
  });

  it('renders the brand header, a button and the hidden preview line', () => {
    const { html } = renderClientEmail(email(), 'https://app.example.test');
    expect(html).toContain('src="https://app.example.test/email/alphaexplora-logo.png"');
    expect(html).toContain('href="https://app.example.test/#/client/activate?token=a&amp;b=c"');
    expect(html).toContain('>Verify email</a>');
    expect(html).toContain('Preview line');
    expect(html).toContain('#7C3AED');
  });

  it('escapes every piece of copy and drops links that are not http(s)', () => {
    const { html } = renderClientEmail(email({
      heading: '<script>alert(1)</script>',
      blocks: [{ kind: 'button', label: 'Go', url: 'javascript:alert(1)', lead: 'Lead "quoted"' }],
    }), null);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('Lead &quot;quoted&quot;');
  });

  it('falls back to the name in text when the web app origin is unknown or not https', () => {
    expect(clientEmailLogoUrl(null)).toBeNull();
    expect(clientEmailLogoUrl('http://app.example.test')).toBeNull();
    expect(renderClientEmail(email(), null).html).toContain('ALPHAEXPLORA</span>');
  });

  it('shows the inquiry code large and keeps its plain-text sentence', () => {
    const message = inquiryCodeEmail({ code: '581715', publicReference: 'INQ-074D4FFF-1234',
      confirmUrl: 'https://app.example.test/#/inquiry/confirm?inquiry=x&code=581715', webOrigin: 'https://app.example.test' });
    expect(message.subject).toBe('Your Alphaexplora inquiry code: 581715');
    expect(message.text).toContain('Your confirmation code is 581715');
    expect(message.text).toContain('(INQ-074D4FFF)');
    expect(message.html).toContain('>581715</div>');
    expect(message.html).toContain('Confirm my inquiry');
  });
});
