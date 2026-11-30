import { describe, expect, it } from 'vitest';
import { buildMonorepoScaffold, buildProjectScaffold, normalizeScaffoldStyling } from './scaffoldBuilder.js';
import { scaffoldStarterTestTitles } from './scaffoldStarterTests.js';

const read = (files: { path: string; content: string }[], p: string) => files.find(f => f.path === p)?.content;
const pkg = (files: { path: string; content: string }[], p = 'package.json') => JSON.parse(read(files, p) ?? '{}');

describe('a new frontend starts from a styling baseline', () => {
  it('gives React Tailwind by default: the Vite plugin, a themed stylesheet the page imports, and a styled starter page', () => {
    const files = buildProjectScaffold({ serviceName: 'shop', stack: 'react' });
    expect(pkg(files).devDependencies).toMatchObject({ tailwindcss: expect.stringMatching(/^\^4\./), '@tailwindcss/vite': expect.stringMatching(/^\^4\./) });
    expect(read(files, 'vite.config.ts')).toContain("import tailwindcss from '@tailwindcss/vite';");
    expect(read(files, 'vite.config.ts')).toContain('plugins: [react(), tailwindcss()]');
    expect(read(files, 'src/main.tsx')).toContain("import './index.css';");
    expect(read(files, 'src/index.css')).toContain('@import "tailwindcss";');
    expect(read(files, 'src/index.css')).toContain('--color-brand-600');
    expect(read(files, 'src/index.css')).toContain('prefers-reduced-motion');
    expect(read(files, 'src/App.tsx')).toContain('className="min-h-screen bg-surface text-ink antialiased"');
    expect(read(files, 'src/App.tsx')).toContain('>{title}</h1>');
    expect(read(files, 'README.md')).toContain('## Styling');
    // The starter test is still Alpha's own placeholder, so the first feature may replace it.
    expect(scaffoldStarterTestTitles(read(files, 'tests/unit/App.spec.tsx') ?? '')).toHaveLength(2);
  });

  it('gives React plain CSS on request: design tokens and ready classes, and no Tailwind', () => {
    const files = buildProjectScaffold({ serviceName: 'shop', stack: 'react', styling: 'css' });
    expect(pkg(files).devDependencies.tailwindcss).toBeUndefined();
    expect(read(files, 'vite.config.ts')).not.toContain('tailwind');
    expect(read(files, 'src/index.css')).toContain(':root {');
    expect(read(files, 'src/index.css')).toContain('.button {');
    expect(read(files, 'src/App.tsx')).toContain('<main className="page">');
  });

  it('gives Next.js Tailwind through PostCSS, with the stylesheet imported by the root layout', () => {
    const files = buildProjectScaffold({ serviceName: 'shop', stack: 'nextjs' });
    expect(pkg(files).devDependencies).toMatchObject({ tailwindcss: expect.any(String), '@tailwindcss/postcss': expect.any(String) });
    expect(read(files, 'postcss.config.mjs')).toContain("'@tailwindcss/postcss'");
    expect(read(files, 'src/app/layout.tsx')).toContain("import './globals.css';");
    expect(read(files, 'src/app/globals.css')).toContain('@import "tailwindcss";');
    expect(read(files, 'src/app/page.tsx')).toContain('>shop</h1>');
    const plain = buildProjectScaffold({ serviceName: 'shop', stack: 'nextjs', styling: 'css' });
    expect(read(plain, 'postcss.config.mjs')).toBeUndefined();
    expect(read(plain, 'src/app/globals.css')).toContain(':root {');
  });

  it('styles only the web app of a monorepo, and never a backend', () => {
    const files = buildMonorepoScaffold({ serviceName: 'shop', frontendStack: 'react', backendStack: 'nodejs', styling: 'css' });
    expect(read(files, 'apps/web/src/index.css')).toContain(':root {');
    expect(pkg(files, 'apps/api/package.json').devDependencies.tailwindcss).toBeUndefined();
    expect(read(files, 'apps/api/README.md')).not.toContain('## Styling');
    const api = buildProjectScaffold({ serviceName: 'api', stack: 'nodejs', styling: 'tailwind' });
    expect(pkg(api).devDependencies.tailwindcss).toBeUndefined();
  });

  it('accepts the usual names for each choice and refuses anything else', () => {
    expect(normalizeScaffoldStyling(undefined)).toBe('tailwind');
    expect(normalizeScaffoldStyling('TailwindCSS')).toBe('tailwind');
    expect(normalizeScaffoldStyling('plain-css')).toBe('css');
    expect(() => normalizeScaffoldStyling('bootstrap')).toThrow(/Unknown styling/);
  });
});

