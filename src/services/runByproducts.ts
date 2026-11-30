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

/**
 * A lockfile the change created next to a manifest it did not touch: what an install leaves when
 * the repository had none, not a dependency decision. Kept only where the task names that exact
 * file in its scope (a deliberate "add the lockfile" task); otherwise a UI task would commit
 * thousands of generated lines for an app whose dependencies it never changed.
 */
export function isUnrequestedNewLockfile(change: PathChange, changedPaths: ReadonlySet<string>): boolean {
  const name = change.path.replace(/\\/g, '/').split('/').pop() ?? '';
  return change.status === 'A' && name in LOCKFILE_MANIFESTS && isRunByproduct(change, changedPaths);
}

/** What a task may keep: its allowed paths, minus new lockfiles it did not ask for by name. */
export interface ByproductRules {
  allowed(filePath: string): boolean;
  /** Whether the task's scope names this exact file (no wildcard). */
  namedInScope?(filePath: string): boolean;
}

function shouldRemove(change: PathChange, changedPaths: ReadonlySet<string>, rules?: ByproductRules): boolean {
  if (!isRunByproduct(change, changedPaths)) return false;
  if (!rules) return true;
  if (isUnrequestedNewLockfile(change, changedPaths) && !rules.namedInScope?.(change.path)) return true;
  return !rules.allowed(change.path);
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
  namedInScope?(filePath: string): boolean;
}): Promise<string[]> {
  await git(input.cwd, ['add', '-A']);
  const changes = parseNameStatus(await git(input.cwd, ['diff', '--cached', '--name-status', '--no-renames', '-z', input.startCommit]));
  const changedPaths = new Set(changes.map(change => change.path));
  const leftOut: string[] = [];
  for (const change of changes) {
    if (!shouldRemove(change, changedPaths, input)) continue;
    await restorePath(input.cwd, input.startCommit, change.path);
    leftOut.push(change.path);
  }
  return leftOut;
}

/**
 * Put back by-products that are not committed, so the checkout matches its last commit again.
 * Committed work and real uncommitted edits are untouched. Without `rules` every by-product goes
 * (another repository a task only ran or tested, or a build checkpoint where everything accepted is
 * already committed); with them, a stopped task keeps what it may change.
 */
export async function discardUncommittedByproducts(cwd: string, rules?: ByproductRules): Promise<string[]> {
  const head = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  await git(cwd, ['add', '-A']);
  const changes = parseNameStatus(await git(cwd, ['diff', '--cached', '--name-status', '--no-renames', '-z', head]));
  const changedPaths = new Set(changes.map(change => change.path));
  const discarded: string[] = [];
  for (const change of changes) {
    if (!shouldRemove(change, changedPaths, rules)) continue;
    await restorePath(cwd, head, change.path);
    discarded.push(change.path);
  }
  // Leave anything real exactly as found: staged by this call only, so unstage it again.
  await git(cwd, ['reset', '-q']);
  return discarded;
}

/**
 * Before a build checks that a checkpoint is clean (final checks, approval, publishing, milestone
 * planning): clear what installing, building or testing left there. Everything accepted is
 * committed by then, so an uncommitted by-product is never work. Never throws: when cleanup fails
 * the clean check that follows still reports the folder as changed.
 */
export async function clearCheckpointByproducts(cwd: string): Promise<string[]> {
  try {
    return await discardUncommittedByproducts(cwd);
  } catch {
    return [];
  }
}

/** Every path changed since `commit`: committed, staged, unstaged and new untracked files. */
export async function changedPathsSince(cwd: string, commit: string): Promise<string[]> {
  const tracked = (await git(cwd, ['diff', '--name-only', '--no-renames', '-z', commit])).split('\0').filter(Boolean);
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  return [...new Set([...tracked, ...untracked])];
}

/**
 * What a task itself changed since `commit`, leaving out what installing or running its apps left
 * behind (isRunByproduct): a monorepo install creates each app's lockfile when the repository has
 * none, and those must not make a frontend change look like an API change too.
 */
export async function workChangedSince(cwd: string, commit: string): Promise<string[]> {
  const tracked = parseNameStatus(await git(cwd, ['diff', '--name-status', '--no-renames', '-z', commit]));
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)
    .map(filePath => ({ status: 'A', path: filePath }));
  const changes = [...tracked, ...untracked];
  const changed = new Set(changes.map(change => change.path));
  return [...new Set(changes.filter(change => !isRunByproduct(change, changed)).map(change => change.path))];
}

const GENERATED_LOCKFILES = 'generated-lockfiles.json';

/** Note a lockfile a task generated on purpose (project_generate_lockfile), in that run's folder. */
export function recordGeneratedLockfile(runDir: string, filePath: string): void {
  try {
    const file = path.join(runDir, GENERATED_LOCKFILES);
    const known = generatedLockfiles([runDir]);
    known.add(filePath.replace(/\\/g, '/'));
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify([...known]), 'utf8');
  } catch {
    // Losing the note only means the lockfile must be named in the task's scope to be kept.
  }
}

/** Every lockfile these runs generated on purpose. */
export function generatedLockfiles(runDirs: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const dir of runDirs) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, GENERATED_LOCKFILES), 'utf8'));
      if (Array.isArray(parsed)) for (const item of parsed) if (typeof item === 'string') found.add(item);
    } catch {
      // No note for this run.
    }
  }
  return found;
}

