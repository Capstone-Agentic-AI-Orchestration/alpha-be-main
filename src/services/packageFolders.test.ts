import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditablePackageDirs, packageFolderOf, packageFolders, scopePackageFolders, staticPrefix } from './packageFolders.js';
import { repositoryHasDataLayerFor } from './orchestrationPlanner.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-packages-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

describe('the npm packages in a repository', () => {
  it('finds each app of a monorepo and skips dependency, output, test and sample folders', () => {
    const dir = repo({
      'package.json': '{"devDependencies":{"concurrently":"^9"}}',
      'apps/api/package.json': '{"dependencies":{"express":"^5"}}',
      'apps/api/package-lock.json': '{}',
      'apps/web/package.json': '{"dependencies":{"react":"^19"}}',
      'apps/web/node_modules/react/package.json': '{"dependencies":{"x":"1"}}',
      'apps/web/dist/package.json': '{}',
      'tests/fixtures/sample/package.json': '{"dependencies":{"left-pad":"1"}}'
    });
    expect(packageFolders(dir).map(folder => [folder.dir, folder.hasNpmLock, folder.hasDependencies]))
      .toEqual([['', false, true], ['apps/api', true, true], ['apps/web', false, true]]);
    expect(auditablePackageDirs(dir)).toEqual(['', 'apps/api', 'apps/web']);
  });

  it('audits only the root of a single-app repository, and the root when nothing lists dependencies', () => {
    expect(auditablePackageDirs(repo({ 'package.json': '{"dependencies":{"express":"^5"}}', 'src/app.ts': '' }))).toEqual(['']);
    expect(auditablePackageDirs(repo({ 'package.json': '{}' }))).toEqual(['']);
  });

  it('maps a task scope to the app it works in', () => {
    const folders = packageFolders(repo({ 'package.json': '{}', 'apps/api/package.json': '{}', 'apps/web/package.json': '{}' }));
    expect(staticPrefix('apps/api/src/**')).toBe('apps/api/src');
    expect(staticPrefix('**/*.ts')).toBe('');
    expect(packageFolderOf(folders, 'apps/api/src/db/index.ts')?.dir).toBe('apps/api');
    expect(packageFolderOf(folders, 'README.md')?.dir).toBe('');
    expect(scopePackageFolders(folders, ['apps/api/src/**', 'apps/api/package.json']).map(folder => folder.dir)).toEqual(['apps/api']);
  });

  it('sees a monorepo API\'s own data layer, so login work gets no extra Database task (Probe B)', () => {
    const withDb = repo({ 'package.json': '{"devDependencies":{"concurrently":"^9"}}', 'apps/api/package.json': '{"dependencies":{"better-sqlite3":"^11"}}', 'apps/web/package.json': '{}' });
    expect(repositoryHasDataLayerFor(withDb, ['apps/api/src/**'])).toBe(true);
    const dbFolderOnly = repo({ 'package.json': '{}', 'apps/api/package.json': '{"dependencies":{"express":"^5"}}', 'apps/api/src/db/index.ts': '' });
    expect(repositoryHasDataLayerFor(dbFolderOnly, ['apps/api/src/**'])).toBe(true);
    const none = repo({ 'package.json': '{}', 'apps/api/package.json': '{"dependencies":{"express":"^5"}}', 'apps/web/package.json': '{"dependencies":{"dexie":"^4"}}' });
    expect(repositoryHasDataLayerFor(none, ['apps/api/src/**'])).toBe(false);
    // A single-app repository still reads its root, and an unreadable manifest is not assumed empty.
    expect(repositoryHasDataLayerFor(repo({ 'package.json': '{"dependencies":{"pg":"^8"}}' }), ['src/**'])).toBe(true);
    expect(repositoryHasDataLayerFor(repo({ 'package.json': 'not json' }), ['src/**'])).toBe(true);
  });
});

