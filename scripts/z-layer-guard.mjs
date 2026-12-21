#!/usr/bin/env node
/**
 * z-layer-guard — 桌面主窗 / 弹出窗 / 移动端统一 Z-Index 与浮层层级静态守卫（契约 445 / 480 / 801）。
 *
 * 规则（全部零基线，禁止新增破窗）：
 *   Z1-no-raw-z-literal     生产源码（src/renderer/src、src/shared-ui、mobile/src）禁止手写裸高数值
 *                           `z-[N]` / 标准档位 `z-40`/`z-50`/`z-60`（N >= 40，原语 `z`/`backdropZ` prop 除外）、
 *                           动态模板 `` `z-[${...}]` ``、内联/条件/间接常量 `zIndex`（>= 40）或命令式
 *                           `.style.zIndex` / `.style['zIndex']` / `.style.cssText` / `setProperty('z-index', ...)`
 *                           / `setAttribute('style', ...)`，必须统一消费三端真源：
 *                           - 桌面主窗：`src/renderer/src/layers/zIndex.ts`（Z_INDEX / Z_CLASS）
 *                           - 弹出窗：  `src/renderer/src/popup/popupZIndex.ts`（POPUP_Z）
 *                           - 移动端：  `mobile/src/layers/zIndex.ts`（MOBILE_Z / MOBILE_Z_CLASS）
 *   Z2-css-html-sync        静态校验 CSS / HTML 与 TS 真源严格一致：
 *                           - `Z_CLASS` 每个 Tailwind 类解析值 === `Z_INDEX`
 *                           - `MOBILE_Z_CLASS` 每个 Tailwind 类解析值 === `MOBILE_Z`
 *                           - `index.css` `.control-glow-overlay` === `Z_INDEX.controlGlow`
 *                           - `popupWorkbench.css` `#workbench-bottom`/`#workbench-right`/`#bm-overlay`/`#popup-toast-host` === `POPUP_Z`
 *                           - `popup.html` `#ext-overlay` === `POPUP_Z.permissionOverlay`
 *                           - 全量 CSS / HTML `z-index >= 40` 普查（未登记选择器直接阻断）
 *   Z3-closed-airspace-safe 封闭白名单守护：`data-airspace-safe` 仅限已登记的 13 个已知原语/局部层文件，
 *                           禁止新业务组件借此绕开 airspace-guard / OverlaySurface（含 style/top-0/计算键展开变体）。
 *   Z4-structural-invariants 结构不变量：
 *                           - `<main>` 必须无条件包含 `isolate`（拒绝三元/逻辑与分支绕过，锁死 column 作用域 55 不越界）
 *                           - `Z_INDEX` / `POPUP_Z` / `MOBILE_Z` 键集合封闭、禁计算键/展开且严格单调递增
 *                           - `index.css` 无边框标题栏规则体实际声明 `-webkit-app-region: no-drag`，
 *                             且不得退回裸 `body > :not(#root)`
 *   Z5-layer-tier-contract  语义档位与全局打断层封闭白名单契约：
 *                           - 禁止同一原语 JSX 同时传 `tier` 与 `z`
 *                           - `tier` 仅限静态 `'dialog' | 'confirm' | 'critical'`；`critical` 仅限 5 个白名单宿主
 *                           - 禁止业务源码向原语传递 `z` / `backdropZ` 解析值 >= 60（含常量别名/三元分支）
 *                           - 白名单宿主使用 `tier="critical"` 必须声明唯一非空字面量 `source`
 *
 * 命令：
 *   node scripts/z-layer-guard.mjs [--root <dir>]
 *   node scripts/z-layer-guard.mjs --selftest
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const RULE_Z1 = 'Z1-no-raw-z-literal';
const RULE_Z2 = 'Z2-css-html-sync';
const RULE_Z3 = 'Z3-closed-airspace-safe';
const RULE_Z4 = 'Z4-structural-invariants';
const RULE_Z5 = 'Z5-layer-tier-contract';

/** 封闭白名单：仅限这 5 个全局打断宿主使用 `tier="critical"`，且各自绑定固定唯一 `source`（防降级与跨档碰撞）。 */
const CRITICAL_HOST_SOURCES = new Map([
  ['src/renderer/src/components/ConfirmActionDialog.tsx', 'confirm.action'],
  ['src/renderer/src/components/TrustDialog.tsx', 'trust.confirm'],
  ['src/renderer/src/components/WebPermissionDialog.tsx', 'web.permission'],
  ['src/renderer/src/components/WebSendConfirmDialog.tsx', 'web.sendGate'],
  ['src/renderer/src/components/WorktreeDeleteDialog.tsx', 'worktree.delete'],
]);
const LAYER_PRIORITY_ORDER = ['dialog', 'confirm', 'critical'];
const VALID_LAYER_TIERS = new Set(LAYER_PRIORITY_ORDER);
const DEFAULT_CRITICAL_Z_THRESHOLD = 60;
const Z5_LAYER_TAGS = new Set([
  'LayerSurface',
  'OverlaySurface',
  'ColumnOverlay',
  'DialogFrame',
  'PopoverSurface',
  'Select',
]);
const Z5_PRIMITIVE_MODULES = new Map([
  ['LayerSurface', 'LayerSurface'],
  ['OverlaySurface', 'OverlaySurface'],
  ['ColumnOverlay', 'ColumnOverlay'],
  ['DialogFrame', 'DialogFrame'],
  ['PopoverSurface', 'PopoverSurface'],
  ['Select', 'Select'],
]);
const Z5_CREATE_ELEMENT_FNS = new Set(['createElement', 'jsx', 'jsxs', 'jsxDEV']);
const Z5_CLONE_ELEMENT_FNS = new Set(['cloneElement']);
const Z5_HOC_WRAPPERS = new Set(['memo', 'forwardRef']);

const DESKTOP_Z_FILE = 'src/renderer/src/layers/zIndex.ts';
const POPUP_Z_FILE = 'src/renderer/src/popup/popupZIndex.ts';
const MOBILE_Z_FILE = 'mobile/src/layers/zIndex.ts';
const APP_TSX = 'src/renderer/src/App.tsx';
const DESKTOP_CSS = 'src/renderer/src/styles/index.css';
const DESKTOP_HTML = 'src/renderer/index.html';
const POPUP_CSS = 'src/renderer/src/popup/popupWorkbench.css';
const POPUP_HTML = 'src/renderer/popup.html';
const MOBILE_HTML = 'mobile/index.html';

const SSOT_FILES = new Set([DESKTOP_Z_FILE, POPUP_Z_FILE, MOBILE_Z_FILE]);

/** 仅允许下列已知原语与局部层在 JSX/属性对象中声明 data-airspace-safe。 */
const AIRSPACE_SAFE_FILE_ALLOWLIST = new Set([
  'src/renderer/src/layers/LayerRoot.tsx',
  'src/renderer/src/layers/LayerSurface.tsx',
  'src/renderer/src/components/PopoverSurface.tsx',
  'src/renderer/src/components/Select.tsx',
  'src/renderer/src/components/Tip.tsx',
  'src/renderer/src/App.tsx',
  'src/renderer/src/components/onboarding/WelcomeOverlay.tsx',
  'src/renderer/src/components/UsageView.tsx',
  'src/renderer/src/components/cron/TimePicker.tsx',
  'src/renderer/src/components/cron/OncePicker.tsx',
  'src/renderer/src/components/UndoConfirmDialog.tsx',
  'src/renderer/src/components/bookmarks/BookmarkContextMenu.tsx',
  'src/renderer/src/components/workspace/FilePreview.tsx',
]);

const DESKTOP_Z_ORDER = [
  'shellOverlay',
  'shellPopoverBackdrop',
  'shellPopover',
  'columnRoot',
  'windowRoot',
  'windowPopoverFallbackBackdrop',
  'windowPopoverFallback',
  'toast',
  'tooltip',
  'controlGlow',
  'welcome',
  'boot',
];

const POPUP_Z_ORDER = [
  'bottomSlot',
  'rightSlot',
  'bookmarkOverlay',
  'passwordSlot',
  'dockedOverlay',
  'permissionOverlay',
  'toastHost',
];

const MOBILE_Z_ORDER = [
  'sticky',
  'header',
  'inlineBackdrop',
  'sheet',
  'highSheet',
  'confirm',
];

const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const TS_EXT_RE = /\.(ts|tsx|mts|cts)$/;
const CSS_EXT_RE = /\.css$/;
const TAILWIND_Z_RE = /\bz-(?:\[([^\]]+)\]|(\d+)\b)/g;
const DYNAMIC_ARBITRARY_Z_RE = /\bz-\[$/;
const CSS_Z_DECL_RE = /\bz-index\s*:\s*([^;}\r\n]+)/gi;
const CSS_Z_NUM_RE = /^([+-]?\d+(?:\.\d+)?)\s*(!important)?$/i;
const RAW_Z_THRESHOLD = 40;
const SINGLE_TAILWIND_Z_RE = /^z-(?:\[\d+\]|\d+)$/;

/** 允许以 props/默认值形式传递 `'z-40'`/`'z-50'` 优先级字面量的原语文件与 JSX 标签。 */
const PRIMITIVE_Z_OWNER_FILES = new Set([
  'src/renderer/src/layers/LayerSurface.tsx',
  'src/renderer/src/layers/portalLayer.ts',
  'src/renderer/src/components/OverlaySurface.tsx',
  'src/renderer/src/components/ColumnOverlay.tsx',
  'src/renderer/src/components/DialogFrame.tsx',
  'src/renderer/src/components/PopoverSurface.tsx',
  'src/renderer/src/components/Select.tsx',
]);
const PRIMITIVE_JSX_TAGS = new Set([
  'LayerSurface',
  'OverlaySurface',
  'ColumnOverlay',
  'DialogFrame',
  'PopoverSurface',
]);
const PRIMITIVE_Z_CALL_NAMES = new Set(['useWindowPortalLayer']);

/**
 * 并发会话在途文件临时只读让渡表（契约 359：禁止越界改写他人脏文件）。
 * 仅允许每条已存在的 `absolute` 局部存量命中 <= 1 次且不得含 `fixed`/`inset-0`；
 * 新增任何第 2 处、换成 fixed 定位或其它文件立即阻断。
 */
const CONCURRENT_RAW_TAILWIND_ALLOWLIST = new Map([
  ['src/renderer/src/components/composer/ModelPickerViews.tsx|z-50', 1],
  ['mobile/src/components/SessionToolbar.tsx|z-40', 1],
  ['mobile/src/pages/session/SessionComposerFooter.tsx|z-40', 1],
]);

/** 全量 CSS/HTML z-index >= 40 唯一合法登记表（与 Z2 单点真源同步检查配套）。 */
const CSS_HIGH_Z_ALLOWLIST = new Map([
  [DESKTOP_CSS, new Map([['.control-glow-overlay', () => 90]])],
  [POPUP_CSS, new Map([['#popup-toast-host', () => 60]])],
  [POPUP_HTML, new Map([['#ext-overlay', () => 50]])],
]);

const PRIMITIVE_Z_PROP_NAMES = new Set(['z', 'backdropZ']);

function normalizePath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function relFrom(root, abs) {
  return normalizePath(path.relative(root, abs));
}

function scriptKindFor(fileName) {
  return /\.tsx$/i.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

function lineOf(node, sf) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function walkFilesByExt(dir, extRe, skipTests, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'out') {
        continue;
      }
      walkFilesByExt(full, extRe, skipTests, out);
    } else if (entry.isFile() && extRe.test(entry.name) && (!skipTests || !TEST_FILE_RE.test(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function walkTsFiles(dir, out = []) {
  return walkFilesByExt(dir, TS_EXT_RE, true, out);
}

function walkCssFiles(dir, out = []) {
  return walkFilesByExt(dir, CSS_EXT_RE, false, out);
}

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function parseNumericLiteralText(raw) {
  const cleaned = String(raw ?? '').trim().replace(/\s*!important$/i, '').trim();
  if (/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(cleaned)) {
    const val = Number(cleaned);
    return Number.isFinite(val) ? val : null;
  }
  return null;
}

function readNumericValue(node) {
  const expr = unwrapExpr(node);
  if (!expr) return null;
  if (ts.isNumericLiteral(expr)) {
    const val = Number(expr.text);
    return Number.isFinite(val) ? val : null;
  }
  if (
    ts.isPrefixUnaryExpression(expr) &&
    (expr.operator === ts.SyntaxKind.MinusToken || expr.operator === ts.SyntaxKind.PlusToken)
  ) {
    const inner = readNumericValue(expr.operand);
    if (inner === null) return null;
    return expr.operator === ts.SyntaxKind.MinusToken ? -inner : inner;
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return parseNumericLiteralText(expr.text);
  }
  if (
    ts.isCallExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === 'Number' || expr.expression.text === 'parseInt' || expr.expression.text === 'parseFloat') &&
    expr.arguments.length >= 1
  ) {
    return readNumericValue(expr.arguments[0]);
  }
  return null;
}

function foldNumericExpr(node, numEnv, objEnv) {
  const expr = unwrapExpr(node);
  if (!expr) return null;
  const direct = readNumericValue(expr);
  if (direct !== null) return direct;
  if (ts.isIdentifier(expr) && numEnv?.has(expr.text)) {
    return numEnv.get(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const map = objEnv?.get(expr.expression.text);
    if (map?.has(expr.name.text)) return map.get(expr.name.text);
  }
  if (ts.isElementAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const arg = unwrapExpr(expr.argumentExpression);
    if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
      const map = objEnv?.get(expr.expression.text);
      if (map?.has(arg.text)) return map.get(arg.text);
    }
  }
  if (ts.isBinaryExpression(expr)) {
    const l = foldNumericExpr(expr.left, numEnv, objEnv);
    const r = foldNumericExpr(expr.right, numEnv, objEnv);
    if (l !== null && r !== null) {
      if (expr.operatorToken.kind === ts.SyntaxKind.PlusToken) return l + r;
      if (expr.operatorToken.kind === ts.SyntaxKind.MinusToken) return l - r;
      if (expr.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return l * r;
    }
  }
  return null;
}

/** 递归检查 zIndex 表达式中是否出现 >= RAW_Z_THRESHOLD 的裸数字、数字字符串、常量/变量别名、属性访问或常量折叠算术。 */
function collectRawZValuesInExpr(node, scope, out = []) {
  const expr = unwrapExpr(node);
  if (!expr) return out;
  const folded = foldNumericExpr(expr, scope?.nums, scope?.objs);
  if (folded !== null) {
    if (folded >= RAW_Z_THRESHOLD) out.push(folded);
    return out;
  }
  if (ts.isConditionalExpression(expr)) {
    collectRawZValuesInExpr(expr.whenTrue, scope, out);
    collectRawZValuesInExpr(expr.whenFalse, scope, out);
    return out;
  }
  if (ts.isBinaryExpression(expr)) {
    collectRawZValuesInExpr(expr.left, scope, out);
    collectRawZValuesInExpr(expr.right, scope, out);
    return out;
  }
  return out;
}

function readStaticStringExpr(node, strEnv) {
  const expr = unwrapExpr(node);
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isIdentifier(expr) && strEnv?.has(expr.text)) return strEnv.get(expr.text);
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = readStaticStringExpr(expr.left, strEnv);
    const r = readStaticStringExpr(expr.right, strEnv);
    if (l !== null && r !== null) return l + r;
  }
  return null;
}

function extractConstObject(filePath, constName, valueKind, rel, violations) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return { error: `文件不存在：${filePath}`, map: null };
  }
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
  let found = null;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === constName && node.initializer) {
      const obj = unwrapExpr(node.initializer);
      if (obj && ts.isObjectLiteralExpression(obj)) {
        const map = {};
        for (const prop of obj.properties) {
          if (ts.isSpreadAssignment(prop)) {
            violations?.push({
              rule: RULE_Z4,
              file: rel,
              line: lineOf(prop, sf),
              message: `${constName} 封闭真源表禁止使用展开属性（...spread）`,
            });
            continue;
          }
          if (!ts.isPropertyAssignment(prop)) {
            violations?.push({
              rule: RULE_Z4,
              file: rel,
              line: lineOf(prop, sf),
              message: `${constName} 封闭真源表只允许普通键值对（禁止简写/getter/setter/方法）`,
            });
            continue;
          }
          if (ts.isComputedPropertyName(prop.name)) {
            violations?.push({
              rule: RULE_Z4,
              file: rel,
              line: lineOf(prop, sf),
              message: `${constName} 封闭真源表禁止使用计算属性键`,
            });
            continue;
          }
          const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
          if (!key) {
            violations?.push({
              rule: RULE_Z4,
              file: rel,
              line: lineOf(prop, sf),
              message: `${constName} 封闭真源表禁止使用非标识/非字符串键`,
            });
            continue;
          }
          if (Object.hasOwn(map, key)) {
            violations?.push({
              rule: RULE_Z4,
              file: rel,
              line: lineOf(prop, sf),
              message: `${constName} 封闭真源表禁止重复键 "${key}"`,
            });
            continue;
          }
          if (valueKind === 'number') {
            const num = readNumericValue(prop.initializer);
            if (num !== null) map[key] = num;
          } else if (valueKind === 'string') {
            const val = unwrapExpr(prop.initializer);
            if (val && (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val))) {
              map[key] = val.text;
            }
          }
        }
        found = map;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) return { error: `未找到常量对象 ${constName}`, map: null };
  return { error: null, map: found };
}

