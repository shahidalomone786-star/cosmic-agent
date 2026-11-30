import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import {
  EREN_DEV_SERVER_DISABLED_MESSAGE,
  EREN_PREVIEW_SANDBOX,
  ErenLivePreviewPanel,
  buildPreviewIframeUrl,
  formatConsoleErrorsForEren,
  isHtmlPreviewPath,
  sanitizePreviewPagePath,
} from '../test-dist/eren-live-preview-panel.mjs';

test('EREN 6B path helpers sanitize traversal and detect HTML files', () => {
  assert.equal(isHtmlPreviewPath('index.html'), true);
  assert.equal(isHtmlPreviewPath('sub/about.HTM'), true);
  assert.equal(isHtmlPreviewPath('src/App.tsx'), false);

  assert.equal(sanitizePreviewPagePath('../../etc/passwd'), 'etc/passwd');
  assert.equal(sanitizePreviewPagePath('/sub/./about.html?x=1#top'), 'sub/about.html?x=1');
  assert.equal(
    buildPreviewIframeUrl('tok.sig', 'about.html', 4),
    '/api/eren/preview/tok.sig/about.html?_r=4',
  );
});

test('ErenLivePreviewPanel renders sandboxed iframe WITHOUT allow-same-origin, toolbar presets, and tabs', () => {
  assert.equal(
    EREN_PREVIEW_SANDBOX,
    'allow-scripts allow-forms allow-modals allow-popups',
  );
  assert.doesNotMatch(EREN_PREVIEW_SANDBOX, /allow-same-origin/i);

  const html = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-1',
      userId: 'user-1',
      changedFiles: [{ path: 'index.html', operation: 'created' }],
      onDismiss: () => undefined,
      onAskErenToFix: () => undefined,
      testInitialState: {
        token: 'signed-token-123',
        tab: 'preview',
        device: '390',
        pagePath: 'index.html',
        status: 'live',
        info: {
          projectId: 'proj-1',
          hasEntryFile: true,
          entryFiles: ['index.html', 'about.html'],
          defaultEntryPath: 'index.html',
          hasDevScript: false,
          hasStartScript: false,
          devScriptName: null,
          terminalMode: 'checks',
          devServer: { running: false, name: null, port: null, startedAt: null },
        },
        files: [
          { path: 'index.html', type: 'file', size: 120 },
          { path: 'src/App.tsx', type: 'file', size: 220 },
        ],
      },
    }),
  );

  assert.match(html, /data-testid="iframe-eren-preview"/);
  assert.match(html, /sandbox="allow-scripts allow-forms allow-modals allow-popups"/);
  assert.doesNotMatch(html, /allow-same-origin/);
  assert.match(html, /\/api\/eren\/preview\/signed-token-123\/index\.html\?_r=1/);
  assert.match(html, /button-eren-device-390/);
  assert.match(html, /button-eren-device-768/);
  assert.match(html, /button-eren-device-1440/);
  assert.match(html, /button-eren-device-fit/);
  assert.match(html, /tab-eren-preview-view/);
  assert.match(html, /tab-eren-preview-console/);
  assert.match(html, /tab-eren-preview-files/);
  assert.match(html, /link-eren-preview-new-tab/);
  assert.match(html, /Live/);
});

test('Dev-server notice shows exact disabled message in checks mode and Start preview in shell mode', () => {
  const checksHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-2',
      userId: 'user-1',
      onDismiss: () => undefined,
      testInitialState: {
        token: 'tok',
        info: {
          projectId: 'proj-2',
          hasEntryFile: false,
          entryFiles: [],
          defaultEntryPath: null,
          hasDevScript: true,
          hasStartScript: false,
          devScriptName: 'dev',
          terminalMode: 'checks',
          devServer: { running: false, name: null, port: null, startedAt: null },
        },
      },
    }),
  );
  assert.ok(checksHtml.includes(EREN_DEV_SERVER_DISABLED_MESSAGE));

  const shellHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-3',
      userId: 'user-1',
      onDismiss: () => undefined,
      testInitialState: {
        token: 'tok',
        info: {
          projectId: 'proj-3',
          hasEntryFile: false,
          entryFiles: [],
          defaultEntryPath: null,
          hasDevScript: true,
          hasStartScript: false,
          devScriptName: 'dev',
          terminalMode: 'shell',
          devServer: { running: false, name: null, port: null, startedAt: null },
        },
      },
    }),
  );
  assert.match(shellHtml, /button-eren-devserver-start/);
  assert.match(shellHtml, /Start preview/);
});

