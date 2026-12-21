/**
 * layerContract — B+ 作用域层栈的静态契约（计划 I7）。
 *
 * 目的：把「迁移后的浮层不得再裸写 fixed inset-0 / body portal / 自建 Esc」
 * 变成可执行的反例自检，而不是只靠人工 review。扫描面刻意只覆盖本期迁移的
 * 生产文件；全仓存量债务由 scripts/airspace-guard.mjs 的基线棘轮管理。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const R = 'src/renderer/src';

/** 已迁移的生产文件（LayerSurface/LayerRoot 是原语 owner，单独豁免）。 */
const MIGRATED_FILES = [
  `${R}/components/OverlaySurface.tsx`,
  `${R}/components/ColumnOverlay.tsx`,
  `${R}/components/DialogFrame.tsx`,
  `${R}/components/ScheduledView.tsx`,
  `${R}/components/HtmlPreviewZoom.tsx`,
  `${R}/components/attachments.tsx`,
  `${R}/components/cron/RunDetailModal.tsx`,
  `${R}/components/cron/SessionPickerModal.tsx`,
  `${R}/components/FolderBrowserModal.tsx`,
  `${R}/components/race/ArtifactZoom.tsx`,
  `${R}/components/SubagentTranscript.tsx`,
  `${R}/components/stream/leaves/PlanDocCard.tsx`,
  `${R}/components/ArchivedView.tsx`,
  `${R}/components/SettingsStorageCards.tsx`,
  `${R}/components/SettingsExtensions.tsx`,
  `${R}/components/SettingsSubagents.tsx`,
  `${R}/components/SettingsPricingPane.tsx`,
  `${R}/components/race/LaneZoom.tsx`,
  `${R}/components/race/RoleTuneDialog.tsx`,
  `${R}/components/mission/MissionControl.tsx`,
  `${R}/components/workspace/FileTree.tsx`,
  `${R}/components/workspace/FilePreviewChrome.tsx`,
  `${R}/components/workspace/EditorTabBar.tsx`,
  `${R}/components/SelectionChip.tsx`,
  `${R}/components/WorkflowRail.tsx`,
  `${R}/components/DotMenu.tsx`,
  `${R}/components/WebPermissionDialog.tsx`,
  `${R}/components/WebSendConfirmDialog.tsx`,
  `${R}/components/ConfirmActionDialog.tsx`,
  `${R}/components/TrustDialog.tsx`,
  `${R}/components/WorktreeDeleteDialog.tsx`,
  `${R}/components/composer/PromptEditorDialog.tsx`,
  `${R}/components/SelectionViewerModal.tsx`,
  `${R}/components/workspace/SessionWorkspaceDialog.tsx`,
  `${R}/components/SessionUsageChip.tsx`,
  `${R}/components/race/RaceSetup.tsx`,
  `${R}/components/WebExternalAnnotateDialog.tsx`,
  `${R}/components/composer/ComposerBars.tsx`,
];

/** 含全局 Esc 仲裁要求、需与 MIGRATED_FILES 一并受 L5 守卫的共享 hook。 */
const ESCAPE_GUARDED_HOOKS = [
  `${R}/hooks/usePlanAnnotation.ts`,
];

/** 原语 owner：唯一允许 createPortal 到 body / 计算 fixed 定位的文件。 */
const PRIMITIVE_OWNERS = new Set([
  `${R}/layers/LayerSurface.tsx`,
  `${R}/layers/LayerRoot.tsx`,
]);

/** 渲染浮层、必须委托统一底座的迁移宿主（TimePicker 是行内面板，不在此列）。 */
const OVERLAY_HOSTS = MIGRATED_FILES.filter(
  (file) => !file.endsWith('OverlaySurface.tsx') && !file.endsWith('ColumnOverlay.tsx'),
);

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

