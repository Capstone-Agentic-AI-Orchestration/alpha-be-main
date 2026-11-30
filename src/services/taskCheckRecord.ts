import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSecretFile, SKIPPED_DIRS } from './projectFiles.js';
import type { VerificationCommandResult } from './verificationService.js';

/**
 * Checks an agent ran on exactly the files it handed in, so Alpha need not run them again.
 *
 * Alpha used to repeat every check after the agent handed in, on the same files the agent had just
 * checked with project_run_check: one to two more minutes per attempt. Now the task's tool server
 * records each passing check with a fingerprint of the exact source files and the folders it ran
 * in, signed with a key only that run's tool server and Alpha hold. After the hand-in Alpha
 * fingerprints the working folder itself; when every required check passed on those exact files
 * in the folders Alpha would check, it uses that result. Anything else and Alpha runs the checks.
 * Final validation never reuses a record.
 *
 * This module stays free of the database and process manager: the tool server loads it for
 * ordinary file operations.
 */

export const TASK_CHECKS_FILE = 'task-checks.json';
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

/**
 * Every source file a check sees, as the check copy has it: dependency and output folders, secret
 * files and links left out. Throws when the source is larger than a check copy may be.
 */
export function walkSource(root: string, onFile: (rel: string, abs: string, stat: fs.Stats) => void): void {
  let bytes = 0;
  const visit = (rel: string) => {
    for (const entry of fs.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true })) {
      if (SKIPPED_DIRS.has(entry.name) || isSecretFile(entry.name)) continue;
      const childRel = rel ? rel + '/' + entry.name : entry.name;
      const abs = path.join(root, childRel);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) visit(childRel);
      else if (stat.isFile()) {
        bytes += stat.size;
        if (bytes > MAX_SOURCE_BYTES) throw new Error('Source copy exceeds 64 MiB; split this validation task.');
        onFile(childRel, abs, stat);
      }
    }
  };
  visit('');
}

export const contentHash = (content: Buffer | string) => crypto.createHash('sha256').update(content).digest('hex');

/** Plain code-unit order, the same in every process (unlike a locale comparison). */
function byPath([a]: [string, string], [b]: [string, string]): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** One fingerprint for a set of files, from each file's path and content hash. */
export function fingerprintOf(files: Iterable<[rel: string, hash: string]>): string {
  const hash = crypto.createHash('sha256');
  for (const [rel, fileHash] of [...files].sort(byPath)) hash.update(rel + '\0' + fileHash + '\n');
  return hash.digest('hex');
}

/** The fingerprint of a folder's source files, read fresh. */
export function sourceFingerprint(root: string): string {
  const files: Array<[string, string]> = [];
  walkSource(root, (rel, abs) => files.push([rel, contentHash(fs.readFileSync(abs))]));
  return fingerprintOf(files);
}

interface CheckEntry {
  fingerprint: string;
  dirs: string[];
  commands: VerificationCommandResult[];
  mac: string;
}
type CheckRecord = { version: 1; entries: Record<string, CheckEntry> };

const sign = (key: string, script: string, entry: Omit<CheckEntry, 'mac'>) =>
  crypto.createHmac('sha256', key).update(JSON.stringify([script, entry.fingerprint, entry.dirs, entry.commands])).digest('hex');

function readRecord(file: string): CheckRecord {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as CheckRecord;
    if (value?.version === 1 && value.entries && typeof value.entries === 'object') return value;
  } catch {
    // No record, or an unreadable one: nothing to reuse.
  }
  return { version: 1, entries: {} };
}

/**
 * Note the result of one project_run_check call: each script that passed in every folder is
 * recorded for these files; any other outcome forgets that script.
 */
export function recordTaskChecks(file: string, key: string, input: {
  fingerprint: string;
  dirs: string[];
  scripts: readonly string[];
  status: string;
  commands: readonly VerificationCommandResult[];
}): void {
  try {
    const record = readRecord(file);
    for (const script of input.scripts) {
      const commands = input.commands.filter(item => item.command.script === script)
        .map(item => ({ command: item.command, exitCode: item.exitCode, signal: item.signal, output: item.output }));
      const passed = input.status === 'passed' && commands.length > 0 && commands.every(item => item.exitCode === 0 && item.signal === null);
      if (!passed) { delete record.entries[script]; continue; }
      const entry = { fingerprint: input.fingerprint, dirs: [...input.dirs], commands };
      record.entries[script] = { ...entry, mac: sign(key, script, entry) };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(record), 'utf8');
    fs.renameSync(temporary, file);
  } catch {
    // Losing the record only means Alpha runs the checks itself.
  }
}

/**
 * The agent's passing results for every one of `scripts`, when each was recorded for exactly
 * these files and folders and its signature holds; otherwise undefined.
 */
export function reusableTaskChecks(file: string, key: string, scripts: readonly string[], dirs: readonly string[], fingerprint: string): VerificationCommandResult[] | undefined {
  if (!key || !scripts.length) return undefined;
  const record = readRecord(file);
  const commands: VerificationCommandResult[] = [];
  for (const script of new Set(scripts)) {
    const entry = record.entries[script];
    if (!entry || entry.fingerprint !== fingerprint || JSON.stringify(entry.dirs) !== JSON.stringify(dirs)) return undefined;
    const expected = Buffer.from(sign(key, script, { fingerprint: entry.fingerprint, dirs: entry.dirs, commands: entry.commands }), 'hex');
    const given = Buffer.from(String(entry.mac), 'hex');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return undefined;
    if (!entry.commands.length || entry.commands.some(item => item.exitCode !== 0 || item.signal !== null)) return undefined;
    commands.push(...entry.commands);
  }
  return commands;
}

