import { trustCustomHost } from './embeddability.js';
import type { VercelClient, VercelDomain, VercelDomainConfig } from './vercelClient.js';

/**
 * A client's own domain (bought at Z.com, GoDaddy, anywhere) on a frontend's
 * Vercel project, and what it takes to bring it live.
 *
 * Alpha cannot edit the client's DNS: the records live at their registrar.
 * What it can do is attach the domain to the project, read back the exact
 * records Vercel wants, and say how far along the domain is:
 *
 *  - `waiting_dns`: the domain does not point at Vercel yet.
 *  - `verifying`: it points at Vercel, but Vercel still wants the TXT record
 *    proving this project may use it (a domain used on Vercel before).
 *  - `issuing_certificate`: both pass, but HTTPS does not answer yet.
 *  - `live`: the site loads over HTTPS on the domain.
 *
 * Only production carries custom domains; uat and dev keep their own
 * `.vercel.app` addresses.
 */

export type CustomDomainState = 'waiting_dns' | 'verifying' | 'issuing_certificate' | 'live';

export interface DnsRecord {
  type: 'A' | 'CNAME' | 'TXT';
  /** The name as a registrar's DNS screen asks for it, relative to the domain: `@`, `www`, `_vercel`. */
  host: string;
  value: string;
  /** `routing` points the domain at Vercel; `ownership` proves this project may use it. */
  purpose: 'routing' | 'ownership';
}

export interface CustomDomainStatus {
  name: string;
  /** The domain this one forwards visitors to (`www` to the bare domain), or null when it serves the site. */
  redirectsTo: string | null;
  state: CustomDomainState;
  records: DnsRecord[];
}

/** A request Alpha refuses before asking Vercel, or a refusal from Vercel worded for a person. */
export class DomainRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DomainRequestError';
  }
}

/** What Vercel documents when its own recommendation is missing from the answer. */
const VERCEL_DEFAULT_A = '76.76.21.21';
const VERCEL_DEFAULT_CNAME = 'cname.vercel-dns.com';

const DOMAIN_LABEL = /^[a-z0-9-]{1,63}$/;

/** Hosting addresses that belong to a platform, never to a client. */
const PLATFORM_SUFFIXES = ['vercel.app', 'vercel.com', 'onrender.com'];

const HTTPS_TIMEOUT_MS = 5_000;
/** A domain seen serving HTTPS is not asked again for this long; one that is not is asked every time. */
const LIVE_CACHE_MS = 10 * 60_000;
const LIVE_CACHE_MAX_ENTRIES = 500;
const liveUntil = new Map<string, number>();

/**
 * At least two labels of letters, digits and inner hyphens, the last starting
 * with a letter -- so no IP address, port or path gets through.
 */
function isDomainName(name: string): boolean {
  if (name.length < 4 || name.length > 253) return false;
  const labels = name.split('.');
  const topLevel = labels[labels.length - 1];
  return (
    labels.length >= 2 &&
    /^[a-z]/.test(topLevel) &&
    labels.every(label => DOMAIN_LABEL.test(label) && !label.startsWith('-') && !label.endsWith('-'))
  );
}

/**
 * The bare domain out of whatever a person pasted: `https://ClientShop.com/`
 * becomes `clientshop.com`. Refuses anything that is not a domain name, and
 * the platforms' own addresses, which are not the client's to connect.
 */
export function normalizeDomain(input: unknown): string {
  const raw = typeof input === 'string' ? input.trim() : '';
  let url: URL | null = null;
  try {
    // A bare name gets a scheme so the URL parser can read it; a pasted address keeps its own.
    url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    url = null;
  }
  const name = url?.hostname.replace(/\.$/, '') ?? '';
  if (!url || url.port || url.username || !isDomainName(name)) {
    throw new DomainRequestError('Enter a domain name like clientshop.com.');
  }
  if (PLATFORM_SUFFIXES.some(suffix => name === suffix || name.endsWith(`.${suffix}`))) {
    throw new DomainRequestError(`${name} is a hosting address, not a domain the client owns.`);
  }
  return name;
}

/** A domain the client brought: production (no branch), and not one of Vercel's own addresses. */
export function isCustomDomain(domain: VercelDomain): boolean {
  return !domain.gitBranch && !domain.name.endsWith('.vercel.app');
}

/** `www` for `www.clientshop.com` under `clientshop.com`; `@` for the domain itself. */
function relativeHost(name: string, apex: string): string {
  if (name === apex) return '@';
  return name.endsWith(`.${apex}`) ? name.slice(0, -(apex.length + 1)) : name;
}

function bestRanked<T extends { rank: number }>(options: T[] | undefined): T | undefined {
  return [...(options ?? [])].sort((a, b) => a.rank - b.rank)[0];
}