function stripCssComments(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** 轻量 CSS 规则块解析（递归处理全部 @-规则及 CSS 嵌套块，保留 conditional 标记）。 */
function parseCssRules(cssText) {
  const cleaned = stripCssComments(cssText);
  const rules = [];
  let pos = 0;
  const len = cleaned.length;

  const lineAt = (offset) => {
    let line = 1;
    for (let i = 0; i < offset && i < len; i += 1) {
      if (cleaned.charCodeAt(i) === 10) line += 1;
    }
    return line;
  };

  const skipQuoted = (quote) => {
    pos += 1;
    while (pos < len) {
      const ch = cleaned[pos];
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      pos += 1;
      if (ch === quote) break;
    }
  };

  const parseBlock = (parentConditional, parentSelector) => {
    while (pos < len) {
      while (pos < len && /\s/.test(cleaned[pos])) pos += 1;
      if (pos >= len) break;
      if (cleaned[pos] === '}') {
        pos += 1;
        break;
      }
      const headerStart = pos;
      while (pos < len && cleaned[pos] !== '{' && cleaned[pos] !== '}' && cleaned[pos] !== ';') {
        const ch = cleaned[pos];
        if (ch === '"' || ch === "'") skipQuoted(ch);
        else pos += 1;
      }
      if (pos >= len) break;
      if (cleaned[pos] === ';') {
        pos += 1;
        continue;
      }
      if (cleaned[pos] === '}') {
        pos += 1;
        break;
      }
      const rawHeader = cleaned.slice(headerStart, pos).trim().replace(/\s+/g, ' ');
      const headerLine = lineAt(headerStart);
      pos += 1; // skip '{'
      if (rawHeader.startsWith('@')) {
        const isCond =
          /^@(?:media|supports|container|starting-style|scope)\b/i.test(rawHeader);
        parseBlock(parentConditional || isCond, parentSelector ? `${parentSelector} (${rawHeader})` : rawHeader);
        continue;
      }
      const fullSelector = parentSelector && rawHeader.startsWith('&')
        ? rawHeader.replace(/&/g, parentSelector)
        : rawHeader;
      // 提取本层直接声明并递归解析嵌套块（如 `.control-glow-overlay { & { z-index: 999; } }`）
      let directBody = '';
      let nestedStart = -1;
      let cursor = pos;
      let braceDepth = 0;
      const bodyStart = pos;
      while (cursor < len) {
        const ch = cleaned[cursor];
        if (ch === '"' || ch === "'") {
          const q = ch;
          cursor += 1;
          while (cursor < len) {
            if (cleaned[cursor] === '\\') { cursor += 2; continue; }
            cursor += 1;
            if (cleaned[cursor - 1] === q) break;
          }
          continue;
        }
        if (ch === '{') {
          if (braceDepth === 0 && nestedStart === -1) nestedStart = cursor;
          braceDepth += 1;
        } else if (ch === '}') {
          if (braceDepth === 0) break;
          braceDepth -= 1;
        }
        cursor += 1;
      }
      const rawBody = cleaned.slice(bodyStart, cursor);
      if (nestedStart === -1) {
        directBody = rawBody;
        pos = cursor < len ? cursor + 1 : cursor;
        rules.push({ selector: fullSelector, body: directBody, line: headerLine, conditional: parentConditional });
      } else {
        // 含嵌套规则：把直接声明与嵌套块全部送入 parseBlock 拆分扫描
        let localBody = '';
        let i = bodyStart;
        const bodyEnd = cursor;
        while (i < bodyEnd) {
          const ch = cleaned[i];
          if (ch === '"' || ch === "'") {
            const qStart = i;
            i += 1;
            while (i < bodyEnd) {
              if (cleaned[i] === '\\') { i += 2; continue; }
              i += 1;
              if (cleaned[i - 1] === ch) break;
            }
            localBody += cleaned.slice(qStart, i);
            continue;
          }
          if (ch === '{') {
            // 回退把上一个 ';' 或行首之后的子选择器剥离
            const lastSemi = localBody.lastIndexOf(';');
            const subSel = (lastSemi >= 0 ? localBody.slice(lastSemi + 1) : localBody).trim().replace(/\s+/g, ' ');
            localBody = lastSemi >= 0 ? localBody.slice(0, lastSemi + 1) : '';
            const subStart = i + 1;
            let d = 1;
            i += 1;
            while (i < bodyEnd && d > 0) {
              const sc = cleaned[i];
              if (sc === '"' || sc === "'") {
                i += 1;
                while (i < bodyEnd) {
                  if (cleaned[i] === '\\') { i += 2; continue; }
                  i += 1;
                  if (cleaned[i - 1] === sc) break;
                }
                continue;
              }
              if (sc === '{') d += 1;
              else if (sc === '}') d -= 1;
              i += 1;
            }
            const subBody = cleaned.slice(subStart, Math.max(subStart, i - 1));
            const combined = subSel.includes('&') ? subSel.replace(/&/g, fullSelector) : `${fullSelector} ${subSel}`;
            rules.push({ selector: combined.trim(), body: subBody, line: lineAt(subStart), conditional: parentConditional });
            continue;
          }
          localBody += ch;
          i += 1;
        }
        pos = cursor < len ? cursor + 1 : cursor;
        rules.push({ selector: fullSelector, body: localBody, line: headerLine, conditional: parentConditional });
      }
    }
  };

  parseBlock(false, '');
  return rules;
}

function splitCssSelectors(selectorGroup) {
  const parts = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  for (let i = 0; i < selectorGroup.length; i += 1) {
    const ch = selectorGroup[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(selectorGroup.slice(start, i).trim().replace(/\s+/g, ' '));
      start = i + 1;
    }
  }
  const tail = selectorGroup.slice(start).trim().replace(/\s+/g, ' ');
  if (tail) parts.push(tail);
  return parts;
}

function extractCssZDeclarations(body) {
  const decls = [];
  CSS_Z_DECL_RE.lastIndex = 0;
  let m;
  while ((m = CSS_Z_DECL_RE.exec(body)) !== null) {
    const raw = m[1].trim();
    const nm = CSS_Z_NUM_RE.exec(raw);
    if (nm) {
      decls.push({ raw, value: Number(nm[1]), important: Boolean(nm[2]) });
    } else {
      decls.push({ raw, value: null, important: /!important$/i.test(raw) });
    }
  }
  return decls;
}

function extractCssZIndex(cssText, selector) {
  const rules = parseCssRules(cssText);
  let lastZ = null;
  let lastImportant = false;
  for (const rule of rules) {
    if (rule.conditional) continue;
    const sels = splitCssSelectors(rule.selector);
    if (!sels.includes(selector)) continue;
    for (const d of extractCssZDeclarations(rule.body)) {
      if (d.value !== null && (d.important || !lastImportant)) {
        lastZ = d.value;
        lastImportant = d.important;
      }
    }
  }
  return lastZ;
}

function extractHtmlStyleText(htmlText) {
  const blocks = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = styleRe.exec(htmlText)) !== null) {
    blocks.push(m[1]);
  }
  return blocks.join('\n');
}

const DYNAMIC_CSS_Z_RE = /\b(?:var|calc|max|min|clamp)\s*\(/i;

function checkCssHighZCensus(violations, rel, cssText, dynamicAllowlist) {
  const allowedMap = dynamicAllowlist ?? CSS_HIGH_Z_ALLOWLIST.get(rel) ?? new Map();
  for (const rule of parseCssRules(cssText)) {
    const sels = splitCssSelectors(rule.selector);
    for (const decl of extractCssZDeclarations(rule.body)) {
      const isDynamicExpr = DYNAMIC_CSS_Z_RE.test(decl.raw);
      const isHigh = (decl.value !== null && decl.value >= RAW_Z_THRESHOLD) || isDynamicExpr;
      if (!isHigh) continue;
      for (const sel of sels) {
        const expectedFn = allowedMap.get(sel);
        if (!expectedFn) {
          violations.push({
            rule: RULE_Z2,
            file: rel,
            line: rule.line,
            message: `CSS 选择器 "${sel}" 声明未登记高值/动态 z-index: ${decl.raw}（须收口或登记到 z-layer-guard）`,
          });
        } else {
          const expected = expectedFn();
          if (decl.important || decl.value !== expected) {
            violations.push({
              rule: RULE_Z2,
              file: rel,
              line: rule.line,
              message: `CSS 选择器 "${sel}" 的 z-index (${decl.raw}) 偏离真源值 ${expected} 或含 !important`,
            });
          }
        }
      }
    }
  }
}

function checkHtmlInlineStyles(violations, rel, htmlText) {
  const inlineStyleRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+(?:\/(?!>)[^\s/>]*)*))/gi;
  let im;
  while ((im = inlineStyleRe.exec(htmlText)) !== null) {
    const rawStyle = stripCssComments(im[1] ?? im[2] ?? im[3] ?? '');
    for (const decl of extractCssZDeclarations(rawStyle)) {
      const isDynamic = DYNAMIC_CSS_Z_RE.test(decl.raw);
      if ((decl.value !== null && decl.value >= RAW_Z_THRESHOLD) || isDynamic) {
        const line = htmlText.slice(0, im.index).split('\n').length;
        violations.push({
          rule: RULE_Z2,
          file: rel,
          line,
          message: `${rel} 内联 style 禁止硬编码高值/动态 z-index: ${decl.raw}`,
        });
      }
    }
  }
}

const MAIN_TAG_SEL_RE = /(?:^|[\s>+~(,])main(?:$|[.#[:\s>+~),])/;

function checkCssMainIsolation(violations, rel, cssText) {
  for (const rule of parseCssRules(cssText)) {
    if (!/\bisolation\s*:\s*(?:auto|initial|unset|revert)\b/i.test(rule.body)) continue;
    const sels = splitCssSelectors(rule.selector).map((s) => s.toLowerCase());
    for (const sel of sels) {
      if (MAIN_TAG_SEL_RE.test(sel)) {
        violations.push({
          rule: RULE_Z4,
          file: rel,
          line: rule.line,
          message: `禁止 CSS "${sel}" 将 <main> 覆盖为非 isolate`,
        });
      }
    }
  }
}

function checkNoDragCssRules(violations, desktopCss) {
  const rules = parseCssRules(desktopCss);
  const required = [
    'body > :not(#root):not([data-layer-root])',
    'body > [data-layer-root]:has([data-layer-scope])',
    'body > [data-layer-root]:has([data-layer-popover])',
  ];
  const regionStateBySel = new Map();

  for (const rule of rules) {
    const sels = splitCssSelectors(rule.selector).map((s) => s.toLowerCase());
    const regionRe = /(?:^|[;\s])(-webkit-)?app-region\s*:\s*([^;}\r\n]+)/gi;
    let lastRegion = null;
    let lastImp = false;
    let lastPrefixed = false;
    let rm;
    while ((rm = regionRe.exec(rule.body)) !== null) {
      const prefixed = Boolean(rm[1]);
      const raw = rm[2].trim();
      const imp = /!important$/i.test(raw);
      const val = raw.replace(/\s*!important$/i, '').trim().toLowerCase();
      if (imp || !lastImp) {
        lastRegion = val;
        lastImp = imp;
        lastPrefixed = prefixed;
      }
    }
    for (const sel of sels) {
      if (sel.includes('body > :not(#root)') && !sel.includes(':not([data-layer-root])')) {
        violations.push({
          rule: RULE_Z4,
          file: DESKTOP_CSS,
          line: rule.line,
          message: '禁止退回裸选择器 body > :not(#root)（必须排除 :not([data-layer-root])）',
        });
      }
      if (sel.includes('[data-layer-root]') && lastRegion !== null && lastRegion !== 'no-drag') {
        violations.push({
          rule: RULE_Z4,
          file: DESKTOP_CSS,
          line: rule.line,
          message: `禁止对 [data-layer-root] 规则 "${sel}" 声明 app-region: ${lastRegion}`,
        });
      }
      // 仅无条件规则且使用 Electron 权威 `-webkit-app-region` 能满足基础 no-drag 要求
      if (!rule.conditional && required.includes(sel) && lastRegion !== null && lastPrefixed) {
        const prev = regionStateBySel.get(sel);
        if (!prev || lastImp || !prev.imp) {
          regionStateBySel.set(sel, { val: lastRegion, imp: lastImp });
        }
      }
    }
  }

  for (const sel of required) {
    const state = regionStateBySel.get(sel);
    if (!state || state.val !== 'no-drag') {
      violations.push({
        rule: RULE_Z4,
        file: DESKTOP_CSS,
        line: 1,
        message: `无边框标题栏无条件选择器 "${sel}" 的 -webkit-app-region 必须严格为 no-drag（当前: ${String(state?.val ?? '缺失')}）`,
      });
    }
  }
}

function checkMonotonicAndClosedKeys(violations, file, constName, map, orderedKeys) {
  const expectedSet = new Set(orderedKeys);
  for (const key of Object.keys(map)) {
    if (!expectedSet.has(key)) {
      violations.push({
        rule: RULE_Z4,
        file,
        line: 1,
        message: `${constName} 包含未在守卫顺序表登记的键 "${key}"（请同步更新 z-layer-guard 单调顺序表）`,
      });
    }
  }
  for (const key of orderedKeys) {
    if (typeof map[key] !== 'number') {
      violations.push({
        rule: RULE_Z4,
        file,
        line: 1,
        message: `${constName} 缺少必须层级键 "${key}"`,
      });
      return;
    }
  }
  for (let i = 1; i < orderedKeys.length; i += 1) {
    const prevKey = orderedKeys[i - 1];
    const curKey = orderedKeys[i];
    if (!(map[curKey] > map[prevKey])) {
      violations.push({
        rule: RULE_Z4,
        file,
        line: 1,
        message: `${constName} 层级未严格单调递增：${prevKey}(${map[prevKey]}) >= ${curKey}(${map[curKey]})`,
      });
    }
  }
}

function checkClosedKeysMatch(violations, file, constName, map, requiredKeys) {
  const requiredSet = new Set(requiredKeys);
  for (const key of requiredKeys) {
    if (!Object.hasOwn(map, key)) {
      violations.push({
        rule: RULE_Z2,
        file,
        line: 1,
        message: `${constName} 封闭映射缺少必需键 "${key}"`,
      });
    }
  }
  for (const key of Object.keys(map)) {
    if (!requiredSet.has(key)) {
      violations.push({
        rule: RULE_Z2,
        file,
        line: 1,
        message: `${constName} 封闭映射包含未登记键 "${key}"`,
      });
    }
  }
}

function checkTailwindClassMapSync(violations, file, classConstName, numConstName, classMap, numMap) {
  for (const [key, cls] of Object.entries(classMap)) {
    if (typeof numMap[key] !== 'number') {
      violations.push({
        rule: RULE_Z2,
        file,
        line: 1,
        message: `${classConstName}.${key} 在 ${numConstName} 中无对应数值键`,
      });
      continue;
    }
    const m = typeof cls === 'string' ? /^z-(?:\[(\d+)\]|(\d+))$/.exec(cls) : null;
    const parsed = m ? Number(m[1] ?? m[2]) : null;
    if (parsed !== numMap[key]) {
      violations.push({
        rule: RULE_Z2,
        file,
        line: 1,
        message: `${classConstName}.${key} (${String(cls)}) 与 ${numConstName}.${key} (${String(numMap[key])}) 不一致`,
      });
    }
  }
}

function isStyleMemberAccess(node, memberName) {
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) {
    return false;
  }
  const styleExpr = node.expression;
  let isStyle = false;
  if (ts.isPropertyAccessExpression(styleExpr) && styleExpr.name.text === 'style') {
    isStyle = true;
  } else if (ts.isElementAccessExpression(styleExpr)) {
    const sArg = unwrapExpr(styleExpr.argumentExpression);
    isStyle =
      !!sArg &&
      (ts.isStringLiteral(sArg) || ts.isNoSubstitutionTemplateLiteral(sArg)) &&
      sArg.text === 'style';
  }
  if (!isStyle) return false;
  if (ts.isPropertyAccessExpression(node)) return node.name.text === memberName;
  const arg = unwrapExpr(node.argumentExpression);
  return (
    !!arg &&
    (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
    arg.text === memberName
  );
}

function isPrimitiveZPropString(node, rel) {
  const txt = node.text;
  if (!SINGLE_TAILWIND_Z_RE.test(txt)) return false;
  let cur = node;
  while (cur && cur.parent) {
    const p = cur.parent;
    if (
      ts.isAsExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isParenthesizedExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isConditionalExpression(p) ||
      ts.isJsxExpression(p)
    ) {
      cur = p;
      continue;
    }
    if (ts.isJsxAttribute(p) && PRIMITIVE_Z_PROP_NAMES.has(p.name.getText())) {
      const opening = p.parent?.parent;
      const tagName =
        opening && (ts.isJsxOpeningElement(opening) || ts.isJsxSelfClosingElement(opening))
          ? opening.tagName.getText()
          : '';
      return PRIMITIVE_JSX_TAGS.has(tagName) || PRIMITIVE_Z_OWNER_FILES.has(rel);
    }
    if (ts.isPropertyAssignment(p)) {
      const k = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null;
      if (k === null || !PRIMITIVE_Z_PROP_NAMES.has(k)) return false;
      if (PRIMITIVE_Z_OWNER_FILES.has(rel)) return true;
      const obj = p.parent;
      const call = obj?.parent;
      return (
        !!call &&
        ts.isCallExpression(call) &&
        ts.isIdentifier(call.expression) &&
        PRIMITIVE_Z_CALL_NAMES.has(call.expression.text)
      );
    }
    if (ts.isParameter(p) && ts.isIdentifier(p.name) && PRIMITIVE_Z_PROP_NAMES.has(p.name.text)) {
      return PRIMITIVE_Z_OWNER_FILES.has(rel);
    }
    if (ts.isBindingElement(p) && ts.isIdentifier(p.name) && PRIMITIVE_Z_PROP_NAMES.has(p.name.text)) {
      return PRIMITIVE_Z_OWNER_FILES.has(rel);
    }
    return false;
  }
  return false;
}

function collectHighCssZValuesFromNode(node, scope, out = []) {
  const expr = unwrapExpr(node);
  if (!expr) return out;
  const staticStr = readStaticStringExpr(expr, scope?.strs);
  if (staticStr !== null) {
    for (const decl of extractCssZDeclarations(staticStr)) {
      if ((decl.value !== null && decl.value >= RAW_Z_THRESHOLD) || DYNAMIC_CSS_Z_RE.test(decl.raw)) {
        out.push(decl.value ?? decl.raw);
      }
    }
    return out;
  }
  if (ts.isTemplateExpression(expr)) {
    let assembled = expr.head.text;
    for (const span of expr.templateSpans) {
      const numVal = foldNumericExpr(span.expression, scope?.nums, scope?.objs);
      const strVal = readStaticStringExpr(span.expression, scope?.strs);
      assembled += numVal !== null ? String(numVal) : strVal !== null ? strVal : '__EXPR__';
      assembled += span.literal.text;
    }
    for (const decl of extractCssZDeclarations(assembled)) {
      if ((decl.value !== null && decl.value >= RAW_Z_THRESHOLD) || DYNAMIC_CSS_Z_RE.test(decl.raw)) {
        out.push(decl.value ?? decl.raw);
      }
    }
    return out;
  }
  if (ts.isConditionalExpression(expr)) {
    collectHighCssZValuesFromNode(expr.whenTrue, scope, out);
    collectHighCssZValuesFromNode(expr.whenFalse, scope, out);
  }
  return out;
}

function isAirspaceSafeAllowedRead(node) {
  return (
    ts.isCallExpression(node.parent) &&
    node.parent.arguments[0] === node &&
    ts.isPropertyAccessExpression(node.parent.expression) &&
    (node.parent.expression.name.text === 'getAttribute' ||
      node.parent.expression.name.text === 'hasAttribute')
  );
}

function isScopeBoundary(node) {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node)
  );
}

function createScope(parent) {
  return {
    parent,
    nums: new Map(parent ? parent.nums : []),
    strs: new Map(parent ? parent.strs : []),
    objs: new Map(parent ? parent.objs : []),
    strObjs: new Map(parent ? parent.strObjs : []),
    boundNames: new Set(parent ? parent.boundNames : []),
    localRebound: new Set(parent ? parent.localRebound : []),
    z5UnsafeIds: new Set(parent ? parent.z5UnsafeIds : []),
    z5UnsafeObjs: new Set(parent ? parent.z5UnsafeObjs : []),
  };
}

function readZ5SafeStaticString(node, scope) {
  const expr = unwrapExpr(node);
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isIdentifier(expr)) {
    if (scope?.z5UnsafeIds?.has(expr.text)) return null;
    return scope?.strs?.has(expr.text) ? scope.strs.get(expr.text) : null;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = readZ5SafeStaticString(expr.left, scope);
    const r = readZ5SafeStaticString(expr.right, scope);
    return l !== null && r !== null ? l + r : null;
  }
  return null;
}

function recordBindingInScope(decl, scope, z5Mutability, isLocalScope, isMutableDecl, classMaps, z5Info, z5State) {
  if (ts.isIdentifier(decl.name) && isLocalScope) {
    scope.boundNames.add(decl.name.text);
    if (decl.name.text === 'tier' || decl.name.text === 'z' || decl.name.text === 'backdropZ') {
      scope.localRebound.add(decl.name.text);
    }
  }
  if (!decl.initializer) {
    if (ts.isIdentifier(decl.name)) scope.z5UnsafeIds.add(decl.name.text);
    return;
  }
  const init = unwrapExpr(decl.initializer);
  if (!init) return;
  if (ts.isIdentifier(decl.name)) {
    const idName = decl.name.text;
    const isMutated = isMutableDecl || !!z5Mutability?.mutatedIds?.has(idName);
    const num = foldNumericExpr(init, scope.nums, scope.objs);
    if (num !== null) scope.nums.set(idName, num);
    let str = readStaticStringExpr(init, scope.strs);
    if (str === null && classMaps && (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init))) {
      const staticRes = collectStaticStringsFromExpr(init, scope, classMaps, [], z5Info?.classNamespaces, z5State);
      if (!staticRes.unknown && staticRes.out.length === 1) str = staticRes.out[0];
    }
    if (str !== null) scope.strs.set(idName, str);
    if (isMutated) scope.z5UnsafeIds.add(idName);
    if (ts.isObjectLiteralExpression(init)) {
      const m = new Map();
      const sm = new Map();
      let objUnsafe = isMutated || !!z5Mutability?.mutatedObjs?.has(idName);
      for (const prop of init.properties) {
        if (!ts.isPropertyAssignment(prop)) {
          objUnsafe = true;
          continue;
        }
        if (ts.isComputedPropertyName(prop.name)) {
          objUnsafe = true;
          continue;
        }
        const k = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
        if (!k) {
          objUnsafe = true;
          continue;
        }
        const pv = foldNumericExpr(prop.initializer, scope.nums, scope.objs);
        if (pv !== null) m.set(k, pv);
        let sv = readZ5SafeStaticString(prop.initializer, scope);
        if (
          sv === null &&
          classMaps &&
          (ts.isPropertyAccessExpression(prop.initializer) || ts.isElementAccessExpression(prop.initializer))
        ) {
          const propRes = collectStaticStringsFromExpr(
            prop.initializer,
            scope,
            classMaps,
            [],
            z5Info?.classNamespaces,
            z5State,
          );
          if (!propRes.unknown && propRes.out.length === 1) sv = propRes.out[0];
        }
        if (sv !== null) sm.set(k, sv);
        else objUnsafe = true;
      }
      if (objUnsafe) scope.z5UnsafeObjs.add(idName);
      if (m.size > 0) scope.objs.set(idName, m);
      if (sm.size > 0 && !objUnsafe) scope.strObjs.set(idName, sm);
    } else if (z5Mutability?.mutatedObjs?.has(idName)) {
      scope.z5UnsafeObjs.add(idName);
    }
  } else if (ts.isObjectBindingPattern(decl.name)) {
    if (isLocalScope) {
      for (const el of decl.name.elements) {
        if (ts.isIdentifier(el.name)) {
          scope.boundNames.add(el.name.text);
          if (el.name.text === 'tier' || el.name.text === 'z' || el.name.text === 'backdropZ') {
            scope.localRebound.add(el.name.text);
          }
          scope.z5UnsafeIds.add(el.name.text);
        }
      }
    }
    if (ts.isObjectLiteralExpression(init)) {
      const hasUnsafeProp = init.properties.some(
        (p) => !ts.isPropertyAssignment(p) || ts.isComputedPropertyName(p.name),
      );
      if (hasUnsafeProp) return;
      const propMap = new Map();
      for (const prop of init.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const k = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
        if (k) propMap.set(k, prop.initializer);
      }
      for (const el of decl.name.elements) {
        const srcName = el.propertyName
          ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null)
          : (ts.isIdentifier(el.name) ? el.name.text : null);
        if (!srcName || !ts.isIdentifier(el.name) || !propMap.has(srcName)) continue;
        const pv = foldNumericExpr(propMap.get(srcName), scope.nums, scope.objs);
        if (pv !== null) scope.nums.set(el.name.text, pv);
        const sv = readZ5SafeStaticString(propMap.get(srcName), scope);
        if (sv !== null && !isMutableDecl && !z5Mutability?.mutatedIds?.has(el.name.text)) {
          scope.strs.set(el.name.text, sv);
          scope.z5UnsafeIds.delete(el.name.text);
        }
      }
    } else if (classMaps && ts.isIdentifier(init) && !scope.boundNames.has(init.text) && classMaps.has(init.text)) {
      const mapObj = classMaps.get(init.text);
      for (const el of decl.name.elements) {
        const srcName = el.propertyName
          ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null)
          : (ts.isIdentifier(el.name) ? el.name.text : null);
        if (!srcName || !ts.isIdentifier(el.name) || !Object.hasOwn(mapObj, srcName)) continue;
        if (!isMutableDecl && !z5Mutability?.mutatedIds?.has(el.name.text)) {
          scope.strs.set(el.name.text, mapObj[srcName]);
          scope.z5UnsafeIds.delete(el.name.text);
        }
      }
    }
  }
}

