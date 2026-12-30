import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { parse } from 'postcss';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const verifier = fileURLToPath(new URL('../scripts/internal/shared/verify-renderer-bootstrap.mjs', import.meta.url));
const PROBE_ERROR = 'Memmy renderer bootstrap probe: runtime IPC disabled';
const roots = [];
afterEach(() => { while (roots.length) rmSync(roots.pop(), { recursive: true, force: true }); });

function verify(root, platform = 'darwin', extraArguments = []) {
  const run = spawnSync(process.execPath, [verifier, '--renderer-dir', root, '--platform', platform, ...extraArguments], {
    encoding: 'utf8', timeout: 15_000
  });
  expect(run.error).toBeUndefined();
  return { status: run.status, ...JSON.parse(run.stdout) };
}

function fixture(entrySource) {
  const root = mkdtempSync(join(tmpdir(), 'memmy-renderer-bootstrap-'));
  roots.push(root);
  writeFileSync(join(root, 'index.html'), '<!doctype html><html><body><div id="root"></div><script type="module" src="./entry.js"></script></body></html>');
  writeFileSync(join(root, 'entry.js'), entrySource);
  return root;
}

function writeRealReactFixture({ duplicate = false, catchRenderError = false } = {}) {
  const root = fixture(`
    import React from './${duplicate ? 'react-other' : 'react'}.js';
    import ReactDOM from './react-dom-client.js';
    function Startup() {
      const [status, dispatch] = React.useReducer((_previous, next) => next, 'Starting');
      React.useEffect(() => { window.memmy.getRuntimeConfig().catch(error => dispatch(error.message)); }, []);
      return React.createElement('main', null, status);
    }
    class ErrorBoundary extends React.Component {
      constructor(props) { super(props); this.state = { failed: false }; }
      static getDerivedStateFromError() { return { failed: true }; }
      componentDidCatch(error) { console.error('[renderer] react-render', error); }
      render() { return this.state.failed ? React.createElement('main', null, '${PROBE_ERROR}') : this.props.children; }
    }
    ${catchRenderError ? 'window.memmy.getRuntimeConfig().catch(() => {});' : ''}
    ReactDOM.createRoot(document.getElementById('root')).render(
      ${catchRenderError ? 'React.createElement(ErrorBoundary, null, React.createElement(Startup))' : 'React.createElement(Startup)'}
    );
  `);
  const libraries = {
    react: join(dirname(require.resolve('react/package.json')), 'cjs/react.production.js'),
    'react-other': join(dirname(require.resolve('react/package.json')), 'cjs/react.production.js'),
    'react-dom': join(dirname(require.resolve('react-dom/package.json')), 'cjs/react-dom.production.js'),
    'react-dom-client': join(dirname(require.resolve('react-dom/package.json')), 'cjs/react-dom-client.production.js'),
    scheduler: join(dirname(require.resolve('scheduler/package.json')), 'cjs/scheduler.production.js')
  };
  // Actual production React/ReactDOM, with two physical React modules when the
  // fixture requests the same dispatcher split as the broken release artifact.
  for (const [name, libraryPath] of Object.entries(libraries)) {
    const dependencies = name === 'react-dom-client'
      ? { react: 'react', 'react-dom': 'react-dom', scheduler: 'scheduler' }
      : name === 'react-dom' ? { react: 'react' } : {};
    const imports = Object.entries(dependencies).map(([key, file], index) => `import dependency${index} from './${file}.js';`).join('\n');
    const importsMap = Object.keys(dependencies).map((key, index) => `${JSON.stringify(key)}: dependency${index}`).join(',');
    writeFileSync(join(root, `${name}.js`), `${imports}\nconst dependencies={${importsMap}};\nconst require=key=>dependencies[key];\nconst module={exports:{}}; const exports=module.exports;\n${readFileSync(libraryPath, 'utf8')}\nexport default module.exports;`);
  }
  return root;
}

function isRemoteStylesheetReference(reference) {
  return /^(?:https?:)?\/\//i.test(reference);
}

function localStylesheetPath(reference, baseDirectory, rendererRoot) {
  const path = reference.split(/[?#]/, 1)[0];
  return path.startsWith('/') ? join(rendererRoot, path.slice(1)) : resolve(baseDirectory, path);
}

function stylesheetImports(css, path) {
  const imports = [];
  const pattern = /^(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s);]+))/i;
  parse(css, { from: path }).walkAtRules(/^import$/i, rule => {
    const match = rule.params.match(pattern);
    if (match) imports.push(match[1] ?? match[2] ?? match[3]);
  });
  return imports;
}

