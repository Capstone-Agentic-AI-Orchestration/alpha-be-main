import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installInputs, installIsCurrent, recordInstall } from './installStamp.js';

let root: string;
const write = (rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-install-stamp-test-'));
  write('package.json', JSON.stringify({ scripts: { postinstall: 'npm install --prefix apps/web' }, devDependencies: { concurrently: '^9.0.0' } }));
  write('apps/web/package.json', JSON.stringify({ name: 'web', dependencies: { react: '^19.0.0' } }));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** What a root install with a postinstall leaves: both node_modules, and the app's new lockfile. */
function install(): void {
  const before = installInputs(root, 'npm');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apps/web/node_modules'), { recursive: true });
  write('apps/web/package-lock.json', '{"lockfileVersion":3}');
  recordInstall(root, 'npm', before);
}

describe('install stamps', () => {
  it('covers the apps a root install installed, with or without the lockfile it created', () => {
    install();
    expect(installIsCurrent(root, 'npm')).toBe(true);
    expect(installIsCurrent(path.join(root, 'apps/web'), 'npm')).toBe(true);
    // Alpha removes the generated lockfile when it commits; nothing about the install changed.
    fs.rmSync(path.join(root, 'apps/web/package-lock.json'));
    expect(installIsCurrent(root, 'npm')).toBe(true);
    expect(installIsCurrent(path.join(root, 'apps/web'), 'npm')).toBe(true);
  });

  it('is out of date after a dependency change, another package manager, or a missing node_modules', () => {
    install();
    expect(installIsCurrent(root, 'pnpm')).toBe(false);
    write('apps/web/package.json', JSON.stringify({ name: 'web', dependencies: { react: '^19.0.0', 'react-router': '^7.0.0' } }));
    expect(installIsCurrent(root, 'npm')).toBe(false);
    expect(installIsCurrent(path.join(root, 'apps/web'), 'npm')).toBe(false);

    install();
    fs.rmSync(path.join(root, 'apps/web/node_modules'), { recursive: true });
    expect(installIsCurrent(root, 'npm')).toBe(false);
  });
});