function enclosingClassNameText(node) {
  let cur = node;
  while (cur && cur.parent) {
    cur = cur.parent;
    if (ts.isJsxAttribute(cur) && cur.name.getText() === 'className' && cur.initializer) {
      const chunks = [];
      const w = (n) => {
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
        ts.forEachChild(n, w);
      };
      w(cur.initializer);
      return chunks.join(' ');
    }
    if (ts.isStatement(cur)) break;
  }
  return '';
}

function scanTailwindZText(text, node, rel, sf, concurrentUsage, violations, checkNodeIsClassContext) {
  if (isPrimitiveZPropString(node, rel)) return;
  TAILWIND_Z_RE.lastIndex = 0;
  let m;
  while ((m = TAILWIND_Z_RE.exec(text)) !== null) {
    const rawArbitrary = m[1];
    const stdNum = m[2];
    const token = m[0];
    if (rawArbitrary !== undefined) {
      const cleaned = rawArbitrary.trim();
      const numVal = parseNumericLiteralText(cleaned);
      if (numVal !== null) {
        if (numVal < RAW_Z_THRESHOLD) continue;
      } else if (!/^(?:var\(|calc\(|theme\(|0x[0-9a-f]+|.*\d+(?:px|rem|em|vh|vw)|['"].*['"]|\d+e\d+)/i.test(cleaned)) {
        continue;
      }
    } else if (stdNum !== undefined) {
      if (Number(stdNum) < RAW_Z_THRESHOLD) continue;
    }
    const allowKey = `${rel}|${token}`;
    const allowMax = CONCURRENT_RAW_TAILWIND_ALLOWLIST.get(allowKey) ?? 0;
    const enclosingText = allowMax > 0 ? `${text} ${enclosingClassNameText(node)}` : text;
    if (allowMax > 0 && !/\b(?:fixed|inset-0)\b/.test(enclosingText) && !checkNodeIsClassContext) {
      const used = (concurrentUsage.get(allowKey) ?? 0) + 1;
      concurrentUsage.set(allowKey, used);
      if (used <= allowMax) continue;
    }
    violations.push({
      rule: RULE_Z1,
      file: rel,
      line: lineOf(node, sf),
      message: `禁止在业务源码手写裸 ${token}，请改用对应端真源（Z_INDEX / Z_CLASS / POPUP_Z / MOBILE_Z_CLASS）`,
    });
  }
}

function moduleBaseName(specifier) {
  const clean = normalizePath(specifier).replace(/\.(?:[cm]?[jt]sx?)$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] ?? '';
}

function resolveRelativeModule(fromRel, specifier, knownFiles) {
  if (!specifier.startsWith('.')) return null;
  const baseDir = path.posix.dirname(normalizePath(fromRel));
  const raw = normalizePath(path.posix.join(baseDir, specifier));
  const candidates = [
    raw,
    `${raw}.tsx`,
    `${raw}.ts`,
    `${raw}.mts`,
    `${raw}.cts`,
    `${raw}/index.tsx`,
    `${raw}/index.ts`,
  ];
  for (const c of candidates) {
    if (knownFiles.has(c)) return c;
  }
  return null;
}

function buildZ5ExportIndex(fileEntries) {
  const knownFiles = new Set(fileEntries.map((e) => e.rel));
  const index = new Map();
  for (const { rel, sf } of fileEntries) {
    const rec = {
      defaultTarget: null,
      namedTargets: new Map(),
      starFrom: [],
      localImports: new Map(),
      localAliases: new Map(),
    };
    const modBase = moduleBaseName(rel);
    const selfPrimitive = Z5_PRIMITIVE_MODULES.get(modBase) ?? null;
    if (selfPrimitive) {
      rec.defaultTarget = { primitive: selfPrimitive };
      rec.namedTargets.set(selfPrimitive, { primitive: selfPrimitive });
    }
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && stmt.importClause && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const targetRel = resolveRelativeModule(rel, stmt.moduleSpecifier.text, knownFiles);
        const modName = moduleBaseName(stmt.moduleSpecifier.text);
        if (stmt.importClause.name) {
          rec.localImports.set(stmt.importClause.name.text, {
            fromRel: targetRel,
            exportName: 'default',
            fallbackPrimitive: Z5_PRIMITIVE_MODULES.get(modName) ?? null,
          });
        }
        if (stmt.importClause.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
          for (const el of stmt.importClause.namedBindings.elements) {
            const imported = (el.propertyName ?? el.name).text;
            rec.localImports.set(el.name.text, {
              fromRel: targetRel,
              exportName: imported,
              fallbackPrimitive: Z5_LAYER_TAGS.has(imported) ? imported : (imported === 'default' ? (Z5_PRIMITIVE_MODULES.get(modName) ?? null) : null),
            });
          }
        }
        continue;
      }
      if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const localName = (el.propertyName ?? el.name).text;
          const asName = el.name.text;
          if (asName === 'default') rec.defaultTarget = { localName };
          else rec.namedTargets.set(asName, { localName });
        }
        continue;
      }
      if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const targetRel = resolveRelativeModule(rel, stmt.moduleSpecifier.text, knownFiles);
        if (!targetRel) continue;
        if (!stmt.exportClause) {
          rec.starFrom.push(targetRel);
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const fromName = (el.propertyName ?? el.name).text;
            const asName = el.name.text;
            if (asName === 'default') rec.defaultTarget = { fromRel: targetRel, exportName: fromName };
            else rec.namedTargets.set(asName, { fromRel: targetRel, exportName: fromName });
          }
        }
        continue;
      }
      if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        const expr = unwrapExpr(stmt.expression);
        if (expr && ts.isIdentifier(expr)) rec.defaultTarget = { localName: expr.text };
        else if (expr && ts.isCallExpression(expr) && expr.arguments.length >= 1) {
          const arg0 = unwrapExpr(expr.arguments[0]);
          if (arg0 && ts.isIdentifier(arg0)) rec.defaultTarget = { localName: arg0.text };
          else if (arg0 && (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0))) {
            const lazySpec = extractLazyImportSpec(arg0.body);
            if (lazySpec) {
              const targetRel = resolveRelativeModule(rel, lazySpec.spec, knownFiles);
              if (targetRel) rec.defaultTarget = { fromRel: targetRel, exportName: lazySpec.exportName };
              else if (Z5_PRIMITIVE_MODULES.has(moduleBaseName(lazySpec.spec))) {
                rec.defaultTarget = { primitive: Z5_PRIMITIVE_MODULES.get(moduleBaseName(lazySpec.spec)) };
              }
            }
          }
        }
        continue;
      }
      if (ts.isVariableStatement(stmt)) {
        const isExported = !!stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const init = unwrapExpr(decl.initializer);
          if (init && ts.isIdentifier(init)) {
            rec.localAliases.set(decl.name.text, init.text);
            if (isExported) rec.namedTargets.set(decl.name.text, { localName: init.text });
          } else if (init && ts.isCallExpression(init) && init.arguments.length >= 1) {
            const arg0 = unwrapExpr(init.arguments[0]);
            if (arg0 && ts.isIdentifier(arg0)) {
              rec.localAliases.set(decl.name.text, arg0.text);
              if (isExported) rec.namedTargets.set(decl.name.text, { localName: arg0.text });
            }
          }
        }
      }
    }
    index.set(rel, rec);
  }
  return { knownFiles, index };
}

function resolveExportedPrimitive(rel, exportName, exportIndex, visited = new Set()) {
  if (!rel) return null;
  const key = `${rel}#${exportName}`;
  if (visited.has(key) || visited.size > 16) return null;
  visited.add(key);
  const rec = exportIndex?.index.get(rel);
  if (!rec) return null;
  const target = exportName === 'default' ? rec.defaultTarget : rec.namedTargets.get(exportName);
  if (target) {
    if (target.primitive) return target.primitive;
    if (target.fromRel) return resolveExportedPrimitive(target.fromRel, target.exportName, exportIndex, visited);
    if (target.localName) return resolveLocalNamePrimitive(rel, target.localName, exportIndex, visited);
  }
  if (exportName !== 'default') {
    for (const starRel of rec.starFrom) {
      const hit = resolveExportedPrimitive(starRel, exportName, exportIndex, visited);
      if (hit) return hit;
    }
  }
  return null;
}

function resolveLocalNamePrimitive(rel, localName, exportIndex, visited = new Set()) {
  const rec = exportIndex?.index.get(rel);
  if (!rec) return null;
  const imp = rec.localImports.get(localName);
  if (imp) {
    const resolved = imp.fromRel ? resolveExportedPrimitive(imp.fromRel, imp.exportName, exportIndex, visited) : null;
    return resolved ?? imp.fallbackPrimitive;
  }
  const alias = rec.localAliases.get(localName);
  if (alias) return resolveLocalNamePrimitive(rel, alias, exportIndex, visited);
  return null;
}

function collectZ5Imports(sf, rel, z5State) {
  const info = {
    exactTags: new Map(), // localName -> primitiveTag
    namespaceTags: new Map(), // localNs -> primitiveTag | '*'
    portalHooks: new Set(['useWindowPortalLayer']),
    portalNamespaces: new Set(),
    reactNamespaces: new Set(),
    factoryFns: new Set(Z5_CREATE_ELEMENT_FNS),
    cloneElementFns: new Set(Z5_CLONE_ELEMENT_FNS),
    hocFns: new Set(Z5_HOC_WRAPPERS),
    lazyFns: new Set(['lazy']),
    localLazyLoaders: new Map(), // localName -> targetRel
    classMaps: new Map(), // localName -> Record<string, string>
    classNamespaces: new Set(), // localNs for `import * as Z from '../layers/zIndex'`
    z5ElementVars: new Map(), // localName -> primitiveTag
    ownerPropBindings: new Map(), // localName -> 'tier' | 'z' | 'backdropZ'
  };
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const mod = moduleBaseName(spec);
    const clause = stmt.importClause;
    const targetRel = z5State.exportIndex ? resolveRelativeModule(rel, spec, z5State.exportIndex.knownFiles) : null;
    const mappedPrimitive = Z5_PRIMITIVE_MODULES.get(mod) ?? null;
    const isReactMod = spec === 'react' || spec === 'react/jsx-runtime' || spec === 'react/jsx-dev-runtime';

    if (clause.name) {
      const local = clause.name.text;
      if (isReactMod) info.reactNamespaces.add(local);
      const resolved = targetRel
        ? resolveExportedPrimitive(targetRel, 'default', z5State.exportIndex)
        : mappedPrimitive;
      if (resolved) info.exactTags.set(local, resolved);
    }
    if (!clause.namedBindings) continue;
    if (ts.isNamespaceImport(clause.namedBindings)) {
      const ns = clause.namedBindings.name.text;
      if (isReactMod) info.reactNamespaces.add(ns);
      if (mappedPrimitive) info.namespaceTags.set(ns, mappedPrimitive);
      else info.namespaceTags.set(ns, '*');
      if (mod === 'portalLayer') info.portalNamespaces.add(ns);
      if (mod === 'zIndex') info.classNamespaces.add(ns);
    } else if (ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        const local = el.name.text;
        const resolved = targetRel
          ? resolveExportedPrimitive(targetRel, imported, z5State.exportIndex)
          : (Z5_LAYER_TAGS.has(imported) ? imported : (imported === 'default' ? mappedPrimitive : null));
        if (resolved) info.exactTags.set(local, resolved);
        if (imported === 'useWindowPortalLayer') info.portalHooks.add(local);
        if (isReactMod && Z5_CREATE_ELEMENT_FNS.has(imported)) info.factoryFns.add(local);
        if (isReactMod && Z5_CLONE_ELEMENT_FNS.has(imported)) info.cloneElementFns.add(local);
        if (isReactMod && Z5_HOC_WRAPPERS.has(imported)) info.hocFns.add(local);
        if (isReactMod && imported === 'lazy') info.lazyFns.add(local);
        if (mod === 'zIndex' && imported === 'Z_CLASS' && z5State.zClassMap) {
          info.classMaps.set(local, z5State.zClassMap);
        }
        if (mod === 'zIndex' && imported === 'LAYER_PRIORITY_CLASS' && z5State.layerPriorityClassMap) {
          info.classMaps.set(local, z5State.layerPriorityClassMap);
        }
      }
    }
  }
  return info;
}

function readStaticMemberName(node, scope) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) {
    const arg = unwrapExpr(node.argumentExpression);
    return arg ? readZ5SafeStaticString(arg, scope) : null;
  }
  return null;
}

function collectZ5Mutability(rootNode) {
  const mutatedIds = new Set();
  const mutatedObjs = new Set();
  const aliasEdges = new Map();
  const addAlias = (a, b) => {
    if (!aliasEdges.has(a)) aliasEdges.set(a, new Set());
    if (!aliasEdges.has(b)) aliasEdges.set(b, new Set());
    aliasEdges.get(a).add(b);
    aliasEdges.get(b).add(a);
  };
  const markPatternTargets = (pattern) => {
    if (ts.isIdentifier(pattern)) mutatedIds.add(pattern.text);
    else if (ts.isObjectLiteralExpression(pattern)) {
      for (const p of pattern.properties) {
        if (ts.isShorthandPropertyAssignment(p)) mutatedIds.add(p.name.text);
        else if (ts.isPropertyAssignment(p)) markPatternTargets(p.initializer);
        else if (ts.isSpreadAssignment(p)) markPatternTargets(p.expression);
      }
    } else if (ts.isArrayLiteralExpression(pattern)) {
      for (const el of pattern.elements) markPatternTargets(el);
    }
  };
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer);
      if (init && ts.isIdentifier(init)) addAlias(node.name.text, init.text);
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      const isAssign =
        op === ts.SyntaxKind.EqualsToken ||
        op === ts.SyntaxKind.PlusEqualsToken ||
        op === ts.SyntaxKind.MinusEqualsToken ||
        op === ts.SyntaxKind.QuestionQuestionEqualsToken ||
        op === ts.SyntaxKind.BarBarEqualsToken ||
        op === ts.SyntaxKind.AmpersandAmpersandEqualsToken;
      if (isAssign) {
        const left = unwrapExpr(node.left);
        const right = unwrapExpr(node.right);
        if (op === ts.SyntaxKind.EqualsToken && left && ts.isIdentifier(left) && right && ts.isIdentifier(right)) {
          addAlias(left.text, right.text);
        }
        if (left && ts.isIdentifier(left)) mutatedIds.add(left.text);
        else if (left && (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left))) {
          const obj = unwrapExpr(left.expression);
          if (obj && ts.isIdentifier(obj)) mutatedObjs.add(obj.text);
        } else if (left) {
          markPatternTargets(left);
        }
      }
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      const opd = unwrapExpr(node.operand);
      if (opd && ts.isIdentifier(opd)) mutatedIds.add(opd.text);
    } else if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression) && node.arguments.length >= 1) {
        const objExpr = node.expression.expression;
        const fn = node.expression.name.text;
        if (
          (ts.isIdentifier(objExpr) && objExpr.text === 'Object' && (fn === 'assign' || fn === 'defineProperty' || fn === 'defineProperties')) ||
          (ts.isIdentifier(objExpr) && objExpr.text === 'Reflect' && fn === 'set')
        ) {
          const target = unwrapExpr(node.arguments[0]);
          if (target && ts.isIdentifier(target)) mutatedObjs.add(target.text);
        }
      }
      const isPureObjectRead =
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'Object' &&
        (node.expression.name.text === 'keys' ||
          node.expression.name.text === 'values' ||
          node.expression.name.text === 'entries' ||
          node.expression.name.text === 'getOwnPropertyNames' ||
          node.expression.name.text === 'hasOwn');
      // 函数参数逃逸：被传入非纯读取函数调用的对象标识符保守视为可能被改写
      if (!isPureObjectRead) {
        for (const arg of node.arguments) {
          const unwrapped = unwrapExpr(arg);
          if (unwrapped && ts.isIdentifier(unwrapped)) mutatedObjs.add(unwrapped.text);
        }
      }
    } else if (ts.isReturnStatement(node) && node.expression) {
      const ret = unwrapExpr(node.expression);
      if (ret && ts.isIdentifier(ret)) mutatedObjs.add(ret.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(rootNode);
  // 别名传播：q = o 且 q.tier = 'critical' 时，o 同步标为 mutatedObjs
  const queue = [...mutatedObjs];
  while (queue.length > 0) {
    const cur = queue.pop();
    const neighbors = aliasEdges.get(cur);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (!mutatedObjs.has(next)) {
        mutatedObjs.add(next);
        queue.push(next);
      }
    }
  }
  return { mutatedIds, mutatedObjs };
}

function extractLazyImportSpec(loaderNode) {
  let found = null;
  const scanLazy = (n) => {
    if (found) return;
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0]) {
      const spec = unwrapExpr(n.arguments[0]);
      if (spec && ts.isStringLiteral(spec)) {
        let exportName = 'default';
        // 支持 import('./NamedBarrel').then((m) => m.DialogFrame) / .then((m) => ({ default: m.DialogFrame }))
        const parent = n.parent;
        if (
          parent &&
          ts.isPropertyAccessExpression(parent) &&
          parent.name.text === 'then' &&
          parent.parent &&
          ts.isCallExpression(parent.parent) &&
          parent.parent.arguments[0]
        ) {
          const cb = unwrapExpr(parent.parent.arguments[0]);
          if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters[0] && ts.isIdentifier(cb.parameters[0].name)) {
            const pName = cb.parameters[0].name.text;
            let bodyExpr = ts.isBlock(cb.body)
              ? cb.body.statements.find((s) => ts.isReturnStatement(s))?.expression
              : cb.body;
            bodyExpr = bodyExpr ? unwrapExpr(bodyExpr) : null;
            if (bodyExpr && ts.isObjectLiteralExpression(bodyExpr)) {
              const defProp = bodyExpr.properties.find(
                (p) => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === 'default',
              );
              if (defProp && ts.isPropertyAssignment(defProp)) bodyExpr = unwrapExpr(defProp.initializer);
            }
            if (bodyExpr && (ts.isPropertyAccessExpression(bodyExpr) || ts.isElementAccessExpression(bodyExpr))) {
              const b = unwrapExpr(bodyExpr.expression);
              const member = ts.isPropertyAccessExpression(bodyExpr)
                ? bodyExpr.name.text
                : (ts.isStringLiteral(unwrapExpr(bodyExpr.argumentExpression) ?? {}) ? unwrapExpr(bodyExpr.argumentExpression).text : null);
              if (b && ts.isIdentifier(b) && b.text === pName && member) exportName = member;
            }
          }
        }
        found = { spec: spec.text, exportName };
        return;
      }
    }
    ts.forEachChild(n, scanLazy);
  };
  scanLazy(loaderNode);
  return found;
}