function remoteStartupStylesheets(rendererRoot = fileURLToPath(new URL('../App/frontend/desktop/', import.meta.url))) {
  const sourceRoot = join(rendererRoot, 'src');
  const stylesheet = join(sourceRoot, 'styles.css');
  const index = join(rendererRoot, 'index.html');
  const offenders = [];
  const visited = new Set();

  function scanStylesheet(path) {
    if (visited.has(path) || !existsSync(path)) return;
    visited.add(path);
    const css = readFileSync(path, 'utf8');
    for (const reference of stylesheetImports(css, path)) {
      if (isRemoteStylesheetReference(reference)) {
        offenders.push(`${path}: ${reference}`);
      } else {
        scanStylesheet(localStylesheetPath(reference, dirname(path), rendererRoot));
      }
    }
  }

  function scanSourceStylesheets(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        scanSourceStylesheets(path);
      } else if (entry.isFile() && entry.name.endsWith('.css')) {
        scanStylesheet(path);
      }
    }
  }

  if (!existsSync(stylesheet)) throw new Error(`Entry stylesheet not found: ${stylesheet}`);
  scanStylesheet(stylesheet);
  scanSourceStylesheets(sourceRoot);
  const window = new Window({
    settings: {
      enableJavaScriptEvaluation: false,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      disableIframePageLoading: true,
      enableImageFileLoading: false,
    },
  });
  const document = new window.DOMParser().parseFromString(readFileSync(index, 'utf8'), 'text/html');
  for (const link of document.querySelectorAll('link[href]')) {
    const reference = link.getAttribute('href')?.trim();
    const rel = link.getAttribute('rel')?.toLowerCase().split(/\s+/);
    const preloadAs = link.getAttribute('as')?.toLowerCase();
    if (!reference || !(rel?.includes('stylesheet') || preloadAs === 'style' || /\.css(?:[?#]|$)/i.test(reference))) continue;
    if (isRemoteStylesheetReference(reference)) {
      offenders.push(`${index}: ${reference}`);
    } else {
      scanStylesheet(localStylesheetPath(reference, rendererRoot, rendererRoot));
    }
  }
  return offenders;
}

describe('renderer stylesheet guard', () => {
  const remote = 'https://example.test/startup.css';

  function stylesheetFixture(css = '') {
    const root = fixture('');
    mkdirSync(join(root, 'src', 'pages'), { recursive: true });
    writeFileSync(join(root, 'src', 'styles.css'), css);
    return root;
  }

  it('ignores commented-out stylesheet imports', () => {
    const root = stylesheetFixture(`/* @import url(${remote}); */`);
    expect(remoteStartupStylesheets(root)).toEqual([]);
  });

  it('reports a missing entry stylesheet', () => {
    const root = stylesheetFixture();
    rmSync(join(root, 'src', 'styles.css'));
    expect(() => remoteStartupStylesheets(root)).toThrow('Entry stylesheet not found');
  });

  it('finds a remote stylesheet link with unquoted attributes', () => {
    const root = stylesheetFixture();
    const index = join(root, 'index.html');
    writeFileSync(index, `<link rel=stylesheet href=${remote}>`);
    expect(remoteStartupStylesheets(root)).toEqual([`${index}: ${remote}`]);
  });

  it('finds remote imports in nested source stylesheets', () => {
    const root = stylesheetFixture();
    const stylesheet = join(root, 'src', 'pages', 'startup.module.css');
    writeFileSync(stylesheet, `@import url(${remote});`);
    expect(remoteStartupStylesheets(root)).toEqual([`${stylesheet}: ${remote}`]);
  });
});

// The child probe has its own 15-second deadline; allow it to finish and report
// the expected rejection before the outer test times out on a busy build host.
describe('production renderer bootstrap guard', { timeout: 20_000 }, () => {
  it('keeps startup styles free of remote stylesheet imports', () => {
    expect(remoteStartupStylesheets()).toEqual([]);
  });

  it.each(['darwin', 'win32'])('executes real production React startup with one shared dispatcher on %s', platform => {
    const result = verify(writeRealReactFixture(), platform);
    expect(result.status).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.runtimeConfigRequests).toBeGreaterThan(0);
    expect(result.bootstrapErrorScreenReached).toBe(true);
    expect(result.rootBytes).toBeGreaterThan(0);
    expect(result.fatalErrors).toEqual([]);
    expect(result.blockedIo).toEqual([]);
  });

  it.each(['darwin', 'win32'])('rejects the real production duplicate-React white screen on %s', platform => {
    const result = verify(writeRealReactFixture({ duplicate: true }), platform);
    expect(result.status).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.runtimeConfigRequests).toBe(0);
    expect(result.rootBytes).toBe(0);
    expect(result.fatalErrors.join('\n')).toMatch(/null.*useReducer/);
  });

  it('rejects a caught React failure even when an error boundary renders nonempty fallback content', () => {
    const result = verify(writeRealReactFixture({ duplicate: true, catchRenderError: true }));
    expect(result.status).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.runtimeConfigRequests).toBeGreaterThan(0);
    expect(result.bootstrapErrorScreenReached).toBe(true);
    expect(result.rootBytes).toBeGreaterThan(0);
    expect(result.fatalErrors.join('\n')).toContain('[renderer] react-render');
  });

  it('rejects a module that silently leaves the window blank', () => {
    const result = verify(fixture('export const initialized = true;'));
    expect(result.status).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.rootBytes).toBe(0);
    expect(result.runtimeConfigRequests).toBe(0);
  });

  it('rejects blocked network attempts instead of accessing a service', () => {
    const result = verify(fixture('await fetch("https://example.com");'));
    expect(result.status).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('forbids fetch');
  });

  it('reports a missing referenced renderer chunk', () => {
    const result = verify(fixture('import "./missing-chunk.js";'));
    expect(result.status).toBe(1);
    expect(result.error).toMatch(/ENOENT.*missing-chunk/);
  });

  it('rejects a renderer script hosted outside the package', () => {
    const root = fixture('');
    writeFileSync(join(root, 'index.html'), '<div id="root"></div><script type="module" src="https://example.com/entry.js"></script>');
    const result = verify(root);
    expect(result.status).toBe(1);
    expect(result.error).toContain('entrypoint must be local');
  });
});
