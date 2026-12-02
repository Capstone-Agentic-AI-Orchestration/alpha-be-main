import fs from 'node:fs';
import path from 'node:path';
import { processManager } from './processManager.js';
import { ALPHA_MAX_CONCURRENT_TASKS } from '../config/env.js';
import { agentCredentialEnv } from './gitCredentialIsolation.js';
import { discoverVerificationCommands, readManifest, packageManagerFor, packageManagerBinary, hasScript, verificationScriptProblem, VERIFICATION_TIMEOUT_MS, type PackageManifest, type VerificationCommand } from './repositoryExecution.js';
import { packageFolderOf, packageFolders } from './packageFolders.js';
import { detachLinkedDependencies, forgetInstall, installInputs, installIsCurrent, recordInstall } from './installStamp.js';
export { discoverVerificationCommands, type VerificationCommand } from './repositoryExecution.js';

/**
 * Commands Alpha is willing to discover from a repository's package manifest.
 *
 * The command is still authored by the repository owner, but the script name
 * is passed as an argument to the package manager rather than through a shell.
 * That keeps issue text and package metadata from becoming shell syntax.
 */
const MAX_OUTPUT_CHARS = 12_000;
/** Install errors that mean the cached package listings are out of date, not that the lockfile is wrong. */
const STALE_METADATA = /\bETARGET\b|notarget|No matching version found|ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_META_FETCH/i;

export type VerificationStatus = 'passed' | 'failed' | 'skipped' | 'cancelled';

export interface VerificationCommandResult {
  command: VerificationCommand;
  exitCode: number | null;
  signal: string | null;
  output: string;
  /** The dependencies were unchanged since the last install, so the install did not run. */
  skipped?: true;
}

export interface VerificationResult {
  status: VerificationStatus;
  commands: VerificationCommandResult[];
  /** Dependency preparation is reported separately from the repository's checks. */
  preparation?: VerificationCommandResult;
  /** Requested scripts missing from the repository manifest, never treated as passed. */
  missingScripts: string[];
  /** A safety preflight declined to start checks; this is distinct from a command failing. */
  refusal?: { code: 'bounded_script_policy'; phase: 'preflight'; message: string; scripts: string[] };
  /** The agent's own checks on exactly these files, reused instead of run again (taskCheckRecord). */
  reusedAgentChecks?: true;
  summary: string;
}

/**
 * Planning and read-only report tasks must not be blocked by an unrelated
 * repository test suite. They do not own implementation files, so implicit
 * discovery of `test`, `typecheck`, or `lint` is both noisy and impossible for
 * the assigned specialist to repair. An explicitly assigned check still wins.
 */
const REPORT_ONLY_TASK_KINDS = new Set(['requirements', 'architecture', 'audit', 'review', 'delivery']);

export function shouldRunRepositoryVerification(
  taskKind?: string,
  requiredScripts: readonly string[] = []
): boolean {
  if (requiredScripts.length > 0) return true;
  return !taskKind || !REPORT_ONLY_TASK_KINDS.has(taskKind);
}

function dependencyInstallCommand(cwd: string, manifest: PackageManifest): VerificationCommand | undefined {
  const hasDependencies = [manifest.dependencies, manifest.devDependencies].some(value =>
    Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length)
  );
  if (!hasDependencies) return undefined;

  const manager = packageManagerFor(cwd, manifest);
  const hasLock = manager === 'npm'
    ? fs.existsSync(path.join(cwd, 'package-lock.json')) || fs.existsSync(path.join(cwd, 'npm-shrinkwrap.json'))
    : manager === 'pnpm'
      ? fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))
      : manager === 'yarn'
        ? fs.existsSync(path.join(cwd, 'yarn.lock'))
        : fs.existsSync(path.join(cwd, 'bun.lock')) || fs.existsSync(path.join(cwd, 'bun.lockb'));

  const yarnVersion = typeof manifest.packageManager === 'string' && manifest.packageManager.startsWith('yarn@')
    ? Number.parseInt(manifest.packageManager.slice('yarn@'.length).split('.')[0], 10)
    : 1;
  const args = manager === 'npm'
    ? hasLock ? ['ci', '--no-audit', '--no-fund', '--prefer-offline'] : ['install', '--no-audit', '--no-fund', '--package-lock=false', '--prefer-offline']
    : manager === 'pnpm'
      ? ['install', ...(hasLock ? ['--frozen-lockfile'] : []), '--prefer-offline']
      : manager === 'yarn'
        ? ['install', ...(hasLock ? [yarnVersion >= 2 ? '--immutable' : '--frozen-lockfile'] : [])]
        : ['install', ...(hasLock ? ['--frozen-lockfile'] : [])];

  return {
    script: 'dependency-install',
    bin: packageManagerBinary(manager),
    args,
    display: `${manager} ${args.join(' ')}`
  };
}

