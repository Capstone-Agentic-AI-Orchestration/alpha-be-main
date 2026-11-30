import fs from 'node:fs';
import path from 'node:path';
import { packageFolders, scopePackageFolders, type PackageFolder } from './packageFolders.js';

/**
 * How a web app is styled and animated, read from its package.json and files, so the planner and
 * the frontend agent build with what the project already uses (Tailwind, CSS Modules, Sass, a
 * component library, GSAP...) instead of guessing, mixing in a second system, or falling back to
 * unstyled HTML.
 */
export interface DesignStack {
  styling: string[];
  components: string[];
  motion: string[];
}

type Rule = [test: (name: string) => boolean, label: string];
const named = (...names: string[]) => (name: string) => names.includes(name);
const scoped = (scope: string) => (name: string) => name.startsWith(scope + '/');

const STYLING: Rule[] = [
  [named('tailwindcss'), 'Tailwind CSS'],
  [named('sass', 'node-sass', 'sass-embedded'), 'Sass'],
  [named('less'), 'Less'],
  [named('styled-components'), 'styled-components'],
  [(name) => name === '@emotion/react' || name === '@emotion/styled', 'Emotion'],
  [scoped('@vanilla-extract'), 'vanilla-extract'],
  [named('@pandacss/dev'), 'Panda CSS'],
  [named('unocss'), 'UnoCSS'],
  [named('@stitches/react'), 'Stitches']
];
const COMPONENTS: Rule[] = [
  [named('@mui/material', '@material-ui/core'), 'MUI'],
  [named('@chakra-ui/react'), 'Chakra UI'],
  [named('@mantine/core'), 'Mantine'],
  [named('antd'), 'Ant Design'],
  [named('bootstrap', 'react-bootstrap'), 'Bootstrap'],
  [scoped('@radix-ui'), 'Radix UI'],
  [named('@headlessui/react'), 'Headless UI'],
  [named('daisyui'), 'daisyUI'],
  [named('primereact'), 'PrimeReact'],
  [named('lucide-react', '@heroicons/react', 'react-icons'), 'icon library']
];
const MOTION: Rule[] = [
  [named('gsap', '@gsap/react'), 'GSAP'],
  [named('framer-motion', 'motion'), 'Motion (Framer Motion)'],
  [(name) => name === 'lottie-web' || name === 'lottie-react' || name.startsWith('@lottiefiles/'), 'Lottie'],
  [named('animejs'), 'anime.js'],
  [named('aos'), 'AOS (scroll animations)'],
  [named('three', '@react-three/fiber'), 'Three.js'],
  [named('@react-spring/web'), 'React Spring'],
  [named('lenis', '@studio-freight/lenis'), 'Lenis (smooth scroll)'],
  [named('locomotive-scroll'), 'Locomotive Scroll']
];
/** What makes a package folder a web app rather than a server or a library. */
const WEB_APP = named('react', 'react-dom', 'next', 'vue', 'nuxt', 'svelte', '@sveltejs/kit', 'astro', '@angular/core', 'solid-js', 'vite', 'preact');

function dependencyNames(folder: PackageFolder): string[] {
  const manifest = (folder.manifest ?? {}) as Record<string, unknown>;
  return ['dependencies', 'devDependencies', 'peerDependencies'].flatMap(field => {
    const value = manifest[field];
    return value && typeof value === 'object' ? Object.keys(value as Record<string, unknown>) : [];
  });
}

function versionOf(folder: PackageFolder, name: string): string | undefined {
  const manifest = (folder.manifest ?? {}) as Record<string, Record<string, string> | undefined>;
  const range = manifest.dependencies?.[name] ?? manifest.devDependencies?.[name];
  return range?.match(/\d+/)?.[0];
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', 'out']);

type StyleFiles = { modules: boolean; sass: boolean; css: boolean };

function noteStyleFile(name: string, found: StyleFiles): void {
  if (/\.module\.(css|scss|sass)$/i.test(name)) found.modules = true;
  else if (/\.(scss|sass)$/i.test(name)) found.sass = true;
  else if (/\.css$/i.test(name)) found.css = true;
}

function readEntries(dir: string): fs.Dirent[] {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

/** The style files in an app's source, bounded: CSS Modules, Sass and plain stylesheets. */
function styleFiles(appDir: string): StyleFiles {
  const found: StyleFiles = { modules: false, sass: false, css: false };
  const queue = [appDir];
  let seen = 0;
  while (queue.length && seen < 2_000) {
    const dir = queue.shift()!;
    for (const entry of readEntries(dir)) {
      seen += 1;
      const descend = entry.isDirectory() && !SKIP.has(entry.name) && !entry.name.startsWith('.');
      if (descend) queue.push(path.join(dir, entry.name));
      else if (entry.isFile()) noteStyleFile(entry.name, found);
    }
  }
  return found;
}

export function detectDesignStack(repoDir: string, folder: PackageFolder): DesignStack {
  const names = dependencyNames(folder);
  const appDir = path.join(repoDir, folder.dir);
  const pick = (rules: Rule[]) => [...new Set(rules.filter(([test]) => names.some(test)).map(([, label]) => label))];
  const styling = pick(STYLING).map(label => {
    const major = label === 'Tailwind CSS' ? versionOf(folder, 'tailwindcss') : undefined;
    return major ? `${label} ${major}` : label;
  });
  const files = styleFiles(appDir);
  if (files.modules) styling.push('CSS Modules');
  if (files.sass && !styling.includes('Sass')) styling.push('Sass');
  if (!styling.length && files.css) styling.push('plain CSS');
  const components = pick(COMPONENTS);
  if (fs.existsSync(path.join(appDir, 'components.json'))) components.unshift('shadcn/ui');
  return { styling, components, motion: pick(MOTION) };
}

function describe(stack: DesignStack): string {
  const parts = [
    `styling: ${stack.styling.join(', ') || 'none set up yet'}`,
    ...(stack.components.length ? [`components: ${stack.components.join(', ')}`] : []),
    `motion: ${stack.motion.join(', ') || 'none installed (CSS transitions, or add a library when the design needs one)'}`
  ];
  return parts.join('; ');
}

const isWebApp = (folder: PackageFolder) => dependencyNames(folder).some(WEB_APP);

/**
 * One line per web app: "apps/web: styling: Tailwind CSS 4; motion: GSAP". With includePaths, only
 * the apps a task's scope points into. Empty when the repository has no web app.
 */
export function designStackLines(repoDir: string, includePaths?: readonly string[]): string[] {
  const folders = packageFolders(repoDir).filter(isWebApp);
  const chosen = includePaths?.length ? scopePackageFolders(folders, includePaths) : folders;
  return (chosen.length ? chosen : folders).map(folder => `${folder.dir || 'the repository root'}: ${describe(detectDesignStack(repoDir, folder))}`);
}