test('Console tab renders error counts, Ask Eren to fix button, and formats errors for same conversation', () => {
  const entries = [
    {
      id: 'e1',
      level: 'error',
      kind: 'error',
      message: 'ReferenceError: foo is not defined',
      url: 'app.js',
      line: 12,
      timestamp: 1000,
    },
    {
      id: 'e2',
      level: 'warn',
      kind: 'console',
      message: 'Deprecated usage',
      timestamp: 1001,
    },
  ];
  const prompt = formatConsoleErrorsForEren(entries, 'index.html');
  assert.match(prompt, /ReferenceError: foo is not defined \(app\.js:12\)/);
  assert.match(prompt, /Deprecated usage/);

  const consoleHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-1',
      userId: 'user-1',
      onDismiss: () => undefined,
      onAskErenToFix: () => undefined,
      testInitialState: {
        token: 'tok',
        tab: 'console',
        status: 'error',
        consoleEntries: entries,
      },
    }),
  );
  assert.match(consoleHtml, /Errors: 1/);
  assert.match(consoleHtml, /Warnings: 1/);
  assert.match(consoleHtml, /button-eren-preview-ask-fix/);
  assert.match(consoleHtml, /Ask Eren to fix/);
  assert.match(consoleHtml, /ReferenceError: foo is not defined/);
});

test('Files tab highlights changed files and renders read-only FileCodeEditor when viewing non-HTML files', () => {
  const filesHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-1',
      userId: 'user-1',
      changedFiles: [{ path: 'index.html', operation: 'created' }],
      onDismiss: () => undefined,
      testInitialState: {
        token: 'tok',
        tab: 'files',
        files: [
          { path: 'index.html', type: 'file', size: 100 },
          { path: 'src/main.ts', type: 'file', size: 50 },
        ],
        selectedFile: {
          path: 'src/main.ts',
          content: 'const ready = true;',
        },
      },
    }),
  );

  assert.match(filesHtml, /eren-preview-file-index\.html/);
  assert.match(filesHtml, /eren-preview-file-src\/main\.ts/);
  assert.match(filesHtml, /Read-only/);
  assert.match(filesHtml, /const ready = true;/);
});

test('EREN Phase 7 UI: ErenLivePreviewPanel displays dev-server lifecycle telemetry and crash diagnostics', () => {
  const runningHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-p7',
      userId: 'user-1',
      onDismiss: () => undefined,
      testInitialState: {
        token: 'tok-p7',
        pagePath: 'dashboard.html',
        status: 'live',
        consoleEntries: [
          {
            id: 'c1',
            level: 'error',
            kind: 'error',
            message: 'Uncaught SecurityError',
            timestamp: 1000,
          },
        ],
        info: {
          projectId: 'proj-p7',
          hasEntryFile: true,
          entryFiles: ['index.html', 'dashboard.html'],
          defaultEntryPath: 'index.html',
          hasDevScript: true,
          hasStartScript: true,
          devScriptName: 'dev',
          terminalMode: 'shell',
          devServer: {
            running: true,
            name: 'dev',
            port: 4123,
            startedAt: 1730000000000,
            state: 'healthy',
            healthStatus: 'listening',
            pid: 4821,
            restartCount: 1,
            lastRestartAt: 1730000050000,
          },
        },
      },
    }),
  );

  assert.match(runningHtml, /Dev server running on port 4123/);
  assert.match(runningHtml, /data-testid="eren-devserver-lifecycle"/);
  assert.match(runningHtml, /State: healthy/);
  assert.match(runningHtml, /Health: listening/);
  assert.match(runningHtml, /PID: 4821/);
  assert.match(runningHtml, /Restarts: 1/);
  assert.match(runningHtml, /Path: \/dashboard\.html/);
  assert.match(runningHtml, /Console errors: 1/);

  const crashedHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-p7-crash',
      userId: 'user-1',
      onDismiss: () => undefined,
      testInitialState: {
        token: 'tok-p7-c',
        status: 'error',
        info: {
          projectId: 'proj-p7-crash',
          hasEntryFile: false,
          entryFiles: [],
          defaultEntryPath: null,
          hasDevScript: true,
          hasStartScript: false,
          devScriptName: 'dev',
          terminalMode: 'shell',
          devServer: {
            running: false,
            name: 'dev',
            port: 4124,
            startedAt: 1730000000000,
            state: 'crashed',
            healthStatus: 'unhealthy',
            exitCode: 1,
            restartCount: 2,
            failureReason: 'PORT_MISMATCH (expected 4124, bound 3000)',
          },
        },
      },
    }),
  );

  assert.match(crashedHtml, /data-testid="eren-devserver-crash"/);
  assert.match(crashedHtml, /State: crashed/);
  assert.match(crashedHtml, /Exit code: 1/);
  assert.match(crashedHtml, /Restarts: 2/);
  assert.match(crashedHtml, /PORT_MISMATCH \(expected 4124, bound 3000\)/);
});

