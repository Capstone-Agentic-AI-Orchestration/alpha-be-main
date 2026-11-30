/**
 * Placeholder tests Alpha's own scaffolds ship. They check the placeholder screen, so the first
 * real feature has to replace them; the test-weakening rule must not treat that as weakening, or
 * every new project's first frontend task is rejected once by Alpha's own placeholder.
 */

/** The React scaffold's App spec, which only checks the placeholder title. */
export function buildReactAppSpec(serviceName: string, importPath = './App'): string {
  return [
    "import { renderToString } from 'react-dom/server';",
    '',
    `import { App } from '${importPath}';`,
    '',
    "describe('App', () => {",
    "  it('renders the default title', () => {",
    `    expect(renderToString(<App />)).toContain('${serviceName}');`,
    '  });',
    '',
    "  it('renders a custom title', () => {",
    "    expect(renderToString(<App title=\"custom\" />)).toContain('custom');",
    '  });',
    '});',
    ''
  ].join('\n');
}

const NAME = '\u0000name\u0000';
const IMPORT = '\u0000import\u0000';
const escape = (text: string) => text.replace(/[.*+?^$()|[\]{}\\/]/g, '\\$&');
const REACT_APP_SPEC = new RegExp('^' + escape(buildReactAppSpec(NAME, IMPORT))
  .replace(escape(NAME), "[^'\\n]*").replace(escape(IMPORT), "[^'\\n]+") + '$');
const REACT_APP_SPEC_TITLES = ['renders the default title', 'renders a custom title'];

/**
 * The titles of a test file that is still exactly one of Alpha's placeholder specs (any project
 * name, any line endings), so a task may replace them. Empty for anything else, including a
 * placeholder someone has edited.
 */
export function scaffoldStarterTestTitles(content: string): string[] {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  return REACT_APP_SPEC.test(normalized) || REACT_APP_SPEC.test(normalized + '\n') ? [...REACT_APP_SPEC_TITLES] : [];
}