function extractLazyImportTarget(loaderNode, rel, z5State) {
  const hit = extractLazyImportSpec(loaderNode);
  if (!hit) return null;
  const resolvedRel = z5State?.exportIndex ? resolveRelativeModule(rel, hit.spec, z5State.exportIndex.knownFiles) : null;
  if (resolvedRel) {
    const prim = resolveExportedPrimitive(resolvedRel, hit.exportName, z5State.exportIndex);
    if (prim) return prim;
  }
  if (hit.exportName !== 'default' && Z5_LAYER_TAGS.has(hit.exportName)) return hit.exportName;
  const mod = moduleBaseName(hit.spec);
  return Z5_PRIMITIVE_MODULES.has(mod) ? Z5_PRIMITIVE_MODULES.get(mod) : null;
}

function recordZ5TagAliases(decl, info, scope, rel, z5State) {
  if (!decl.initializer) return;
  const init = unwrapExpr(decl.initializer);
  if (!init) return;
  if (ts.isIdentifier(decl.name)) {
    const localName = decl.name.text;
    const resolvedTargets = resolveZ5TagTargets(init, info, scope, rel, z5State);
    if (resolvedTargets.length > 0) info.exactTags.set(localName, resolvedTargets[0]);
    if (ts.isJsxElement(init) || ts.isJsxSelfClosingElement(init)) {
      const opening = ts.isJsxElement(init) ? init.openingElement : init;
      const jsxTag = resolveZ5TagName(opening.tagName, info);
      if (jsxTag) info.z5ElementVars.set(localName, jsxTag);
    }
    if (ts.isCallExpression(init) && init.arguments.length >= 1) {
      const callee = init.expression;
      const member = readStaticMemberName(callee, scope);
      const isFactory =
        (ts.isIdentifier(callee) && info.factoryFns.has(callee.text)) ||
        ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
          ts.isIdentifier(callee.expression) &&
          info.reactNamespaces.has(callee.expression.text) &&
          member &&
          Z5_CREATE_ELEMENT_FNS.has(member));
      if (isFactory) {
        const tag = resolveZ5TagExpr(init.arguments[0], info, scope, rel, z5State);
        if (tag) info.z5ElementVars.set(localName, tag);
      }
    }
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
      const lazyPrim = extractLazyImportTarget(init.body, rel, z5State);
      if (lazyPrim) info.localLazyLoaders.set(localName, lazyPrim);
    }
    if (ts.isIdentifier(init)) {
      if (info.portalHooks.has(init.text)) info.portalHooks.add(localName);
      if (info.factoryFns.has(init.text)) info.factoryFns.add(localName);
      if (info.cloneElementFns.has(init.text)) info.cloneElementFns.add(localName);
      if (info.hocFns.has(init.text)) info.hocFns.add(localName);
      if (info.lazyFns.has(init.text)) info.lazyFns.add(localName);
      if (info.namespaceTags.has(init.text)) info.namespaceTags.set(localName, info.namespaceTags.get(init.text));
      if (info.reactNamespaces.has(init.text)) info.reactNamespaces.add(localName);
      if (info.portalNamespaces.has(init.text)) info.portalNamespaces.add(localName);
      if (info.classNamespaces.has(init.text)) info.classNamespaces.add(localName);
      if (info.localLazyLoaders.has(init.text)) info.localLazyLoaders.set(localName, info.localLazyLoaders.get(init.text));
      if (info.z5ElementVars.has(init.text)) info.z5ElementVars.set(localName, info.z5ElementVars.get(init.text));
    } else if (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) {
      const base = unwrapExpr(init.expression);
      const member = readStaticMemberName(init, scope);
      if (base && ts.isIdentifier(base) && member) {
        if (info.portalNamespaces.has(base.text) && member === 'useWindowPortalLayer') info.portalHooks.add(localName);
        if (info.reactNamespaces.has(base.text) && Z5_CREATE_ELEMENT_FNS.has(member)) info.factoryFns.add(localName);
        if (info.reactNamespaces.has(base.text) && Z5_CLONE_ELEMENT_FNS.has(member)) info.cloneElementFns.add(localName);
        if (info.reactNamespaces.has(base.text) && Z5_HOC_WRAPPERS.has(member)) info.hocFns.add(localName);
        if (info.reactNamespaces.has(base.text) && member === 'lazy') info.lazyFns.add(localName);
      }
    }
  } else if (ts.isObjectBindingPattern(decl.name) && ts.isIdentifier(init)) {
    const srcName = init.text;
    for (const el of decl.name.elements) {
      if (!ts.isIdentifier(el.name)) continue;
      const propName = el.propertyName
        ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null)
        : el.name.text;
      if (!propName) continue;
      const localName = el.name.text;
      if (info.namespaceTags.has(srcName)) {
        const nsPrim = info.namespaceTags.get(srcName);
        if (Z5_LAYER_TAGS.has(propName)) info.exactTags.set(localName, propName);
        else if (propName === 'default' && nsPrim !== '*') info.exactTags.set(localName, nsPrim);
      }
      if (info.portalNamespaces.has(srcName) && propName === 'useWindowPortalLayer') info.portalHooks.add(localName);
      if (info.reactNamespaces.has(srcName) && Z5_CREATE_ELEMENT_FNS.has(propName)) info.factoryFns.add(localName);
      if (info.reactNamespaces.has(srcName) && Z5_CLONE_ELEMENT_FNS.has(propName)) info.cloneElementFns.add(localName);
      if (info.reactNamespaces.has(srcName) && Z5_HOC_WRAPPERS.has(propName)) info.hocFns.add(localName);
      if (info.reactNamespaces.has(srcName) && propName === 'lazy') info.lazyFns.add(localName);
    }
  }
}

function resolveZ5TagTargets(exprNode, info, scope, rel, z5State, out = [], depth = 0) {
  const expr = unwrapExpr(exprNode);
  if (!expr || depth > 12) return out;
  if (ts.isIdentifier(expr)) {
    const name = expr.text;
    if (info.exactTags.has(name)) out.push(info.exactTags.get(name));
    else if (Z5_LAYER_TAGS.has(name)) out.push(name);
    return out;
  }
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    const base = unwrapExpr(expr.expression);
    const member = readStaticMemberName(expr, scope);
    if (base && ts.isIdentifier(base) && member) {
      const ns = base.text;
      if (Z5_LAYER_TAGS.has(member) && info.namespaceTags.has(ns)) out.push(member);
      else if (member === 'default' && info.namespaceTags.has(ns) && info.namespaceTags.get(ns) !== '*') {
        out.push(info.namespaceTags.get(ns));
      }
    }
    return out;
  }
  if (ts.isConditionalExpression(expr)) {
    resolveZ5TagTargets(expr.whenTrue, info, scope, rel, z5State, out, depth + 1);
    resolveZ5TagTargets(expr.whenFalse, info, scope, rel, z5State, out, depth + 1);
    return out;
  }
  if (ts.isCallExpression(expr) && expr.arguments.length >= 1) {
    const callee = expr.expression;
    const member = readStaticMemberName(callee, scope);
    const isHoc =
      (ts.isIdentifier(callee) && info.hocFns.has(callee.text)) ||
      ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
        ts.isIdentifier(callee.expression) &&
        info.reactNamespaces.has(callee.expression.text) &&
        member &&
        Z5_HOC_WRAPPERS.has(member));
    if (isHoc) {
      resolveZ5TagTargets(expr.arguments[0], info, scope, rel, z5State, out, depth + 1);
      return out;
    }
    const isLazy =
      (ts.isIdentifier(callee) && info.lazyFns.has(callee.text)) ||
      ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
        ts.isIdentifier(callee.expression) &&
        info.reactNamespaces.has(callee.expression.text) &&
        member === 'lazy');
    if (isLazy) {
      const loader = unwrapExpr(expr.arguments[0]);
      if (loader && ts.isIdentifier(loader) && info.localLazyLoaders.has(loader.text)) {
        out.push(info.localLazyLoaders.get(loader.text));
      } else if (loader && (ts.isArrowFunction(loader) || ts.isFunctionExpression(loader))) {
        const hit = extractLazyImportTarget(loader.body, rel, z5State);
        if (hit) out.push(hit);
      }
      return out;
    }
  }
  return out;
}

function resolveZ5TagExpr(exprNode, info, scope, rel, z5State) {
  return resolveZ5TagTargets(exprNode, info, scope, rel, z5State)[0] ?? null;
}

function resolveZ5TagName(tagNode, info) {
  if (ts.isIdentifier(tagNode)) {
    const name = tagNode.text;
    if (info.exactTags.has(name)) return info.exactTags.get(name);
    if (Z5_LAYER_TAGS.has(name)) return name;
    return null;
  }
  if (ts.isPropertyAccessExpression(tagNode) && ts.isIdentifier(tagNode.expression)) {
    const ns = tagNode.expression.text;
    const member = tagNode.name.text;
    if (Z5_LAYER_TAGS.has(member) && info.namespaceTags.has(ns)) return member;
    if (member === 'default' && info.namespaceTags.has(ns) && info.namespaceTags.get(ns) !== '*') {
      return info.namespaceTags.get(ns);
    }
  }
  return null;
}

function collectStaticStringsFromExpr(node, scope, classMaps, out = [], classNamespaces = null, z5State = null) {
  const expr = unwrapExpr(node);
  if (!expr) return { out, unknown: true };
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    out.push(expr.text);
    return { out, unknown: false };
  }
  if (ts.isIdentifier(expr)) {
    if (scope?.z5UnsafeIds?.has(expr.text)) return { out, unknown: true };
    if (scope?.strs?.has(expr.text)) {
      out.push(scope.strs.get(expr.text));
      return { out, unknown: false };
    }
    return { out, unknown: true };
  }
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    const base = unwrapExpr(expr.expression);
    const key = readStaticMemberName(expr, scope);
    if (
      base &&
      (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) &&
      key !== null &&
      classNamespaces &&
      z5State
    ) {
      const rootNs = unwrapExpr(base.expression);
      const midKey = readStaticMemberName(base, scope);
      if (rootNs && ts.isIdentifier(rootNs) && classNamespaces.has(rootNs.text) && !scope?.boundNames?.has(rootNs.text)) {
        const nsMap = midKey === 'Z_CLASS' ? z5State.zClassMap : (midKey === 'LAYER_PRIORITY_CLASS' ? z5State.layerPriorityClassMap : null);
        if (nsMap && Object.hasOwn(nsMap, key)) {
          out.push(nsMap[key]);
          return { out, unknown: false };
        }
      }
    }
    if (base && ts.isIdentifier(base) && key !== null) {
      const objName = base.text;
      if (scope?.z5UnsafeObjs?.has(objName)) return { out, unknown: true };
      const isShadowed = scope?.boundNames?.has(objName) === true;
      if (!isShadowed) {
        const importedMap = classMaps?.get(objName);
        if (importedMap && Object.hasOwn(importedMap, key)) {
          out.push(importedMap[key]);
          return { out, unknown: false };
        }
      }
      const localStrObj = scope?.strObjs?.get(objName);
      if (localStrObj?.has(key)) {
        out.push(localStrObj.get(key));
        return { out, unknown: false };
      }
    }
    return { out, unknown: true };
  }
  if (ts.isTemplateExpression(expr)) {
    let assembled = expr.head.text;
    for (const span of expr.templateSpans) {
      const spanExpr = unwrapExpr(span.expression);
      const isUnsafe = spanExpr && ts.isIdentifier(spanExpr) && scope?.z5UnsafeIds?.has(spanExpr.text);
      if (isUnsafe) return { out, unknown: true };
      const numVal = foldNumericExpr(span.expression, scope?.nums, scope?.objs);
      const strRes = numVal === null ? collectStaticStringsFromExpr(span.expression, scope, classMaps, []) : null;
      if (numVal !== null) {
        assembled += String(numVal);
      } else if (strRes && !strRes.unknown && strRes.out.length === 1) {
        assembled += strRes.out[0];
      } else {
        return { out, unknown: true };
      }
      assembled += span.literal.text;
    }
    out.push(assembled);
    return { out, unknown: false };
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const lExpr = unwrapExpr(expr.left);
    const rExpr = unwrapExpr(expr.right);
    if (
      (lExpr && ts.isIdentifier(lExpr) && scope?.z5UnsafeIds?.has(lExpr.text)) ||
      (rExpr && ts.isIdentifier(rExpr) && scope?.z5UnsafeIds?.has(rExpr.text))
    ) {
      return { out, unknown: true };
    }
    const lNum = foldNumericExpr(expr.left, scope?.nums, scope?.objs);
    const rNum = foldNumericExpr(expr.right, scope?.nums, scope?.objs);
    const lRes = lNum !== null ? { out: [String(lNum)], unknown: false } : collectStaticStringsFromExpr(expr.left, scope, classMaps, []);
    const rRes = rNum !== null ? { out: [String(rNum)], unknown: false } : collectStaticStringsFromExpr(expr.right, scope, classMaps, []);
    if (!lRes.unknown && !rRes.unknown && lRes.out.length === 1 && rRes.out.length === 1) {
      out.push(lRes.out[0] + rRes.out[0]);
      return { out, unknown: false };
    }
    return { out, unknown: true };
  }
  if (ts.isConditionalExpression(expr)) {
    const t = collectStaticStringsFromExpr(expr.whenTrue, scope, classMaps, out);
    const f = collectStaticStringsFromExpr(expr.whenFalse, scope, classMaps, out);
    return { out, unknown: t.unknown || f.unknown };
  }
  return { out, unknown: true };
}

function readJsxAttrExpr(attr) {
  if (!attr?.initializer) return null;
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer;
  if (ts.isJsxExpression(attr.initializer)) return attr.initializer.expression ?? null;
  return null;
}

function isInsideControlBranch(node) {
  let cur = node;
  while (cur && cur.parent) {
    const p = cur.parent;
    if (ts.isFunctionLike(p)) return false;
    if (ts.isIfStatement(p) || ts.isSwitchStatement(p) || ts.isConditionalExpression(p)) {
      return true;
    }
    if (
      ts.isBinaryExpression(p) &&
      (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        p.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return true;
    }
    cur = p;
  }
  return false;
}

function extractZ5PropsFromJsx(opening, rel, sf, scope, violations, isOwner, tagName) {
  const props = new Map(); // name -> { node, expr }
  for (const attr of opening.attributes.properties) {
    if (ts.isJsxAttribute(attr)) {
      const name = attr.name.getText(sf);
      if (name === 'tier' || name === 'z' || name === 'backdropZ' || name === 'source') {
        props.set(name, { node: attr, expr: readJsxAttrExpr(attr) });
      }
      continue;
    }
    if (ts.isJsxSpreadAttribute(attr)) {
      const expr = unwrapExpr(attr.expression);
      if (expr && ts.isObjectLiteralExpression(expr)) {
        extractZ5PropsFromObjectLiteral(expr, props, rel, sf, scope, violations, isOwner, `<${tagName}>`);
      } else if (!isOwner) {
        violations.push({
          rule: RULE_Z5,
          file: rel,
          line: lineOf(attr, sf),
          message: `<${tagName}> 禁止使用不可静态展开的 {...spread}（防绕过 tier / z / source 契约）`,
        });
      }
    }
  }
  return props;
}

function extractZ5PropsFromObjectLiteral(obj, props, rel, sf, scope, violations, isOwner, label) {
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const inner = unwrapExpr(prop.expression);
      if (inner && ts.isObjectLiteralExpression(inner)) {
        extractZ5PropsFromObjectLiteral(inner, props, rel, sf, scope, violations, isOwner, label);
      } else if (inner && ts.isConditionalExpression(inner)) {
        const whenT = unwrapExpr(inner.whenTrue);
        const whenF = unwrapExpr(inner.whenFalse);
        const tOk = !!whenT && ts.isObjectLiteralExpression(whenT);
        const fOk = !!whenF && ts.isObjectLiteralExpression(whenF);
        if (tOk) extractZ5PropsFromObjectLiteral(whenT, props, rel, sf, scope, violations, isOwner, label);
        if (fOk) extractZ5PropsFromObjectLiteral(whenF, props, rel, sf, scope, violations, isOwner, label);
        if ((!tOk || !fOk) && !isOwner) {
          violations.push({
            rule: RULE_Z5,
            file: rel,
            line: lineOf(prop, sf),
            message: `${label} 禁止使用不可静态展开的 ...spread 属性（防绕过 tier / z / source 契约）`,
          });
        }
      } else if (!isOwner) {
        violations.push({
          rule: RULE_Z5,
          file: rel,
          line: lineOf(prop, sf),
          message: `${label} 禁止使用不可静态展开的 ...spread 属性（防绕过 tier / z / source 契约）`,
        });
      }
      continue;
    }
    if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop) || ts.isMethodDeclaration(prop)) {
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
        ? prop.name.text
        : ts.isComputedPropertyName(prop.name)
          ? readZ5SafeStaticString(prop.name.expression, scope)
          : null;
      if (!isOwner && (key === null || key === 'tier' || key === 'z' || key === 'backdropZ' || key === 'source')) {
        violations.push({
          rule: RULE_Z5,
          file: rel,
          line: lineOf(prop, sf),
          message: `${label} 禁止通过 getter/setter/method 定义或遮蔽 Z5 属性`,
        });
      }
      continue;
    }
    let key = null;
    let expr = null;
    if (ts.isPropertyAssignment(prop)) {
      if (ts.isComputedPropertyName(prop.name)) {
        const compKey = readZ5SafeStaticString(prop.name.expression, scope);
        if (compKey === null) {
          if (!isOwner) {
            violations.push({
              rule: RULE_Z5,
              file: rel,
              line: lineOf(prop, sf),
              message: `${label} 禁止使用不可静态求值的计算属性键（防绕过 tier / z / source 契约）`,
            });
          }
          continue;
        }
        key = compKey;
      } else {
        key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
      }
      expr = prop.initializer;
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      key = prop.name.text;
      expr = prop.name;
    }
    if (key === 'tier' || key === 'z' || key === 'backdropZ' || key === 'source') {
      props.set(key, { node: prop, expr });
    }
  }
}

function parseTailwindZNumber(val) {
  const m = /^z-(?:\[([^\]]+)\]|(\d+))$/.exec(val.trim());
  if (!m) return null;
  if (m[1] !== undefined) return parseNumericLiteralText(m[1]);
  return Number(m[2]);
}

function isValidOwnerPassthrough(isOwner, propObj, expectedProp, z5Info, scope, fnMutability) {
  if (!isOwner || !propObj?.expr) return false;
  const expr = unwrapExpr(propObj.expr);
  if (!expr || !ts.isIdentifier(expr) || expr.text !== expectedProp) return false;
  if (
    scope?.localRebound?.has(expr.text) ||
    scope?.z5UnsafeIds?.has(expr.text) ||
    fnMutability?.mutatedIds?.has(expr.text)
  ) {
    return false;
  }
  return z5Info.ownerPropBindings.get(expr.text) === expectedProp;
}