test('EREN Phase 8 UI: renders Back/Forward/Fullscreen controls, Install Deps action, Stale banner, and Diagnostics tab', () => {
  const missingDepsHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-p8-deps',
      userId: 'user-1',
      onDismiss: () => undefined,
      testInitialState: {
        token: 'tok-p8-deps',
        tab: 'preview',
        isFullscreen: true,
        info: {
          projectId: 'proj-p8-deps',
          hasEntryFile: false,
          entryFiles: [],
          defaultEntryPath: null,
          hasDevScript: true,
          hasStartScript: false,
          devScriptName: 'dev',
          terminalMode: 'shell',
          runtime: {
            framework: 'vite-react',
            frameworkLabel: 'React + Vite',
            appKind: 'spa',
            packageManager: 'pnpm',
            rootSubdir: 'web',
            hmrSupported: true,
            missingDependencies: true,
            missingDependencyReason: 'node_modules missing in web',
            installCommand: 'pnpm install',
          },
          diagnostics: {
            framework: 'vite-react',
            frameworkLabel: 'React + Vite',
            appKind: 'spa',
            packageManager: 'pnpm',
            rootSubdir: 'web',
            hmrSupported: true,
            missingDependencies: true,
            missingDependencyReason: 'node_modules missing in web',
            installCommand: 'pnpm install',
          },
          devServer: {
            running: false,
            name: null,
            port: null,
            startedAt: null,
            state: 'stopped',
            healthStatus: 'dead',
          },
        },
      },
    }),
  );

  assert.match(missingDepsHtml, /is-fullscreen/);
  assert.match(missingDepsHtml, /data-testid="button-eren-preview-back"/);
  assert.match(missingDepsHtml, /data-testid="button-eren-preview-forward"/);
  assert.match(missingDepsHtml, /data-testid="button-eren-preview-fullscreen"/);
  assert.match(missingDepsHtml, /data-testid="tab-eren-preview-diagnostics"/);
  assert.match(missingDepsHtml, /data-testid="badge-eren-diagnostics-issues"/);
  assert.match(missingDepsHtml, /data-testid="eren-preview-runtime-badge"/);
  assert.match(missingDepsHtml, /React \+ Vite/);
  assert.match(missingDepsHtml, /data-testid="button-eren-devserver-install"/);
  assert.match(missingDepsHtml, /data-testid="button-eren-empty-install"/);
  assert.match(missingDepsHtml, /pnpm install/);

  const diagHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-p8-diag',
      userId: 'user-1',
      onDismiss: () => undefined,
      onAskErenToFix: () => undefined,
      testInitialState: {
        token: 'tok-p8-diag',
        tab: 'diagnostics',
        status: 'error',
        consoleEntries: [
          {
            id: 'net-1',
            level: 'error',
            kind: 'network_error',
            message: 'HTTP 502 Bad Gateway',
            url: '/api/users',
            timestamp: 2000,
          },
        ],
        info: {
          projectId: 'proj-p8-diag',
          hasEntryFile: true,
          entryFiles: ['index.html'],
          defaultEntryPath: 'index.html',
          hasDevScript: true,
          hasStartScript: true,
          devScriptName: 'dev',
          terminalMode: 'shell',
          runtime: {
            framework: 'fullstack',
            frameworkLabel: 'Full-Stack Web',
            appKind: 'fullstack',
            packageManager: 'npm',
            rootSubdir: 'frontend',
            backendSubdir: 'backend',
            isFullStack: true,
            hmrSupported: true,
          },
          diagnostics: {
            framework: 'fullstack',
            frameworkLabel: 'Full-Stack Web',
            appKind: 'fullstack',
            packageManager: 'npm',
            rootSubdir: 'frontend',
            backendSubdir: 'backend',
            isFullStack: true,
            hmrSupported: true,
            httpHealthStatus: 'healthy',
            httpStatusCode: 200,
            latencyMs: 14,
            wsStatus: 'connected',
            wsActiveConnections: 1,
            stale: true,
            staleReason: 'vite.config.ts changed; restart preview server',
            actionableError: 'Backend /api/users returned 502',
            recoveryHint: 'Restart server and verify backend health',
            backendProcess: {
              name: 'eren-preview-backend',
              port: 4510,
              running: true,
              state: 'listening',
              healthStatus: 'healthy',
            },
          },
          devServer: {
            running: true,
            name: 'eren-preview-frontend',
            port: 4511,
            startedAt: 1730000000000,
            state: 'listening',
            healthStatus: 'healthy',
            httpHealthStatus: 'healthy',
            lastHealthLatencyMs: 14,
            wsStatus: 'connected',
            wsActiveConnections: 1,
            staleReason: 'vite.config.ts changed; restart preview server',
            pid: 9100,
            restartCount: 0,
            logs: ['VITE ready in 210 ms', 'Backend /api mounted on 4510'],
          },
        },
      },
    }),
  );

  assert.match(diagHtml, /data-testid="panel-eren-preview-diagnostics"/);
  assert.match(diagHtml, /data-testid="eren-devserver-stale"/);
  assert.match(diagHtml, /data-testid="button-eren-devserver-restart"/);
  assert.match(diagHtml, /Restart \(Stale\)/);
  assert.match(diagHtml, /data-testid="eren-diagnostics-alert"/);
  assert.match(diagHtml, /Backend \/api\/users returned 502/);
  assert.match(diagHtml, /Full-Stack Backend/);
  assert.match(diagHtml, /Running \(port 4510\)/);
  assert.match(diagHtml, /Latency: 14 ms/);
  assert.match(diagHtml, /Failed Network Requests \(1\)/);
  assert.match(diagHtml, /HTTP 502 Bad Gateway \(\/api\/users\)/);
  assert.match(diagHtml, /VITE ready in 210 ms/);
  assert.match(diagHtml, /data-testid="button-eren-diagnostics-ask-fix"/);
});

