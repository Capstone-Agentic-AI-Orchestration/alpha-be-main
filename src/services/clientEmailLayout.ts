/**
 * The branded layout every client email is sent in: a dark Alphaexplora header,
 * a white card with the message, one violet button, and a muted footer.
 *
 * One description renders both parts of the email, so the plain-text part (what
 * text-only clients, previews and tests read) always says what the HTML says.
 * Everything that goes into the HTML is escaped here; callers pass plain text.
 */

export type ClientEmailBlock =
  /** A paragraph of body copy. */
  | { kind: 'paragraph'; text: string }
  /** A short code shown large in a tinted box. `text` is its plain-text line. */
  | { kind: 'code'; label: string; value: string; text: string }
  /** The one call to action. `lead` introduces it; plain text gets the lead and then the URL on its own line. */
  | { kind: 'button'; label: string; url: string; lead?: string }
  /** A few label/value facts in a quiet panel, e.g. a deadline or a reference. `text` is their plain-text paragraph. */
  | { kind: 'facts'; rows: Array<{ label: string; value: string }>; text: string };

export interface ClientEmail {
  /** Hidden preview line most inboxes show beside the subject. */
  preheader: string;
  /** Small violet label above the heading, e.g. "Client access". */
  eyebrow: string;
  heading: string;
  blocks: ClientEmailBlock[];
  /** Small print under a divider: why the email is safe to ignore, what it does not contain. */
  notes: string[];
}

/** Brand tokens from the web app's default theme (alpha-fe-main/src/shared/theme). */
const C = {
  page: '#EEF0F6',
  card: '#FFFFFF',
  header: '#0D0D11',
  headerGlow: '#1D1536',
  heading: '#1C1F2C',
  body: '#444A5E',
  muted: '#5C6378',
  divider: '#E3E5EE',
  panel: '#F7F8FB',
  action: '#7C3AED',
  link: '#5240BD',
  codeTint: '#F5F0FF',
  codeBorder: '#DDD6FE',
  codeInk: '#4C1D95',
  onAction: '#FFFFFF',
  headerInk: '#F5F3FC',
} as const;

const SANS = "'DM Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "'IBM Plex Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

/** Published by alpha-fe-main at public/email/; PNG because mail clients do not show SVG. */
const LOGO_PATH = '/email/alphaexplora-logo.png';
const LOGO = { width: 164, height: 40 } as const;

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Only absolute http(s) links reach an href. */
function safeUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch { return null; }
}