function validateZ5Props(anchorNode, tagName, props, rel, sf, scope, z5Info, z5State, violations, opts = {}) {
  const isOwner = PRIMITIVE_Z_OWNER_FILES.has(rel);
  const criticalThreshold = z5State.criticalThreshold;
  const label = opts.label ?? `<${tagName}>`;
  const checkTier = opts.checkTier !== false;
  const checkSource = opts.checkSource !== false;

  const tierProp = checkTier ? props.get('tier') : undefined;
  const zProp = props.get('z');
  const backdropZProp = props.get('backdropZ');
  const sourceProp = checkSource ? props.get('source') : undefined;

  const isTierOwnerPassthrough = isValidOwnerPassthrough(isOwner, tierProp, 'tier', z5Info, scope, opts.fnMutability);
  const isZOwnerPassthrough = isValidOwnerPassthrough(isOwner, zProp, 'z', z5Info, scope, opts.fnMutability);
  const isBackdropZOwnerPassthrough = isValidOwnerPassthrough(isOwner, backdropZProp, 'backdropZ', z5Info, scope, opts.fnMutability);

  if (tierProp && zProp && !(isTierOwnerPassthrough && isZOwnerPassthrough)) {
    violations.push({
      rule: RULE_Z5,
      file: rel,
      line: lineOf(anchorNode, sf),
      message: `${label} 禁止同时传入 tier 与 z（语义档位与历史 z 类名互斥）`,
    });
  }

  let usesCriticalTier = false;
  let unconditionalCritical = false;
  if (tierProp && !isTierOwnerPassthrough) {
    if (!tierProp.expr) {
      violations.push({
        rule: RULE_Z5,
        file: rel,
        line: lineOf(tierProp.node, sf),
        message: `${label} 的 tier 属性必须为合法字面量（dialog / confirm / critical）`,
      });
    } else {
      const res = collectStaticStringsFromExpr(tierProp.expr, scope, z5Info.classMaps);
      if (res.unknown || res.out.length === 0) {
        violations.push({
          rule: RULE_Z5,
          file: rel,
          line: lineOf(tierProp.node, sf),
          message: `${label} 的 tier 属性必须可静态解析为 dialog / confirm / critical`,
        });
      }
      for (const tierVal of res.out) {
        if (!VALID_LAYER_TIERS.has(tierVal)) {
          violations.push({
            rule: RULE_Z5,
            file: rel,
            line: lineOf(tierProp.node, sf),
            message: `${label} 存在非法 tier="${tierVal}"（仅允许 dialog / confirm / critical）`,
          });
          continue;
        }
        if (tierVal === 'critical') {
          usesCriticalTier = true;
          if (!CRITICAL_HOST_SOURCES.has(rel)) {
            violations.push({
              rule: RULE_Z5,
              file: rel,
              line: lineOf(tierProp.node, sf),
              message: `禁止非白名单组件 ${label} 使用 tier="critical"（仅限 5 个全局打断宿主）`,
            });
          }
        }
      }
      if (usesCriticalTier && CRITICAL_HOST_SOURCES.has(rel)) {
        if (!res.unknown && res.out.length > 0 && res.out.every((v) => v === 'critical') && !isInsideControlBranch(anchorNode)) {
          unconditionalCritical = true;
        } else {
          violations.push({
            rule: RULE_Z5,
            file: rel,
            line: lineOf(tierProp.node, sf),
            message: `critical 白名单宿主 ${label} 必须无条件使用 tier="critical"（禁止条件降级或控制流分支包裹）`,
          });
        }
      }
    }
  }

  for (const [propName, propObj, isPassthrough] of [
    ['z', zProp, isZOwnerPassthrough],
    ['backdropZ', backdropZProp, isBackdropZOwnerPassthrough],
  ]) {
    if (!propObj || isPassthrough) continue;
    if (!propObj.expr) {
      violations.push({
        rule: RULE_Z5,
        file: rel,
        line: lineOf(propObj.node, sf),
        message: `${label} 的 ${propName} 必须可静态解析为合法 z 类名且 < ${criticalThreshold}`,
      });
      continue;
    }
    const res = collectStaticStringsFromExpr(propObj.expr, scope, z5Info.classMaps, [], z5Info.classNamespaces, z5State);
    if (res.unknown || res.out.length === 0) {
      violations.push({
        rule: RULE_Z5,
        file: rel,
        line: lineOf(propObj.node, sf),
        message: `${label} 的 ${propName} 无法静态解析（fail-closed）；请使用字面量、静态常量或 Z_CLASS`,
      });
      continue;
    }
    for (const val of res.out) {
      const numVal = parseTailwindZNumber(val);
      if (numVal !== null && numVal >= criticalThreshold) {
        violations.push({
          rule: RULE_Z5,
          file: rel,
          line: lineOf(propObj.node, sf),
          message: `${label} 禁止通过 ${propName}="${val}" 进入 critical 档位（>= ${criticalThreshold}）；白名单全局打断宿主请改用 tier="critical"`,
        });
      }
    }
  }

  const sourceKey = sourceProp ? `${rel}:${sourceProp.node.getStart(sf)}:${sourceProp.node.getEnd()}` : `${rel}:${anchorNode.getStart(sf)}:${anchorNode.getEnd()}`;
  if (checkSource && sourceProp?.expr) {
    const res = collectStaticStringsFromExpr(sourceProp.expr, scope, z5Info.classMaps);
    if (!res.unknown) {
      for (const s of res.out) {
        const norm = s.trim();
        if (!norm) continue;
        const list = z5State.allSources.get(norm) ?? [];
        list.push({ key: sourceKey, loc: `${rel}:${lineOf(sourceProp.node, sf)}` });
        z5State.allSources.set(norm, list);
      }
    }
  }

  if (usesCriticalTier && CRITICAL_HOST_SOURCES.has(rel)) {
    const expectedSource = CRITICAL_HOST_SOURCES.get(rel);
    const sourceRes = sourceProp?.expr ? collectStaticStringsFromExpr(sourceProp.expr, scope, z5Info.classMaps) : { out: [], unknown: true };
    const sourceVal = !sourceRes.unknown && sourceRes.out.length === 1 ? sourceRes.out[0] : null;
    if (!sourceVal || !sourceVal.trim()) {
      violations.push({
        rule: RULE_Z5,
        file: rel,
        line: lineOf(anchorNode, sf),
        message: `critical 白名单宿主 ${label} 必须声明非空字面量 source="..."`,
      });
    } else {
      const normalizedSource = sourceVal.trim();
      if (expectedSource && normalizedSource !== expectedSource) {
        violations.push({
          rule: RULE_Z5,
          file: rel,
          line: lineOf(sourceProp?.node ?? anchorNode, sf),
          message: `critical 白名单宿主 ${label} 的 source="${normalizedSource}" 必须为登记值 "${expectedSource}"`,
        });
      }
      if (unconditionalCritical) z5State.seenAllowlistedCritical.add(rel);
      const list = z5State.criticalSources.get(normalizedSource) ?? [];
      list.push({ key: sourceKey, file: rel, line: lineOf(sourceProp?.node ?? anchorNode, sf), source: normalizedSource });
      z5State.criticalSources.set(normalizedSource, list);
    }
  }
}

function checkZ5ForJsxElement(opening, rel, sf, scope, z5Info, z5State, violations, fnMutability) {
  const tagName = resolveZ5TagName(opening.tagName, z5Info);
  if (!tagName) return;
  const isOwner = PRIMITIVE_Z_OWNER_FILES.has(rel);
  const props = extractZ5PropsFromJsx(opening, rel, sf, scope, violations, isOwner, tagName);
  validateZ5Props(opening, tagName, props, rel, sf, scope, z5Info, z5State, violations, { fnMutability });
}

function checkZ5ForCallExpression(node, rel, sf, scope, z5Info, z5State, violations, fnMutability) {
  const callee = node.expression;
  const isOwner = PRIMITIVE_Z_OWNER_FILES.has(rel);
  const memberName = readStaticMemberName(callee, scope);
  // 1) useWindowPortalLayer({ z, backdropZ }) 调用点检查（含解构/方括号/别名）
  const isPortalHookCall =
    (ts.isIdentifier(callee) && z5Info.portalHooks.has(callee.text)) ||
    ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
      ts.isIdentifier(callee.expression) &&
      z5Info.portalNamespaces.has(callee.expression.text) &&
      memberName === 'useWindowPortalLayer');
  if (isPortalHookCall) {
    const arg0 = node.arguments[0] ? unwrapExpr(node.arguments[0]) : null;
    if (arg0 && ts.isObjectLiteralExpression(arg0)) {
      const props = new Map();
      extractZ5PropsFromObjectLiteral(arg0, props, rel, sf, scope, violations, isOwner, 'useWindowPortalLayer(...)');
      validateZ5Props(node, 'useWindowPortalLayer', props, rel, sf, scope, z5Info, z5State, violations, {
        label: 'useWindowPortalLayer(...)',
        checkTier: false,
        checkSource: false,
        fnMutability,
      });
    } else if (!isOwner) {
      violations.push({
        rule: RULE_Z5,
        file: rel,
        line: lineOf(node, sf),
        message: 'useWindowPortalLayer(...) 必须传静态对象字面量（防动态绕过 Z5 阈值校验）',
      });
    }
    return;
  }

  // 2) cloneElement(base, props) 检查
  const isCloneCall =
    (ts.isIdentifier(callee) && z5Info.cloneElementFns.has(callee.text)) ||
    ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
      ts.isIdentifier(callee.expression) &&
      z5Info.reactNamespaces.has(callee.expression.text) &&
      memberName &&
      Z5_CLONE_ELEMENT_FNS.has(memberName));
  if (isCloneCall && node.arguments.length >= 2) {
    const baseArg = unwrapExpr(node.arguments[0]);
    const baseIsZ5 =
      (baseArg && ts.isIdentifier(baseArg) && z5Info.z5ElementVars.has(baseArg.text)) ||
      (baseArg && (ts.isJsxElement(baseArg) || ts.isJsxSelfClosingElement(baseArg)) &&
        !!resolveZ5TagName(ts.isJsxElement(baseArg) ? baseArg.openingElement.tagName : baseArg.tagName, z5Info));
    const propsArg = unwrapExpr(node.arguments[1]);
    if (propsArg && ts.isObjectLiteralExpression(propsArg)) {
      const props = new Map();
      const targetViolations = baseIsZ5 ? violations : [];
      extractZ5PropsFromObjectLiteral(propsArg, props, rel, sf, scope, targetViolations, isOwner, 'cloneElement(...)');
      if (baseIsZ5 || props.has('tier') || props.has('z') || props.has('backdropZ')) {
        if (!baseIsZ5) violations.push(...targetViolations);
        validateZ5Props(node, 'cloneElement', props, rel, sf, scope, z5Info, z5State, violations, {
          label: 'cloneElement(...)',
          fnMutability,
        });
      }
    } else if (baseIsZ5 && propsArg && propsArg.kind !== ts.SyntaxKind.NullKeyword && !isOwner) {
      violations.push({
        rule: RULE_Z5,
        file: rel,
        line: lineOf(node, sf),
        message: 'cloneElement(Z5Element, ...) 的 props 必须为静态对象字面量（防绕过 Z5 契约）',
      });
    }
    return;
  }

  // 3) createElement / jsx / jsxs / jsxDEV 构造 Z5 原语（含解构别名与方括号访问）
  const isFactoryCall =
    (ts.isIdentifier(callee) && z5Info.factoryFns.has(callee.text)) ||
    ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
      ts.isIdentifier(callee.expression) &&
      z5Info.reactNamespaces.has(callee.expression.text) &&
      memberName &&
      Z5_CREATE_ELEMENT_FNS.has(memberName));
  if (!isFactoryCall || node.arguments.length === 0) return;
  const tagName = resolveZ5TagExpr(node.arguments[0], z5Info, scope, rel, z5State);
  if (!tagName) return;
  const fnName = memberName ?? (ts.isIdentifier(callee) ? callee.text : 'createElement');
  const propsArg = node.arguments[1] ? unwrapExpr(node.arguments[1]) : null;
  if (propsArg && ts.isObjectLiteralExpression(propsArg)) {
    const props = new Map();
    extractZ5PropsFromObjectLiteral(propsArg, props, rel, sf, scope, violations, isOwner, `${fnName}(${tagName})`);
    validateZ5Props(node, tagName, props, rel, sf, scope, z5Info, z5State, violations, {
      label: `${fnName}(${tagName})`,
      fnMutability,
    });
  } else if (propsArg && propsArg.kind !== ts.SyntaxKind.NullKeyword && !isOwner) {
    violations.push({
      rule: RULE_Z5,
      file: rel,
      line: lineOf(node, sf),
      message: `${fnName}(${tagName}, ...) 的 props 必须为静态对象字面量（防绕过 Z5 契约）`,
    });
  }
}

function checkZ5OwnerDefaults(node, rel, sf, scope, z5Info, z5State, violations) {
  if (!PRIMITIVE_Z_OWNER_FILES.has(rel)) return;
  if (!(ts.isBindingElement(node) || ts.isParameter(node))) return;
  const propName = ts.isBindingElement(node) && node.propertyName
    ? (ts.isIdentifier(node.propertyName) || ts.isStringLiteral(node.propertyName) ? node.propertyName.text : null)
    : (ts.isIdentifier(node.name) ? node.name.text : null);
  if (propName !== 'tier' && propName !== 'z' && propName !== 'backdropZ') return;
  // 仅记录顶层组件/hook 形参解构绑定，禁止局部 `const tier = t` 冒充 prop 透传
  const isParamBinding =
    ts.isParameter(node) ||
    (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isParameter(node.parent.parent));
  if (isParamBinding && ts.isIdentifier(node.name)) {
    z5Info.ownerPropBindings.set(node.name.text, propName);
  }
  if (!node.initializer) return;
  const initExpr = unwrapExpr(node.initializer);
  if (initExpr && ts.isIdentifier(initExpr) && initExpr.text === 'undefined') return;
  if (propName === 'tier') {
    const res = collectStaticStringsFromExpr(node.initializer, scope, z5Info.classMaps, [], z5Info.classNamespaces, z5State);
    if (res.unknown || res.out.some((v) => v !== 'dialog')) {
      violations.push({
        rule: RULE_Z5,
        file: rel,
        line: lineOf(node, sf),
        message: `原语默认值 tier 不得高于 "dialog"（禁止默认提升为 confirm / critical 或动态未知值）`,
      });
    }
  } else {
    const res = collectStaticStringsFromExpr(node.initializer, scope, z5Info.classMaps);
    if (res.unknown || res.out.length === 0) {
      violations.push({
        rule: RULE_Z5,
        file: rel,
        line: lineOf(node, sf),
        message: `原语默认值 ${propName} 必须可静态解析且 < ${z5State.criticalThreshold}`,
      });
      return;
    }
    for (const val of res.out) {
      const numVal = parseTailwindZNumber(val);
      if (numVal !== null && numVal >= z5State.criticalThreshold) {
        violations.push({
          rule: RULE_Z5,
          file: rel,
          line: lineOf(node, sf),
          message: `原语默认值 ${propName}="${val}" 不得 >= ${z5State.criticalThreshold}`,
        });
      }
    }
  }
}

function scanZ1AndZ3ForFile(absPath, rel, isDesktop, violations, z5State, preParsedSf) {
  const sf = preParsedSf ?? ts.createSourceFile(absPath, readFileSync(absPath, 'utf8'), ts.ScriptTarget.Latest, true, scriptKindFor(absPath));
  const checkZ1 = !SSOT_FILES.has(rel);
  const concurrentUsage = new Map();
  const z5Info = isDesktop ? collectZ5Imports(sf, rel, z5State) : null;
  if (isDesktop) z5State.scannedFiles.add(rel);

  const visit = (node, scope, fnMutability) => {
    const nextScope = isScopeBoundary(node) ? createScope(scope) : scope;
    const isLocalScope = !ts.isSourceFile(node);
    const nextMutability =
      isDesktop && (ts.isSourceFile(node) || ts.isFunctionLike(node))
        ? collectZ5Mutability(node)
        : fnMutability;
    if (isDesktop && isLocalScope && ts.isClassDeclaration(node) && node.name) {
      nextScope.boundNames.add(node.name.text);
    }
    if (isDesktop && isLocalScope && ts.isFunctionLike(node)) {
      for (const param of node.parameters) {
        if (ts.isIdentifier(param.name)) nextScope.boundNames.add(param.name.text);
        else if (ts.isObjectBindingPattern(param.name)) {
          for (const el of param.name.elements) {
            if (ts.isIdentifier(el.name)) nextScope.boundNames.add(el.name.text);
          }
        }
      }
    }
    // 在进入块内子节点前先记录本块直接声明的简单绑定（处理函数组件内 const/let 顺序引用）
    if (ts.isSourceFile(node) || ts.isBlock(node)) {
      for (const stmt of node.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body && isDesktop && z5Info) {
          const lazyPrim = extractLazyImportTarget(stmt.body, rel, z5State);
          if (lazyPrim) z5Info.localLazyLoaders.set(stmt.name.text, lazyPrim);
        }
        if (ts.isVariableStatement(stmt)) {
          const isMutableDecl = (stmt.declarationList.flags & ts.NodeFlags.Const) === 0;
          for (const decl of stmt.declarationList.declarations) {
            recordBindingInScope(decl, nextScope, nextMutability, isLocalScope, isMutableDecl, z5Info?.classMaps, z5Info, z5State);
            if (isDesktop && z5Info) recordZ5TagAliases(decl, z5Info, nextScope, rel, z5State);
          }
        }
      }
    } else if (isDesktop && z5Info && ts.isVariableDeclaration(node)) {
      const listFlags = ts.isVariableDeclarationList(node.parent) ? node.parent.flags : 0;
      const isMutableDecl = (listFlags & ts.NodeFlags.Const) === 0;
      recordBindingInScope(node, nextScope, nextMutability, isLocalScope, isMutableDecl, z5Info.classMaps, z5Info, z5State);
      recordZ5TagAliases(node, z5Info, nextScope, rel, z5State);
    } else if (
      isDesktop &&
      z5Info &&
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(unwrapExpr(node.left))
    ) {
      const rhsTags = resolveZ5TagTargets(node.right, z5Info, nextScope, rel, z5State);
      if (rhsTags.length > 0) z5Info.exactTags.set(unwrapExpr(node.left).text, rhsTags[0]);
    }

    if (checkZ1) {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        // Z3 兜底：非白名单桌面文件禁止出现 'data-airspace-safe' 字符串字面量（防计算键/展开绕过）；
        // 仅放行只读 DOM 查询（getAttribute / hasAttribute 第一个参数）。
        if (
          isDesktop &&
          !AIRSPACE_SAFE_FILE_ALLOWLIST.has(rel) &&
          (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
          node.text.trim() === 'data-airspace-safe' &&
          !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) &&
          !isAirspaceSafeAllowedRead(node)
        ) {
          violations.push({
            rule: RULE_Z3,
            file: rel,
            line: lineOf(node, sf),
            message: '禁止未登记文件引用 data-airspace-safe 字面量（防计算键/展开绕过）',
          });
        }

        if (
          (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) &&
          DYNAMIC_ARBITRARY_Z_RE.test(node.text)
        ) {
          violations.push({
            rule: RULE_Z1,
            file: rel,
            line: lineOf(node, sf),
            message: '禁止动态拼接 z-[${...}] 层级类，请改用静态真源类（Z_CLASS / MOBILE_Z_CLASS）',
          });
        }

        scanTailwindZText(node.text, node, rel, sf, concurrentUsage, violations, false);
      }

      // 拦截 `"z-" + "50"` 与 `'data-airspace-' + 'safe'` 字符串拼接绕过
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const folded = readStaticStringExpr(node, nextScope.strs);
        if (folded !== null) {
          if (isDesktop && !AIRSPACE_SAFE_FILE_ALLOWLIST.has(rel) && folded.includes('data-airspace-safe')) {
            violations.push({
              rule: RULE_Z3,
              file: rel,
              line: lineOf(node, sf),
              message: '禁止通过字符串拼接构造 data-airspace-safe',
            });
          }
          if (/(?:^|\s)z-(?:\[[^\]]+\]|\d+)(?:\s|$)/.test(folded)) {
            scanTailwindZText(folded, node, rel, sf, concurrentUsage, violations, true);
          }
        }
      }

      // 拦截 `` `data-airspace-${...}` `` 绕过
      if (isDesktop && !AIRSPACE_SAFE_FILE_ALLOWLIST.has(rel) && ts.isTemplateExpression(node)) {
        const parts = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('');
        if (parts.includes('data-airspace-')) {
          violations.push({
            rule: RULE_Z3,
            file: rel,
            line: lineOf(node, sf),
            message: '禁止通过模板字符串动态构造 data-airspace-safe',
          });
        }
      }

      // 拦截 dataset.airspaceSafe / dataset['airspaceSafe'] / dataset['airspace-safe'] 及 ['data-airspace','safe'].join('-') 绕过
      if (isDesktop && !AIRSPACE_SAFE_FILE_ALLOWLIST.has(rel)) {
        const isDatasetProp =
          (ts.isPropertyAccessExpression(node) &&
            node.name.text === 'airspaceSafe' &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'dataset') ||
          (ts.isElementAccessExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'dataset' &&
            unwrapExpr(node.argumentExpression) &&
            ts.isStringLiteral(unwrapExpr(node.argumentExpression)) &&
            (unwrapExpr(node.argumentExpression).text === 'airspaceSafe' ||
              unwrapExpr(node.argumentExpression).text === 'airspace-safe'));
        const isJoinBypass =
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'join' &&
          ts.isArrayLiteralExpression(node.expression.expression) &&
          node.expression.expression.elements.every((el) => ts.isStringLiteral(el)) &&
          node.arguments.length >= 1 &&
          ts.isStringLiteral(node.arguments[0]) &&
          node.expression.expression.elements.map((el) => el.text).join(node.arguments[0].text).includes('data-airspace-safe');
        if (isDatasetProp || isJoinBypass) {
          violations.push({
            rule: RULE_Z3,
            file: rel,
            line: lineOf(node, sf),
            message: '禁止未登记文件写入/构造 dataset.airspaceSafe 或 data-airspace-safe',
          });
        }
      }

      if (ts.isPropertyAssignment(node)) {
        const key = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
          ? node.name.text
          : ts.isComputedPropertyName(node.name)
            ? readStaticStringExpr(node.name.expression, nextScope.strs)
            : null;
        if (key === 'zIndex' || key === 'z-index') {
          const rawVals = collectRawZValuesInExpr(node.initializer, nextScope);
          for (const num of rawVals) {
            violations.push({
              rule: RULE_Z1,
              file: rel,
              line: lineOf(node, sf),
              message: `禁止在业务源码手写内联高数值 ${key} (${num})，请改用对应端真源（Z_INDEX / POPUP_Z / MOBILE_Z）`,
            });
          }
        }
        if (isDesktop && key === 'data-airspace-safe' && !AIRSPACE_SAFE_FILE_ALLOWLIST.has(rel)) {
          violations.push({
            rule: RULE_Z3,
            file: rel,
            line: lineOf(node, sf),
            message: `禁止未登记文件声明 data-airspace-safe（请迁移至 OverlaySurface / PopoverSurface）`,
          });
        }
      }

      // 拦截简写 { zIndex }
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'zIndex') {
        const val = nextScope.nums.get('zIndex');
        if (val !== undefined && val >= RAW_Z_THRESHOLD) {
          violations.push({
            rule: RULE_Z1,
            file: rel,
            line: lineOf(node, sf),
            message: `禁止通过简写属性 { zIndex } 传入高数值 (${val})，请改用对应端真源`,
          });
        }
      }

      // 命令式写 style.zIndex / style['zIndex'] / style['z-index'] / el['style'].zIndex = 9999 / '9999' / Z
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        (isStyleMemberAccess(node.left, 'zIndex') || isStyleMemberAccess(node.left, 'z-index'))
      ) {
        const rawVals = collectRawZValuesInExpr(node.right, nextScope);
        for (const num of rawVals) {
          violations.push({
            rule: RULE_Z1,
            file: rel,
            line: lineOf(node, sf),
            message: `禁止命令式写入高数值 style.zIndex (${num})，请改用对应端真源`,
          });
        }
      }

      // 命令式写 style.cssText / style['cssText'] = / += '...z-index: 9999...'
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
        isStyleMemberAccess(node.left, 'cssText')
      ) {
        const cssVals = collectHighCssZValuesFromNode(node.right, nextScope);
        for (const num of cssVals) {
          violations.push({
            rule: RULE_Z1,
            file: rel,
            line: lineOf(node, sf),
            message: `禁止通过 style.cssText 写入高数值 z-index (${num})，请改用对应端真源`,
          });
        }
      }

      // 命令式写 setProperty('z-index', '9999' / Z) 或 setAttribute('style', '...z-index: 9999...')
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.arguments.length >= 2
      ) {
        const fnName = node.expression.name.text;
        const propArg = readStaticStringExpr(node.arguments[0], nextScope.strs);
        if (propArg !== null) {
          const normalized = propArg.trim().toLowerCase();
          if (fnName === 'setProperty' && normalized === 'z-index') {
            const rawVals = collectRawZValuesInExpr(node.arguments[1], nextScope);
            for (const num of rawVals) {
              violations.push({
                rule: RULE_Z1,
                file: rel,
                line: lineOf(node, sf),
                message: `禁止 setProperty('z-index', ${num}) 硬编码高数值层级，请改用对应端真源`,
              });
            }
          } else if (fnName === 'setAttribute' && normalized === 'style') {
            const cssVals = collectHighCssZValuesFromNode(node.arguments[1], nextScope);
            for (const num of cssVals) {
              violations.push({
                rule: RULE_Z1,
                file: rel,
                line: lineOf(node, sf),
                message: `禁止 setAttribute('style', ... z-index: ${num}) 硬编码高数值层级，请改用对应端真源`,
              });
            }
          }
        }
      }
    }

    if (isDesktop && z5Info) {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        checkZ5ForJsxElement(node, rel, sf, nextScope, z5Info, z5State, violations, nextMutability);
      } else if (ts.isCallExpression(node)) {
        checkZ5ForCallExpression(node, rel, sf, nextScope, z5Info, z5State, violations, nextMutability);
      }
      checkZ5OwnerDefaults(node, rel, sf, nextScope, z5Info, z5State, violations);
    }

    if (isDesktop && ts.isJsxAttribute(node) && node.name.getText(sf) === 'data-airspace-safe') {
      if (!AIRSPACE_SAFE_FILE_ALLOWLIST.has(rel)) {
        violations.push({
          rule: RULE_Z3,
          file: rel,
          line: lineOf(node, sf),
          message: `禁止未登记文件使用 data-airspace-safe（请迁移至 OverlaySurface / PopoverSurface）`,
        });
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextScope, nextMutability));
  };

  visit(sf, null, null);
}

