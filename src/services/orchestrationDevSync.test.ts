import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { syncBranchWithDev } from './orchestrationDevSync.js';
import { hasConflictMarkers } from './taskAcceptanceService.js';
import type { OrchestrationSnapshot } from './orchestrationStateMachine.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

/** origin (bare) with dev, and a build worktree on its own branch, as a published build leaves them. */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-devsync-'));
  dirs.push(root);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
  const origin = path.join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'dev', origin);
  const seed = path.join(root, 'seed');
  git(root, 'clone', '-q', origin, seed);
  fs.writeFileSync(path.join(seed, 'app.txt'), 'line one\nline two\n');
  fs.writeFileSync(path.join(seed, 'package.json'), '{"scripts":{}}\n');
  git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'base'); git(seed, 'push', '-q', 'origin', 'HEAD:dev');
  const worktree = path.join(root, 'build');
  git(root, 'clone', '-q', origin, worktree);
  git(worktree, 'checkout', '-q', '-b', 'alpha/cart-totals-1234abcd');
  return { root, git, seed, worktree };
}

const snapshotFor = (worktree: string) => ({
  run: { id: 'build', repository: 'acme/shop', repositoryWorkspaces: [{ repository: 'acme/shop', branchName: 'alpha/cart-totals-1234abcd', baseRef: 'origin/dev', baseCommit: '', worktreePath: worktree }] },
  tasks: [], attempts: []
}) as unknown as OrchestrationSnapshot;

function deps(status: 'passed' | 'failed' = 'passed') {
  return {
    ensureWorkspaces: vi.fn(async () => undefined),
    verify: vi.fn(async () => ({ status, commands: [], missingScripts: [], summary: status === 'passed' ? 'Verification passed: npm test.' : 'Verification failed: npm test (exit 1).' })),
    pushBranch: vi.fn(async () => undefined)
  };
}

describe('bringing dev into a published build branch', () => {
  it('merges a dev that moved on, runs the checks, and pushes only then', async () => {
    const { git, seed, worktree } = setup();
    fs.writeFileSync(path.join(worktree, 'cart.txt'), 'totals\n'); git(worktree, 'add', '-A'); git(worktree, 'commit', '-q', '-m', 'build');
    const head = git(worktree, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(seed, 'other.txt'), 'teammate\n'); git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'teammate'); git(seed, 'push', '-q', 'origin', 'HEAD:dev');
    const d = deps();
    const result = await syncBranchWithDev({ snapshot: snapshotFor(worktree), repository: 'acme/shop', branch: 'alpha/cart-totals-1234abcd', head }, d);
    expect(result.kind).toBe('synced');
    expect(fs.readFileSync(path.join(worktree, 'other.txt'), 'utf8')).toContain('teammate');
    expect(d.verify).toHaveBeenCalledWith(expect.objectContaining({ changedPaths: ['cart.txt'] }));
    expect(d.pushBranch).toHaveBeenCalledWith(worktree, 'alpha/cart-totals-1234abcd', 'acme/shop');
    // Already contains dev: nothing to do.
    expect((await syncBranchWithDev({ snapshot: snapshotFor(worktree), repository: 'acme/shop', branch: 'alpha/cart-totals-1234abcd', head: git(worktree, 'rev-parse', 'HEAD') }, deps())).kind).toBe('up_to_date');
  });

  it('pushes nothing and keeps the reviewed commit when the merged checks fail', async () => {
    const { git, seed, worktree } = setup();
    fs.writeFileSync(path.join(worktree, 'cart.txt'), 'totals\n'); git(worktree, 'add', '-A'); git(worktree, 'commit', '-q', '-m', 'build');
    const head = git(worktree, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(seed, 'other.txt'), 'teammate\n'); git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'teammate'); git(seed, 'push', '-q', 'origin', 'HEAD:dev');
    const d = deps('failed');
    const result = await syncBranchWithDev({ snapshot: snapshotFor(worktree), repository: 'acme/shop', branch: 'alpha/cart-totals-1234abcd', head }, d);
    expect(result).toMatchObject({ kind: 'checks_failed', detail: expect.stringContaining('failed') });
    expect(d.pushBranch).not.toHaveBeenCalled();
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('hands conflicts over as a commit with markers and leaves the build branch as reviewed', async () => {
    const { git, seed, worktree } = setup();
    fs.writeFileSync(path.join(worktree, 'app.txt'), 'line one\nbuild version\n'); git(worktree, 'add', '-A'); git(worktree, 'commit', '-q', '-m', 'build');
    const head = git(worktree, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(seed, 'app.txt'), 'line one\nteammate version\n'); git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'teammate'); git(seed, 'push', '-q', 'origin', 'HEAD:dev');
    const d = deps();
    const result = await syncBranchWithDev({ snapshot: snapshotFor(worktree), repository: 'acme/shop', branch: 'alpha/cart-totals-1234abcd', head }, d);
    expect(result).toMatchObject({ kind: 'conflicts', files: ['app.txt'] });
    if (result.kind !== 'conflicts') return;
    const conflicted = git(worktree, 'show', result.conflictCommit + ':app.txt');
    expect(hasConflictMarkers(conflicted)).toBe(true);
    expect(conflicted).toContain('build version');
    expect(conflicted).toContain('teammate version');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(d.pushBranch).not.toHaveBeenCalled();
  });

  it('refuses a working copy that no longer matches the pull request', async () => {
    const { worktree } = setup();
    await expect(syncBranchWithDev({ snapshot: snapshotFor(worktree), repository: 'acme/shop', branch: 'alpha/cart-totals-1234abcd', head: 'f'.repeat(40) }, deps()))
      .rejects.toThrow(/no longer matches/);
  });
});

describe('conflict markers', () => {
  it('finds an unresolved conflict and ignores look-alike text', () => {
    expect(hasConflictMarkers('a\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> dev\nb\n')).toBe(true);
    expect(hasConflictMarkers('const banner = "<<<<<<< not a marker";\n')).toBe(false);
    expect(hasConflictMarkers('resolved\n')).toBe(false);
  });
});

