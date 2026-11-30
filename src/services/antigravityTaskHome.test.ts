import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Antigravity build tasks get their own agy home with the run's MCP servers. agy 1.5.20 reads
 * servers only from <home>/.gemini/config/mcp_config.json and ignores the settings file Alpha used
 * to pass, so before this a specialist never saw project_submit_work (Bug 6).
 */
let tmp: string;
let opened: { close(): void }[] = [];

beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-agy-home-')); opened = []; });
afterEach(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  delete process.env.ALPHA_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function load() {
  process.env.ALPHA_HOME = tmp;
  vi.resetModules();
  const sql = await import('./sqliteService.js');
  opened.push(sql.sqliteService);
  return import('./mcpConfigService.js');
}

const taskScope = { taskId: 'web-availability', repository: 'acme/hotel', kind: 'frontend', includePaths: ['apps/web/**'], excludePaths: [], requiredChecks: ['test'], reportOnly: false } as any;

describe('an Antigravity build task\'s own home', () => {
  it('lists exactly the run\'s MCP servers where agy reads them', async () => {
    const mcp = await load();
    const roots = [{ name: 'hotel', repo: 'acme/hotel', dir: tmp }];
    const res = mcp.writeRunMcpConfig('run-agy-1', ['alpha-task-files'], {}, tmp, 'read', undefined, roots, undefined, taskScope);
    expect(res.serverNames).toContain('alpha-task-files');
    expect(res.antigravityHome).toBeDefined();
    const config = JSON.parse(fs.readFileSync(path.join(res.antigravityHome!, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    expect(Object.keys(config.mcpServers)).toEqual(res.serverNames);
    expect(config.mcpServers['alpha-task-files']).toMatchObject({ command: expect.any(String), disabled: false });
    // The home repeats the servers' env, so it is removed with the turn's other config.
    mcp.cleanupRunMcpConfig('run-agy-1');
    expect(fs.existsSync(res.antigravityHome!)).toBe(false);
  });

  it('leaves chat on the shared home, so a conversation can resume', async () => {
    const mcp = await load();
    expect(mcp.writeRunMcpConfig('chat-agy-1', ['alpha-task-files'], {}, tmp).antigravityHome).toBeUndefined();
  });
});

