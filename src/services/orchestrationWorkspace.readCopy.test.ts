import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeSiblingReadCopies, siblingReadRootsForTask } from './orchestrationWorkspace.js';

/** A frontend task running beside the backend task reads the backend as last accepted, never half-written. */
describe('reading the other repository while its task runs', () => {
  let directory = '';
  afterEach(() => { if (directory) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); directory = ''; });

  function fixture() {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-read-copy-'));
    const web = path.join(directory, 'web');
    const api = path.join(directory, 'api');
    fs.mkdirSync(web);
    execFileSync('git', ['init', '-q', '-b', 'main', api]);
    fs.writeFileSync(path.join(api, 'routes.ts'), 'export const version = 1;\n');
    return { web, api };
  }

  const snapshot = (web: string, api: string, accepted: string, apiRunning: boolean) => ({
    run: {
      repository: 'acme/web', currentTaskId: 'web-ui', parallelTaskIds: apiRunning ? ['api-routes'] : [],
      repositoryWorkspaces: [
        { repository: 'acme/web', branchName: 'b', baseRef: 'main', baseCommit: accepted, worktreePath: web },
        { repository: 'acme/api', branchName: 'b', baseRef: 'main', baseCommit: accepted, worktreePath: api }
      ]
    },
    tasks: [{ id: 'web-ui', repository: 'acme/web' }, { id: 'api-routes', repository: 'acme/api' }],
    attempts: []
  }) as any;

  it('gives a read-only copy at the accepted commit while the other task is writing, and removes it after', async () => {
    const { web, api } = fixture();
    execFileSync('git', ['add', '--all'], { cwd: api });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'accepted'], { cwd: api });
    const accepted = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: api, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(api, 'routes.ts'), 'export const version = 2; // half-written\n');

    const { roots, copies } = await siblingReadRootsForTask(snapshot(web, api, accepted, true), 'acme/web', 'prototype-run-1');
    expect(roots).toHaveLength(1);
    expect(roots[0].dir).not.toBe(fs.realpathSync.native(api));
    expect(fs.readFileSync(path.join(roots[0].dir, 'routes.ts'), 'utf8')).toBe('export const version = 1;\n');

    await removeSiblingReadCopies(copies);
    expect(fs.existsSync(copies[0].dir)).toBe(false);
  });

  it('reads the live working copy when nothing runs there', async () => {
    const { web, api } = fixture();
    execFileSync('git', ['add', '--all'], { cwd: api });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'accepted'], { cwd: api });
    const accepted = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: api, encoding: 'utf8' }).trim();
    const { roots, copies } = await siblingReadRootsForTask(snapshot(web, api, accepted, false), 'acme/web', 'prototype-run-2');
    expect(copies).toEqual([]);
    expect(roots[0].dir).toBe(fs.realpathSync.native(api));
  });
});