/** 仅认可无条件出现的独立 token `isolate`（拒绝 `not-isolate` / `isolate-foo` 及三元/逻辑与分支绕过）。 */
function exprContainsUnconditionalIsolate(node) {
  const expr = unwrapExpr(node);
  if (!expr) return false;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return /(?:^|\s)isolate(?:\s|$)/.test(expr.text);
  }
  if (ts.isJsxExpression(expr)) {
    return expr.expression ? exprContainsUnconditionalIsolate(expr.expression) : false;
  }
  if (ts.isTemplateExpression(expr)) {
    if (/(?:^|\s)isolate(?:\s|$)/.test(expr.head.text)) return true;
    for (const span of expr.templateSpans) {
      if (/(?:^|\s)isolate(?:\s|$)/.test(span.literal.text)) return true;
    }
    return false;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return exprContainsUnconditionalIsolate(expr.left) || exprContainsUnconditionalIsolate(expr.right);
  }
  if (
    ts.isCallExpression(expr) &&
    expr.expression &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === 'cx' || expr.expression.text === 'clsx' || expr.expression.text === 'cn')
  ) {
    return expr.arguments.some((arg) => exprContainsUnconditionalIsolate(arg));
  }
  return false;
}

function mainHasAutoIsolationStyle(node) {
  for (const attr of node.attributes.properties) {
    if (!ts.isJsxAttribute(attr) || attr.name.getText() !== 'style' || !attr.initializer) continue;
    if (!ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) continue;
    const obj = unwrapExpr(attr.initializer.expression);
    if (!obj || !ts.isObjectLiteralExpression(obj)) continue;
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const k = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
        ? prop.name.text
        : ts.isComputedPropertyName(prop.name)
          ? readStaticStringExpr(prop.name.expression, null)
          : null;
      if (k !== 'isolation') continue;
      const v = unwrapExpr(prop.initializer);
      if (
        v &&
        (ts.isStringLiteral(v) || ts.isNoSubstitutionTemplateLiteral(v)) &&
        /^(?:auto|initial|unset|revert)$/i.test(v.text.trim())
      ) {
        return true;
      }
    }
  }
  return false;
}

