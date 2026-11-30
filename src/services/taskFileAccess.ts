import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import spawn from 'cross-spawn';
import treeKill from 'tree-kill';
import type { ChildProcess } from 'node:child_process';
import { isSecretFile, pickRoot, resolveInProject, SKIPPED_DIRS, type ProjectRoot } from './projectFiles.js';
import { codeTaskAllowsPath } from '../utils/pathScope.js';
import { orchestrationTaskKindSchema, orchestrationRequiredCheckSchema } from './orchestrationContract.js';
import { isImplementationTask } from './agentRoleContracts.js';
import type { runVerification } from './verificationService.js';
import { dependencyAuditSpecSchema } from './dependencyAuditContract.js';
import { agentRoleContract, roleCanOwnTask } from './agentRoleContracts.js';
import { runDependencyAudit, stopDependencyAudits } from './dependencyAuditService.js';
import { childProcessEnv } from './childProcessEnv.js';
import { auditablePackageDirs, inPackage } from './packageFolders.js';
import { changedPathsSince, recordGeneratedLockfile } from './runByproducts.js';
import { linkDependencies, releaseCheckCopy, syncCheckCopy } from './taskCheckCopy.js';
import { recordTaskChecks, TASK_CHECKS_FILE } from './taskCheckRecord.js';
import { WORKSPACES_DIR } from '../config/env.js';
import { isPathInside } from '../utils/samePath.js';

const scopeSchema = z.object({
  taskId: z.string().min(1), repository: z.string().min(1), kind: orchestrationTaskKindSchema,
  includePaths: z.array(z.string()), excludePaths: z.array(z.string()),
  requiredChecks: z.array(orchestrationRequiredCheckSchema), reportOnly: z.boolean().default(false),
  dependencyAudit: dependencyAuditSpecSchema.optional(), role: z.string().optional(), auditDirectory: z.string().optional(),
  // Where project_submit_work saves the checked report, and the report version it expects.
  reportFile: z.string().optional(), reportSchemaVersion: z.number().int().optional(),
  // Signs the record of passing checks Alpha may reuse after the hand-in (see taskCheckRecord).
  checkRecordKey: z.string().min(32).optional()
}).strict();
export type TaskFileScope = z.infer<typeof scopeSchema>;
export function parseTaskFileScope(raw: string | undefined): TaskFileScope | undefined {
  if (!raw) return undefined;
  // Malformed authority fails closed; it never becomes an unrestricted file server.
  return scopeSchema.parse(JSON.parse(raw));
}

const MAX_FILE = 2 * 1024 * 1024;
const activeChecks = new Set<string>();
const activeLocks = new Map<number, ChildProcess>();
let stopping = false;

/** The CLI may close its MCP pipe during cancellation; stop managed descendants too. */
export async function stopTaskOperations(): Promise<void> {
  stopping = true;
  const stops: Promise<unknown>[] = [];
  stops.push(stopDependencyAudits());
  if (activeChecks.size) {
    const { processManager } = await import('./processManager.js');
    stops.push(...[...activeChecks].map(id => processManager.terminateProcessAndWait(id, 'cancelled')));
  }
  for (const [pid, child] of activeLocks) stops.push(new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 5_000);
    child.once('close', () => { clearTimeout(timer); resolve(); });
    treeKill(pid, 'SIGTERM', () => {});
  }));
  await Promise.allSettled(stops);
  releaseCheckCopy();
}
process.once('exit', releaseCheckCopy);

export function taskCanAudit(scope: TaskFileScope): boolean {
  if (scope.reportOnly || !scope.dependencyAudit || !scope.role || !scope.auditDirectory) return false;
  if (scope.dependencyAudit.purpose !== 'self-check') return ['audit', 'review'].includes(scope.kind) && roleCanOwnTask('audit', scope.role);
  return (isImplementationTask(scope.kind) || scope.kind === 'validation') && Boolean(agentRoleContract(scope.role)) && roleCanOwnTask(scope.kind, scope.role);
}

