import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packageFolders } from './packageFolders.js';
import { isLink, removeLink } from './installStamp.js';
import { contentHash, fingerprintOf, walkSource } from './taskCheckRecord.js';

/**
 * The copy of the task's source that an agent's project_run_check runs in.
 *
 * Checks run in a copy so that what they write (build output, caches, generated files) never
 * becomes part of the task's work. The copy used to be made fresh, without dependencies, for every
 * call, so every call installed every dependency again: well over a minute on a two-app repository
 * for checks that themselves take seconds. Now one copy lasts the whole agent turn. Each call
 * brings it in line with the source (changed files copied, removed ones and anything a check wrote
 * deleted, old build output cleared), so it is the same as a fresh copy apart from dependencies.
 * In Alpha's managed workspaces the dependencies are the task's own, installed once in its working
 * folder and linked into the copy; elsewhere the copy installs and keeps its own.
 */

const PREFIX = 'alpha-task-check-';
const LINKS_FILE = 'links.json';
/** Output the copy never takes from the source, so whatever is there came from an earlier check. */
const OUTPUT_DIRS = ['dist', 'build', '.next', 'coverage', '.turbo'];
const STALE_MS = 12 * 60 * 60 * 1000;

interface CopiedFile { srcSize: number; srcMtime: number; hash: string; copySize: number; copyMtime: number }

export interface CheckCopy {
  /** Temporary folder holding the copy and the list of its links. */
  base: string;
  /** The copy of the source. */
  dir: string;
  source: string;
  files: Map<string, CopiedFile>;
  links: string[];
}

let current: CheckCopy | undefined;
let swept = false;

const statOf = (target: string) => { try { return fs.statSync(target); } catch { return undefined; } };

/** Remove a copy, links first, so nothing they point to is touched; left in place if a link stays. */
function removeCopy(base: string, links: readonly string[]): void {
  const src = path.join(base, 'src');
  const found = fs.existsSync(src) ? packageFolders(src).map(folder => path.join(src, folder.dir, 'node_modules')) : [];
  if (![...links, ...found].every(removeLink)) return;
  fs.rmSync(base, { recursive: true, force: true });
}

/** Copies a stopped tool server never removed (it was killed before it could). */
function sweepStaleCopies(): void {
  if (swept) return;
  swept = true;
  try {
    for (const name of fs.readdirSync(os.tmpdir())) {
      if (!name.startsWith(PREFIX)) continue;
      const base = path.join(os.tmpdir(), name);
      const stat = statOf(base);
      if (!stat || Date.now() - stat.mtimeMs < STALE_MS) continue;
      let links: string[] = [];
      try { links = JSON.parse(fs.readFileSync(path.join(base, LINKS_FILE), 'utf8')); } catch { links = []; }
      try { removeCopy(base, Array.isArray(links) ? links.map(String) : []); } catch { /* next time */ }
    }
  } catch {
    // An unreadable temporary folder only means nothing is swept.
  }
}

/** Remove this turn's copy (the tool server is stopping). */
export function releaseCheckCopy(): void {
  const copy = current;
  current = undefined;
  if (!copy) return;
  try { removeCopy(copy.base, copy.links); } catch { /* swept later */ }
}

/** Bring the turn's copy in line with `source` and return it with the fingerprint of the files it holds. */
export function syncCheckCopy(source: string): { copy: CheckCopy; fingerprint: string } {
  sweepStaleCopies();
  if (current && current.source !== source) releaseCheckCopy();
  if (!current) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
    const dir = path.join(base, 'src');
    fs.mkdirSync(dir);
    current = { base, dir, source, files: new Map(), links: [] };
  }
  const copy = current;
  const seen = new Set<string>();
  walkSource(source, (rel, abs, stat) => {
    seen.add(rel);
    const target = path.join(copy.dir, rel);
    const known = copy.files.get(rel);
    const there = statOf(target);
    if (known && there && known.srcSize === stat.size && known.srcMtime === stat.mtimeMs &&
        there.size === known.copySize && there.mtimeMs === known.copyMtime) return;
    const content = fs.readFileSync(abs);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    const written = fs.statSync(target);
    copy.files.set(rel, { srcSize: stat.size, srcMtime: stat.mtimeMs, hash: contentHash(content), copySize: written.size, copyMtime: written.mtimeMs });
  });
  // Removed sources, and files an earlier check wrote, go: the copy matches a fresh one.
  walkSource(copy.dir, rel => {
    if (!seen.has(rel)) fs.rmSync(path.join(copy.dir, rel), { force: true });
  });
  for (const rel of [...copy.files.keys()]) if (!seen.has(rel)) copy.files.delete(rel);
  for (const folder of packageFolders(copy.dir)) {
    for (const name of OUTPUT_DIRS) {
      const output = path.join(copy.dir, folder.dir, name);
      if (!isLink(output)) fs.rmSync(output, { recursive: true, force: true });
    }
  }
  return { copy, fingerprint: fingerprintOf([...copy.files].map(([rel, file]) => [rel, file.hash] as [string, string])) };
}

/** Link each node_modules the source has into the copy, where the copy has none of its own. */
export function linkDependencies(copy: CheckCopy): void {
  for (const folder of packageFolders(copy.source)) {
    const real = path.join(copy.source, folder.dir, 'node_modules');
    const link = path.join(copy.dir, folder.dir, 'node_modules');
    if (!statOf(real)?.isDirectory() || isLink(real) || isLink(link) || fs.existsSync(link)) continue;
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try {
      fs.symlinkSync(real, link, 'junction');
    } catch {
      continue; // The copy installs its own instead.
    }
    copy.links.push(link);
    try { fs.writeFileSync(path.join(copy.base, LINKS_FILE), JSON.stringify(copy.links), 'utf8'); } catch { /* removeCopy also finds them */ }
  }
}