function checkMainIsolateAcrossDesktop(desktopFiles, root, violations) {
  let appMainCount = 0;
  for (const abs of desktopFiles) {
    const rel = relFrom(root, abs);
    const text = readFileSync(abs, 'utf8');
    if (!/<main\b/.test(text)) continue;
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, scriptKindFor(abs));
    const visit = (node) => {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(sf) === 'main') {
        if (rel === APP_TSX) appMainCount += 1;
        let hasIsolate = false;
        for (const attr of node.attributes.properties) {
          if (
            ts.isJsxAttribute(attr) &&
            attr.name.getText(sf) === 'className' &&
            exprContainsUnconditionalIsolate(attr.initializer)
          ) {
            hasIsolate = true;
          }
        }
        if (!hasIsolate || mainHasAutoIsolationStyle(node)) {
          violations.push({
            rule: RULE_Z4,
            file: rel,
            line: lineOf(node, sf),
            message: `<main> 必须无条件包含独立 isolate 类且不得设 isolation: 'auto'，防止 column 作用域层级越界`,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  if (appMainCount === 0) {
    violations.push({
      rule: RULE_Z4,
      file: APP_TSX,
      line: 1,
      message: `${APP_TSX} 未找到 <main> 容器`,
    });
  }
}

export function runZLayerGuard(root = REPO_ROOT) {
  const violations = [];
  const desktopFiles = walkTsFiles(path.join(root, 'src/renderer/src'));
  const sharedUiFiles = walkTsFiles(path.join(root, 'src/shared-ui'));
  const mobileFiles = walkTsFiles(path.join(root, 'mobile/src'));

  if (desktopFiles.length === 0) {
    violations.push({
      rule: RULE_Z4,
      file: 'src/renderer/src',
      line: 1,
      message: '桌面扫描面为空（fail-closed）',
    });
  }
  if (mobileFiles.length === 0) {
    violations.push({
      rule: RULE_Z4,
      file: 'mobile/src',
      line: 1,
      message: '移动端扫描面为空（fail-closed）',
    });
  }

  // Z2 & Z4: 先解析 3 份 SSOT 真源（含 LAYER_PRIORITY / LAYER_PRIORITY_CLASS），再向 Z5 注入动态阈值与类映射
  const desktopZ = extractConstObject(path.join(root, DESKTOP_Z_FILE), 'Z_INDEX', 'number', DESKTOP_Z_FILE, violations);
  const desktopZClass = extractConstObject(path.join(root, DESKTOP_Z_FILE), 'Z_CLASS', 'string', DESKTOP_Z_FILE, violations);
  const layerPriority = extractConstObject(path.join(root, DESKTOP_Z_FILE), 'LAYER_PRIORITY', 'number', DESKTOP_Z_FILE, violations);
  const layerPriorityClass = extractConstObject(path.join(root, DESKTOP_Z_FILE), 'LAYER_PRIORITY_CLASS', 'string', DESKTOP_Z_FILE, violations);
  if (desktopZ.error) {
    violations.push({ rule: RULE_Z2, file: DESKTOP_Z_FILE, line: 1, message: desktopZ.error });
  } else {
    checkMonotonicAndClosedKeys(violations, DESKTOP_Z_FILE, 'Z_INDEX', desktopZ.map, DESKTOP_Z_ORDER);
  }
  if (desktopZClass.error) {
    violations.push({ rule: RULE_Z2, file: DESKTOP_Z_FILE, line: 1, message: desktopZClass.error });
  } else if (desktopZ.map) {
    checkTailwindClassMapSync(violations, DESKTOP_Z_FILE, 'Z_CLASS', 'Z_INDEX', desktopZClass.map, desktopZ.map);
  }
  if (layerPriority.error) {
    violations.push({ rule: RULE_Z2, file: DESKTOP_Z_FILE, line: 1, message: layerPriority.error });
  } else {
    checkMonotonicAndClosedKeys(violations, DESKTOP_Z_FILE, 'LAYER_PRIORITY', layerPriority.map, LAYER_PRIORITY_ORDER);
  }
  if (layerPriorityClass.error) {
    violations.push({ rule: RULE_Z2, file: DESKTOP_Z_FILE, line: 1, message: layerPriorityClass.error });
  } else if (layerPriority.map) {
    checkClosedKeysMatch(violations, DESKTOP_Z_FILE, 'LAYER_PRIORITY_CLASS', layerPriorityClass.map, LAYER_PRIORITY_ORDER);
    checkTailwindClassMapSync(
      violations,
      DESKTOP_Z_FILE,
      'LAYER_PRIORITY_CLASS',
      'LAYER_PRIORITY',
      layerPriorityClass.map,
      layerPriority.map,
    );
  }

  // 预解析 desktop + shared-ui 以构建跨文件 re-export 符号索引（支持 barrel / export { default } / export *）
  const parsedDesktopEntries = [...desktopFiles, ...sharedUiFiles].map((abs) => {
    const rel = relFrom(root, abs);
    const sf = ts.createSourceFile(abs, readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true, scriptKindFor(abs));
    return { abs, rel, sf };
  });
  const exportIndex = buildZ5ExportIndex(parsedDesktopEntries);

  const z5State = {
    criticalThreshold: layerPriority.map?.critical ?? DEFAULT_CRITICAL_Z_THRESHOLD,
    zClassMap: desktopZClass.map ?? null,
    layerPriorityClassMap: layerPriorityClass.map ?? null,
    exportIndex,
    scannedFiles: new Set(),
    seenAllowlistedCritical: new Set(),
    allSources: new Map(),
    criticalSources: new Map(),
  };
  for (const entry of parsedDesktopEntries) {
    scanZ1AndZ3ForFile(entry.abs, entry.rel, true, violations, z5State, entry.sf);
  }
  for (const abs of mobileFiles) {
    scanZ1AndZ3ForFile(abs, relFrom(root, abs), false, violations, z5State);
  }

  // Z5 后置核验：1) 存在的白名单宿主必须保持至少一处无条件 tier="critical"；2) critical source 在全桌面唯一（按节点唯一 key 排除自身）
  for (const [hostRel, expectedSource] of CRITICAL_HOST_SOURCES.entries()) {
    if (z5State.scannedFiles.has(hostRel) && !z5State.seenAllowlistedCritical.has(hostRel)) {
      violations.push({
        rule: RULE_Z5,
        file: hostRel,
        line: 1,
        message: `critical 白名单宿主 ${hostRel} 必须保留至少一处无条件 tier="critical" source="${expectedSource}"（禁止静默降级）`,
      });
    }
  }
  for (const [sourceVal, critHits] of z5State.criticalSources.entries()) {
    const allHits = z5State.allSources.get(sourceVal) ?? [];
    if (allHits.length > 1) {
      for (const hit of critHits) {
        const others = allHits.filter((entry) => entry.key !== hit.key).map((entry) => entry.loc);
        if (others.length > 0) {
          violations.push({
            rule: RULE_Z5,
            file: hit.file,
            line: hit.line,
            message: `critical 宿主 source="${sourceVal}" 与 ${others.join(', ')} 重复，必须全局唯一（含非 critical 浮层）`,
          });
        }
      }
    }
  }

  const popupZ = extractConstObject(path.join(root, POPUP_Z_FILE), 'POPUP_Z', 'number', POPUP_Z_FILE, violations);
  if (popupZ.error) {
    violations.push({ rule: RULE_Z2, file: POPUP_Z_FILE, line: 1, message: popupZ.error });
  } else {
    checkMonotonicAndClosedKeys(violations, POPUP_Z_FILE, 'POPUP_Z', popupZ.map, POPUP_Z_ORDER);
  }

  const mobileZ = extractConstObject(path.join(root, MOBILE_Z_FILE), 'MOBILE_Z', 'number', MOBILE_Z_FILE, violations);
  const mobileZClass = extractConstObject(path.join(root, MOBILE_Z_FILE), 'MOBILE_Z_CLASS', 'string', MOBILE_Z_FILE, violations);
  if (mobileZ.error) {
    violations.push({ rule: RULE_Z2, file: MOBILE_Z_FILE, line: 1, message: mobileZ.error });
  } else {
    checkMonotonicAndClosedKeys(violations, MOBILE_Z_FILE, 'MOBILE_Z', mobileZ.map, MOBILE_Z_ORDER);
  }
  if (mobileZClass.error) {
    violations.push({ rule: RULE_Z2, file: MOBILE_Z_FILE, line: 1, message: mobileZClass.error });
  } else if (mobileZ.map) {
    checkTailwindClassMapSync(violations, MOBILE_Z_FILE, 'MOBILE_Z_CLASS', 'MOBILE_Z', mobileZClass.map, mobileZ.map);
  }

  // Z2 & Z4: desktop index.css
  let desktopCss = '';
  try {
    desktopCss = readFileSync(path.join(root, DESKTOP_CSS), 'utf8');
  } catch {
    violations.push({ rule: RULE_Z2, file: DESKTOP_CSS, line: 1, message: `缺少 ${DESKTOP_CSS}` });
  }
  if (desktopCss) {
    if (desktopZ.map && typeof desktopZ.map.controlGlow === 'number') {
      const cssGlowZ = extractCssZIndex(desktopCss, '.control-glow-overlay');
      if (cssGlowZ !== desktopZ.map.controlGlow) {
        violations.push({
          rule: RULE_Z2,
          file: DESKTOP_CSS,
          line: 1,
          message: `.control-glow-overlay 的 z-index (${String(cssGlowZ)}) 与 Z_INDEX.controlGlow (${desktopZ.map.controlGlow}) 不一致`,
        });
      }
    }
    checkNoDragCssRules(violations, desktopCss);
  }

  // 提前构建动态 CSS 真源白名单，确保 POPUP_HTML / DESKTOP_CSS / POPUP_CSS 同步使用实时解析值
  const dynamicCssAllowlist = new Map([
    [DESKTOP_CSS, new Map([['.control-glow-overlay', () => desktopZ.map?.controlGlow ?? 90]])],
    [POPUP_CSS, new Map([['#popup-toast-host', () => popupZ.map?.toastHost ?? 60]])],
    [POPUP_HTML, new Map([['#ext-overlay', () => popupZ.map?.permissionOverlay ?? 50]])],
  ]);

  // Z2: popup CSS & HTML sync
  if (popupZ.map) {
    let popupCss = '';
    try {
      popupCss = readFileSync(path.join(root, POPUP_CSS), 'utf8');
    } catch {
      violations.push({ rule: RULE_Z2, file: POPUP_CSS, line: 1, message: `缺少 ${POPUP_CSS}` });
    }
    if (popupCss) {
      const cssPairs = [
        ['#workbench-bottom', 'bottomSlot'],
        ['#workbench-right', 'rightSlot'],
        ['#bm-overlay', 'bookmarkOverlay'],
        ['#popup-toast-host', 'toastHost'],
      ];
      for (const [sel, key] of cssPairs) {
        const foundZ = extractCssZIndex(popupCss, sel);
        if (foundZ !== popupZ.map[key]) {
          violations.push({
            rule: RULE_Z2,
            file: POPUP_CSS,
            line: 1,
            message: `${sel} 的 z-index (${String(foundZ)}) 与 POPUP_Z.${key} (${String(popupZ.map[key])}) 不一致`,
          });
        }
      }
    }

    let popupHtml = '';
    try {
      popupHtml = readFileSync(path.join(root, POPUP_HTML), 'utf8');
    } catch {
      violations.push({ rule: RULE_Z2, file: POPUP_HTML, line: 1, message: `缺少 ${POPUP_HTML}` });
    }
    if (popupHtml) {
      const htmlCss = extractHtmlStyleText(popupHtml);
      const extZ = extractCssZIndex(htmlCss, '#ext-overlay');
      if (extZ !== popupZ.map.permissionOverlay) {
        violations.push({
          rule: RULE_Z2,
          file: POPUP_HTML,
          line: 1,
          message: `#ext-overlay 的 z-index (${String(extZ)}) 与 POPUP_Z.permissionOverlay (${String(popupZ.map.permissionOverlay)}) 不一致`,
        });
      }
      checkCssHighZCensus(violations, POPUP_HTML, htmlCss, dynamicCssAllowlist.get(POPUP_HTML));
      checkHtmlInlineStyles(violations, POPUP_HTML, popupHtml);
    }
  }

  // Z2: 扫描 src/renderer/index.html 与 mobile/index.html（存在即检）
  for (const htmlRel of [DESKTOP_HTML, MOBILE_HTML]) {
    let htmlText = '';
    try {
      htmlText = readFileSync(path.join(root, htmlRel), 'utf8');
    } catch {
      continue;
    }
    const htmlCss = extractHtmlStyleText(htmlText);
    if (htmlCss) checkCssHighZCensus(violations, htmlRel, htmlCss);
    checkHtmlInlineStyles(violations, htmlRel, htmlText);
  }

  // Z2: 全量 CSS 高值 z-index 普查（桌面 + 移动）与 main isolation 覆盖拦截
  const cssFiles = [
    ...walkCssFiles(path.join(root, 'src/renderer/src')),
    ...walkCssFiles(path.join(root, 'mobile/src')),
  ];
  for (const abs of cssFiles) {
    const rel = relFrom(root, abs);
    const cssText = readFileSync(abs, 'utf8');
    checkCssHighZCensus(violations, rel, cssText, dynamicCssAllowlist.get(rel));
    if (rel.startsWith('src/renderer/src/')) {
      checkCssMainIsolation(violations, rel, cssText);
    }
  }

  // Z4: <main isolate>（全桌面扫描 + App.tsx 必含）
  checkMainIsolateAcrossDesktop(desktopFiles, root, violations);

  return {
    ok: violations.length === 0,
    desktopCount: desktopFiles.length,
    sharedUiCount: sharedUiFiles.length,
    mobileCount: mobileFiles.length,
    violations,
  };
}

// ------------------------------------------------------------------ selftest

function writeFixtureFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function makeCleanFixture() {
  return {
    [DESKTOP_Z_FILE]: `export const Z_INDEX = {
  shellOverlay: 30,
  shellPopoverBackdrop: 40,
  shellPopover: 50,
  columnRoot: 55,
  windowRoot: 60,
  windowPopoverFallbackBackdrop: 65,
  windowPopoverFallback: 70,
  toast: 75,
  tooltip: 80,
  controlGlow: 90,
  welcome: 95,
  boot: 100,
} as const;
export const Z_CLASS = {
  shellOverlay: 'z-30',
  shellPopoverBackdrop: 'z-40',
  shellPopover: 'z-50',
} as const;
export const LAYER_PRIORITY = {
  dialog: 40,
  confirm: 50,
  critical: 60,
} as const;
export const LAYER_PRIORITY_CLASS = {
  dialog: 'z-40',
  confirm: 'z-50',
  critical: 'z-[60]',
} as const;\n`,
    [POPUP_Z_FILE]: `export const POPUP_Z = {
  bottomSlot: 34,
  rightSlot: 35,
  bookmarkOverlay: 36,
  passwordSlot: 42,
  dockedOverlay: 45,
  permissionOverlay: 50,
  toastHost: 60,
} as const;\n`,
    [MOBILE_Z_FILE]: `export const MOBILE_Z = {
  sticky: 10,
  header: 20,
  inlineBackdrop: 30,
  sheet: 40,
  highSheet: 50,
  confirm: 60,
} as const;
export const MOBILE_Z_CLASS = {
  sticky: 'z-10',
  header: 'z-20',
  inlineBackdrop: 'z-30',
  sheet: 'z-40',
  highSheet: 'z-50',
  confirm: 'z-[60]',
} as const;\n`,
    [APP_TSX]: `export function App() {
  return (
    <div>
      <main className="relative isolate flex-1" />
      <div data-airspace-safe="boot-overlay" className="fixed inset-0" />
    </div>
  );
}\n`,
    'src/renderer/src/components/GoodLocal.tsx': `// 注释里的 z-[99]、z-50 与 zIndex: 9999 不应误报
export function GoodLocal() {
  return <DialogFrame className="relative z-[2]" style={{ zIndex: 10 }} data-pass="ok" z="z-50" backdropZ="z-40" />;
}\n`,
    'src/shared-ui/GoodShared.tsx': `export function GoodShared() {
  return <div className="relative z-10" />;
}\n`,
    'mobile/src/components/GoodMobile.tsx': `export function GoodMobile() {
  return <div className="relative z-[2]" style={{ zIndex: 20 }} />;
}\n`,
    [DESKTOP_CSS]: `.control-glow-overlay {
  position: fixed;
  z-index: 90;
}
body > :not(#root):not([data-layer-root]) {
  -webkit-app-region: no-drag;
}
body > [data-layer-root]:has([data-layer-scope]),
body > [data-layer-root]:has([data-layer-popover]) {
  -webkit-app-region: no-drag;
}\n`,
    [POPUP_CSS]: `#workbench-bottom { z-index: 34; }
#workbench-right { z-index: 35; }
#bm-overlay { z-index: 36; }
#popup-toast-host { z-index: 60 }\n`,
    [POPUP_HTML]: `<style>\n    #ext-overlay {\n      position: absolute;\n      z-index: 50;\n    }\n</style>\n`,
  };
}

export function runSelftest() {
  const cases = [
    {
      name: 'clean fixture passes with 0 violations',
      mutate: () => {},
      expectOk: true,
    },
    {
      name: 'Z1 catches desktop raw z-[65]',
      mutate: (files) => {
        files['src/renderer/src/components/BadZ.tsx'] = `export const BadZ = () => <div className="fixed inset-0 z-[65]" />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches desktop inline numeric zIndex: 9999',
      mutate: (files) => {
        files['src/renderer/src/components/BadInline.tsx'] = `export const BadInline = () => <div style={{ zIndex: 9999 }} />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches desktop string zIndex: "9999"',
      mutate: (files) => {
        files['src/renderer/src/components/BadStringZ.tsx'] = `export const BadStringZ = () => <div style={{ zIndex: '9999' }} />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches conditional zIndex: cond ? 9999 : 10',
      mutate: (files) => {
        files['src/renderer/src/components/BadTernaryZ.tsx'] = `export const BadTernaryZ = (ok: boolean) => <div style={{ zIndex: ok ? 9999 : 10 }} />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches imperative el.style.zIndex = "9999" and setProperty("z-index", "90")',
      mutate: (files) => {
        files['src/renderer/src/components/BadImperative.ts'] = `export const f = (el: HTMLElement) => { el.style.zIndex = '9999'; el.style.setProperty('z-index', '90'); };`;
      },
      expectRule: RULE_Z1,
      minCount: 2,
    },
    {
      name: 'Z1 catches mobile raw z-[60]',
      mutate: (files) => {
        files['mobile/src/components/BadMobileZ.tsx'] = `export const BadMobileZ = () => <div className="fixed inset-0 z-[60]" />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches mobile inline numeric zIndex: 40',
      mutate: (files) => {
        files['mobile/src/components/BadMobileInline.ts'] = `export const style = { position: 'fixed', zIndex: 40 };`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z2 catches control-glow CSS drift',
      mutate: (files) => {
        files[DESKTOP_CSS] = files[DESKTOP_CSS].replace('z-index: 90;', 'z-index: 88;');
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z2 catches desktop Z_CLASS mismatch',
      mutate: (files) => {
        files[DESKTOP_Z_FILE] = files[DESKTOP_Z_FILE].replace("shellOverlay: 'z-30'", "shellOverlay: 'z-40'");
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z2 catches popup.html #ext-overlay drift',
      mutate: (files) => {
        files[POPUP_HTML] = files[POPUP_HTML].replace('z-index: 50;', 'z-index: 51;');
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z2 catches MOBILE_Z_CLASS mismatch',
      mutate: (files) => {
        files[MOBILE_Z_FILE] = files[MOBILE_Z_FILE].replace("confirm: 'z-[60]'", "confirm: 'z-[55]'");
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z3 catches unallowlisted data-airspace-safe even with inline style positioning',
      mutate: (files) => {
        files['src/renderer/src/components/RogueModal.tsx'] = `export const Rogue = () => <div data-airspace-safe="rogue" style={{ position: 'fixed', inset: 0 }} />;`;
      },
      expectRule: RULE_Z3,
    },
    {
      name: 'Z4 catches missing isolate on <main>',
      mutate: (files) => {
        files[APP_TSX] = files[APP_TSX].replace('isolate ', '');
      },
      expectRule: RULE_Z4,
    },
    {
      name: 'Z4 catches non-monotonic Z_INDEX',
      mutate: (files) => {
        files[DESKTOP_Z_FILE] = files[DESKTOP_Z_FILE].replace('toast: 75,', 'toast: 85,');
      },
      expectRule: RULE_Z4,
    },
    {
      name: 'Z4 catches unregistered colliding key inserted into Z_INDEX',
      mutate: (files) => {
        files[DESKTOP_Z_FILE] = files[DESKTOP_Z_FILE].replace('boot: 100,', 'boot: 100,\n  rogueBand: 75,');
      },
      expectRule: RULE_Z4,
    },
    {
      name: 'Z4 catches missing data-layer-popover no-drag selector',
      mutate: (files) => {
        files[DESKTOP_CSS] = files[DESKTOP_CSS].replace('body > [data-layer-root]:has([data-layer-popover])', '');
      },
      expectRule: RULE_Z4,
    },
    {
      name: 'Z1 catches standard Tailwind z-50 on desktop',
      mutate: (files) => {
        files['src/renderer/src/components/BadStdDesktop.tsx'] = `export const B = () => <div className="fixed inset-0 z-50" />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches standard Tailwind z-40 on mobile',
      mutate: (files) => {
        files['mobile/src/components/BadStdMobile.tsx'] = `export const B = () => <div className="fixed inset-0 z-40" />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches dynamic arbitrary template z-[${n}]',
      mutate: (files) => {
        files['src/renderer/src/components/BadDynTemplate.tsx'] = 'export const B = (n: number) => <div className={`fixed inset-0 z-[${n}]`} />;';
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches indirect const zIndex alias',
      mutate: (files) => {
        files['src/renderer/src/components/BadConstZ.tsx'] = `const Z = 9999; export const B = () => <div style={{ zIndex: Z }} />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches bracket style["zIndex"]',
      mutate: (files) => {
        files['src/renderer/src/components/BadBracketStyle.ts'] = `export const f = (el: HTMLElement) => { el.style['zIndex'] = '9999'; };`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches style.cssText z-index >= 40',
      mutate: (files) => {
        files['src/renderer/src/components/BadCssText.ts'] = `export const f = (el: HTMLElement) => { el.style.cssText = 'position:fixed;z-index: 9999;'; };`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches setAttribute("style", "...z-index: 90...")',
      mutate: (files) => {
        files['src/renderer/src/components/BadSetAttr.ts'] = `export const f = (el: HTMLElement) => { el.setAttribute('style', 'z-index: 90'); };`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 scans src/shared-ui',
      mutate: (files) => {
        files['src/shared-ui/BadShared.tsx'] = `export const B = () => <div className="absolute z-50" />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z2 catches unregistered rogue CSS high z-index',
      mutate: (files) => {
        files[DESKTOP_CSS] += '\n.rogue-global-modal { position: fixed; inset: 0; z-index: 99999; }\n';
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z3 catches computed data-airspace-safe string bypass',
      mutate: (files) => {
        files['src/renderer/src/components/RogueComputed.tsx'] = `const ATTR = 'data-airspace-safe'; export const R = () => <div {...{ [ATTR]: 'rogue' }} className="fixed inset-0" />;`;
      },
      expectRule: RULE_Z3,
    },
    {
      name: 'Z4 catches no-drag rule body changed to drag',
      mutate: (files) => {
        files[DESKTOP_CSS] = files[DESKTOP_CSS].replace(
          /body > \[data-layer-root\]:has\(\[data-layer-scope\]\)[\s\S]*?-webkit-app-region:\s*no-drag;/,
          'body > [data-layer-root]:has([data-layer-scope]),\nbody > [data-layer-root]:has([data-layer-popover]) {\n  -webkit-app-region: drag;',
        );
      },
      expectRule: RULE_Z4,
    },
    {
      name: 'Z4 catches bare body > :not(#root) regression',
      mutate: (files) => {
        files[DESKTOP_CSS] = files[DESKTOP_CSS].replace('body > :not(#root):not([data-layer-root])', 'body > :not(#root)');
      },
      expectRule: RULE_Z4,
    },
    {
      name: 'Z4 catches conditional <main className={wide ? "relative isolate flex-1" : "relative flex-1"}>',
      mutate: (files) => {
        files[APP_TSX] = files[APP_TSX].replace(
          'className="relative isolate flex-1"',
          'className={wide ? "relative isolate flex-1" : "relative flex-1"}',
        );
      },
      expectRule: RULE_Z4,
    },
    {
      name: 'Z4 catches computed property key in closed Z_INDEX table',
      mutate: (files) => {
        files[DESKTOP_Z_FILE] = files[DESKTOP_Z_FILE].replace(
          'boot: 100,',
          "boot: 100,\n  ['rogueBand']: 30,",
        );
      },
      expectRule: RULE_Z4,
    },
    // --- Round 2 adversarial red-team selftests ---
    {
      name: 'Z2 catches second z-index declaration and !important override on allowlisted selector',
      mutate: (files) => {
        files[DESKTOP_CSS] = files[DESKTOP_CSS].replace(
          'z-index: 90;',
          'z-index: 90;\n  z-index: 120;',
        );
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z2 catches nested & block high z-index inside allowlisted selector',
      mutate: (files) => {
        files[DESKTOP_CSS] = files[DESKTOP_CSS].replace(
          'z-index: 90;',
          'z-index: 90;\n  & { z-index: 999; }',
        );
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z2 catches @keyframes high z-index',
      mutate: (files) => {
        files[DESKTOP_CSS] += '\n@keyframes rogue { from { z-index: 9999; } }\n';
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z2 catches unquoted inline style z-index in index.html',
      mutate: (files) => {
        files[DESKTOP_HTML] = '<div style=z-index:99></div>';
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z1 catches non-primitive component z="fixed inset-0 z-50" misuse',
      mutate: (files) => {
        files['src/renderer/src/components/BadZProp.tsx'] = `export const B = () => <MyBox z="fixed inset-0 z-50" />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches scoped const collision, bracket el["style"].zIndex, cssText template, setProperty whitespace, and shorthand zIndex',
      mutate: (files) => {
        files['src/renderer/src/components/BadScope.tsx'] = `
          export const A = () => { const Z = 9999; return <div style={{ zIndex: Z }} />; };
          export const B = () => { const Z = 10; return <div style={{ zIndex: Z }} />; };
        `;
        files['src/renderer/src/components/BadExtra.ts'] = `
          export const f = (el: HTMLElement) => {
            const N = 9999;
            el['style'].zIndex = '9999';
            el.style.cssText = \`z-index: \${N}\`;
            el.style.setProperty(' z-index ', '90');
          };
          const zIndex = 88;
          export const s = { zIndex };
        `;
      },
      expectRule: RULE_Z1,
      minCount: 5,
    },
    {
      name: 'Z1 catches +9999, Number("9999"), 25 + 25, OBJ.z, and z-[var(--foo)]',
      mutate: (files) => {
        files['src/renderer/src/components/BadExpr.tsx'] = `
          const OBJ = { z: 9999 };
          export const E = () => <div className="z-[var(--foo)]" style={{ zIndex: +9999 }} />;
          export const E2 = () => <div style={{ zIndex: Number('9999') }} />;
          export const E3 = () => <div style={{ zIndex: 25 + 25 }} />;
          export const E4 = () => <div style={{ zIndex: OBJ.z }} />;
        `;
      },
      expectRule: RULE_Z1,
      minCount: 5,
    },
    {
      name: 'Z1 blocks replacing absolute with fixed inset-0 inside concurrent allowlisted file',
      mutate: (files) => {
        files['mobile/src/components/SessionToolbar.tsx'] = `export const T = () => <div className="fixed inset-0 z-40" />;`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z3 catches dataset.airspaceSafe and string concat bypass',
      mutate: (files) => {
        files['src/renderer/src/components/RogueDataset.ts'] = `
          export const r = (el: HTMLElement) => { el.dataset.airspaceSafe = 'x'; return 'data-airspace-' + 'safe'; };
        `;
      },
      expectRule: RULE_Z3,
      minCount: 2,
    },
    {
      name: 'Z4 catches @media-only no-drag rule, app-region: drag, and uppercase BODY > :not(#root)',
      mutate: (files) => {
        files[DESKTOP_CSS] = `.control-glow-overlay { z-index: 90; }
@media (min-width: 99999px) {
  body > :not(#root):not([data-layer-root]),
  body > [data-layer-root]:has([data-layer-scope]),
  body > [data-layer-root]:has([data-layer-popover]) {
    -webkit-app-region: no-drag;
  }
}
BODY > :not(#root) { app-region: no-drag; }`;
      },
      expectRule: RULE_Z4,
      minCount: 2,
    },
    {
      name: 'Z4 catches shorthand/getter/duplicate key in closed Z_INDEX table',
      mutate: (files) => {
        files[DESKTOP_Z_FILE] = files[DESKTOP_Z_FILE].replace(
          'boot: 100,',
          'boot: 100,\n  get rogue() { return 999; },\n  toast: 10,',
        );
      },
      expectRule: RULE_Z4,
      minCount: 2,
    },
    {
      name: 'Z4 catches not-isolate token and isolation: auto on <main>',
      mutate: (files) => {
        files[APP_TSX] = files[APP_TSX].replace('className="relative isolate flex-1"', 'className="relative not-isolate flex-1"');
      },
      expectRule: RULE_Z4,
    },
    // --- Round 3 adversarial red-team selftests ---
    {
      name: 'Z2 allows legitimately bumping POPUP_Z.permissionOverlay and popup.html #ext-overlay together',
      mutate: (files) => {
        files[POPUP_Z_FILE] = files[POPUP_Z_FILE].replace('permissionOverlay: 50,', 'permissionOverlay: 52,');
        files[POPUP_HTML] = files[POPUP_HTML].replace('z-index: 50;', 'z-index: 52;');
      },
      expectOk: true,
    },
    {
      name: 'Z4 catches drag rule hidden after quoted "}" inside nested CSS block',
      mutate: (files) => {
        files[DESKTOP_CSS] += '\n.deco { &::before { content: "}"; } }\nbody > [data-layer-root]:has([data-layer-popover]) { -webkit-app-region: drag; }\n';
      },
      expectRule: RULE_Z4,
    },
    {
      name: 'Z1 catches split-literal fixed inset-0 with z-40 inside concurrent allowlisted file',
      mutate: (files) => {
        files['mobile/src/components/SessionToolbar.tsx'] = 'export const T = (ok: boolean) => <div className={`${ok ? "fixed inset-0" : ""} z-40`} />;';
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z1 catches z-[calc(100)] and style["z-index"]',
      mutate: (files) => {
        files['src/renderer/src/components/BadRound3.tsx'] = `
          export const R = () => <div className="z-[calc(100)]" />;
          export const f = (el: HTMLElement) => { el.style['z-index'] = '99'; };
        `;
      },
      expectRule: RULE_Z1,
      minCount: 2,
    },
    {
      name: 'Z2 catches CSS max() z-index and unquoted self-closing HTML style=z-index:99/',
      mutate: (files) => {
        files[DESKTOP_CSS] += '\n.bad-max { z-index: max(999, 10); }\n';
        files[DESKTOP_HTML] = '<input style=z-index:99/>';
      },
      expectRule: RULE_Z2,
      minCount: 2,
    },
    {
      name: 'Z3 catches dataset["airspace-safe"] and join("-") bypass',
      mutate: (files) => {
        files['src/renderer/src/components/RogueRound3.ts'] = `
          export const r = (el: HTMLElement) => {
            el.dataset['airspace-safe'] = '1';
            return ['data-airspace', 'safe'].join('-');
          };
        `;
      },
      expectRule: RULE_Z3,
      minCount: 2,
    },
    {
      name: 'Z4 allows .main-panel { isolation: auto } without false positive',
      mutate: (files) => {
        files[DESKTOP_CSS] += '\n.main-panel { isolation: auto; }\n';
      },
      expectOk: true,
    },
    {
      name: 'Z4 catches main { isolation: initial }, :where(main) { isolation: auto }, computed <main style={{ ["isolation"]: "initial" }}>, and numeric key in Z_INDEX',
      mutate: (files) => {
        files[DESKTOP_CSS] += '\nmain { isolation: initial; }\n:where(main) { isolation: auto; }\n';
        files[APP_TSX] = files[APP_TSX].replace(
          '<main className="relative isolate flex-1" />',
          '<main className="relative isolate flex-1" style={{ ["isolation"]: "initial" }} />',
        );
        files[DESKTOP_Z_FILE] = files[DESKTOP_Z_FILE].replace('boot: 100,', 'boot: 100,\n  1: 99,');
      },
      expectRule: RULE_Z4,
      minCount: 4,
    },
    {
      name: 'Z1 catches style.cssText z-index: max(999, 10)',
      mutate: (files) => {
        files['src/renderer/src/components/BadCssTextMax.ts'] = `export const f = (el: HTMLElement) => { el.style.cssText = 'z-index: max(999, 10)'; };`;
      },
      expectRule: RULE_Z1,
    },
    {
      name: 'Z4 catches app-region: initial on [data-layer-root]',
      mutate: (files) => {
        files[DESKTOP_CSS] += '\nbody > [data-layer-root] { -webkit-app-region: initial; }\n';
      },
      expectRule: RULE_Z4,
    },
    {
      name: 'Z5 catches tier and z passed together on DialogFrame',
      mutate: (files) => {
        files['src/renderer/src/components/BadDualTier.tsx'] = `export const X = () => <DialogFrame open onClose={() => {}} tier="dialog" z="z-40"><div /></DialogFrame>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches invalid tier value on OverlaySurface',
      mutate: (files) => {
        files['src/renderer/src/components/BadTierVal.tsx'] = `export const X = () => <OverlaySurface mode="window" tier="urgent"><div /></OverlaySurface>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches non-allowlisted component using tier="critical"',
      mutate: (files) => {
        files['src/renderer/src/components/BadCriticalHost.tsx'] = `export const X = () => <DialogFrame open onClose={() => {}} tier="critical" source="bad.crit"><div /></DialogFrame>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches business DialogFrame z="z-[60]"',
      mutate: (files) => {
        files['src/renderer/src/components/BadZ60.tsx'] = `export const X = () => <DialogFrame open onClose={() => {}} z="z-[60]"><div /></DialogFrame>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches PopoverSurface backdropZ="z-[70]"',
      mutate: (files) => {
        files['src/renderer/src/components/BadBackdrop70.tsx'] = `export const X = () => <PopoverSurface open backdropZ="z-[70]"><div /></PopoverSurface>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches const and conditional z >= 60',
      mutate: (files) => {
        files['src/renderer/src/components/BadConstCondZ.tsx'] = `const hi = 'z-[65]'; export const X = (c: boolean) => <DialogFrame open onClose={() => {}} z={c ? hi : 'z-40'}><div /></DialogFrame>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches allowlisted critical host missing source',
      mutate: (files) => {
        files['src/renderer/src/components/ConfirmActionDialog.tsx'] = `export const X = () => <DialogFrame open onClose={() => {}} tier="critical"><div /></DialogFrame>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches duplicate source across allowlisted critical hosts',
      mutate: (files) => {
        files['src/renderer/src/components/ConfirmActionDialog.tsx'] = `export const A = () => <DialogFrame open onClose={() => {}} tier="critical" source="confirm.dup"><div /></DialogFrame>;`;
        files['src/renderer/src/components/TrustDialog.tsx'] = `export const B = () => <DialogFrame open onClose={() => {}} tier="critical" source="confirm.dup"><div /></DialogFrame>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 allows allowlisted critical host with unique source and business tier="dialog"',
      mutate: (files) => {
        files['src/renderer/src/components/ConfirmActionDialog.tsx'] = `export const A = () => <DialogFrame open onClose={() => {}} tier="critical" source="confirm.action"><div /></DialogFrame>;`;
        files['src/renderer/src/components/TrustDialog.tsx'] = `export const B = () => <DialogFrame open onClose={() => {}} tier="critical" source="trust.confirm"><div /></DialogFrame>;`;
        files['src/renderer/src/components/PromptEditorDialog.tsx'] = `export const C = () => <DialogFrame open onClose={() => {}} tier="dialog" source="prompts.editor"><div /></DialogFrame>;`;
      },
      expectOk: true,
    },
    {
      name: 'Z5 catches aliased import, namespace member and createElement bypass',
      mutate: (files) => {
        files['src/renderer/src/components/BadAliases.tsx'] = [
          `import D from './DialogFrame';`,
          `import * as L from './DialogFrame';`,
          `import React from 'react';`,
          `export const A = () => <D open onClose={() => {}} tier="critical" source="bad.1"><div /></D>;`,
          `export const B = () => <L.DialogFrame open onClose={() => {}} tier="critical" source="bad.2"><div /></L.DialogFrame>;`,
          `export const C = () => React.createElement(D, { tier: 'critical', source: 'bad.3' });`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 3,
    },
    {
      name: 'Z5 catches JSX spread object literal and dynamic spread',
      mutate: (files) => {
        files['src/renderer/src/components/BadSpread.tsx'] = [
          `export const A = () => <DialogFrame {...{ open: true, onClose: () => {}, tier: 'critical', source: 'bad.s' }}><div /></DialogFrame>;`,
          `export const B = (props: any) => <DialogFrame {...props}><div /></DialogFrame>;`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 2,
    },
    {
      name: 'Z5 catches LAYER_PRIORITY_CLASS.critical, template concat and unknown z',
      mutate: (files) => {
        files['src/renderer/src/components/BadDynamicZ.tsx'] = [
          `import { LAYER_PRIORITY_CLASS } from '../layers/zIndex';`,
          `export const A = () => <DialogFrame open onClose={() => {}} z={LAYER_PRIORITY_CLASS.critical}><div /></DialogFrame>;`,
          `export const B = () => <DialogFrame open onClose={() => {}} z={'z-[' + 60 + ']'}><div /></DialogFrame>;`,
          `export const C = (dyn: string) => <DialogFrame open onClose={() => {}} z={dyn}><div /></DialogFrame>;`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 3,
    },
    {
      name: 'Z5 catches useWindowPortalLayer z >= 60 and dynamic call arg',
      mutate: (files) => {
        files['src/renderer/src/components/BadPortalHook.tsx'] = [
          `import { useWindowPortalLayer } from '../layers/portalLayer';`,
          `export function A() { useWindowPortalLayer({ open: true, z: 'z-[60]', backdropZ: 'z-[70]' }); return null; }`,
          `export function B(opts: any) { useWindowPortalLayer(opts); return null; }`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 3,
    },
    {
      name: 'Z5 catches owner default tier="critical" and z="z-[60]"',
      mutate: (files) => {
        files['src/renderer/src/components/DialogFrame.tsx'] = `export default function DialogFrame({ tier = 'critical', z = 'z-[60]' }: any) { return <OverlaySurface mode="window" tier={tier} z={z} />; }`;
      },
      expectRule: RULE_Z5,
      minCount: 2,
    },
    {
      name: 'Z2 catches LAYER_PRIORITY_CLASS drift from LAYER_PRIORITY',
      mutate: (files) => {
        files[DESKTOP_Z_FILE] = files[DESKTOP_Z_FILE].replace("critical: 'z-[60]',", "critical: 'z-[65]',");
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z5 dynamically tracks lowered LAYER_PRIORITY.critical threshold (55)',
      mutate: (files) => {
        files[DESKTOP_Z_FILE] = files[DESKTOP_Z_FILE]
          .replace('critical: 60,', 'critical: 55,')
          .replace("critical: 'z-[60]',", "critical: 'z-[55]',");
        files['src/renderer/src/components/Bad55.tsx'] = `export const X = () => <DialogFrame open onClose={() => {}} z="z-55"><div /></DialogFrame>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches allowlisted critical host silently downgraded to dialog',
      mutate: (files) => {
        files['src/renderer/src/components/TrustDialog.tsx'] = `export const X = () => <DialogFrame open onClose={() => {}} tier="dialog" source="trust.confirm"><div /></DialogFrame>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches critical source colliding with non-critical source',
      mutate: (files) => {
        files['src/renderer/src/components/ConfirmActionDialog.tsx'] = `export const A = () => <DialogFrame open onClose={() => {}} tier="critical" source="confirm.action"><div /></DialogFrame>;`;
        files['src/renderer/src/components/OtherPopup.tsx'] = `export const B = () => <PopoverSurface open source="confirm.action"><div /></PopoverSurface>;`;
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 allows imported Z_CLASS.shellPopover and owner passthrough',
      mutate: (files) => {
        files['src/renderer/src/components/GoodZClass.tsx'] = [
          `import { Z_CLASS } from '../layers/zIndex';`,
          `export const X = () => <PopoverSurface open z={Z_CLASS.shellPopover}><div /></PopoverSurface>;`,
        ].join('\n');
        files['src/renderer/src/components/OverlaySurface.tsx'] = `export default function OverlaySurface({ tier, z }: any) { return <LayerSurface mode="window" tier={tier} z={z} />; }`;
      },
      expectOk: true,
    },
    {
      name: 'Z5 catches re-export barrel, memo, destructure alias and hoisted var alias',
      mutate: (files) => {
        files['src/renderer/src/components/DialogFrame.tsx'] = `export default function DialogFrame(_p: any) { return null; }`;
        files['src/renderer/src/components/DialogBarrel.ts'] = `export { default } from './DialogFrame';`;
        files['src/renderer/src/components/BadR2Alias.tsx'] = [
          `import { memo } from 'react';`,
          `import D1 from './DialogBarrel';`,
          `import * as L from './DialogFrame';`,
          `const D2 = memo(D1);`,
          `const { default: D3 } = L;`,
          `if (true) { var D4 = D1; }`,
          `export const A = () => <D1 tier="critical" source="b.1" />;`,
          `export const B = () => <D2 tier="critical" source="b.2" />;`,
          `export const C = () => <D3 tier="critical" source="b.3" />;`,
          `export const D = () => <D4 tier="critical" source="b.4" />;`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 4,
    },
    {
      name: 'Z5 catches factory alias, bracket createElement, cloneElement and indirect portal hook',
      mutate: (files) => {
        files['src/renderer/src/components/BadR2Calls.tsx'] = [
          `import React, { createElement as h } from 'react';`,
          `import D from './DialogFrame';`,
          `import * as P from '../layers/portalLayer';`,
          `const { useWindowPortalLayer: useLayer } = P;`,
          `const base = <D open onClose={() => {}} />;`,
          `export const A = () => h(D, { tier: 'critical', source: 'c.1' });`,
          `export const B = () => React['createElement'](D, { tier: 'critical', source: 'c.2' });`,
          `export const C = () => React.cloneElement(base, { tier: 'critical', source: 'c.3' });`,
          `export function E() { useLayer({ open: true, z: \`z-\${60}\` }); return null; }`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 4,
    },
    {
      name: 'Z5 catches computed key and getter in spread/options object literal',
      mutate: (files) => {
        files['src/renderer/src/components/BadR2Obj.tsx'] = [
          `const K = 'tier';`,
          `export const A = () => <DialogFrame {...{ open: true, [K]: 'critical', source: 'o.1' }} />;`,
          `export const B = () => <DialogFrame {...{ open: true, get tier() { return 'critical'; }, source: 'o.2' }} />;`,
          `export const C = () => <DialogFrame {...{ open: true, [String('tier')]: 'critical' }} />;`,
          `export function E() { useWindowPortalLayer({ open: true, get z() { return 'z-60'; } }); return null; }`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 4,
    },
    {
      name: 'Z5 catches let reassignment, object spread override and Object.assign',
      mutate: (files) => {
        files['src/renderer/src/components/BadR2Mut.tsx'] = [
          `export function A() {`,
          `  let t: any = 'dialog'; t = 'critical';`,
          `  let z = 'z-40'; z = 'z-60';`,
          `  const p: any = { tier: 'dialog', ...{ tier: 'critical' } };`,
          `  const p2: any = { tier: 'dialog' }; Object.assign(p2, { tier: 'critical' });`,
          `  return <><DialogFrame tier={t} /><DialogFrame z={z} /><DialogFrame tier={p.tier} /><DialogFrame tier={p2.tier} /></>;`,
          `}`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 4,
    },
    {
      name: 'Z5 catches shadowed Z_CLASS local binding',
      mutate: (files) => {
        files['src/renderer/src/components/BadR2Shadow.tsx'] = [
          `import { Z_CLASS } from '../layers/zIndex';`,
          `export function Bad() {`,
          `  const Z_CLASS = { shellPopover: \`z-\${60}\` };`,
          `  return <PopoverSurface open z={Z_CLASS.shellPopover}><div /></PopoverSurface>;`,
          `}`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
    },
    {
      name: 'Z5 catches owner renamed destructuring default and local shadow passthrough',
      mutate: (files) => {
        files['src/renderer/src/components/DialogFrame.tsx'] = [
          `export default function DialogFrame({ tier: t = 'critical', z }: any) {`,
          `  const tier = t;`,
          `  return <OverlaySurface mode="window" tier={tier} z={z} />;`,
          `}`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 2,
    },
    {
      name: 'Z5 catches conditional downgrade in allowlisted host and same-line duplicate source',
      mutate: (files) => {
        files['src/renderer/src/components/TrustDialog.tsx'] = `export const X = () => <DialogFrame open tier={false ? 'critical' : 'dialog'} source="trust.confirm" />;`;
        files['src/renderer/src/components/ConfirmActionDialog.tsx'] = `export const A = () => <><DialogFrame open tier="critical" source="confirm.action" /><DialogFrame open tier="critical" source="confirm.action" /></>;`;
      },
      expectRule: RULE_Z5,
      minCount: 3,
    },
    {
      name: 'Z2 catches missing key in LAYER_PRIORITY_CLASS',
      mutate: (files) => {
        files[DESKTOP_Z_FILE] = files[DESKTOP_Z_FILE].replace("  critical: 'z-[60]',\n", '');
      },
      expectRule: RULE_Z2,
    },
    {
      name: 'Z5 catches local export, default memo expr, lazy barrel loader and namespace/HOC aliases',
      mutate: (files) => {
        files['src/renderer/src/components/DialogFrame.tsx'] = `export default function DialogFrame(_p: any) { return null; }`;
        files['src/renderer/src/components/Barrel1.ts'] = `import D from './DialogFrame'; const X = D; export { X };`;
        files['src/renderer/src/components/Barrel2.ts'] = `import { memo } from 'react'; import D from './DialogFrame'; export default memo(D);`;
        files['src/renderer/src/components/Barrel3.ts'] = `export { default } from './DialogFrame';`;
        files['src/renderer/src/components/BadR3Alias.tsx'] = [
          `import React, { lazy, memo as M } from 'react';`,
          `import { X } from './Barrel1';`,
          `import D2 from './Barrel2';`,
          `import * as DF from './DialogFrame';`,
          `const L = DF; const D3 = L.default;`,
          `const D4 = M(D2);`,
          `const load = () => import('./Barrel3');`,
          `const LazyD = lazy(load);`,
          `export const A = () => <><X tier="critical" /><D2 tier="critical" /><D3 tier="critical" /><D4 tier="critical" /><LazyD tier="critical" /></>;`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 5,
    },
    {
      name: 'Z5 catches mutated key identifier, alias object escape, destructuring spread and owner prop mutation',
      mutate: (files) => {
        files['src/renderer/src/components/DialogFrame.tsx'] = `export default function DialogFrame({ tier, z }: any) { if (tier === undefined) tier = 'critical'; return <OverlaySurface mode="window" tier={tier} z={z} />; }`;
        files['src/renderer/src/components/BadR3Mut.tsx'] = [
          `import { LAYER_PRIORITY_CLASS } from '../layers/zIndex';`,
          `export function A() {`,
          `  let k: any = 'dialog'; k = 'critical';`,
          `  let K: any = 'foo'; K = 'tier';`,
          `  const o: any = { tier: 'dialog' }; const q = o; q.tier = 'critical';`,
          `  const o2: any = { tier: 'dialog' }; mutate(o2);`,
          `  const { tier: t }: any = { tier: 'dialog', ...{ tier: 'critical' } };`,
          `  return <><DialogFrame z={LAYER_PRIORITY_CLASS[k]} /><DialogFrame {...{ [K]: 'critical' }} /><DialogFrame tier={o.tier} /><DialogFrame tier={o2.tier} /><DialogFrame tier={t} /></>;`,
          `}`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 6,
    },
    {
      name: 'Z5 catches createElement result cloneElement, const-flag allowlist downgrade and class shadow',
      mutate: (files) => {
        files['src/renderer/src/components/TrustDialog.tsx'] = `const ENABLED = false; export default function TrustDialog() { if (ENABLED) { return <DialogFrame tier="critical" source="trust.confirm" />; } return <DialogFrame tier="dialog" />; }`;
        files['src/renderer/src/components/BadR3Clone.tsx'] = [
          `import * as React from 'react';`,
          `import DialogFrame from './DialogFrame';`,
          `const base = React.createElement(DialogFrame, { open: true });`,
          `export function A(extra: any) { return React.cloneElement(base, extra); }`,
          `export function B() { class Z_CLASS { static shellPopover = 'z-60'; } return <PopoverSurface open z={Z_CLASS.shellPopover} />; }`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 3,
    },
    {
      name: 'Z5 allows Z_CLASS alias, namespace Z_CLASS and cross-function isolated let z',
      mutate: (files) => {
        files['src/renderer/src/components/GoodR3.tsx'] = [
          `import { Z_CLASS } from '../layers/zIndex';`,
          `import * as Z from '../layers/zIndex';`,
          `const SHELL_Z = Z_CLASS.shellPopover;`,
          `const NS_SHELL_Z = Z.Z_CLASS.shellPopover;`,
          `const { shellPopover } = Z_CLASS;`,
          `const props = { z: Z_CLASS.shellPopoverBackdrop };`,
          `Object.keys(props);`,
          `function other() { let z = Z_CLASS.shellPopoverBackdrop; z = Z_CLASS.shellPopover; return z; }`,
          `export function Good() { const z = Z_CLASS.shellPopoverBackdrop; return <><PopoverSurface open z={SHELL_Z} /><PopoverSurface open z={NS_SHELL_Z} /><PopoverSurface open z={shellPopover} /><DialogFrame open z={props.z} /><DialogFrame open z={z} /></>; }`,
        ].join('\n');
      },
      expectOk: true,
    },
    {
      name: 'Z5 catches inline lazy barrel, fn loader, named .then, default lazy and mutated getter key',
      mutate: (files) => {
        files['src/renderer/src/components/DialogFrame.tsx'] = `export default function DialogFrame(_p: any) { return null; }`;
        files['src/renderer/src/components/DialogBarrel.ts'] = `export { default } from './DialogFrame';`;
        files['src/renderer/src/components/NamedBarrel.ts'] = `export { default as DialogFrame } from './DialogFrame';`;
        files['src/renderer/src/components/LazyBarrel.tsx'] = `import { lazy } from 'react'; export default lazy(() => import('./DialogFrame'));`;
        files['src/renderer/src/components/BadR4.tsx'] = [
          `import { lazy } from 'react';`,
          `import DLazy from './LazyBarrel';`,
          `const L1 = lazy(() => import('./DialogBarrel'));`,
          `function load() { return import('./DialogFrame'); }`,
          `const L2 = lazy(load);`,
          `const L3 = lazy(() => import('./NamedBarrel').then((m) => m.DialogFrame));`,
          `export function Bad() {`,
          `  let K: any = 'foo'; K = 'tier';`,
          `  return <><L1 tier="critical" /><L2 tier="critical" /><L3 tier="critical" /><DLazy tier="critical" /><DialogFrame {...{ open: true, get [K]() { return 'critical'; } } as any} /></>;`,
          `}`,
        ].join('\n');
      },
      expectRule: RULE_Z5,
      minCount: 5,
    },
  ];

  const failures = [];
  for (const tc of cases) {
    const tmp = mkdtempSync(path.join(tmpdir(), 'cs-z-layer-guard-'));
    try {
      const files = makeCleanFixture();
      tc.mutate(files);
      writeFixtureFiles(tmp, files);
      const res = runZLayerGuard(tmp);
      if (tc.expectOk) {
        if (!res.ok) {
          failures.push(`${tc.name}: expected pass, got ${JSON.stringify(res.violations)}`);
        }
      } else {
        const matched = res.violations.filter((v) => v.rule === tc.expectRule);
        const need = tc.minCount ?? 1;
        if (res.ok || matched.length < need) {
          failures.push(`${tc.name}: expected >= ${need} of ${tc.expectRule}, got ${matched.length} (${JSON.stringify(res.violations)})`);
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  const z5Count = cases.filter((tc) => tc.name.startsWith('Z5 ')).length;
  return { ok: failures.length === 0, count: cases.length, z5Count, failures };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    const res = runSelftest();
    if (!res.ok) {
      console.error('z-layer-guard --selftest 失败：');
      for (const f of res.failures) console.error(`  - ${f}`);
      process.exit(1);
    }
    console.log(`z-layer-guard --selftest 通过（${res.count} 组正反例全部命中预期）`);
    return;
  }

  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : REPO_ROOT;
  const res = runZLayerGuard(root);
  if (!res.ok) {
    console.error(`z-layer-guard 失败（发现 ${res.violations.length} 处违规）：`);
    for (const v of res.violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`z-layer-guard: 通过（桌面 ${res.desktopCount} 个文件，共享 UI ${res.sharedUiCount} 个文件，移动端 ${res.mobileCount} 个文件，0 违规）`);
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main();
}