export async function auditTaskDependencies(roots: ProjectRoot[], scope: TaskFileScope) {
  if (stopping || !taskCanAudit(scope)) throw new Error('A dependency audit is not authorized for this task role and purpose.');
  const root = pickRoot(roots, scope.repository);
  const dirs = auditablePackageDirs(root.dir);
  const audit = (packagePath: string) => runDependencyAudit({ directory: root.dir, repository: scope.repository, taskId: scope.taskId,
    evidenceDirectory: scope.auditDirectory!, spec: scope.dependencyAudit!, ...(packagePath ? { packagePath } : {}) });
  // One app at the root: the same single evidence record as always.
  if (dirs.length === 1 && dirs[0] === '') return audit('');
  if (dirs.length > 10) throw new Error(`This repository has ${dirs.length} npm packages; one audit covers at most 10. Split the audit by package folder.`);
  // A monorepo: every app with dependencies (apps/api, apps/web, ...) is audited from its own manifest and lockfile.
  const audits = [];
  for (const dir of dirs) {
    if (stopping) throw new Error('The task was stopped.');
    audits.push(await audit(dir));
  }
  return {
    note: 'This repository has several npm packages, so each was audited. Include every id in auditEvidenceIds.',
    auditEvidenceIds: audits.map(item => item.id),
    audits: audits.map(item => ({ ...item, packagePath: item.packagePath ?? '' }))
  };
}
/**
 * The form an agent sees a file in (project_read_file shows lines without \r and drops a
 * leading byte-order mark), and so the form every guard compares in. On Windows a checkout
 * may hold CRLF endings the agent never sees; comparing raw bytes refused every edit.
 */
export function textForMatch(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

/**
 * A file's text for an edit, refusing anything that is not valid UTF-8. Decoding Latin-1 or
 * Windows-1252 bytes as UTF-8 turns each one into U+FFFD, and writing that back corrupts every
 * such byte in the file, so these files are left as they are.
 */
function readEditableText(target: string, given: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(target));
  } catch {
    throw new Error(`${given} is not UTF-8 text, so editing it here would corrupt it. Leave it unchanged and say so in the report.`);
  }
}

/** Text written back in a file's own form: its byte-order mark and its line endings. */
function inFileForm(text: string, original: string): string {
  const body = textForMatch(text);
  const crlf = (original.match(/\r\n/g)?.length ?? 0) > (original.match(/(?<!\r)\n/g)?.length ?? 0);
  return (original.startsWith('\uFEFF') ? '\uFEFF' : '') + (crlf ? body.replace(/\n/g, '\r\n') : body);
}

/**
 * A path part Windows would resolve to another name: `config.ts.` and `config.ts ` are
 * `config.ts`, and an 8.3 short alias such as `NODE_M~1` or `SECRET~1.TXT` names a longer
 * file. Checks on the given name would not see the real one, so such names are refused.
 */
function renamedByWindows(part: string): boolean {
  return (/[. ]$/.test(part) && part !== '.' && part !== '..') || /~\d/.test(part);
}

function writablePath(roots: ProjectRoot[], scope: TaskFileScope, given: string): string {
  if (scope.reportOnly || !isImplementationTask(scope.kind)) throw new Error('This task is read-only.');
  if (!given || given.includes('\\') || given.includes(':') || given.startsWith('/') ||
      given.split('/').some(part => !part || part === '.' || part === '..' || renamedByWindows(part) || SKIPPED_DIRS.has(part.toLowerCase()) || isSecretFile(part))) {
    throw new Error('Use a repository-relative source path with forward slashes, no trailing dots or spaces; secrets, dependencies and internal folders are forbidden.');
  }
  if (!codeTaskAllowsPath(scope, given)) throw new Error(`${given} is excluded from this task.`);
  const root = pickRoot(roots, scope.repository);
  let current = root.dir;
  for (const part of given.split('/')) {
    current = path.join(current, part);
    if (!fs.existsSync(current) && !fs.lstatSync(current, { throwIfNoEntry: false })) continue;
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && stat.nlink > 1)) throw new Error('Linked paths are forbidden for task writes.');
    const real = fs.realpathSync.native(current);
    const rel = path.relative(root.dir, real);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('Path escapes the assigned repository.');
    // The same name checks on the real name, which can differ from the given one on Windows.
    if (rel.split(path.sep).some(name => SKIPPED_DIRS.has(name.toLowerCase()) || isSecretFile(name))) {
      throw new Error('Use a repository-relative source path; secrets, dependencies and internal folders are forbidden.');
    }
  }
  return current;
}

