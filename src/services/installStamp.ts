import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { packageFolders } from './packageFolders.js';

/**
 * Whether a folder's installed dependencies still match what it would install now.
 *
 * Every check used to start with a full install, even when nothing about the dependencies had
 * changed since the last one: on a two-app repository that was most of a minute of the checks'
 * time, paid again after every task and every agent check. A successful install now leaves a
 * stamp in node_modules naming what it was made from (Node, the package manager, and every
 * package.json, lockfile and .npmrc in the folder and its apps), and the next check installs
 * only when that changed or a node_modules folder went missing.
 */

const STAMP = '.alpha-install.json';
const INPUTS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', '.npmrc'];

interface InstallStamp {
  version: 1;
  /** The inputs before and after the install (an install may create an app's lockfile). */
  fingerprints: string[];
  /** Folders, relative to the stamped one, whose node_modules the install produced. */
  folders: string[];
}

const stampPath = (cwd: string) => path.join(cwd, 'node_modules', STAMP);

/** A symbolic link or directory junction (an agent's check copy links to the task's dependencies). */
export function isLink(target: string): boolean {
  try { return fs.lstatSync(target).isSymbolicLink(); } catch { return false; }
}

/** Remove a link itself, never what it points to. True when no link is left there. */
export function removeLink(target: string): boolean {
  if (!isLink(target)) return true;
  try {
    fs.unlinkSync(target);
  } catch {
    // A directory junction on Windows is removed as an (empty) directory.
    try { fs.rmdirSync(target); } catch { /* reported below */ }
  }
  return !isLink(target);
}

/**
 * Detach every linked node_modules under `cwd` before installing there, so an install never
 * writes through a link into the folder it points to. False when a link could not be removed.
 */
export function detachLinkedDependencies(cwd: string): boolean {
  return packageFolders(cwd).every(folder => removeLink(path.join(cwd, folder.dir, 'node_modules')));
}

/** What an install in `cwd` is made from. */
export function installFingerprint(cwd: string, manager: string): string {
  const hash = crypto.createHash('sha256').update(`${process.version}\0${manager}\0`);
  for (const folder of packageFolders(cwd)) {
    for (const name of INPUTS) {
      let content: Buffer;
      try { content = fs.readFileSync(path.join(cwd, folder.dir, name)); } catch { continue; }
      hash.update(`${folder.dir}/${name}\0`).update(crypto.createHash('sha256').update(content).digest());
    }
  }
  return hash.digest('hex');
}

function readStamp(cwd: string): InstallStamp | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(stampPath(cwd), 'utf8')) as Partial<InstallStamp>;
    if (value.version !== 1 || !Array.isArray(value.fingerprints) || !Array.isArray(value.folders)) return undefined;
    return value as InstallStamp;
  } catch {
    return undefined;
  }
}

/** The installed dependencies in `cwd` match its current manifests and lockfiles. */
export function installIsCurrent(cwd: string, manager: string): boolean {
  const stamp = readStamp(cwd);
  if (!stamp?.fingerprints.includes(installFingerprint(cwd, manager))) return false;
  return stamp.folders.every(dir => fs.existsSync(path.join(cwd, dir, 'node_modules')));
}

/** Each package folder's fingerprint, taken before an install so the stamp can name both states. */
export function installInputs(cwd: string, manager: string): Map<string, string> {
  return new Map(packageFolders(cwd).map(folder => [folder.dir, installFingerprint(path.join(cwd, folder.dir), manager)]));
}

/** An install is starting: forget the old stamps, so a stopped install is never trusted. */
export function forgetInstall(cwd: string): void {
  for (const folder of packageFolders(cwd)) fs.rmSync(stampPath(path.join(cwd, folder.dir)), { force: true });
}

/**
 * A successful install: stamp `cwd`, and every app folder it installed (a monorepo root's
 * postinstall installs each app), so a later check inside one app does not install it again.
 */
export function recordInstall(cwd: string, manager: string, before: Map<string, string>): void {
  const after = installInputs(cwd, manager);
  const installed = [...after.keys()].filter(dir => fs.existsSync(path.join(cwd, dir, 'node_modules')));
  for (const dir of installed) {
    const inside = installed.filter(other => !dir || other === dir || other.startsWith(dir + '/'))
      .map(other => path.posix.relative(dir, other));
    const stamp: InstallStamp = { version: 1, fingerprints: [...new Set([before.get(dir), after.get(dir)].filter((value): value is string => Boolean(value)))], folders: inside };
    try {
      fs.writeFileSync(stampPath(path.join(cwd, dir)), JSON.stringify(stamp), 'utf8');
    } catch {
      // Without a stamp the next check simply installs again.
    }
  }
}

