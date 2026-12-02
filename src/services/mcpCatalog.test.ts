import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * These tests write a real catalog file, so ALPHA_HOME is pointed at a temp
 * directory and the module is re-imported per test — `MCP_CATALOG_PATH` is
 * resolved at import time from `ALPHA_DIR`.
 */
let tmp: string;
let svc: typeof import('./mcpConfigService.js');

const catalogPath = () => path.join(tmp, 'mcp.json');
const readRaw = () => JSON.parse(fs.readFileSync(catalogPath(), 'utf8'));

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-mcpcat-'));
  process.env.ALPHA_HOME = tmp;
  vi.resetModules();
  svc = await import('./mcpConfigService.js');
});

afterEach(() => {
  delete process.env.ALPHA_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('catalog writes', () => {
  it('adds a server and reads it back', () => {
    svc.upsertCatalogServer('my-postgres', { command: 'npx', args: ['-y', 'pg-mcp'] });
    expect(svc.readCatalog()['my-postgres']).toEqual({ command: 'npx', args: ['-y', 'pg-mcp'] });
  });

  it('makes the server grantable', () => {
    svc.upsertCatalogServer('my-postgres', { command: 'npx' });
    expect(Object.keys(svc.availableServers())).toContain('my-postgres');
  });

  /**
   * Replace, not merge: an edit that drops an argument has to actually drop it.
   * A deep merge would keep whatever the previous version declared, so removing
   * a flag would be impossible through the UI.
   */
  it('replaces an entry rather than merging into it', () => {
    svc.upsertCatalogServer('s', { command: 'a', args: ['--one'], env: { T: 'x' } });
    svc.upsertCatalogServer('s', { command: 'b' });
    expect(svc.readCatalog()['s']).toEqual({ command: 'b' });
  });

  it('preserves the seed comment the file carries', () => {
    svc.ensureCatalogSeed();
    svc.upsertCatalogServer('s', { command: 'a' });
    expect(readRaw()._comment).toMatch(/MCP servers on this computer/);
  });

  it('removes a server and reports whether it did', () => {
    svc.upsertCatalogServer('s', { command: 'a' });
    expect(svc.removeCatalogServer('s')).toBe(true);
    expect(svc.readCatalog()['s']).toBeUndefined();
    expect(svc.removeCatalogServer('s')).toBe(false);
  });

  /**
   * `alpha-github` lives in code, not the catalog, so a delete has nothing to
   * remove — the controller turns the false into a 404 explaining that rather
   * than reporting a success that changed nothing.
   */
  it('cannot remove a built-in that was never shadowed', () => {
    expect(svc.removeCatalogServer('alpha-github')).toBe(false);
    expect(Object.keys(svc.availableServers())).toContain('alpha-github');
  });

  /** Alpha's servers carry run-scoped authority; a hand-edited entry must not stand in for one. */
  it('ignores a catalog entry that reuses a built-in name', () => {
    const original = svc.availableServers()['alpha-github'];
    fs.writeFileSync(catalogPath(), JSON.stringify({ mcpServers: { 'alpha-github': { command: 'my-own-build' }, other: { command: 'x' } } }));
    expect(svc.readCatalog()).toEqual({ other: { command: 'x' } });
    expect(svc.availableServers()['alpha-github']).toEqual(original);
  });

  it('replaces a malformed catalog rather than merging into it', () => {
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(catalogPath(), '{ not json', 'utf8');
    svc.upsertCatalogServer('s', { command: 'a' });
    expect(svc.readCatalog()['s']).toEqual({ command: 'a' });
  });

  it('writes the file even when no catalog existed', () => {
    expect(fs.existsSync(catalogPath())).toBe(false);
    svc.upsertCatalogServer('s', { command: 'a' });
    expect(fs.existsSync(catalogPath())).toBe(true);
  });

  it('names the built-ins', () => {
    expect(svc.builtinServerNames()).toEqual(['alpha-github', 'alpha-hosting', 'alpha-project-files']);
  });
});

describe('one catalog for every agent on this computer', () => {
  it('gives an agent with no grants every enabled server, plus only its built-in permissions', () => {
    svc.upsertCatalogServer('playwright', { command: 'npx', args: ['-y', '@playwright/mcp@latest'] });
    svc.upsertCatalogServer('context7', { command: 'npx' });
    expect(svc.effectiveMcpServers([])).toEqual(['playwright', 'context7']);
    // Stale per-agent grants (names nothing defines) are dropped; push/hosting permissions stay.
    expect(svc.effectiveMcpServers(['filesystem', 'alpha-github', 'alpha-project-files'])).toEqual(['alpha-github', 'playwright', 'context7']);
  });

  it('leaves a switched-off server out, and keeps the switch beside the specs', () => {
    svc.upsertCatalogServer('playwright', { command: 'npx' });
    expect(svc.setCatalogServerSettings('playwright', { enabled: false })).toBe(true);
    expect(svc.effectiveMcpServers([])).toEqual([]);
    expect(readRaw().disabled).toEqual(['playwright']);
    expect(readRaw().mcpServers.playwright).toEqual({ command: 'npx' });
    svc.setCatalogServerSettings('playwright', { enabled: true });
    expect(svc.effectiveMcpServers([])).toEqual(['playwright']);
    expect(svc.setCatalogServerSettings('missing', { enabled: false })).toBe(false);
  });

  it('lets Codex and Antigravity use a server\'s action tools only when the person allowed it', () => {
    svc.upsertCatalogServer('allowed', { command: 'node' });
    svc.upsertCatalogServer('gated', { command: 'node' });
    svc.setCatalogServerSettings('allowed', { unattendedWrites: true });
    const r = svc.writeRunMcpConfig('run-unattended', ['allowed', 'gated']);
    expect(r.unattendedWrites).toEqual(['allowed']);
    const codex = svc.codexMcpOverrides(r).join(' ');
    expect(codex).toContain('mcp_servers.allowed.default_tools_approval_mode="approve"');
    expect(codex).toContain('mcp_servers.gated.default_tools_approval_mode="writes"');
    const agy = JSON.parse(fs.readFileSync(r.antigravitySettingsPath!, 'utf8')).mcpServers;
    expect(agy.allowed.trust).toBe(true);
    expect(agy.gated.trust).toBeUndefined();
    svc.cleanupRunMcpConfig('run-unattended');
  });

  it('keeps typed values out of mcp.json and fills them only when the server starts', () => {
    svc.saveCatalogServer('db', { command: 'node', env: { DATABASE_URL: 'postgres://secret', HOME_DIR: '${HOME_DIR}' } });
    svc.saveCatalogServer('remote', { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer token-1' } });
    const raw = fs.readFileSync(catalogPath(), 'utf8');
    expect(raw).not.toContain('postgres://secret');
    expect(raw).not.toContain('token-1');
    expect(readRaw().mcpServers.db.env).toEqual({ DATABASE_URL: '${DATABASE_URL}', HOME_DIR: '${HOME_DIR}' });
    expect(readRaw().mcpServers.remote.headers).toEqual({ Authorization: '${HEADER_AUTHORIZATION}' });

    const r = svc.writeRunMcpConfig('run-secrets', ['db', 'remote'], { HOME_DIR: '/agent/home' });
    const written = JSON.parse(fs.readFileSync(r.configPath!, 'utf8')).mcpServers;
    expect(written.db.env).toEqual({ DATABASE_URL: 'postgres://secret', HOME_DIR: '/agent/home' });
    expect(written.remote.headers).toEqual({ Authorization: 'Bearer token-1' });
    svc.cleanupRunMcpConfig('run-secrets');
  });

  it('lets an agent\'s own value win over the one saved in Settings', () => {
    svc.saveCatalogServer('db', { command: 'node', env: { PROJECT_REF: 'client-a' } });
    const r = svc.writeRunMcpConfig('run-override', ['db'], { PROJECT_REF: 'client-b' });
    expect(JSON.parse(fs.readFileSync(r.configPath!, 'utf8')).mcpServers.db.env).toEqual({ PROJECT_REF: 'client-b' });
    svc.cleanupRunMcpConfig('run-override');
  });

  it('removes a server\'s switches and stored values with it', () => {
    svc.saveCatalogServer('db', { command: 'node', env: { TOKEN: 'abc' } });
    svc.setCatalogServerSettings('db', { enabled: false, unattendedWrites: true, buildAccess: true });
    expect(svc.removeCatalogServer('db')).toBe(true);
    expect(readRaw().disabled).toEqual([]);
    expect(readRaw().unattendedWrites).toEqual([]);
    expect(readRaw().buildAccess).toEqual([]);
    expect(fs.readFileSync(path.join(tmp, 'mcp-secrets.json'), 'utf8')).not.toContain('db');
  });
});

describe('this computer\'s servers in builds', () => {
  beforeEach(() => {
    svc.upsertCatalogServer('docs', { command: 'node' });
    svc.upsertCatalogServer('browser', { command: 'node' });
  });

  it('keeps every build task exactly as before until a server is switched to builds', () => {
    for (const kind of ['database', 'backend', 'frontend', 'mobile', 'review', 'validation', 'audit', 'delivery']) {
      expect(svc.taskMcpServers(kind)).not.toContain('docs');
    }
    expect(svc.taskMcpServers('review')).toEqual(['alpha-task-files', 'alpha-github']);
    expect(svc.buildMcpServers()).toEqual([]);
  });

  it('gives a build server to implementation tasks only, never to review, validation, audit or delivery', () => {
    svc.setCatalogServerSettings('docs', { buildAccess: true });
    expect(svc.buildMcpServers()).toEqual(['docs']);
    for (const kind of ['database', 'backend', 'frontend', 'mobile']) {
      expect(svc.taskMcpServers(kind)).toEqual(['alpha-task-files', 'docs']);
    }
    for (const kind of ['review', 'validation', 'audit', 'delivery']) {
      expect(svc.taskMcpServers(kind)).not.toContain('docs');
    }
    // Switched off, it leaves builds too.
    svc.setCatalogServerSettings('docs', { enabled: false });
    expect(svc.buildMcpServers()).toEqual([]);
  });

  it('puts a catalog server in an Antigravity build home only when its action tools are allowed', () => {
    svc.setCatalogServerSettings('docs', { unattendedWrites: true });
    const scope = { taskId: 't', repository: 'o/r', kind: 'backend', includePaths: ['src/**'], excludePaths: [] } as any;
    const r = svc.writeRunMcpConfig('run-agy-build', ['docs', 'browser'], {}, undefined, 'read', undefined, undefined, undefined, scope);
    const home = JSON.parse(fs.readFileSync(path.join(r.antigravityHome!, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers;
    expect(Object.keys(home)).toEqual(['docs']);
    // Claude and Codex still read the run's mcp.json, which has both.
    expect(r.serverNames).toEqual(['docs', 'browser']);
    svc.cleanupRunMcpConfig('run-agy-build');
  });
});

describe('http transport', () => {
  it('stores and returns a url server unchanged', () => {
    svc.upsertCatalogServer('context7', { type: 'http', url: 'https://mcp.context7.com/mcp' });
    expect(svc.readCatalog()['context7']).toEqual({
      type: 'http',
      url: 'https://mcp.context7.com/mcp'
    });
  });

  it('writes a url server into a run config as-is', () => {
    svc.upsertCatalogServer('context7', { type: 'http', url: 'https://mcp.context7.com/mcp' });
    const r = svc.writeRunMcpConfig('run-http', ['context7']);
    const written = JSON.parse(fs.readFileSync(r.configPath!, 'utf8'));
    expect(written.mcpServers['context7']).toEqual({
      type: 'http',
      url: 'https://mcp.context7.com/mcp'
    });
    svc.cleanupRunMcpConfig('run-http');
  });
});

/**
 * The catalog records intent; the run config records what this machine spawns.
 * Keeping them separate is what lets `~/.alpha/mcp.json` stay portable.
 */
describe('platform resolution', () => {
  const onWindows = process.platform === 'win32';

  it('leaves the catalog holding exactly what was typed', () => {
    svc.upsertCatalogServer('memory', {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory']
    });
    expect(svc.readCatalog()['memory']).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory']
    });
  });

  it.runIf(onWindows)('resolves an npm shim to its .cmd form when spawning', () => {
    svc.upsertCatalogServer('memory', { command: 'npx', args: ['-y', 'pkg'] });
    const r = svc.writeRunMcpConfig('run-shim', ['memory']);
    const written = JSON.parse(fs.readFileSync(r.configPath!, 'utf8'));
    // Measured: bare `npx` reports "failed", `npx.cmd` reports "connected".
    expect(written.mcpServers['memory'].command).toBe('npx.cmd');
    svc.cleanupRunMcpConfig('run-shim');
  });

  it('leaves a command that is not a known shim alone', () => {
    svc.upsertCatalogServer('custom', { command: 'C:\\tools\\my-server.exe' });
    const r = svc.writeRunMcpConfig('run-plain', ['custom']);
    const written = JSON.parse(fs.readFileSync(r.configPath!, 'utf8'));
    expect(written.mcpServers['custom'].command).toBe('C:\\tools\\my-server.exe');
    svc.cleanupRunMcpConfig('run-plain');
  });
});
