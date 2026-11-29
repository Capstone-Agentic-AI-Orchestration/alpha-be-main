import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Files that running, installing or testing an app leaves behind.
 *
 * Agents may install, start, build and test any app in a build's repositories: a frontend
 * agent can start the API and test its screen against it. That leaves lockfiles, build
 * output and caches in places the task may not change. They are by-products of running
 * something, not work, so Alpha leaves them out of the task's commit instead of refusing the
 * task for touching another agent's area. Recognised by name, so any layout works (apps/api,
 * packages/server, a paired repository) and any package manager.
 */

/** Lockfile name -> the manifest it is generated from, in the same folder. */
const LOCKFILE_MANIFESTS: Record<string, string> = {
  'package-lock.json': 'package.json',
  'npm-shrinkwrap.json': 'package.json',
  'yarn.lock': 'package.json',
  'pnpm-lock.yaml': 'package.json',
  'bun.lock': 'package.json',
  'bun.lockb': 'package.json',
  'poetry.lock': 'pyproject.toml',
  'uv.lock': 'pyproject.toml',
  'Pipfile.lock': 'Pipfile',
  'Cargo.lock': 'Cargo.toml',
  'go.sum': 'go.mod',
  'composer.lock': 'composer.json',
  'Gemfile.lock': 'Gemfile'
};

/** Folders that only ever hold generated output, caches or installed packages. */
const OUTPUT_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.turbo', '.vite', '.parcel-cache',
  '.cache', 'coverage', '.nyc_output', 'target', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox'
]);

export interface PathChange {
  path: string;
  /** git's status letter against the starting commit: A added, M modified, D deleted, T type changed. */
  status: string;
}

/**
 * Whether a change outside a task's paths is a by-product of running something there.
 * A lockfile counts only while its manifest is unchanged: a changed manifest means a real
 * dependency change, which stays a decision for whoever owns that area. Output files count
 * only when new; a file the repository already tracked there is not assumed to be output.
 */
export function isRunByproduct(change: PathChange, changedPaths: ReadonlySet<string>): boolean {
  const normalized = change.path.replace(/\\/g, '/');
  const parts = normalized.split('/');
  const name = parts[parts.length - 1];
  const manifest = LOCKFILE_MANIFESTS[name];
  if (manifest && change.status !== 'D') {
    const manifestPath = [...parts.slice(0, -1), manifest].join('/');
    return !changedPaths.has(manifestPath);
  }
  if (change.status !== 'A') return false;
  if (name.endsWith('.tsbuildinfo')) return true;
  return parts.slice(0, -1).some(part => OUTPUT_DIRS.has(part));
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

function parseNameStatus(output: string): PathChange[] {
  const fields = output.split('\0').filter(Boolean);
  const changes: PathChange[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) changes.push({ status: fields[index][0], path: fields[index + 1] });
  return changes;
}

async function existsAt(cwd: string, commit: string, filePath: string): Promise<boolean> {
  try { await git(cwd, ['cat-file', '-e', commit + ':' + filePath]); return true; } catch { return false; }
}

/** Put one path back as it was at `commit`: restored if it existed there, removed if it did not. */
async function restorePath(cwd: string, commit: string, filePath: string): Promise<void> {
  if (await existsAt(cwd, commit, filePath)) {
    await git(cwd, ['checkout', commit, '--', filePath]);
    return;
  }
  await git(cwd, ['rm', '-q', '--cached', '--ignore-unmatch', '--', filePath]);
  fs.rmSync(path.join(cwd, filePath), { force: true });
}

/**
 * Before Alpha commits a task's work: stage everything, then put back every by-product the
 * task may not change, measured from where the task began (so one an earlier attempt already
 * committed goes too). `allowed` says which paths the task may change. Returns what was left out.
 */
export async function leaveOutRunByproducts(input: {
  cwd: string;
  startCommit: string;
  allowed(filePath: string): boolean;
}): Promise<string[]> {
  await git(input.cwd, ['add', '-A']);
  const changes = parseNameStatus(await git(input.cwd, ['diff', '--cached', '--name-status', '--no-renames', '-z', input.startCommit]));
  const changedPaths = new Set(changes.map(change => change.path));
  const leftOut: string[] = [];
  for (const change of changes) {
    if (input.allowed(change.path) || !isRunByproduct(change, changedPaths)) continue;
    await restorePath(input.cwd, input.startCommit, change.path);
    leftOut.push(change.path);
  }
  return leftOut;
}

/**
 * Another repository of the build that a task only ran or tested: put back by-products that are
 * not committed there, so its own task starts from a clean checkout. Committed work is untouched.
 */
export async function discardUncommittedByproducts(cwd: string): Promise<string[]> {
  const head = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  await git(cwd, ['add', '-A']);
  const changes = parseNameStatus(await git(cwd, ['diff', '--cached', '--name-status', '--no-renames', '-z', head]));
  const changedPaths = new Set(changes.map(change => change.path));
  const discarded: string[] = [];
  for (const change of changes) {
    if (!isRunByproduct(change, changedPaths)) continue;
    await restorePath(cwd, head, change.path);
    discarded.push(change.path);
  }
  // Leave anything real exactly as found: staged by this call only, so unstage it again.
  await git(cwd, ['reset', '-q']);
  return discarded;
}

