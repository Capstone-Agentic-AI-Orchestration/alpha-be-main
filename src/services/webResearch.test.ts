import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { checkedUrl, htmlToText, isBlockedAddress, parseSearchResults, resetWebCallCount, webFetch, MAX_WEB_CALLS_PER_TURN } from './webResearch.js';

afterEach(() => resetWebCallCount());

describe('web research guards', () => {
  it('refuses private, local, link-local, metadata and reserved addresses, and allows public ones', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1']) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '104.16.0.1', '2606:4700::1111']) expect(isBlockedAddress(address), address).toBe(false);
  });

  it('accepts only absolute http(s) URLs without credentials or local names', () => {
    expect(checkedUrl('https://gsap.com/docs/v3/').hostname).toBe('gsap.com');
    for (const bad of ['file:///etc/passwd', 'ftp://example.com/x', 'https://user:pass@example.com/', 'http://localhost:3000/', 'http://printer.local/', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data/', 'not a url', 'https://example.com/' + 'x'.repeat(600)]) {
      expect(() => checkedUrl(bad), bad).toThrow();
    }
  });

  it('never reaches a server on this machine, even one that is listening', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => { hits += 1; res.end('secret'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await expect(webFetch(`http://127.0.0.1:${port}/`)).rejects.toThrow(/not a public address/);
    await expect(webFetch(`http://localhost:${port}/`)).rejects.toThrow(/local name/);
    server.close();
    expect(hits).toBe(0);
  });

  it('stops after the per-turn limit', async () => {
    for (let call = 0; call < MAX_WEB_CALLS_PER_TURN; call += 1) await expect(webFetch('http://127.0.0.1/')).rejects.toThrow(/not a public address/);
    await expect(webFetch('https://example.com/')).rejects.toThrow(/used its \d+ web lookups/);
  });
});

describe('reading pages and search results', () => {
  it('keeps the title and readable text, and drops scripts, styles and markup', () => {
    const text = htmlToText('<html><head><title>ScrollTrigger | GSAP</title><style>body{}</style></head><body><nav>Docs</nav><script>alert(1)</script><h1>ScrollTrigger</h1><p>Create scroll-based animations &amp; pin elements.</p><pre>gsap.to(".box", { x: 500 });</pre></body></html>');
    expect(text.split('\n')).toEqual(['ScrollTrigger | GSAP', 'Docs', 'ScrollTrigger', 'Create scroll-based animations & pin elements.', 'gsap.to(".box", { x: 500 });']);
    expect(text).not.toContain('alert');
  });

  it('reads titles, target URLs and snippets from a results page', () => {
    const html = [
      '<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgsap.com%2Fdocs%2Fv3%2FPlugins%2FScrollTrigger%2F&amp;rut=x">ScrollTrigger | <b>GSAP</b></a>',
      '<a class="result__snippet" href="#">Pin and <b>animate</b> on scroll.</a></div>',
      '<div class="result"><a class="result__a" href="https://motion.dev/docs/react-scroll-animations">Scroll animations | Motion</a></div>'
    ].join('');
    expect(parseSearchResults(html)).toEqual([
      { title: 'ScrollTrigger | GSAP', url: 'https://gsap.com/docs/v3/Plugins/ScrollTrigger/', snippet: 'Pin and animate on scroll.' },
      { title: 'Scroll animations | Motion', url: 'https://motion.dev/docs/react-scroll-animations', snippet: '' }
    ]);
  });
});