/**
 * The records that point the domain at Vercel: A records for a bare domain
 * (DNS allows no CNAME there), a CNAME for anything under it -- with the
 * values Vercel recommends for this project, which are not the same for
 * every project.
 */
function routingRecords(domain: VercelDomain, config: VercelDomainConfig): DnsRecord[] {
  const apex = domain.apexName ?? domain.name;
  if (domain.name === apex) {
    const addresses = bestRanked(config.recommendedIPv4)?.value ?? [VERCEL_DEFAULT_A];
    return addresses.map(value => ({ type: 'A', host: '@', value, purpose: 'routing' }));
  }
  const target = (bestRanked(config.recommendedCNAME)?.value ?? VERCEL_DEFAULT_CNAME).replace(/\.$/, '');
  return [{ type: 'CNAME', host: relativeHost(domain.name, apex), value: target, purpose: 'routing' }];
}

function ownershipRecords(domain: VercelDomain): DnsRecord[] {
  const apex = domain.apexName ?? domain.name;
  return (domain.verification ?? [])
    .filter(challenge => challenge.type.toUpperCase() === 'TXT')
    .map(challenge => ({ type: 'TXT', host: relativeHost(challenge.domain, apex), value: challenge.value, purpose: 'ownership' }));
}

/**
 * Whether the domain answers over HTTPS. Only asked once Vercel says the
 * domain points at it, so the request goes to Vercel and nowhere a person
 * typed. Any HTTP answer counts -- a redirect or a 404 still proves the
 * certificate is in place; a TLS failure or a timeout does not.
 */
async function servesHttps(host: string): Promise<boolean> {
  const cachedUntil = liveUntil.get(host);
  if (cachedUntil && cachedUntil > Date.now()) return true;
  try {
    await fetch(`https://${host}/`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(HTTPS_TIMEOUT_MS) });
  } catch {
    liveUntil.delete(host);
    return false;
  }
  if (liveUntil.size >= LIVE_CACHE_MAX_ENTRIES) {
    const oldest = liveUntil.keys().next();
    if (!oldest.done) liveUntil.delete(oldest.value);
  }
  liveUntil.set(host, Date.now() + LIVE_CACHE_MS);
  return true;
}

async function readCustomDomain(
  client: VercelClient,
  projectId: string,
  listed: VercelDomain,
  recheckOwnership: boolean
): Promise<CustomDomainStatus> {
  // A failed re-check (a rate limit, a blip) leaves the domain as Vercel last described it.
  let domain = listed;
  if (domain.verified === false && recheckOwnership) {
    domain = (await client.verifyProjectDomain(projectId, domain.name).catch(() => null)) ?? domain;
  }
  // A list entry can leave out the TXT challenge; the single-domain read carries it.
  if (domain.verified === false && !domain.verification) {
    domain = (await client.getProjectDomain(projectId, domain.name).catch(() => null)) ?? domain;
  }
  const config: VercelDomainConfig = await client
    .domainConfig(projectId, domain.name)
    .catch(() => ({ misconfigured: true }));

  let state: CustomDomainState = 'live';
  if (config.misconfigured) state = 'waiting_dns';
  else if (domain.verified === false) state = 'verifying';
  else if (!(await servesHttps(domain.name))) state = 'issuing_certificate';

  // The site itself is on this domain now, so the preview may check it for framing.
  if (state === 'live' && !domain.redirect) trustCustomHost(domain.name);

  return {
    name: domain.name,
    redirectsTo: domain.redirect ?? null,
    state,
    records: [...routingRecords(domain, config), ...ownershipRecords(domain)]
  };
}

/**
 * Where each custom domain among `domains` stands, the domains that serve the
 * site first. `recheckOwnership` asks Vercel to look for a TXT record again
 * rather than reporting what it last saw.
 */
export async function readCustomDomains(
  client: VercelClient,
  projectId: string,
  domains: VercelDomain[],
  options: { recheckOwnership?: boolean } = {}
): Promise<CustomDomainStatus[]> {
  const custom = domains.filter(isCustomDomain);
  const statuses = await Promise.all(
    custom.map(domain => readCustomDomain(client, projectId, domain, options.recheckOwnership ?? false))
  );
  return statuses.sort((a, b) => Number(Boolean(a.redirectsTo)) - Number(Boolean(b.redirectsTo)) || a.name.localeCompare(b.name));
}

/** `https://` addresses of the custom domains that serve the site over HTTPS today. */
export async function liveCustomOrigins(client: VercelClient, projectId: string, domains: VercelDomain[]): Promise<string[]> {
  const serving = domains.filter(domain => !domain.redirect);
  const statuses = await readCustomDomains(client, projectId, serving);
  return statuses.filter(status => status.state === 'live').map(status => `https://${status.name}`);
}
