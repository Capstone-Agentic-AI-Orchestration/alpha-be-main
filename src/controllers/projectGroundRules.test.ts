import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Ground rules reach every specialist in full, so an edit over the limit is refused while it is being made. */
let tmp: string;
let opened: { close(): void }[] = [];

async function startApi() {
  process.env.ALPHA_HOME = tmp;
  vi.resetModules();
  const admin = { login: 'octocat', source: 'github', role: 'admin', access: 'granted', github: 'ok', teams: [] };
  vi.doMock('../services/identityService.js', async () => ({
    ...await vi.importActual<typeof import('../services/identityService.js')>('../services/identityService.js'),
    currentIdentity: async () => admin,
    knownIdentity: () => admin
  }));
  const sql = await import('../services/sqliteService.js');
  const { dataRouter } = await import('./dataController.js');
  const { workspaceContext } = await import('./workspaceContext.js');
  opened.push(sql.sqliteService, (await import('../services/workspaceRegistry.js')).workspaceRegistry);
  const app = express();
  app.use(express.json());
  app.use('/api', workspaceContext);
  app.use('/api', dataRouter);
  return { svc: sql.sqliteService as any, app };
}

async function put(app: express.Express, url: string, body: unknown) {
  const { createServer } = await import('node:http');
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch('http://127.0.0.1:' + port + url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-ground-rules-')); });
afterEach(() => {
  for (const handle of opened) { try { handle.close(); } catch { /* already closed */ } }
  opened = [];
  vi.doUnmock('../services/identityService.js');
  delete process.env.ALPHA_HOME;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('PUT /projects/:id ground rules', () => {
  it('refuses rules over the limit with the exact overage, and keeps the saved rules', async () => {
    const { app, svc } = await startApi();
    svc.createProject({ id: 'p1', name: 'Demo', key: 'DEMO', description: 'Keep it accessible.' });

    const res = await put(app, '/api/projects/p1', { description: 'x'.repeat(8_050) });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('shorten them by 50');
    expect(svc.getProjects().find((project: any) => project.id === 'p1').description).toBe('Keep it accessible.');
  });

  it('still saves other edits to a project whose older rules are already long', async () => {
    const { app, svc } = await startApi();
    svc.createProject({ id: 'p1', name: 'Demo', key: 'DEMO', description: 'x'.repeat(9_000) });

    const res = await put(app, '/api/projects/p1', { name: 'Renamed' });

    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Renamed');
  });
});

