/**
 * layout-lint — 离屏 Electron 几何 Lint 门禁（Tier 2，复用 layoutLintCore.mjs 唯一真源）。
 *
 * 在 Electron 离屏窗口（dpr=1）中构建并渲染真实桌面 Tailwind CSS + PoC-A（工作区顶栏/Rail/
 * 活动流 22px 纵轴/22px 树步长）与 PoC-B（桌面弹窗静动分流/对称三列头行/光学偏移/.card-sweep），
 * 用同一份 `layoutLintCore.mjs` 验收：
 *   1. 交付态：0 几何违规（DOM 盒容差 ≤ 0.5px）、0 陈旧豁免；
 *   2. `--selftest`：在活 DOM 上注入 6 类真实回归反例（card-sweep::after 叠 border-t、
 *      静态 DialogHeader 挂 border-b、0.6px 纵轴漂移、FileTree 顶栏退回 items-center 偏 4px、
 *      对称头行退回 justify-between 偏离中轴、陈旧 data-layout-exempt），每条均必须转红（契约 203）。
 *
 * 用法：
 *   node node_modules/electron/cli.js scripts/layout-lint.cjs
 *   node node_modules/electron/cli.js scripts/layout-lint.cjs --selftest
 */
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { app, BrowserWindow } = require('electron');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.setPath('userData', path.join(app.getPath('temp'), 'cs-layout-lint'));

const ROOT = path.join(__dirname, '..');
const CUSTOM_NODE = process.env.CS_PROBE_NODE;
const SELFTEST = process.argv.slice(2).includes('--selftest');
const WORK = path.join(ROOT, '.dev', 'layout-lint');

let failures = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

function buildDesktopCss() {
  const out = path.join(WORK, 'index.css');
  // 临时扩展 Tailwind 扫描面以包含 scripts/layout-lint-entry.tsx 中的类名（项目为 ESM，生成 .mjs 配置）
  const baseCfgUrl = pathToFileURL(path.join(ROOT, 'tailwind.config.js')).href;
  const mjsCfgPath = path.join(WORK, 'tailwind.lint.config.mjs');
  fs.writeFileSync(
    mjsCfgPath,
    `import base from ${JSON.stringify(baseCfgUrl)};\n` +
      `export default { ...base, content: [...base.content, ${JSON.stringify(path.join(ROOT, 'scripts', 'layout-lint-entry.tsx').replace(/\\/g, '/'))}] };\n`,
  );
  const execBin = CUSTOM_NODE || process.execPath;
  const execEnv = CUSTOM_NODE ? process.env : { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  execFileSync(
    execBin,
    [
      path.join(ROOT, 'node_modules', 'tailwindcss', 'lib', 'cli.js'),
      '-c', mjsCfgPath,
      '-i', path.join(ROOT, 'src', 'renderer', 'src', 'styles', 'index.css'),
      '-o', out,
    ],
    { cwd: ROOT, env: execEnv, stdio: 'pipe' },
  );
  return out;
}

function buildBundle() {
  const out = path.join(WORK, 'entry.bundle.js');
  const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));
  esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'layout-lint-entry.tsx')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    jsx: 'automatic',
    loader: { '.tsx': 'tsx', '.ts': 'ts', '.json': 'json' },
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: {
      '@': path.join(ROOT, 'src', 'renderer', 'src'),
      '@shared': path.join(ROOT, 'src', 'shared'),
      '@shared-ui': path.join(ROOT, 'src', 'shared-ui'),
    },
    outfile: out,
  });
  return out;
}