function parseTsx(source: string): ts.SourceFile {
  return ts.createSourceFile('contract.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function lineOfNode(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function extractStringChunks(node: ts.Node): string {
  const chunks: string[] = [];
  const walk = (n: ts.Node): void => {
    if (
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddle(n) ||
      ts.isTemplateTail(n)
    ) {
      chunks.push(n.text);
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return chunks.join(' ');
}

/** L1（AST）：JSX 元素的 className 同时含独立 fixed + inset-0 token（支持 spread 属性、免疫箭头函数与 data-airspace-safe={false}）。 */
export function scanFixedInset(source: string): string[] {
  const sf = parseTsx(source);
  const hits: string[] = [];
  const hasFixedAndInset = (clsText: string): boolean =>
    /(?:^|\s)fixed(?:\s|$)/.test(clsText) && /(?:^|\s)inset-0(?:\s|$)/.test(clsText);
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      let hasSafeAttr = false;
      let clsText = '';
      for (const prop of node.attributes.properties) {
        if (ts.isJsxAttribute(prop)) {
          const name = prop.name.getText(sf);
          if (name === 'data-airspace-safe') {
            const isFalse =
              prop.initializer &&
              ts.isJsxExpression(prop.initializer) &&
              prop.initializer.expression?.kind === ts.SyntaxKind.FalseKeyword;
            if (!isFalse) hasSafeAttr = true;
          }
          if (name === 'className' && prop.initializer) clsText += ` ${extractStringChunks(prop.initializer)}`;
        } else if (ts.isJsxSpreadAttribute(prop)) {
          const expr = prop.expression;
          if (ts.isObjectLiteralExpression(expr)) {
            for (const sp of expr.properties) {
              if (!ts.isPropertyAssignment(sp)) continue;
              const spKey =
                ts.isIdentifier(sp.name) || ts.isStringLiteral(sp.name) ? sp.name.text : null;
              if (spKey === 'className') {
                clsText += ` ${extractStringChunks(sp.initializer)}`;
              }
            }
          }
        }
      }
      if (!hasSafeAttr && hasFixedAndInset(clsText)) {
        hits.push(`${lineOfNode(sf, node)}: <${node.tagName.getText(sf)}>`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** L2（AST）：createPortal 直接或经别名/变量挂 document.body（含 window.document.body）。 */
export function scanBodyPortal(source: string): string[] {
  const sf = parseTsx(source);
  const portalNames = new Set(['createPortal']);
  const bodyVars = new Set<string>();
  const hits: string[] = [];

  const isDocObj = (expr: ts.Expression): boolean =>
    expr.getText(sf) === 'document' || expr.getText(sf) === 'window.document';

  const isDocBodyExpr = (expr: ts.Expression): boolean => {
    if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'body' && isDocObj(expr.expression)) {
      return true;
    }
    if (
      ts.isElementAccessExpression(expr) &&
      isDocObj(expr.expression) &&
      ts.isStringLiteral(expr.argumentExpression) &&
      expr.argumentExpression.text === 'body'
    ) {
      return true;
    }
    return ts.isIdentifier(expr) && bodyVars.has(expr.text);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const el of node.importClause.namedBindings.elements) {
        if ((el.propertyName?.text ?? el.name.text) === 'createPortal') portalNames.add(el.name.text);
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (ts.isIdentifier(node.initializer) && portalNames.has(node.initializer.text)) {
        portalNames.add(node.name.text);
      }
      if (isDocBodyExpr(node.initializer)) {
        bodyVars.add(node.name.text);
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 2) {
      const callee = ts.isIdentifier(node.expression)
        ? portalNames.has(node.expression.text)
        : ts.isPropertyAccessExpression(node.expression) && portalNames.has(node.expression.name.text);
      if (callee && isDocBodyExpr(node.arguments[1]!)) {
        hits.push(`${lineOfNode(sf, node)}: ${node.expression.getText(sf)}(..., body)`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** L3b（AST）：迁移宿主禁止绕过原语调用 createPortal / 写入 position:'fixed' / 访问 document.body（仅 FileTree 拖放 ghost 豁免）。 */
export function scanHostBypass(source: string, relFile = ''): string[] {
  const sf = parseTsx(source);
  const portalNames = new Set(['createPortal']);
  const hits: string[] = [];
  const allowFileTreeDragGhost = relFile.endsWith('components/workspace/FileTree.tsx');

  const isDocObj = (expr: ts.Expression): boolean =>
    expr.getText(sf) === 'document' || expr.getText(sf) === 'window.document';

  const isBodyAccess = (node: ts.Node): boolean =>
    (ts.isPropertyAccessExpression(node) && node.name.text === 'body' && isDocObj(node.expression)) ||
    (ts.isElementAccessExpression(node) &&
      isDocObj(node.expression) &&
      ts.isStringLiteral(node.argumentExpression) &&
      node.argumentExpression.text === 'body');

  const isGhostAppend = (node: ts.Node): boolean =>
    allowFileTreeDragGhost &&
    ts.isPropertyAccessExpression(node.parent) &&
    node.parent.name.text === 'appendChild' &&
    ts.isCallExpression(node.parent.parent) &&
    node.parent.parent.arguments[0]?.getText(sf) === 'ghost';

  const containsFixedToken = (node: ts.Node): boolean =>
    /(?:^|\s)fixed(?:\s|$)/.test(extractStringChunks(node));

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const el of node.importClause.namedBindings.elements) {
        if ((el.propertyName?.text ?? el.name.text) === 'createPortal') portalNames.add(el.name.text);
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isIdentifier(node.initializer) && portalNames.has(node.initializer.text)) {
      portalNames.add(node.name.text);
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression)
        ? portalNames.has(node.expression.text)
        : ts.isPropertyAccessExpression(node.expression) && portalNames.has(node.expression.name.text);
      if (callee) hits.push(`${lineOfNode(sf, node)}: createPortal`);
    }
    if (isBodyAccess(node) && !isGhostAppend(node)) {
      hits.push(`${lineOfNode(sf, node)}: document.body`);
    }
    if (ts.isPropertyAssignment(node)) {
      const key = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
        ? node.name.text
        : ts.isComputedPropertyName(node.name)
          ? extractStringChunks(node.name.expression).trim()
          : null;
      if (key === 'position' && containsFixedToken(node.initializer)) {
        hits.push(`${lineOfNode(sf, node)}: position-fixed-style`);
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ((ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'position') ||
        (ts.isElementAccessExpression(node.left) &&
          ts.isStringLiteral(node.left.argumentExpression) &&
          node.left.argumentExpression.text === 'position')) &&
      containsFixedToken(node.right)
    ) {
      hits.push(`${lineOfNode(sf, node)}: position-fixed-assign`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** L5（AST）：自建 Escape keydown（含 window.onkeydown / window['addEventListener'] / `'Esc' + 'ape'` / 独立 handler 函数）。 */
export function scanSelfEscape(source: string): string[] {
  const sf = parseTsx(source);
  const escapeVars = new Set<string>();
  const hits: string[] = [];

  const foldStr = (node: ts.Node): string | null => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = foldStr(node.left);
      const r = foldStr(node.right);
      if (l !== null && r !== null) return l + r;
    }
    return null;
  };

  const isEscapeRef = (node: ts.Node): boolean => {
    const folded = foldStr(node);
    if (folded !== null) return folded === 'Escape';
    return ts.isIdentifier(node) && escapeVars.has(node.text);
  };

  const fnMentionsEscape = (fn: ts.Node): boolean => {
    let found = false;
    const w = (n: ts.Node): void => {
      if (found) return;
      if (isEscapeRef(n)) { found = true; return; }
      ts.forEachChild(n, w);
    };
    w(fn);
    return found;
  };

  const fnDefs = new Map<string, ts.Node>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (foldStr(node.initializer) === 'Escape') {
        escapeVars.add(node.name.text);
      }
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
        fnDefs.set(node.name.text, node.initializer);
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name) fnDefs.set(node.name.text, node);
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const isAddEventListener = (expr: ts.Expression): boolean =>
    (ts.isPropertyAccessExpression(expr) && expr.name.text === 'addEventListener') ||
    (ts.isElementAccessExpression(expr) &&
      ts.isStringLiteral(expr.argumentExpression) &&
      expr.argumentExpression.text === 'addEventListener');

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      isAddEventListener(node.expression) &&
      node.arguments.length >= 2 &&
      foldStr(node.arguments[0]!) === 'keydown'
    ) {
      const handler = node.arguments[1]!;
      const resolved = ts.isIdentifier(handler) ? fnDefs.get(handler.text) : handler;
      if (resolved && fnMentionsEscape(resolved)) {
        hits.push(`${lineOfNode(sf, node)}: addEventListener('keydown', ...Escape)`);
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.name.text === 'onkeydown'
    ) {
      const resolved = ts.isIdentifier(node.right) ? fnDefs.get(node.right.text) : node.right;
      if (resolved && fnMentionsEscape(resolved)) {
        hits.push(`${lineOfNode(sf, node)}: onkeydown=...Escape`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** L6（AST）：LayerSurface/OverlaySurface/ColumnOverlay/DialogFrame 宿主禁止直接调用旧 useOverlayTransition。 */
export function scanLegacyOverlayTransition(source: string): string[] {
  const sf = parseTsx(source);
  const hookNames = new Set(['useOverlayTransition']);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const el of node.importClause.namedBindings.elements) {
        if ((el.propertyName?.text ?? el.name.text) === 'useOverlayTransition') {
          hookNames.add(el.name.text);
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && hookNames.has(node.expression.text)) {
      hits.push(`${lineOfNode(sf, node)}: ${node.expression.text}(...)`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function discoverLayerHosts(): string[] {
  return walkTsx(join(ROOT, R))
    .map((file) => relative(ROOT, file).replace(/\\/g, '/'))
    .filter((rel) => /from '.*(OverlaySurface|ColumnOverlay|DialogFrame)'/.test(read(rel)))
    .sort();
}

function walkTsx(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkTsx(full, acc);
    else if (name.endsWith('.tsx') && !name.endsWith('.test.tsx')) acc.push(full);
  }
  return acc;
}

describe('layerContract · 迁移文件静态契约', () => {
  it('L1：迁移文件无裸 fixed inset-0（safe 标注除外）', () => {
    const violations = MIGRATED_FILES.flatMap((file) =>
      scanFixedInset(read(file)).map((hit) => `${file}:${hit}`),
    );
    expect(violations).toEqual([]);
  });

  it('L2：迁移文件无 createPortal(..., document.body)', () => {
    const violations = MIGRATED_FILES.filter((file) => !PRIMITIVE_OWNERS.has(file)).flatMap((file) =>
      scanBodyPortal(read(file)).map((hit) => `${file}:${hit}`),
    );
    expect(violations).toEqual([]);
  });

  it('L3：迁移宿主全部委托统一底座且不绕过原语，LayerSurface 仍是 zIndex/data-layer-* 唯一 owner', () => {
    for (const file of OVERLAY_HOSTS) {
      const source = read(file);
      expect(source, `${file} 未委托统一层底座`).toMatch(
        /from '.*(OverlaySurface|ColumnOverlay|DialogFrame|PopoverSurface|LayerSurface)'/,
      );
      if (!PRIMITIVE_OWNERS.has(file)) {
        const bypass = scanHostBypass(source, file);
        expect(bypass, `${file} 存在绕过原语的 portal/fixed 写法`).toEqual([]);
      }
    }
    const surface = read(`${R}/layers/LayerSurface.tsx`);
    expect(surface).toContain('LAYER_PRIORITY_STRIDE');
    expect(surface).toContain("'data-layer-scope'");
    expect(surface).toContain("'data-layer-priority'");
    expect(surface).toContain("'data-layer-seq'");
  });

  it('L4：只有 App.tsx 与 ChatView.tsx 挂持久 scope root', () => {
    const hosts = walkTsx(join(ROOT, R))
      .filter((file) => {
        const rel = relative(ROOT, file).replace(/\\/g, '/');
        if (rel.startsWith(`${R}/layers/`)) return false;
        return /<LayerRoot\b/.test(readFileSync(file, 'utf8'));
      })
      .map((file) => relative(ROOT, file).replace(/\\/g, '/'))
      .sort();
    expect(hosts).toEqual([`${R}/App.tsx`, `${R}/components/ChatView.tsx`]);
  });

  it('L5：迁移文件与共享批注 hook 无自建 Escape keydown', () => {
    const violations = [...MIGRATED_FILES, ...ESCAPE_GUARDED_HOOKS].flatMap((file) =>
      scanSelfEscape(read(file)).map((hit) => `${file}:${hit}`),
    );
    expect(violations).toEqual([]);
  });

  it('L6：全仓 LayerSurface 宿主不得直接调用旧 useOverlayTransition（必须用 useLayerTransition）', () => {
    const hosts = discoverLayerHosts();
    expect(hosts.length).toBeGreaterThan(20);
    const violations = hosts.flatMap((file) =>
      scanLegacyOverlayTransition(read(file)).map((hit) => `${file}:${hit}`),
    );
    expect(violations).toEqual([]);
  });
});

describe('layerContract · 反例自检（证明扫描器真会红）', () => {
  it('裸 fixed inset-0（含箭头函数/多行 className/假 safe 属性/spread/false）会被 L1 抓到', () => {
    expect(scanFixedInset('<div className="fixed inset-0 z-40" onClick={close} />')).toHaveLength(1);
    expect(scanFixedInset('<div onClick={() => close()} className="fixed inset-0 z-40" />')).toHaveLength(1);
    expect(scanFixedInset('<div data-note="not data-airspace-safe" className="fixed inset-0 z-40" />')).toHaveLength(1);
    expect(scanFixedInset('<div data-airspace-safe={false} className="fixed inset-0 z-40" />')).toHaveLength(1);
    expect(scanFixedInset('<div {...{ className: "fixed inset-0 z-40" }} />')).toHaveLength(1);
    expect(scanFixedInset('<div {...{ "className": "fixed inset-0 z-40" }} />')).toHaveLength(1);
    expect(scanFixedInset('<div className={cx(\n  "fixed inset-0",\n  "z-40",\n)} />')).toHaveLength(1);
    expect(scanFixedInset('<div className="not-fixed inset-0 z-40" />')).toHaveLength(0);
    expect(scanFixedInset('<div className="fixed inset-0 z-10" onClick={() => close()} data-airspace-safe="local" />')).toHaveLength(0);
  });

  it('迁移宿主绕过原语的别名 createPortal / document.body / ghost 越界 / 模板与三元 position:fixed 会被 L3b 抓到', () => {
    expect(scanHostBypass("import { createPortal as cp } from 'react-dom'; cp(<div />, root);")).toHaveLength(1);
    expect(scanHostBypass("import { createPortal } from 'react-dom'; const cp = createPortal; cp(<div />, root);")).toHaveLength(1);
    expect(scanHostBypass("const el = document['body'];")).toHaveLength(1);
    expect(scanHostBypass("const el = window.document.body;")).toHaveLength(1);
    expect(scanHostBypass("document.body.appendChild(ghost);", 'src/renderer/src/components/Other.tsx')).toHaveLength(1);
    expect(scanHostBypass("document.body.appendChild(ghost);", 'src/renderer/src/components/workspace/FileTree.tsx')).toHaveLength(0);
    expect(scanHostBypass("const s = { position: `fixed` };")).toHaveLength(1);
    expect(scanHostBypass("const s = { position: 'fixed-foo' };")).toHaveLength(0);
    expect(scanHostBypass("const s = { ['position']: ok ? 'fixed' : 'absolute' };")).toHaveLength(1);
    expect(scanHostBypass("el.style['position'] = 'fixed';")).toHaveLength(1);
    expect(scanHostBypass("<OverlaySurface mode=\"window\" />")).toHaveLength(0);
  });

  it('createPortal(..., document.body) 会被 L2 抓到（含多行/变量别名/window.document.body/本地别名）', () => {
    expect(scanBodyPortal('createPortal(<div />, document.body);')).toHaveLength(1);
    expect(scanBodyPortal('createPortal(<div />, window.document.body);')).toHaveLength(1);
    expect(scanBodyPortal('const cp = createPortal; cp(<div />, document.body);')).toHaveLength(1);
    expect(scanBodyPortal('createPortal(\n  <div className="fixed inset-0" />,\n  document.body,\n);')).toHaveLength(1);
    expect(scanBodyPortal('const b = document.body; createPortal(<div />, b);')).toHaveLength(1);
    expect(scanBodyPortal('createPortal(<div />, root);')).toHaveLength(0);
  });

  it('自建 Escape keydown 会被 L5 抓到（含常量别名/拼接/bracket addEventListener/独立 handler/onkeydown）', () => {
    const bad = "window.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });";
    const alias = "const K = 'Escape'; const onKey = (e) => { if (e.code === K) close(); }; window.addEventListener('keydown', onKey);";
    const concat = "window['addEventListener']('keydown', (e) => { if (e.key === 'Esc' + 'ape') close(); });";
    const prop = "window.onkeydown = (e) => { if (e.key === 'Escape') close(); };";
    expect(scanSelfEscape(bad)).toHaveLength(1);
    expect(scanSelfEscape(alias)).toHaveLength(1);
    expect(scanSelfEscape(concat)).toHaveLength(1);
    expect(scanSelfEscape(prop)).toHaveLength(1);
    const arrowOnly = "window.addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft') prev(); });";
    expect(scanSelfEscape(arrowOnly)).toHaveLength(0);
  });

  it('旧 useOverlayTransition（含导入别名）会被 L6 抓到，仅导入 MODAL_DURATION 放行', () => {
    expect(scanLegacyOverlayTransition("const { mounted } = useOverlayTransition(open, MODAL_DURATION);")).toHaveLength(1);
    expect(scanLegacyOverlayTransition("import { useOverlayTransition as useOT } from './x'; useOT(open);")).toHaveLength(1);
    expect(scanLegacyOverlayTransition("import { MODAL_DURATION } from './useOverlayTransition';")).toHaveLength(0);
  });
});