test('EREN Phase 8 human-preview fix: uncompiled dev project with root index.html waits for dev server gate unless built output exists', () => {
  const unbuiltViteHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-vite-boot',
      userId: 'user-1',
      onDismiss: () => undefined,
      testInitialState: {
        token: 'tok-vite-boot',
        tab: 'preview',
        status: 'loading',
        info: {
          projectId: 'proj-vite-boot',
          hasEntryFile: true,
          entryFiles: ['index.html'],
          defaultEntryPath: 'index.html',
          hasDevScript: true,
          hasStartScript: false,
          devScriptName: 'dev',
          terminalMode: 'shell',
          runtime: {
            framework: 'vite-react',
            frameworkLabel: 'React + Vite',
            appKind: 'spa',
            hasBuildOutput: false,
            buildOutputDir: null,
          },
          devServer: {
            running: false,
            state: 'stopped',
            healthStatus: 'dead',
          },
        },
      },
    }),
  );

  assert.match(unbuiltViteHtml, /data-testid="eren-preview-needs-devserver"/);
  assert.doesNotMatch(unbuiltViteHtml, /data-testid="iframe-eren-preview"/);

  const builtViteHtml = renderToStaticMarkup(
    createElement(ErenLivePreviewPanel, {
      open: true,
      projectId: 'proj-vite-built',
      userId: 'user-1',
      onDismiss: () => undefined,
      testInitialState: {
        token: 'tok-vite-built',
        tab: 'preview',
        status: 'live',
        info: {
          projectId: 'proj-vite-built',
          hasEntryFile: true,
          entryFiles: ['dist/index.html', 'index.html'],
          defaultEntryPath: 'dist/index.html',
          hasDevScript: true,
          hasStartScript: false,
          devScriptName: 'dev',
          terminalMode: 'shell',
          runtime: {
            framework: 'vite-react',
            frameworkLabel: 'React + Vite',
            appKind: 'spa',
            hasBuildOutput: true,
            buildOutputDir: 'dist',
          },
          devServer: {
            running: false,
            state: 'stopped',
            healthStatus: 'dead',
          },
        },
      },
    }),
  );

  assert.match(builtViteHtml, /data-testid="iframe-eren-preview"/);
});