void app.whenReady().then(async () => {
  const watchdog = setTimeout(() => {
    console.error('[layout-lint] 执行超时 (30s)，强制退出');
    app.exit(1);
  }, 30_000);
  watchdog.unref();
  let win = null;
  try {
    fs.mkdirSync(WORK, { recursive: true });
    buildDesktopCss();
    buildBundle();

    const coreMod = await import(pathToFileURL(path.join(__dirname, 'lib', 'layoutLintCore.mjs')).href);
    const injectable = coreMod.buildInjectableLintScript();

    const cssUrl = pathToFileURL(path.join(WORK, 'index.css')).href;
    const html = `<!doctype html>
<html lang="zh-CN" data-mode="light">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'self' file:; style-src 'self' file: 'unsafe-inline'; script-src 'self' file: 'unsafe-inline';" />
  <link rel="stylesheet" href="${cssUrl}" />
  <style>body { margin: 0; background: var(--bg-canvas, #f7f6f4); }</style>
  <script>
    window.__lintErrors = [];
    window.addEventListener('error', function (e) {
      window.__lintErrors.push(String((e.error && e.error.stack) || e.message));
    });
  </script>
</head>
<body>
  <div id="root"></div>
  <script src="entry.bundle.js"></script>
</body>
</html>`;
    const page = path.join(WORK, 'index.html');
    fs.writeFileSync(page, html);

    win = new BrowserWindow({ width: 1024, height: 960, show: false, webPreferences: { offscreen: true } });
    const pageErrors = [];
    win.webContents.on('console-message', (ev) => {
      if (ev.level === 'error') pageErrors.push(String(ev.message).slice(0, 300));
    });
    win.webContents.on('did-fail-load', (_ev, code, desc) => {
      pageErrors.push(`did-fail-load(${code}): ${desc}`);
    });
    win.webContents.on('render-process-gone', (_ev, details) => {
      pageErrors.push(`render-process-gone: ${details.reason}`);
    });
    await win.loadFile(page);
    await win.webContents.executeJavaScript('document.fonts.ready.then(() => 1)');
    await new Promise((r) => setTimeout(r, 250));
    await win.webContents.executeJavaScript(injectable);

    const runtimeErrors = await win.webContents.executeJavaScript('window.__lintErrors || []');
    const allErrors = [...pageErrors, ...runtimeErrors];
    const cleanRes = await win.webContents.executeJavaScript('window.__CS_LAYOUT_LINT__(document.getElementById("root"))');
    console.log('\n=== layout-lint 交付态（PoC-A 工作区+活动流 / PoC-B 弹窗+对称头行+card-sweep）===');
    console.log('  stats:', JSON.stringify(cleanRes.stats));
    check(
      '交付态零几何违规（DOM 盒容差 ≤ 0.5px）',
      cleanRes.violations.length === 0,
      cleanRes.violations.length ? JSON.stringify(cleanRes.violations) : '0 violations',
    );
    check(
      '交付态零陈旧豁免',
      cleanRes.staleExemptions.length === 0,
      cleanRes.staleExemptions.length ? JSON.stringify(cleanRes.staleExemptions) : '0 stale',
    );
    check('交付态无未捕获页面错误', allErrors.length === 0, JSON.stringify(allErrors));

    if (SELFTEST) {
      console.log('\n=== layout-lint --selftest（6 类活 DOM 变异反例必须全部转红）===');
      const mutations = [
        {
          label: '反例 1（D4）：card-sweep 下方进行态行加回 border-t → 命中 stacked-divider',
          expectRule: 'stacked-divider',
          mutate: `(() => {
            const el = document.querySelector('[data-testid="poc-sweep-progress"]');
            const prev = el.style.borderTop;
            el.style.borderTop = '1px solid var(--line)';
            const r = window.__CS_LAYOUT_LINT__(document.getElementById('root'));
            el.style.borderTop = prev;
            return r;
          })()`,
        },
        {
          label: '反例 2（D3）：静态 DialogHeader 加回 border-b → 命中 edge-divider',
          expectRule: 'edge-divider',
          mutate: `(() => {
            const el = document.querySelector('[data-testid="poc-static-dialog"] [data-dialog-header]');
            const prev = el.style.borderBottom;
            el.style.borderBottom = '1px solid var(--line)';
            const r = window.__CS_LAYOUT_LINT__(document.getElementById('root'));
            el.style.borderBottom = prev;
            return r;
          })()`,
        },
        {
          label: '反例 3（A4）：活动流次行纵轴偏移 0.6px（破 0.5px 严容差）→ 命中 align-group-drift',
          expectRule: 'align-group-drift',
          mutate: `(() => {
            const el = document.querySelector('[data-testid="poc-activity-detail-wrap"]');
            const prev = el.style.paddingLeft;
            el.style.paddingLeft = '22.6px';
            const r = window.__CS_LAYOUT_LINT__(document.getElementById('root'));
            el.style.paddingLeft = prev;
            return r;
          })()`,
        },
        {
          label: '反例 4（A3）：FileTree 顶栏退回 h-10 items-center 居中 h-6（契约 832 偏 4px）→ 命中 topbar-axis-drift',
          expectRule: 'topbar-axis-drift',
          mutate: `(() => {
            const hdr = document.querySelector('[data-file-tree-header]');
            const row = document.querySelector('[data-testid="poc-file-tree-row"]');
            const p1 = hdr.style.alignItems;
            const p2 = row.style.height;
            hdr.style.alignItems = 'center';
            row.style.height = '24px';
            const r = window.__CS_LAYOUT_LINT__(document.getElementById('root'));
            hdr.style.alignItems = p1;
            row.style.height = p2;
            return r;
          })()`,
        },
        {
          label: '反例 5（A6）：对称头行退回 flex justify-between（ddaf40fb 偏离中轴）→ 命中 center-title-drift',
          expectRule: 'center-title-drift',
          mutate: `(() => {
            const hdr = document.querySelector('[data-testid="poc-sym-header"]');
            const p1 = hdr.style.display;
            const p2 = hdr.style.justifyContent;
            hdr.style.display = 'flex';
            hdr.style.justifyContent = 'space-between';
            const r = window.__CS_LAYOUT_LINT__(document.getElementById('root'));
            hdr.style.display = p1;
            hdr.style.justifyContent = p2;
            return r;
          })()`,
        },
        {
          label: '反例 6（豁免治理）：无违规节点挂 data-layout-exempt → 命中 stale-exemption',
          expectRule: 'stale-exemption',
          mutate: `(() => {
            const el = document.querySelector('[data-testid="poc-clean-exempt-target"]');
            el.setAttribute('data-layout-exempt', 'edge-divider:scroll-divider');
            const r = window.__CS_LAYOUT_LINT__(document.getElementById('root'));
            el.removeAttribute('data-layout-exempt');
            return r;
          })()`,
        },
      ];

      for (const m of mutations) {
        const res = await win.webContents.executeJavaScript(m.mutate);
        const hit =
          m.expectRule === 'stale-exemption'
            ? res.staleExemptions.some((s) => s.rule === 'stale-exemption')
            : res.violations.some((v) => v.rule === m.expectRule);
        check(
          m.label,
          hit,
          hit
            ? JSON.stringify(
                m.expectRule === 'stale-exemption'
                  ? res.staleExemptions[0]
                  : res.violations.find((v) => v.rule === m.expectRule),
              )
            : `未命中预期 ${m.expectRule}，实际=${JSON.stringify(res)}`,
        );
      }
    }

    clearTimeout(watchdog);
    console.log(failures === 0 ? '\nALL PASS' : `\nFAILED: ${failures} 项`);
    app.exit(failures === 0 ? 0 : 1);
  } catch (err) {
    clearTimeout(watchdog);
    console.error('[layout-lint] 执行异常：', err);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});