/** The logo's address on the web app, or null when the app's origin is unknown (the header then shows the name in text). */
export function clientEmailLogoUrl(webOrigin: string | null | undefined): string | null {
  if (!webOrigin) return null;
  try {
    const url = new URL(LOGO_PATH, webOrigin);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch { return null; }
}

export function renderClientEmailText(email: ClientEmail): string {
  const parts = email.blocks.flatMap(block => {
    switch (block.kind) {
      case 'paragraph': return [block.text];
      case 'code': return [block.text];
      case 'facts': return [block.text];
      case 'button': return [...(block.lead ? [block.lead] : []), block.url];
    }
  });
  return [...parts, ...email.notes].join('\n\n');
}

function paragraph(text: string): string {
  return `<p style="margin:0 0 16px;font-family:${SANS};font-size:15px;line-height:24px;color:${C.body};">${escapeHtml(text)}</p>`;
}

function block(item: ClientEmailBlock): string {
  switch (item.kind) {
    case 'paragraph':
      return paragraph(item.text);
    case 'code':
      return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;">
  <tr><td align="center" bgcolor="${C.codeTint}" style="background-color:${C.codeTint};border:1px solid ${C.codeBorder};border-radius:12px;padding:20px 16px;">
    <div style="font-family:${SANS};font-size:12px;line-height:16px;letter-spacing:1px;text-transform:uppercase;color:${C.muted};">${escapeHtml(item.label)}</div>
    <div style="margin-top:8px;font-family:${MONO};font-size:34px;line-height:40px;font-weight:600;letter-spacing:10px;color:${C.codeInk};">${escapeHtml(item.value)}</div>
  </td></tr>
</table>`;
    case 'facts':
      return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
  <tr><td bgcolor="${C.panel}" style="background-color:${C.panel};border-radius:12px;padding:6px 20px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${item.rows.map((row, index) => `
      <tr>
        <td valign="top" style="padding:12px 12px 12px 0;${index ? `border-top:1px solid ${C.divider};` : ''}font-family:${SANS};font-size:13px;line-height:20px;color:${C.muted};white-space:nowrap;">${escapeHtml(row.label)}</td>
        <td valign="top" align="right" style="padding:12px 0;${index ? `border-top:1px solid ${C.divider};` : ''}font-family:${SANS};font-size:13px;line-height:20px;font-weight:600;color:${C.heading};">${escapeHtml(row.value)}</td>
      </tr>`).join('')}
    </table>
  </td></tr>
</table>`;
    case 'button': {
      const url = safeUrl(item.url);
      if (!url) return item.lead ? paragraph(item.lead) : '';
      const href = escapeHtml(url);
      return `${item.lead ? paragraph(item.lead) : ''}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;">
  <tr><td align="center" bgcolor="${C.action}" style="background-color:${C.action};border-radius:10px;">
    <a href="${href}" target="_blank" rel="noopener" style="display:inline-block;padding:14px 28px;font-family:${SANS};font-size:15px;line-height:20px;font-weight:600;color:${C.onAction};text-decoration:none;border-radius:10px;">${escapeHtml(item.label)}</a>
  </td></tr>
</table>
<p style="margin:0 0 24px;font-family:${SANS};font-size:12px;line-height:18px;color:${C.muted};">Button not working? Paste this link into your browser:<br><a href="${href}" target="_blank" rel="noopener" style="color:${C.link};text-decoration:underline;word-break:break-all;">${href}</a></p>`;
    }
  }
}

export function renderClientEmailHtml(email: ClientEmail, webOrigin: string | null | undefined): string {
  const logoUrl = clientEmailLogoUrl(webOrigin);
  const brand = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" width="${LOGO.width}" height="${LOGO.height}" alt="Alphaexplora" style="display:block;border:0;outline:none;width:${LOGO.width}px;height:${LOGO.height}px;font-family:${SANS};font-size:16px;letter-spacing:4px;color:${C.headerInk};">`
    : `<span style="font-family:${SANS};font-size:16px;line-height:24px;letter-spacing:5px;color:${C.headerInk};">ALPHAEXPLORA</span>`;
  const notes = email.notes.map(note => `<p style="margin:0 0 8px;font-family:${SANS};font-size:13px;line-height:20px;color:${C.muted};">${escapeHtml(note)}</p>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(email.heading)}</title>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;600&amp;family=IBM+Plex+Mono:wght@600&amp;display=swap" rel="stylesheet">
<style>
  @media (max-width: 600px) {
    .alpha-gutter { padding-left: 12px !important; padding-right: 12px !important; }
    .alpha-pad { padding-left: 24px !important; padding-right: 24px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:${C.page};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(email.preheader)}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background-color:${C.page};">
  <tr><td align="center" class="alpha-gutter" style="padding:40px 16px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
      <tr><td bgcolor="${C.header}" align="left" class="alpha-pad" style="background-color:${C.header};background-image:linear-gradient(135deg, ${C.headerGlow} 0%, ${C.header} 70%);border-radius:16px 16px 0 0;padding:28px 40px;">
        ${brand}
      </td></tr>
      <tr><td bgcolor="${C.action}" style="background-color:${C.action};height:3px;line-height:3px;font-size:0;">&nbsp;</td></tr>
      <tr><td bgcolor="${C.card}" class="alpha-pad" style="background-color:${C.card};border-radius:0 0 16px 16px;padding:40px 40px 32px;">
        <p style="margin:0 0 8px;font-family:${SANS};font-size:12px;line-height:16px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:${C.action};">${escapeHtml(email.eyebrow)}</p>
        <h1 style="margin:0 0 20px;font-family:${SANS};font-size:24px;line-height:32px;font-weight:600;color:${C.heading};">${escapeHtml(email.heading)}</h1>
        ${email.blocks.map(block).join('\n')}
        ${notes ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-top:1px solid ${C.divider};padding-top:20px;">${notes}</td></tr></table>` : ''}
      </td></tr>
      <tr><td align="center" style="padding:24px 24px 0;">
        <p style="margin:0 0 4px;font-family:${SANS};font-size:12px;line-height:18px;font-weight:600;letter-spacing:2px;color:${C.muted};">ALPHAEXPLORA</p>
        <p style="margin:0;font-family:${SANS};font-size:12px;line-height:18px;color:${C.muted};">Sent by the Alphaexplora client portal.</p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

/** Both parts of a client email, ready for `sendContent`. */
export function renderClientEmail(email: ClientEmail, webOrigin: string | null | undefined): { text: string; html: string } {
  return { text: renderClientEmailText(email), html: renderClientEmailHtml(email, webOrigin) };
}