export function writeTaskFile(roots: ProjectRoot[], scope: TaskFileScope, args: { path: string; content: string; expected_content?: string }): string {
  const target = writablePath(roots, scope, args.path);
  if (typeof args.content !== 'string' || Buffer.byteLength(args.content) > MAX_FILE) throw new Error('Text content must be at most 2 MiB.');
  const existing = fs.existsSync(target) ? readEditableText(target, args.path) : undefined;
  if (existing !== undefined && (args.expected_content === undefined || textForMatch(existing) !== textForMatch(args.expected_content))) {
    throw new Error('File already exists or changed. Use project_edit_file, or supply its current content as expected_content (line endings do not matter). Re-read the file and retry.');
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // A replaced file keeps its own line endings and byte-order mark; a new file is written as sent.
  fs.writeFileSync(target, existing === undefined ? args.content : inFileForm(args.content, existing), 'utf8');
  return `Updated ${args.path} within task ${scope.taskId}.`;
}

export function editTaskFile(roots: ProjectRoot[], scope: TaskFileScope, args: { path: string; old_text: string; new_text: string }): string {
  const target = writablePath(roots, scope, args.path);
  if (!args.old_text || typeof args.new_text !== 'string' || fs.statSync(target).size > MAX_FILE) throw new Error('Provide a nonempty exact old_text and bounded new_text.');
  const current = readEditableText(target, args.path);
  const view = textForMatch(current);
  const oldText = textForMatch(args.old_text);
  if (view.split(oldText).length !== 2) throw new Error('old_text must match exactly once (line endings do not matter). Read the current file and retry with a longer, unique old_text.');
  fs.writeFileSync(target, inFileForm(view.replace(oldText, () => textForMatch(args.new_text)), current), 'utf8');
  return `Updated ${args.path} within task ${scope.taskId}.`;
}

export function deleteTaskFile(roots: ProjectRoot[], scope: TaskFileScope, args: { path: string; expected_content: string }): string {
  const target = writablePath(roots, scope, args.path);
  if (fs.statSync(target).size > MAX_FILE || typeof args.expected_content !== 'string' || textForMatch(readEditableText(target, args.path)) !== textForMatch(args.expected_content)) {
    throw new Error('Deletion requires the current content as expected_content (line endings do not matter). Re-read the file and retry.');
  }
  fs.unlinkSync(target);
  return `Deleted ${args.path} within task ${scope.taskId}.`;
}

let checkCount = 0;

/**
 * Only names authorized by the task; scripts run in the turn's source copy (taskCheckCopy), which
 * keeps its dependencies between calls. In a managed workspace the task's working folder holds
 * them: installed there once, only when they changed, and linked into the copy. A code task's
 * checks cover the apps it changed (verificationTargets), and a passing result is recorded for
 * Alpha to reuse after the hand-in when the files are unchanged (taskCheckRecord).
 */
export async function runTaskCheck(roots: ProjectRoot[], scope: TaskFileScope, script: string | readonly string[], verify?: typeof runVerification) {
  if (stopping) throw new Error('The task was stopped.');
  const scripts = [...new Set(typeof script === 'string' ? [script] : script)];
  const unauthorized = scripts.filter(name => !scope.requiredChecks.includes(name as TaskFileScope['requiredChecks'][number]));
  if (scope.reportOnly || !scripts.length || unauthorized.length) {
    throw new Error('This check is not authorized by the task' + (unauthorized.length ? ': ' + unauthorized.join(', ') : '') + '.');
  }
  const root = pickRoot(roots, scope.repository);
  const checkRunId = `task-check-${process.pid}-${++checkCount}`;
  let releaseAuthority: (() => void) | undefined;
  let verification: typeof import('./verificationService.js') | undefined;
  try {
    // Load command infrastructure only after MCP transport logging is redirected.
    // Ordinary read/file operations must never initialize the application database.
    if (!verify) {
      verification = await import('./verificationService.js');
      verify = verification.runVerification;
    }
    // A managed workspace keeps the task's dependencies in its working folder, prepared before the
    // copy is synced so a lockfile the install writes is part of what the checks see.
    if (verification && isPathInside(root.dir, WORKSPACES_DIR)) {
      activeChecks.add(`${checkRunId}-dependencies`);
      const prepared = await verification.prepareDependencies(checkRunId, root.dir, () => !stopping)
        .finally(() => activeChecks.delete(`${checkRunId}-dependencies`));
      if (prepared.cancelled) return { status: 'cancelled' as const, commands: [], missingScripts: [], summary: 'Verification was cancelled before all configured commands completed.' };
      if (prepared.failure) return { status: 'failed' as const, commands: [], preparation: prepared.preparation, missingScripts: [], summary: prepared.failure };
    }
    const { copy, fingerprint } = syncCheckCopy(root.dir);
    if (verification) {
      const { sqliteService } = await import('./sqliteService.js');
      sqliteService.addAllowedPath(copy.dir, 'Disposable assigned-check source');
      releaseAuthority = () => sqliteService.removeAllowedPath(copy.dir);
      if (isPathInside(root.dir, WORKSPACES_DIR)) linkDependencies(copy);
    }
    // A code task's own changes (Alpha commits only after the hand-in, so HEAD is where it began).
    const changedPaths = isImplementationTask(scope.kind) ? await changedPathsSince(root.dir, 'HEAD').catch(() => undefined) : undefined;
    const scoped = changedPaths?.length ? { changedPaths, scopeToChangedApps: true } : {};
    activeChecks.add(checkRunId);
    const result = await verify({ runId: checkRunId, cwd: copy.dir, requiredScripts: scripts, shouldContinue: () => !stopping, ...scoped });
    if (verification && scope.checkRecordKey && scope.reportFile) {
      recordTaskChecks(path.join(path.dirname(scope.reportFile), TASK_CHECKS_FILE), scope.checkRecordKey, {
        fingerprint, scripts, status: result.status, commands: result.commands,
        dirs: verification.verificationTargets(copy.dir, scripts, changedPaths ?? [], true).dirs
      });
    }
    return result;
  } finally {
    activeChecks.delete(checkRunId);
    releaseAuthority?.();
  }
}

/** A fixed package operation, without arbitrary flags or lifecycle scripts. */
export async function generateTaskLockfile(roots: ProjectRoot[], scope: TaskFileScope, folder = ''): Promise<string> {
  if (stopping) throw new Error('The task was stopped.');
  const given = folder.replace(/\\/g, '/');
  const parts = given.split('/').filter(part => part && part !== '.');
  if (given.startsWith('/') || given.includes(':') || parts.includes('..')) {
    throw new Error('folder must be a repository-relative package folder such as apps/api.');
  }
  const dir = parts.join('/');
  const lockPath = inPackage(dir, 'package-lock.json');
  writablePath(roots, scope, lockPath);
  const root = pickRoot(roots, scope.repository);
  const packageDir = dir ? path.join(root.dir, dir) : root.dir;
  const manifestPath = resolveInProject(roots, scope.repository, inPackage(dir, 'package.json')).abs;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.packageManager && !String(manifest.packageManager).startsWith('npm@')) throw new Error('This bounded operation supports npm projects only.');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-task-lock-'));
  try {
    fs.copyFileSync(manifestPath, path.join(scratch, 'package.json'));
    if (fs.existsSync(path.join(packageDir, 'package-lock.json'))) fs.copyFileSync(path.join(packageDir, 'package-lock.json'), path.join(scratch, 'package-lock.json'));
    await new Promise<void>((resolve, reject) => {
      const child = spawn('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: scratch, windowsHide: true, env: childProcessEnv({ npm_config_ignore_scripts: 'true' })
      });
      if (child.pid) activeLocks.set(child.pid, child);
      let output = '';
      child.stdout?.on('data', data => { output = (output + String(data)).slice(-4000); });
      child.stderr?.on('data', data => { output = (output + String(data)).slice(-4000); });
      const timer = setTimeout(() => { if (child.pid) treeKill(child.pid, 'SIGTERM', () => {}); }, 90_000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); if (child.pid) activeLocks.delete(child.pid); code === 0 && !stopping ? resolve() : reject(new Error(`npm lockfile generation failed or stopped: ${output}`)); });
    });
    const target = path.join(packageDir, 'package-lock.json');
    const written = await writeTaskFile(roots, scope, { path: lockPath, content: fs.readFileSync(path.join(scratch, 'package-lock.json'), 'utf8'),
      ...(fs.existsSync(target) ? { expected_content: fs.readFileSync(target, 'utf8') } : {}) });
    // Asked for on purpose: Alpha keeps this lockfile when it commits the task.
    if (scope.auditDirectory) recordGeneratedLockfile(path.dirname(scope.auditDirectory), lockPath);
    return written;
  } finally {
    if (path.dirname(scratch) === path.resolve(os.tmpdir()) && path.basename(scratch).startsWith('alpha-task-lock-')) fs.rmSync(scratch, { recursive: true, force: true });
  }
}
