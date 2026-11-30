import fs from 'node:fs';
import path from 'node:path';
import { SKIPPED_DIRS } from './projectFiles.js';

/**
 * The npm packages in one repository: the root, and app folders such as apps/api, apps/web or
 * packages/server. A single-app repository, a monorepo without npm workspaces (Alpha's own
 * scaffold) and a paired repository all come out the same way, so a rule that asks "does this
 * app have X" looks in the app's own folder instead of only at the repository root.
 */
export interface PackageFolder {
  /** Repository-relative folder with forward slashes; '' is the repository root. */
  dir: string;
  /** The parsed package.json, or null when it could not be read. */
  manifest: Record<string, unknown> | null;
  hasNpmLock: boolean;
  /** Whether package.json lists any dependency (an audit has something to scan). */
  hasDependencies: boolean;
}

const MAX_DEPTH = 3;
const MAX_FOLDERS = 40;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
/** Folders that hold sample or test packages, not apps: never audited or given lockfile duties. */
const NOT_APP_DIRS = new Set(['test', 'tests', '__tests__', 'fixtures', '__fixtures__', 'example', 'examples', 'e2e', 'docs', 'scripts', 'templates', 'vendor']);

function readFolder(repoDir: string, dir: string): PackageFolder | undefined {
  const abs = path.join(repoDir, dir);
  if (!fs.existsSync(path.join(abs, 'package.json'))) return undefined;
  let manifest: Record<string, unknown> | null = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(abs, 'package.json'), 'utf8')); } catch { manifest = null; }
  const hasDependencies = Boolean(manifest && DEPENDENCY_FIELDS.some(field => {
    const value = manifest![field];
    return value && typeof value === 'object' && Object.keys(value).length > 0;
  }));
  const hasNpmLock = ['package-lock.json', 'npm-shrinkwrap.json'].some(name => fs.existsSync(path.join(abs, name)));
  return { dir, manifest, hasNpmLock, hasDependencies };
}

/** A folder's subfolders that may hold an app, sorted by name. */
function candidateSubfolders(repoDir: string, dir: string): string[] {
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(path.join(repoDir, dir), { withFileTypes: true }); } catch { return []; }
  return entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_DIRS.has(entry.name.toLowerCase()) && !NOT_APP_DIRS.has(entry.name.toLowerCase()))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b))
    .map(name => (dir ? dir + '/' + name : name));
}

/** Every folder holding a package.json, root first, at most three levels deep, never inside dependency or output folders. */
export function packageFolders(repoDir: string): PackageFolder[] {
  const found: PackageFolder[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: '', depth: 0 }];
  while (queue.length && found.length < MAX_FOLDERS) {
    const { dir, depth } = queue.shift()!;
    const folder = readFolder(repoDir, dir);
    if (folder) found.push(folder);
    if (depth < MAX_DEPTH) for (const child of candidateSubfolders(repoDir, dir)) queue.push({ dir: child, depth: depth + 1 });
  }
  return found;
}

/**
 * The package folders a dependency audit covers: each one that lists dependencies. A repository
 * with none still audits its root, so the scanner reports what it found there.
 */
export function auditablePackageDirs(repoDir: string): string[] {
  const dirs = packageFolders(repoDir).filter(folder => folder.hasDependencies).map(folder => folder.dir);
  return dirs.length ? dirs : [''];
}

/** A path inside a package folder, relative to the repository: ('apps/api', 'package.json') -> 'apps/api/package.json'. */
export function inPackage(dir: string, file: string): string {
  return dir ? dir + '/' + file : file;
}

/** The part of a scope pattern before its first wildcard: 'apps/api/src/**' -> 'apps/api/src'. */
export function staticPrefix(pattern: string): string {
  const parts: string[] = [];
  for (const part of pattern.replace(/\\/g, '/').replace(/^\.\//, '').split('/')) {
    if (!part || /[*?]/.test(part)) break;
    parts.push(part);
  }
  return parts.join('/');
}

/** The deepest package folder containing a repository-relative path, or undefined. */
export function packageFolderOf(folders: readonly PackageFolder[], filePath: string): PackageFolder | undefined {
  const normalized = filePath.replace(/\\/g, '/');
  return folders.filter(folder => folder.dir === '' || normalized === folder.dir || normalized.startsWith(folder.dir + '/'))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
}

/** The package folders a task's include patterns point into (apps/api/** -> apps/api). */
export function scopePackageFolders(folders: readonly PackageFolder[], includePaths: readonly string[]): PackageFolder[] {
  const seen = new Map<string, PackageFolder>();
  for (const pattern of includePaths) {
    const folder = packageFolderOf(folders, staticPrefix(pattern));
    if (folder) seen.set(folder.dir, folder);
  }
  return [...seen.values()];
}

