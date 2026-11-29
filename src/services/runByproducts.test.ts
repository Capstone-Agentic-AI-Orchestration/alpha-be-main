import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

import { discardUncommittedByproducts, isRunByproduct, leaveOutRunByproducts } from './runByproducts.js';
import { codeTaskAllowsPath } from '../utils/pathScope.js';

const changed = (...paths: string[]) => new Set(paths);

describe('what counts as a by-product of running an app', () => {
  it('treats a lockfile as a by-product only while its manifest is unchanged, in any layout or package manager', () => {
    for (const lock of ['apps/api/package-lock.json', 'packages/server/yarn.lock', 'pnpm-lock.yaml', 'backend/poetry.lock', 'svc/Cargo.lock', 'api/go.sum', 'php/composer.lock', 'web/bun.lock']) {
      expect(isRunByproduct({ path: lock, status: 'A' }, changed(lock))).toBe(true);
    }
    expect(isRunByproduct({ path: 'apps/api/package-lock.json', status: 'M' }, changed('apps/api/package-lock.json'))).toBe(true);
    // A changed manifest is a real dependency change.
    expect(isRunByproduct({ path: 'apps/api/package-lock.json', status: 'M' }, changed('apps/api/package-lock.json', 'apps/api/package.json'))).toBe(false);
    expect(isRunByproduct({ path: 'backend/poetry.lock', status: 'A' }, changed('backend/poetry.lock', 'backend/pyproject.toml'))).toBe(false);
  });

  it('treats new build output and caches as by-products, and source files never', () => {
    for (const output of ['apps/api/dist/index.js', 'server/coverage/lcov.info', 'web/.next/build-manifest.json', 'svc/target/debug/app', 'api/__pycache__/main.cpython-312.pyc', 'apps/web/tsconfig.tsbuildinfo']) {
      expect(isRunByproduct({ path: output, status: 'A' }, changed(output))).toBe(true);
    }
    expect(isRunByproduct({ path: 'apps/api/dist/index.js', status: 'M' }, changed('apps/api/dist/index.js'))).toBe(false);
    for (const source of ['apps/api/src/rooms.ts', 'apps/api/package.json', 'server/routes/build.ts']) {
      expect(isRunByproduct({ path: source, status: 'A' }, changed(source))).toBe(false);
    }
  });
});

const repos: string[] = [];
afterEach(() => { for (const dir of repos.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function repo(files: Record<string, string>): { dir: string; git(...args: string[]): string; write(file: string, content: string): void; commit(message: string): string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-byproducts-'));
  repos.push(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (file: string, content: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), content); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'alpha@example.com');
  git('config', 'user.name', 'Alpha');
  git('config', 'commit.gpgsign', 'false');
  for (const [file, content] of Object.entries(files)) write(file, content);
  const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '--no-verify', '-m', message); return git('rev-parse', 'HEAD').trim(); };
  commit('scaffold');
  return { dir, git, write, commit };
}

const frontendScope = { includePaths: ['apps/web/src/App.tsx'], excludePaths: ['apps/api/**'] };

describe('leaving run by-products out of a task commit', () => {
  it('removes a lockfile an earlier attempt committed in a forbidden app, and keeps the task\'s own work', async () => {
    const r = repo({ 'apps/api/package.json': '{}', 'apps/web/package.json': '{}', 'apps/web/src/App.tsx': 'old' });
    const start = r.git('rev-parse', 'HEAD').trim();
    // Attempt 1 (AHO-106): testing the API created its lockfile, and it was committed.
    r.write('apps/web/src/App.tsx', 'availability');
    r.write('apps/api/package-lock.json', '{"lockfileVersion":3}');
    r.write('apps/web/package-lock.json', '{"lockfileVersion":3}');
    r.commit('attempt 1');
    // Attempt 2 runs the API again.
    r.write('apps/api/dist/index.js', 'built');
    const leftOut = await leaveOutRunByproducts({ cwd: r.dir, startCommit: start, allowed: file => codeTaskAllowsPath(frontendScope, file) });
    expect(leftOut.sort()).toEqual(['apps/api/dist/index.js', 'apps/api/package-lock.json']);
    r.commit('attempt 2');
    const changedFiles = r.git('diff', '--name-only', start, 'HEAD').trim().split('\n').sort();
    // Only the task's own paths remain; its own app's lockfile is allowed and kept.
    expect(changedFiles).toEqual(['apps/web/package-lock.json', 'apps/web/src/App.tsx']);
    expect(fs.existsSync(path.join(r.dir, 'apps/api/package-lock.json'))).toBe(false);
  });

  it('keeps a real edit in a forbidden path for the acceptance gate, and a lockfile whose manifest changed', async () => {
    const r = repo({ 'packages/server/package.json': '{}', 'packages/server/src/rooms.ts': 'old', 'packages/client/src/App.tsx': 'old' });
    const start = r.git('rev-parse', 'HEAD').trim();
    r.write('packages/server/src/rooms.ts', 'new endpoint');
    r.write('packages/server/package.json', '{"dependencies":{"x":"1"}}');
    r.write('packages/server/package-lock.json', '{}');
    const scope = { includePaths: ['packages/client/**'], excludePaths: ['packages/server/**'] };
    const leftOut = await leaveOutRunByproducts({ cwd: r.dir, startCommit: start, allowed: file => codeTaskAllowsPath(scope, file) });
    expect(leftOut).toEqual([]);
    expect(r.git('diff', '--cached', '--name-only', start).trim().split('\n').sort())
      .toEqual(['packages/server/package-lock.json', 'packages/server/package.json', 'packages/server/src/rooms.ts']);
  });

  it('restores a lockfile the repository already had, instead of deleting it', async () => {
    const r = repo({ 'api/package.json': '{}', 'api/package-lock.json': 'original', 'web/App.tsx': 'old' });
    const start = r.git('rev-parse', 'HEAD').trim();
    r.write('api/package-lock.json', 'rewritten by npm install');
    r.write('web/App.tsx', 'new');
    const leftOut = await leaveOutRunByproducts({ cwd: r.dir, startCommit: start, allowed: file => codeTaskAllowsPath({ excludePaths: ['api/**'] }, file) });
    expect(leftOut).toEqual(['api/package-lock.json']);
    expect(fs.readFileSync(path.join(r.dir, 'api/package-lock.json'), 'utf8')).toBe('original');
  });

  it('clears by-products in another repository of the build and leaves its real changes alone', async () => {
    const backend = repo({ 'package.json': '{}', 'src/app.ts': 'old' });
    backend.write('package-lock.json', '{}');
    backend.write('dist/app.js', 'built');
    backend.write('src/app.ts', 'someone is editing this');
    const discarded = await discardUncommittedByproducts(backend.dir);
    expect(discarded.sort()).toEqual(['dist/app.js', 'package-lock.json']);
    expect(fs.existsSync(path.join(backend.dir, 'package-lock.json'))).toBe(false);
    expect(fs.readFileSync(path.join(backend.dir, 'src/app.ts'), 'utf8')).toBe('someone is editing this');
    expect(backend.git('diff', '--cached', '--name-only').trim()).toBe('');
  });
});