function appendOutput(current: string, chunk: Buffer | string): string {
  const next = current + chunk.toString();
  if (next.length <= MAX_OUTPUT_CHARS) return next;
  return `${next.slice(0, MAX_OUTPUT_CHARS)}\n[output truncated by Alpha]`;
}

function runCommand(
  runId: string,
  cwd: string,
  command: VerificationCommand
): Promise<VerificationCommandResult> {
  return new Promise(resolve => {
    let output = '';
    let settled = false;

    const finish = (exitCode: number | null, signal: string | null, extra = '') => {
      if (settled) return;
      settled = true;
      output = appendOutput(output, extra);
      resolve({ command, exitCode, signal, output: output.trim() });
    };

    try {
      const child = processManager.spawnProcess({
        runId,
        bin: command.bin,
        args: command.args,
        cwd,
        /**
         * Verification runs the project's own scripts (npm ci, test, build), so
         * it gets the same GitHub isolation as an agent's shell. A project with
         * a private git dependency needs ALPHA_ALLOW_AGENT_GIT_CREDENTIALS=1.
         */
        env: { CI: 'true', ...agentCredentialEnv() },
        timeoutMs: VERIFICATION_TIMEOUT_MS,
        onStdout: chunk => { output = appendOutput(output, chunk); },
        onStderr: chunk => { output = appendOutput(output, chunk); },
        onExit: (exitCode, signal, terminationReason) => {
          if (terminationReason === 'cancelled') {
            finish(null, signal, 'Verification process cancelled by the user.');
          } else if (terminationReason) {
            finish(null, signal, terminationReason === 'timeout' ? 'Verification timed out; the managed process was stopped.' : 'Verification process failed: ' + terminationReason);
          } else {
            finish(exitCode, signal);
          }
        }
      });

      // A missing package-manager executable emits `error` before an exit
      // callback on some Node versions. Resolve it as a failed verification
      // instead of leaving the run in a permanent "running" state.
      child.once('error', error => finish(null, null, `Process error: ${error.message}`));
    } catch (error) {
      finish(null, null, `Could not start ${command.display}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

function resultSummary(results: VerificationCommandResult[], status: VerificationStatus): string {
  if (status === 'skipped') return 'No configured verification commands were found in package.json.';
  if (status === 'cancelled') return 'Verification was cancelled before all configured commands completed.';

  const details = results.map(result => {
    const exit = result.exitCode === null ? `signal ${result.signal || 'unknown'}` : `exit ${result.exitCode}`;
    return `${result.command.display} (${exit})`;
  }).join('; ');

  return status === 'passed'
    ? `Verification passed: ${details}.`
    : `Verification failed: ${details}. See the verification output in Run details.`;
}

/** Top-level folders whose children are separate apps (apps/api, packages/server). */
const APP_CONTAINERS = new Set(['apps', 'packages', 'services']);
const escapeRegExp = (text: string) => text.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');

/**
 * App folders a change touched that the repository's root scripts never run, so the root checks
 * alone would pass them untested: a new apps/mobile next to root scripts that run only api and
 * web. `withoutManifest` are touched app folders with no package.json at all. A root that uses
 * npm workspaces, or has no package.json, is left to the root checks.
 */
export function packageDirsOutsideRootChecks(cwd: string, changedPaths: readonly string[]): { run: string[]; withoutManifest: string[] } {
  const folders = packageFolders(cwd);
  const root = folders.find(folder => folder.dir === '');
  const manifest = root?.manifest as { scripts?: unknown; workspaces?: unknown } | null | undefined;
  if (!manifest || manifest.workspaces) return { run: [], withoutManifest: [] };
  const scriptsText = JSON.stringify(manifest.scripts ?? {}).replace(/\\\\/g, '/');
  const reached = (dir: string) => new RegExp('(?:^|[\\s"\'=/])(?:\\./)?' + escapeRegExp(dir) + '(?![\\w-])').test(scriptsText);
  const run = new Set<string>();
  const withoutManifest = new Set<string>();
  for (const changed of changedPaths) {
    const normalized = changed.replace(/\\/g, '/');
    const folder = packageFolderOf(folders, normalized);
    if (folder && folder.dir && !reached(folder.dir)) { run.add(folder.dir); continue; }
    const parts = normalized.split('/');
    if (folder?.dir || parts.length < 3 || !APP_CONTAINERS.has(parts[0])) continue;
    const app = parts[0] + '/' + parts[1];
    const siblingsAreApps = folders.some(item => item.dir.startsWith(parts[0] + '/'));
    if (siblingsAreApps && !reached(app) && fs.existsSync(path.join(cwd, app))) withoutManifest.add(app);
  }
  return { run: [...run], withoutManifest: [...withoutManifest] };
}

/**
 * The script and app folder of one step that only runs the same script in an app:
 * "npm run test --prefix apps/web" or "npm --prefix apps/web run test".
 */
function delegationStep(step: string): { ran: string; dir: string } | undefined {
  const words = step.split(' ').filter(Boolean);
  if (words.length !== 5 || words[0] !== 'npm') return undefined;
  if (words[1] === 'run' && words[3] === '--prefix') return { ran: words[2], dir: words[4] };
  if (words[1] === '--prefix' && words[3] === 'run') return { ran: words[4], dir: words[2] };
  return undefined;
}

function appFolder(dir: string): string {
  let folder = dir.split('\\').join('/');
  if (folder.startsWith('./')) folder = folder.slice(2);
  while (folder.endsWith('/')) folder = folder.slice(0, -1);
  return folder;
}

/** The app folders a root script runs `name` in, or undefined when the script does anything else. */
function delegatedApps(script: unknown, name: string): string[] | undefined {
  if (typeof script !== 'string' || !script.trim()) return undefined;
  const dirs: string[] = [];
  for (const step of script.split('&&').map(part => part.trim())) {
    const delegation = delegationStep(step);
    if (delegation?.ran !== name || delegation.dir.includes('..') || path.isAbsolute(delegation.dir)) return undefined;
    dirs.push(appFolder(delegation.dir));
  }
  return dirs;
}

/**
 * For one task's checks: the apps it changed, when the root scripts only run each check in every
 * app (Alpha's monorepo scaffold) and every changed file is inside those apps. A frontend change
 * then runs the frontend's checks, not the API's too. Undefined means run the root checks: a change
 * outside the apps (root files, a shared package), a root script that does anything else, or
 * npm workspaces. Final validation never scopes; it always runs everything.
 */
export function changedAppTargets(cwd: string, scripts: readonly string[], changedPaths: readonly string[]): string[] | undefined {
  if (!scripts.length || !changedPaths.length) return undefined;
  const manifest = readManifest(cwd) as (PackageManifest & { workspaces?: unknown }) | undefined;
  if (!manifest || manifest.workspaces) return undefined;
  let apps: string[] | undefined;
  for (const script of new Set(scripts)) {
    const dirs = delegatedApps(manifest.scripts?.[script], script);
    if (!dirs || (apps && dirs.join('\0') !== apps.join('\0'))) return undefined;
    apps = dirs;
  }
  if (!apps) return undefined;
  const touched = new Set<string>();
  for (const changed of changedPaths) {
    const normalized = changed.replace(/\\/g, '/');
    const app = apps.find(dir => normalized.startsWith(dir + '/'));
    if (!app) return undefined;
    touched.add(app);
  }
  for (const app of touched) {
    const own = readManifest(path.join(cwd, app));
    if (!own || scripts.some(script => !hasScript(own.scripts ?? {}, script))) return undefined;
  }
  return apps.filter(app => touched.has(app));
}

/**
 * The folders a check run covers ('' is the repository root), worked out the same way for Alpha's
 * checks and an agent's project_run_check, so a recorded agent check can be matched exactly.
 */
export function verificationTargets(cwd: string, scripts: readonly string[], changedPaths: readonly string[], scopeToChangedApps = false): { dirs: string[]; withoutManifest: string[] } {
  const apps = scopeToChangedApps ? changedAppTargets(cwd, scripts, changedPaths) : undefined;
  if (apps) return { dirs: apps, withoutManifest: [] };
  const { run, withoutManifest } = packageDirsOutsideRootChecks(cwd, changedPaths);
  return { dirs: ['', ...run], withoutManifest };
}

/**
 * A repository's root checks, then the same checks inside each touched app folder the root scripts
 * do not reach. A touched app without the checks fails as missing checks, which its owner fixes by
 * adding them; it never passes untested. With scopeToChangedApps, a task that changed only apps the
 * root scripts delegate to runs those apps' checks instead (changedAppTargets).
 */
async function runWithAppFolders(options: {
  runId: string;
  cwd: string;
  requiredScripts?: readonly string[];
  shouldContinue?: () => boolean;
  changedPaths: readonly string[];
  scopeToChangedApps?: boolean;
}): Promise<VerificationResult> {
  const folderOptions = { runId: options.runId, cwd: options.cwd, requiredScripts: options.requiredScripts, shouldContinue: options.shouldContinue };
  const { dirs, withoutManifest } = verificationTargets(options.cwd, options.requiredScripts ?? [], options.changedPaths, options.scopeToChangedApps);
  const run = dirs.filter(Boolean);
  let root: VerificationResult | undefined;
  if (dirs.includes('')) {
    root = await runVerification(folderOptions);
    if (root.status === 'failed' || root.status === 'cancelled') return root;
    if (!run.length && !withoutManifest.length) return root;
  }
  const wanted = options.requiredScripts?.length ? [...new Set(options.requiredScripts)] : ['test', 'build'];
  if (root && withoutManifest.length) {
    return {
      ...root, status: 'failed',
      missingScripts: [...root.missingScripts, ...withoutManifest.map(dir => `${dir}/package.json`)],
      summary: `Changed code in ${withoutManifest.join(', ')} is not covered by any check. Add ${withoutManifest.map(dir => `${dir}/package.json`).join(', ')} with ${wanted.join(', ')} scripts, or run the folder from the root scripts.`
    };
  }
  const commands = [...(root?.commands ?? [])];
  const missingScripts = root?.missingScripts ?? [];
  const preparation = root?.preparation;
  for (const dir of run) {
    const result = await runVerification({ ...folderOptions, runId: `${options.runId}-${dir.replace(/[^a-zA-Z0-9]/g, '-')}`, cwd: path.join(options.cwd, dir) });
    commands.push(...result.commands.map(item => ({ ...item, command: { ...item.command, display: `${dir}: ${item.command.display}` } })));
    if (result.status === 'cancelled') return { status: 'cancelled', commands, preparation, missingScripts, summary: resultSummary(commands, 'cancelled') };
    if (result.status === 'failed') {
      return { status: 'failed', commands, preparation, missingScripts: [...missingScripts, ...result.missingScripts.map(script => `${dir}: ${script}`)],
        ...(result.refusal ? { refusal: result.refusal } : {}), summary: `${dir}: ${result.summary}` };
    }
  }
  if (commands.length) return { status: 'passed', commands, preparation, missingScripts, summary: resultSummary(commands, 'passed') };
  return root ?? { status: 'skipped', commands: [], missingScripts: [], summary: resultSummary([], 'skipped') };
}

export interface DependencyPreparation {
  preparation?: VerificationCommandResult;
  cancelled?: boolean;
  /** Why the dependencies could not be installed. */
  failure?: string;
}

/**
 * Install a folder's dependencies for its checks, unless what is installed already matches its
 * manifests and lockfiles (see installStamp). Used by the checks themselves and by an agent's
 * project_run_check, which prepares the task's working folder once for all of its checks.
 */
export async function prepareDependencies(runId: string, cwd: string, shouldContinue?: () => boolean): Promise<DependencyPreparation> {
  const manifest = readManifest(cwd);
  const install = manifest ? dependencyInstallCommand(cwd, manifest) : undefined;
  if (!manifest || !install) return {};
  if (shouldContinue && !shouldContinue()) return { cancelled: true };
  const manager = packageManagerFor(cwd, manifest);
  if (installIsCurrent(cwd, manager)) return { preparation: { command: install, exitCode: 0, signal: null, output: '', skipped: true } };
  const before = installInputs(cwd, manager);
  if (!detachLinkedDependencies(cwd)) return { failure: 'Alpha could not detach linked dependencies before installing; the checks did not run.' };
  forgetInstall(cwd);
  let preparation = await runCommand(`${runId}-dependencies`, cwd, install);
  // --prefer-offline trusts cached package listings, and a stale cache does not know a
  // version the agent's lockfile pins from fresh registry data ("ETARGET No matching
  // version"). Ask the registry again once before calling the dependencies broken.
  if (preparation.exitCode !== 0 && install.args.includes('--prefer-offline') && STALE_METADATA.test(preparation.output)) {
    if (shouldContinue && !shouldContinue()) return { preparation, cancelled: true };
    const online = { ...install, args: install.args.map(arg => arg === '--prefer-offline' ? '--prefer-online' : arg) };
    online.display = `${install.display.split(' ')[0]} ${online.args.join(' ')}`;
    preparation = await runCommand(`${runId}-dependencies-online`, cwd, online);
  }
  if (preparation.exitCode !== 0) {
    const detail = preparation.output.split(/\r?\n/).slice(-8).join('\n').slice(-1_500);
    return { preparation, failure: `Alpha could not prepare this repository's dependencies with ${install.display}.${detail ? ` ${detail}` : ''}` };
  }
  recordInstall(cwd, manager, before);
  return { preparation };
}

/** One machine-wide line for Alpha's heavy checks while specialists run side by side. */
let checkQueue: Promise<void> = Promise.resolve();

/**
 * Run a repository's checks. With tasks side by side (ALPHA_MAX_CONCURRENT_TASKS above 1), Alpha's
 * own check runs (after a task, at acceptance, at final validation) wait their turn, so two builds
 * and test suites do not compete for the same CPU; the specialists themselves still work at once.
 */
export async function runQueuedVerification(options: Parameters<typeof runVerification>[0]): Promise<VerificationResult> {
  if (ALPHA_MAX_CONCURRENT_TASKS <= 1) return runVerification(options);
  const previous = checkQueue;
  let release!: () => void;
  checkQueue = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    return await runVerification(options);
  } finally {
    release();
  }
}

export async function runVerification(options: {
  runId: string;
  cwd: string;
  requiredScripts?: readonly string[];
  shouldContinue?: () => boolean;
  /** Repository-relative paths the work changed; adds the app-folder checks (runWithAppFolders). */
  changedPaths?: readonly string[];
  /** One task's checks: run only the apps it changed when the root scripts just delegate to them. */
  scopeToChangedApps?: boolean;
}): Promise<VerificationResult> {
  if (options.changedPaths?.length) return runWithAppFolders({ ...options, changedPaths: options.changedPaths });
  const requestedScripts = [...new Set(options.requiredScripts ?? [])];
  const commands = discoverVerificationCommands(options.cwd, requestedScripts.length ? requestedScripts : undefined);
  const manifest = readManifest(options.cwd);
  const scripts = manifest?.scripts ?? {};
  const missingScripts = requestedScripts.filter(script => !hasScript(scripts, script));
  if (!commands.length) {
    const summary = missingScripts.length
      ? `Required checks unavailable: ${missingScripts.join(', ')}.`
      : resultSummary([], 'skipped');
    return { status: missingScripts.length ? 'failed' : 'skipped', commands: [], missingScripts, summary };
  }

  if (missingScripts.length) {
    return { status: 'failed', commands: [], missingScripts, summary: `Required checks unavailable: ${missingScripts.join(', ')}.` };
  }
  const problems = commands.map(command => verificationScriptProblem(scripts, command.script, undefined, undefined, options.cwd)).filter(Boolean);
  if (problems.length) {
    const message = problems.join(' ');
    return {
      status: 'failed', commands: [], missingScripts,
      refusal: { code: 'bounded_script_policy', phase: 'preflight', message, scripts: commands.map(command => command.script) },
      summary: `Alpha refused bounded verification before running checks: ${message} No repository check commands were started.`
    };
  }

  const prepared = await prepareDependencies(options.runId, options.cwd, options.shouldContinue);
  const preparation = prepared.preparation;
  if (prepared.cancelled) {
    return { status: 'cancelled', commands: [], ...(preparation ? { preparation } : {}), missingScripts, summary: resultSummary([], 'cancelled') };
  }
  if (prepared.failure) return { status: 'failed', commands: [], preparation, missingScripts, summary: prepared.failure };

  const results: VerificationCommandResult[] = [];
  for (const command of commands) {
    if (options.shouldContinue && !options.shouldContinue()) {
      return { status: 'cancelled', commands: results, preparation, missingScripts, summary: resultSummary(results, 'cancelled') };
    }

    const result = await runCommand(options.runId, options.cwd, command);
    if (options.shouldContinue && !options.shouldContinue()) {
      return { status: 'cancelled', commands: results, preparation, missingScripts, summary: resultSummary(results, 'cancelled') };
    }
    results.push(result);
    if (result.exitCode !== 0) {
      return { status: 'failed', commands: results, preparation, missingScripts, summary: resultSummary(results, 'failed') };
    }
  }

  const summary = resultSummary(results, 'passed');
  return {
    status: 'passed',
    commands: results,
    preparation,
    missingScripts,
    summary: missingScripts.length ? `${summary} Required checks unavailable: ${missingScripts.join(', ')}.` : summary
  };
}

export const verificationOutputLimit = MAX_OUTPUT_CHARS;
