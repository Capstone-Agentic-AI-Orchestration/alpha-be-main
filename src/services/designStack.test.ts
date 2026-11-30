import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { designStackLines } from './designStack.js';
import { designStackNote } from './runnerService.js';
import { repositoryFileOverview } from './repositoryOverview.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-design-stack-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}
const manifest = (deps: Record<string, string>, devDeps: Record<string, string> = {}) => JSON.stringify({ dependencies: deps, devDependencies: devDeps });

describe('how a web app is styled and animated', () => {
  it('names Tailwind with its version and the motion library of the web app, and leaves the API out', () => {
    const dir = repo({
      'package.json': JSON.stringify({ scripts: {} }),
      'apps/web/package.json': manifest({ react: '^19.0.0', gsap: '^3.13.0', '@gsap/react': '^2.1.0' }, { tailwindcss: '^4.3.5', vite: '^6.0.0' }),
      'apps/api/package.json': manifest({ express: '^4.21.2' })
    });
    expect(designStackLines(dir)).toEqual(['apps/web: styling: Tailwind CSS 4; motion: GSAP']);
    expect(repositoryFileOverview(dir)).toContain('Styling and motion, per web app');
  });

  it('finds CSS Modules, Sass, a component library, shadcn and Motion, and says when nothing is set up', () => {
    const dir = repo({
      'package.json': manifest({ next: '^16.0.0', react: '^19.0.0', '@mui/material': '^6.0.0', motion: '^12.0.0' }, { sass: '^1.80.0' }),
      'components.json': '{}',
      'src/app/page.module.css': '.page {}'
    });
    expect(designStackLines(dir)).toEqual(['the repository root: styling: Sass, CSS Modules; components: shadcn/ui, MUI; motion: Motion (Framer Motion)']);
    const bare = repo({ 'package.json': manifest({ react: '^19.0.0' }) });
    expect(designStackLines(bare)[0]).toContain('styling: none set up yet');
    expect(designStackLines(bare)[0]).toContain('motion: none installed');
  });

  it('tells a frontend task about its own app only, and other tasks nothing', () => {
    const dir = repo({
      'apps/web/package.json': manifest({ react: '^19.0.0' }, { tailwindcss: '^4.3.5' }),
      'apps/admin/package.json': manifest({ react: '^19.0.0', 'styled-components': '^6.0.0' })
    });
    const note = designStackNote(dir, { kind: 'frontend', scope: { includePaths: ['apps/web/**'] } });
    expect(note).toContain('apps/web: styling: Tailwind CSS 4');
    expect(note).not.toContain('styled-components');
    expect(designStackNote(dir, { kind: 'backend', scope: { includePaths: ['apps/web/**'] } })).toBe('');
  });
});

