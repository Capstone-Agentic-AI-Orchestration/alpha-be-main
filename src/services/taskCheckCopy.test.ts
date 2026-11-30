import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linkDependencies, releaseCheckCopy, syncCheckCopy } from './taskCheckCopy.js';
import { recordTaskChecks, reusableTaskChecks, sourceFingerprint } from './taskCheckRecord.js';
import type { VerificationCommandResult } from './verificationService.js';

let source: string;
const write = (rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(source, rel)), { recursive: true });
  fs.writeFileSync(path.join(source, rel), content);
};

beforeEach(() => {
  source = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-check-copy-test-')));
  write('package.json', JSON.stringify({ name: 'shop', scripts: { test: 'jest' } }));
  write('src/App.tsx', 'export const App = 1;');
  write('.env', 'SECRET=1');
});
afterEach(() => {
  releaseCheckCopy();
  fs.rmSync(source, { recursive: true, force: true });
});

describe('the check copy an agent turn keeps', () => {
  it('matches a fresh copy on every call, and fingerprints the files exactly as Alpha does', () => {
    const first = syncCheckCopy(source);
    const copy = first.copy.dir;
    expect(fs.readFileSync(path.join(copy, 'src/App.tsx'), 'utf8')).toBe('export const App = 1;');
    expect(fs.existsSync(path.join(copy, '.env'))).toBe(false);
    expect(first.fingerprint).toBe(sourceFingerprint(source));

    // A check wrote into the copy and built output; the agent changed one file and removed none yet.
    fs.writeFileSync(path.join(copy, 'src/App.tsx'), 'written by a check');
    fs.writeFileSync(path.join(copy, 'src/generated.snap'), 'snapshot');
    fs.mkdirSync(path.join(copy, 'dist')); fs.writeFileSync(path.join(copy, 'dist/index.js'), 'old build');
    write('src/Rooms.tsx', 'export const Rooms = 2;');
    const second = syncCheckCopy(source);
    expect(second.copy.dir).toBe(copy);
    expect(fs.readFileSync(path.join(copy, 'src/App.tsx'), 'utf8')).toBe('export const App = 1;');
    expect(fs.existsSync(path.join(copy, 'src/generated.snap'))).toBe(false);
    expect(fs.existsSync(path.join(copy, 'dist'))).toBe(false);
    expect(fs.readFileSync(path.join(copy, 'src/Rooms.tsx'), 'utf8')).toBe('export const Rooms = 2;');
    expect(second.fingerprint).toBe(sourceFingerprint(source));
    expect(second.fingerprint).not.toBe(first.fingerprint);

    fs.rmSync(path.join(source, 'src/Rooms.tsx'));
    const third = syncCheckCopy(source);
    expect(fs.existsSync(path.join(copy, 'src/Rooms.tsx'))).toBe(false);
    expect(third.fingerprint).toBe(first.fingerprint);
  });

  it('links the task\'s installed dependencies and removes only the link afterwards', () => {
    write('node_modules/react/index.js', 'module.exports = 1;');
    write('apps/web/package.json', JSON.stringify({ name: 'web' }));
    write('apps/web/node_modules/vite/index.js', 'module.exports = 2;');
    const { copy } = syncCheckCopy(source);
    linkDependencies(copy);
    expect(fs.readFileSync(path.join(copy.dir, 'node_modules/react/index.js'), 'utf8')).toBe('module.exports = 1;');
    expect(fs.readFileSync(path.join(copy.dir, 'apps/web/node_modules/vite/index.js'), 'utf8')).toBe('module.exports = 2;');

    releaseCheckCopy();
    expect(fs.existsSync(copy.base)).toBe(false);
    expect(fs.readFileSync(path.join(source, 'node_modules/react/index.js'), 'utf8')).toBe('module.exports = 1;');
    expect(fs.readFileSync(path.join(source, 'apps/web/node_modules/vite/index.js'), 'utf8')).toBe('module.exports = 2;');
  });
});

describe('reusing the checks an agent ran', () => {
  const key = 'k'.repeat(64);
  const passed = (script: string, display = 'npm run ' + script): VerificationCommandResult =>
    ({ command: { script, bin: 'npm', args: ['run', script], display }, exitCode: 0, signal: null, output: 'ok' });
  let file: string;
  let runDir: string;
  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-check-record-test-'));
    file = path.join(runDir, 'task-checks.json');
  });
  afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }));

  it('reuses a passing record only for the same files, folders and key', () => {
    const fingerprint = sourceFingerprint(source);
    recordTaskChecks(file, key, { fingerprint, dirs: ['apps/web'], scripts: ['test', 'lint'], status: 'passed', commands: [passed('test'), passed('lint')] });

    expect(reusableTaskChecks(file, key, ['test', 'lint'], ['apps/web'], fingerprint)?.map(item => item.command.script)).toEqual(['test', 'lint']);
    expect(reusableTaskChecks(file, key, ['test', 'lint', 'build'], ['apps/web'], fingerprint)).toBeUndefined();
    expect(reusableTaskChecks(file, key, ['test'], [''], fingerprint)).toBeUndefined();
    expect(reusableTaskChecks(file, 'x'.repeat(64), ['test'], ['apps/web'], fingerprint)).toBeUndefined();
    write('src/App.tsx', 'changed after the check');
    expect(reusableTaskChecks(file, key, ['test'], ['apps/web'], sourceFingerprint(source))).toBeUndefined();
  });

  it('refuses an edited record and forgets a check that later failed', () => {
    const fingerprint = sourceFingerprint(source);
    recordTaskChecks(file, key, { fingerprint, dirs: [''], scripts: ['test'], status: 'passed', commands: [passed('test')] });
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.entries.test.fingerprint = 'f'.repeat(64);
    fs.writeFileSync(file, JSON.stringify(record));
    expect(reusableTaskChecks(file, key, ['test'], [''], 'f'.repeat(64))).toBeUndefined();

    recordTaskChecks(file, key, { fingerprint, dirs: [''], scripts: ['test'], status: 'passed', commands: [passed('test')] });
    expect(reusableTaskChecks(file, key, ['test'], [''], fingerprint)).toBeDefined();
    recordTaskChecks(file, key, { fingerprint, dirs: [''], scripts: ['test'], status: 'failed', commands: [{ ...passed('test'), exitCode: 1 }] });
    expect(reusableTaskChecks(file, key, ['test'], [''], fingerprint)).toBeUndefined();
  });
});

