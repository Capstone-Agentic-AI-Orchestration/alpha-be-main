import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { packageDirsOutsideRootChecks } from './verificationService.js';
import { buildReactAppSpec, scaffoldStarterTestTitles } from './scaffoldStarterTests.js';
import { testFileWeakeningDetail } from './testWeakening.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-app-checks-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

const monorepoRoot = JSON.stringify({ scripts: {
  postinstall: 'npm install --prefix apps/api && npm install --prefix apps/web',
  test: 'npm run test --prefix apps/api && npm run test --prefix apps/web',
  build: 'npm run build --prefix apps/api && npm run build --prefix apps/web'
} });

describe('checks reach every app a change touched (Bug 7)', () => {
  it('runs a new app the root scripts never run, and leaves the apps they do run to them', () => {
    const dir = repo({ 'package.json': monorepoRoot, 'apps/api/package.json': '{}', 'apps/web/package.json': '{}',
      'apps/mobile/package.json': '{"scripts":{"test":"jest"}}', 'apps/mobile/src/CheckIn.tsx': '' });
    expect(packageDirsOutsideRootChecks(dir, ['apps/mobile/src/CheckIn.tsx', 'apps/mobile/package.json', 'apps/api/src/rooms.ts']))
      .toEqual({ run: ['apps/mobile'], withoutManifest: [] });
    expect(packageDirsOutsideRootChecks(dir, ['apps/web/src/App.tsx', 'README.md'])).toEqual({ run: [], withoutManifest: [] });
  });

  it('reports an app folder with no package.json as uncovered instead of passing it', () => {
    const dir = repo({ 'package.json': monorepoRoot, 'apps/api/package.json': '{}', 'apps/web/package.json': '{}', 'apps/mobile/src/CheckIn.tsx': '' });
    expect(packageDirsOutsideRootChecks(dir, ['apps/mobile/src/CheckIn.tsx'])).toEqual({ run: [], withoutManifest: ['apps/mobile'] });
  });

  it('leaves single-app repositories, workspaces and paired repositories to the root checks', () => {
    expect(packageDirsOutsideRootChecks(repo({ 'package.json': '{"scripts":{"test":"vitest"}}', 'src/app.ts': '' }), ['src/app.ts'])).toEqual({ run: [], withoutManifest: [] });
    const workspaces = repo({ 'package.json': '{"workspaces":["apps/*"],"scripts":{"test":"npm test -ws"}}', 'apps/mobile/package.json': '{}' });
    expect(packageDirsOutsideRootChecks(workspaces, ['apps/mobile/src/a.ts'])).toEqual({ run: [], withoutManifest: [] });
    // A folder name inside a longer one is not a match: apps/web does not reach apps/web-admin.
    const prefixed = repo({ 'package.json': monorepoRoot, 'apps/web/package.json': '{}', 'apps/web-admin/package.json': '{}' });
    expect(packageDirsOutsideRootChecks(prefixed, ['apps/web-admin/src/a.ts']).run).toEqual(['apps/web-admin']);
  });
});

describe('Alpha\'s placeholder tests can be replaced (Probe C)', () => {
  const starter = buildReactAppSpec('hotel-reservation-web', '../../src/App');
  const replaced = "import { renderToString } from 'react-dom/server';\nimport { App } from '../../src/App';\n\ndescribe('App', () => {\n  it('lists available rooms', () => {\n    expect(renderToString(<App />)).toContain('Available');\n  });\n});\n";

  it('recognises the untouched starter spec for any project name and line endings', () => {
    expect(scaffoldStarterTestTitles(starter)).toEqual(['renders the default title', 'renders a custom title']);
    expect(scaffoldStarterTestTitles(starter.replace(/\n/g, '\r\n'))).toHaveLength(2);
    expect(scaffoldStarterTestTitles(starter.replace("toContain('custom')", "toContain('Custom')"))).toEqual([]);
    expect(scaffoldStarterTestTitles(replaced)).toEqual([]);
  });

  it('lets a task replace the untouched starter, and still protects an edited copy', () => {
    const file = 'apps/web/tests/unit/App.spec.tsx';
    expect(testFileWeakeningDetail(file, starter, replaced)?.reason).toMatch(/removed test cases|replaced test cases/);
    expect(testFileWeakeningDetail(file, starter, replaced, scaffoldStarterTestTitles(starter))).toBeUndefined();
    const edited = starter.replace("describe('App', () => {", "describe('App', () => {\n  it('shows the logo', () => {\n    expect(renderToString(<App />)).toContain('logo');\n  });\n");
    expect(testFileWeakeningDetail(file, edited, replaced, scaffoldStarterTestTitles(edited))).toBeDefined();
  });
});

