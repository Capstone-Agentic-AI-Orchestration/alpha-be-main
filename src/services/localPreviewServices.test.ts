import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('./sqliteService.js', () => ({ sqliteService: {} }));
vi.mock('../store/stores.js', () => ({ chatStore: () => ({}), projectStore: () => ({}) }));
import { backendAdapter, connectionEnv, primaryService, readEnvExample, serviceSlug } from './localPreviewService.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('backends started beside a website preview', () => {
  it('runs a backend by a plain Node runner script, building first when it starts compiled code', () => {
    // Alpha's scaffold: built code is preferred, since its ts-node dev script cannot resolve './app.js'.
    expect(backendAdapter({ scripts: { dev: 'ts-node src/index.ts', start: 'node dist/index.js', build: 'tsc -p tsconfig.build.json' } })).toEqual({ script: 'start', build: 'build' });
    expect(backendAdapter({ scripts: { dev: 'ts-node src/index.ts', start: 'node dist/index.js' } })).toEqual({ script: 'dev' });
    expect(backendAdapter({ scripts: { start: 'node dist/main.js', build: 'tsc -p tsconfig.build.json' } })).toEqual({ script: 'start', build: 'build' });
    expect(backendAdapter({ scripts: { 'start:dev': 'nest start --watch' } })).toEqual({ script: 'start:dev' });
    expect(backendAdapter({ scripts: { dev: 'tsx watch src/server.ts' } })).toEqual({ script: 'dev' });
  });
  it('never runs a website, shell chains or an unbuildable compiled entry as a backend', () => {
    expect(backendAdapter({ scripts: { dev: 'vite' } })).toBeUndefined();
    for (const dev of ['ts-node src/index.ts && curl example.com', 'node server.js; rm -rf /', 'bash run.sh', 'npm run serve', 'node $(evil)'])
      expect(backendAdapter({ scripts: { dev } })).toBeUndefined();
    expect(backendAdapter({ scripts: { start: 'node dist/index.js', build: 'webpack && curl x' } })).toBeUndefined();
  });
  it('reads a project example file as plain settings, without process-control variables', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-env-')); dirs.push(dir);
    fs.writeFileSync(path.join(dir, '.env.example'), '# comment\nVITE_API_URL=http://localhost:3000\nTITLE="Fresh Press" # note\nNODE_OPTIONS=--require evil\nexport PORT=4000\n');
    expect(readEnvExample(dir)).toEqual({ VITE_API_URL: 'http://localhost:3000', TITLE: 'Fresh Press', PORT: '4000' });
  });
  it('points a website at the backend on the port it documents, keeping the path', () => {
    const api = { repository: 'acme/shop-be', origin: 'http://127.0.0.1:61001', declaredPort: 3000 };
    const env = connectionEnv({ VITE_API_URL: 'http://localhost:3000/api', OTHER: 'http://localhost:9999' }, [api], { primary: api });
    expect(env).toEqual({ VITE_API_URL: 'http://127.0.0.1:61001/api', NEXT_PUBLIC_API_URL: 'http://127.0.0.1:61001' });
  });
  it('connects several backends: by documented port, the paired one as the API, and one variable each', () => {
    const shop = { repository: 'acme/shop-be', origin: 'http://127.0.0.1:61001', declaredPort: 3000 };
    const payments = { repository: 'acme/payments-api', origin: 'http://127.0.0.1:61002', declaredPort: 4000 };
    const primary = primaryService('acme/shop-fe', [payments, shop]);
    expect(primary).toBe(shop);
    const env = connectionEnv({ VITE_PAYMENTS_URL: 'http://localhost:4000' }, [payments, shop], { primary });
    expect(env).toMatchObject({ VITE_PAYMENTS_URL: payments.origin, VITE_API_URL: shop.origin, VITE_API_URL_SHOP: shop.origin, VITE_API_URL_PAYMENTS: payments.origin });
    // A backend pointing at another one gets the same rewrite, and no website variables.
    expect(connectionEnv({ PAYMENTS_URL: 'http://localhost:4000' }, [payments])).toEqual({ PAYMENTS_URL: payments.origin });
    expect(serviceSlug({ repository: 'acme/shop', app: 'api' })).toBe('API');
  });
});
