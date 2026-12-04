import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeDomain, readCustomDomains } from './customDomains.js';
import type { VercelClient, VercelDomain, VercelDomainConfig } from './vercelClient.js';

/**
 * What a client's domain needs and how far along it is, from Vercel's answers.
 * The Vercel client is faked; the HTTPS check is the global `fetch`, stubbed.
 */

function fakeClient(configs: Record<string, VercelDomainConfig>, details: Record<string, VercelDomain> = {}): VercelClient {
  return {
    domainConfig: vi.fn(async (_projectId: string, name: string) => configs[name] ?? { misconfigured: true }),
    getProjectDomain: vi.fn(async (_projectId: string, name: string) => details[name] ?? null),
    verifyProjectDomain: vi.fn(async () => null)
  } as unknown as VercelClient;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('normalizeDomain', () => {
  it('takes the bare domain out of a pasted address', () => {
    expect(normalizeDomain('  https://Shop.ClientShop.com.ph/about?x=1 ')).toBe('shop.clientshop.com.ph');
  });

  it.each(['localhost', '127.0.0.1', 'clientshop.com:8080', 'client shop.com', '', 42])('refuses %s', input => {
    expect(() => normalizeDomain(input)).toThrow('Enter a domain name');
  });

  it.each(['shop-fe.vercel.app', 'vercel.app', 'api.onrender.com'])('refuses the hosting address %s', input => {
    expect(() => normalizeDomain(input)).toThrow('hosting address');
  });
});

describe('readCustomDomains', () => {
  it('uses the records Vercel recommends for this project, and skips Vercel’s own addresses', async () => {
    const client = fakeClient({
      'clientshop.com': { misconfigured: true, recommendedIPv4: [{ rank: 2, value: ['76.76.21.21'] }, { rank: 1, value: ['216.198.79.1'] }] },
      'www.clientshop.com': { misconfigured: true, recommendedCNAME: [{ rank: 1, value: 'd1d4fc829fe7bc7c.vercel-dns-017.com.' }] }
    });

    const domains = await readCustomDomains(client, 'proj-1', [
      { name: 'shop-fe.vercel.app' },
      { name: 'shop-fe-uat.vercel.app', gitBranch: 'uat' },
      { name: 'www.clientshop.com', apexName: 'clientshop.com', redirect: 'clientshop.com', verified: true },
      { name: 'clientshop.com', apexName: 'clientshop.com', verified: true }
    ]);

    expect(domains.map(domain => [domain.name, domain.records])).toEqual([
      ['clientshop.com', [{ type: 'A', host: '@', value: '216.198.79.1', purpose: 'routing' }]],
      ['www.clientshop.com', [{ type: 'CNAME', host: 'www', value: 'd1d4fc829fe7bc7c.vercel-dns-017.com', purpose: 'routing' }]]
    ]);
  });

  it('asks for the ownership record while Vercel has not verified the domain', async () => {
    const client = fakeClient(
      { 'clientshop.com': { misconfigured: false } },
      {
        'clientshop.com': {
          name: 'clientshop.com',
          apexName: 'clientshop.com',
          verified: false,
          verification: [{ type: 'TXT', domain: '_vercel.clientshop.com', value: 'vc-domain-verify=clientshop.com,abc' }]
        }
      }
    );

    const [domain] = await readCustomDomains(client, 'proj-1', [{ name: 'clientshop.com', apexName: 'clientshop.com', verified: false }]);

    expect(domain.state).toBe('verifying');
    expect(domain.records).toContainEqual({ type: 'TXT', host: '_vercel', value: 'vc-domain-verify=clientshop.com,abc', purpose: 'ownership' });
  });

  it('is live once the domain points at Vercel and answers over HTTPS', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 308, headers: { location: '/home' } }));
    vi.stubGlobal('fetch', fetchMock);
    const client = fakeClient({ 'live.example.com': { misconfigured: false } });

    const [domain] = await readCustomDomains(client, 'proj-1', [{ name: 'live.example.com', apexName: 'example.com', verified: true }]);

    expect(domain.state).toBe('live');
    expect(fetchMock).toHaveBeenCalledWith('https://live.example.com/', expect.objectContaining({ method: 'HEAD', redirect: 'manual' }));
  });

  it('never makes a request to a domain whose DNS does not point at Vercel', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const [domain] = await readCustomDomains(fakeClient({}), 'proj-1', [{ name: 'elsewhere.example.com', apexName: 'example.com', verified: true }]);

    expect(domain.state).toBe('waiting_dns');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
