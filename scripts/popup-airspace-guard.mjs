#!/usr/bin/env node
/**
 * popup-airspace-guard — 弹出窗（popup BrowserWindow）隔离静态守卫。
 *
 * 背景：`src/renderer/src/popup/**` 是独立 BrowserWindow 文档，没有会话列 dock，
 * 也不该被塞进桌面 airspace 底座（OverlaySurface / chatStore / airspaceStore /
 * 全局样式）。同时 popup 宿主不可信网页字符串，且拥有完整 app bridge，
 * `dangerouslySetInnerHTML` 会把网页内容直接注入脚本上下文。
 *
 * 规则：
 *   P1-banned-dep         popup/** 的运行时（传递）import 闭包不得解析到：
 *                         - src/renderer/src/store/chatStore*
 *                         - src/renderer/src/store/airspaceStore*
 *                         - src/renderer/src/components/OverlaySurface*
 *                         - src/renderer/src/styles/index.css
 *                         类型 import（`import type` / 全部说明符 isTypeOnly / `export type`）忽略。
 *   P2-no-window-overlay  popup/** TS/TSX AST 内禁止：
 *                         - JSX 标签 `<OverlaySurface ...>`
 *                         - `mode="window"` / `mode={'window'}`
 *                         - 静态 className 同时含 `fixed` 与 `inset-0`
 *                         - `createPortal(..., document.body)`
 *                         元素自身（或 createPortal 第一个参数 JSX 子树）带非空
 *                         `data-popup-slot-safe="<理由>"` 时才允许豁免。
 *   P3-no-dangerous-html  popup/** TS/TSX AST 内禁止 `dangerouslySetInnerHTML`
 *                         属性/属性访问/对象字面量键（无豁免）。
 *
 * 扫描面：popupRoot 下 `.ts/.tsx/.mts/.cts/.css`（排除 *.test.* / *.spec.* /
 * node_modules）；并从这些入口沿本地 import（./、../、@/、@shared/、
 * @shared-ui/）传递遍历 `<repo>/src` 内文件。CSS 解析 `@import '...'` / `@import "..."`。
 *
 * 命令：
 *   node scripts/popup-airspace-guard.mjs [--root <dir>] [--repo <dir>]
 *   node scripts/popup-airspace-guard.mjs --selftest
 *
 * 零新增依赖（复用 devDep 的 typescript）。
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const ALIASES = [
  ['@/', 'src/renderer/src/'],
  ['@shared/', 'src/shared/'],
  ['@shared-ui/', 'src/shared-ui/'],
];
const SCAN_EXT_RE = /\.(ts|tsx|mts|cts|css)$/;
const TEST_FILE_RE = /\.(test|spec)\./;
const POPUP_SAFE_ATTR = 'data-popup-slot-safe';
const RULE_P1 = 'P1-banned-dep';
const RULE_P2 = 'P2-no-window-overlay';
const RULE_P3 = 'P3-no-dangerous-html';
const RULE_P4 = 'P4-no-native-title';

// ------------------------------------------------------------------ utilities

function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function normalizePath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function relFrom(repo, abs) {
  return normalizePath(path.relative(repo, abs));
}

function scriptKindFor(fileName) {
  return /\.tsx$/i.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

function lineOf(node, sf) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function snippetOf(node, sf, max = 180) {
  const text = normalizeText(node.getText(sf));
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function isExcludedRel(rel) {
  if (rel.startsWith('..')) return true;
  if (/(^|\/)node_modules(\/|$)/.test(rel)) return true;
  if (TEST_FILE_RE.test(rel)) return true;
  return false;
}

function isTraversableAbs(abs, repo) {
  if (!SCAN_EXT_RE.test(abs)) return false;
  const rel = relFrom(repo, abs);
  if (!rel.startsWith('src/')) return false;
  return !isExcludedRel(rel);
}

function walkPopup(dir, out) {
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
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'out') continue;
      walkPopup(full, out);
    } else if (entry.isFile() && SCAN_EXT_RE.test(entry.name) && !TEST_FILE_RE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// --------------------------------------------------------------- import parsing

/** 解析单个说明符到仓库内实际文件（只接受可遍历扩展名与 src/ 内路径）。 */
function resolveSpec(spec, fromAbs, repo) {
  const cleaned = String(spec ?? '').replace(/[?#].*$/, '').trim();
  if (!cleaned) return null;
  let baseAbs = null;
  if (cleaned.startsWith('.')) {
    baseAbs = path.resolve(path.dirname(fromAbs), cleaned);
  } else {
    for (const [prefix, target] of ALIASES) {
      if (cleaned.startsWith(prefix)) {
        baseAbs = path.resolve(repo, target, cleaned.slice(prefix.length));
        break;
      }
    }
  }
  if (!baseAbs) return null;

  const stripped = baseAbs.replace(/\.(js|mjs|cjs|jsx)$/, '');
  const base = stripped !== baseAbs ? stripped : baseAbs;
  const candidates = [
    baseAbs,
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.css`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
    path.join(base, 'index.mts'),
    path.join(base, 'index.cts'),
    path.join(base, 'index.css'),
  ];
  for (const cand of candidates) {
    if (!isTraversableAbs(cand, repo)) continue;
    try {
      if (statSync(cand).isFile()) return cand;
    } catch {
      // 候选不存在，继续尝试下一个
    }
  }
  return null;
}

function isTypeOnlyImportDecl(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (
    !clause.name &&
    clause.namedBindings &&
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((e) => e.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function isTypeOnlyExportDecl(node) {
  if (node.isTypeOnly) return true;
  if (
    node.exportClause &&
    ts.isNamedExports(node.exportClause) &&
    node.exportClause.elements.length > 0 &&
    node.exportClause.elements.every((e) => e.isTypeOnly)
  ) {
    return true;
  }
  return false;
}

function extractTsImports(text, fileName) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindFor(fileName));
  const out = [];
  const push = (spec, node, lineNode = node) => {
    out.push({ spec, line: lineOf(lineNode, sf), snippet: snippetOf(node, sf) });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!isTypeOnlyImportDecl(node)) push(node.moduleSpecifier.text, node, node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!isTypeOnlyExportDecl(node)) push(node.moduleSpecifier.text, node, node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      push(node.moduleReference.expression.text, node);
    } else if (ts.isCallExpression(node)) {
      const [arg] = node.arguments;
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && arg && ts.isStringLiteralLike(arg)) {
        push(arg.text, node);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && arg && ts.isStringLiteralLike(arg)) {
        push(arg.text, node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function extractCssImports(text) {
  const out = [];
  const re = /@import\s+(?:url\(\s*)?(['"])([^'"]+)\1\s*\)?/g;
  let match;
  while ((match = re.exec(text))) {
    const line = text.slice(0, match.index).split(/\r?\n/).length;
    out.push({ spec: match[2], line, snippet: normalizeText(match[0]) });
  }
  return out;
}

function bannedKindOf(rel) {
  if (rel === 'src/renderer/src/styles/index.css') return 'styles/index.css';
  if (/^src\/renderer\/src\/store\/chatStore/.test(rel)) return 'store/chatStore*';
  if (/^src\/renderer\/src\/store\/airspaceStore/.test(rel)) return 'store/airspaceStore*';
  if (/^src\/renderer\/src\/components\/OverlaySurface/.test(rel)) return 'components/OverlaySurface*';
  return null;
}

// ------------------------------------------------------------- AST guard rules

function staticString(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isJsxExpression(node)) return staticString(node.expression);
  if (ts.isParenthesizedExpression(node)) return staticString(node.expression);
  return null;
}

function jsxAttrName(attr) {
  return ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) ? attr.name.text : null;
}

function attributesOf(node) {
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) return node.attributes.properties;
  return [];
}

/** 元素上的 data-popup-slot-safe 理由（非空才算豁免）。 */
function safeReasonOf(node) {
  for (const attr of attributesOf(node)) {
    if (jsxAttrName(attr) !== POPUP_SAFE_ATTR) continue;
    const text = staticString(attr.initializer);
    const reason = text === null ? '' : text.trim();
    if (reason) return reason;
  }
  return null;
}

function subtreeHasSafeAttr(node) {
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      if (safeReasonOf(n)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function isOverlaySurfaceTag(tagName) {
  if (ts.isIdentifier(tagName)) return tagName.text === 'OverlaySurface';
  if (ts.isPropertyAccessExpression(tagName) && ts.isIdentifier(tagName.name)) return tagName.name.text === 'OverlaySurface';
  return false;
}

function combineBranches(left, right) {
  const out = [];
  for (const l of left) {
    for (const r of right) {
      out.push(`${l}${r}`);
      if (out.length >= 16) return out;
    }
  }
  return out;
}

/** 递归收集 JSX className 表达式中可能落地的类名分支（支持三元 / 模板 / + 拼接）。 */
function classBranchesOf(node) {
  if (!node) return [];
  if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node)) return classBranchesOf(node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isConditionalExpression(node)) {
    return [...classBranchesOf(node.whenTrue), ...classBranchesOf(node.whenFalse)].slice(0, 16);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = classBranchesOf(node.left);
    const r = classBranchesOf(node.right);
    return combineBranches(l.length ? l : [' '], r.length ? r : [' ']);
  }
  if (ts.isTemplateExpression(node)) {
    let acc = [node.head.text];
    for (const span of node.templateSpans) {
      const mid = classBranchesOf(span.expression);
      acc = combineBranches(acc, mid.length ? mid : [' ']);
      acc = combineBranches(acc, [span.literal.text]);
    }
    return acc;
  }
  return [' '];
}

function classNameHasFixedInset0(node) {
  for (const attr of attributesOf(node)) {
    if (jsxAttrName(attr) !== 'className' || !attr.initializer) continue;
    for (const branch of classBranchesOf(attr.initializer)) {
      if (/\bfixed\b/.test(branch) && /\binset-0\b/.test(branch)) return true;
    }
  }
  return false;
}

function isConstUpperExpr(node) {
  if (ts.isIdentifier(node)) return /^[A-Z][A-Z0-9_]*$/.test(node.text);
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return isConstUpperExpr(node.expression);
  }
  return false;
}

function isSafeHtmlExpr(node) {
  if (!node) return false;
  if (ts.isParenthesizedExpression(node)) return isSafeHtmlExpr(node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return true;
  if (isConstUpperExpr(node)) return true;
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'escapeHtml') {
    return true;
  }
  if (ts.isConditionalExpression(node)) {
    return isSafeHtmlExpr(node.whenTrue) && isSafeHtmlExpr(node.whenFalse);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isSafeHtmlExpr(node.left) && isSafeHtmlExpr(node.right);
  }
  if (ts.isTemplateExpression(node)) {
    return node.templateSpans.every((span) => isSafeHtmlExpr(span.expression));
  }
  return false;
}

function propertyNameIs(name, target) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text === target;
  return false;
}

/** 扫描一个 popup TS/TSX 文件，返回 P2 / P3 违规。 */
function scanPopupAst(text, relFile) {
  const sf = ts.createSourceFile(relFile, text, ts.ScriptTarget.Latest, true, scriptKindFor(relFile));
  const violations = [];
  const push = (rule, kind, node, message, snippetNode = node) => {
    violations.push({
      rule,
      kind,
      file: relFile,
      line: lineOf(node, sf),
      message,
      snippet: snippetOf(snippetNode, sf),
    });
  };

  const visit = (node) => {
    // P3：dangerouslySetInnerHTML（属性 / 对象键 / 属性访问，无豁免）。
    if (ts.isJsxAttribute(node) && jsxAttrName(node) === 'dangerouslySetInnerHTML') {
      push(RULE_P3, 'dangerouslySetInnerHTML', node, 'popup 内禁止 dangerouslySetInnerHTML（宿主不可信网页字符串且拥有完整 app bridge）');
    } else if (ts.isPropertyAssignment(node) && propertyNameIs(node.name, 'dangerouslySetInnerHTML')) {
      push(RULE_P3, 'dangerouslySetInnerHTML', node, 'popup 内禁止 dangerouslySetInnerHTML（宿主不可信网页字符串且拥有完整 app bridge）');
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'dangerouslySetInnerHTML') {
      push(RULE_P3, 'dangerouslySetInnerHTML', node, 'popup 内禁止 dangerouslySetInnerHTML（宿主不可信网页字符串且拥有完整 app bridge）');
    } else if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) && node.name.text === 'dangerouslySetInnerHTML') {
      push(RULE_P3, 'dangerouslySetInnerHTML', node, 'popup 内禁止 dangerouslySetInnerHTML（宿主不可信网页字符串且拥有完整 app bridge）');
    }

    // P2 / P4：元素级规则（data-popup-slot-safe 非空理由可豁免）。
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (!safeReasonOf(node)) {
        if (isOverlaySurfaceTag(node.tagName)) {
          push(RULE_P2, 'overlay-surface', node, 'popup 内禁止使用 <OverlaySurface>（独立窗口无会话列，不得走桌面 airspace 底座）');
        }
        for (const attr of attributesOf(node)) {
          const name = jsxAttrName(attr);
          if (name === 'mode' && staticString(attr.initializer) === 'window') {
            push(RULE_P2, 'mode-window', attr, 'popup 内禁止 mode="window"（window 模式会走桌面 airspace 登记）', attr);
          } else if (name === 'title') {
            push(RULE_P4, 'native-title', attr, 'popup 闭包内禁止原生 title 属性（统一走 <Tip> / 安全区提示）', attr);
          }
        }
        if (classNameHasFixedInset0(node)) {
          push(RULE_P2, 'fixed-inset0', node, 'popup 内禁止静态/动态 "fixed ... inset-0" 全屏层（会盖住弹出窗 chrome）');
        }
      }
    }

    // P2：createPortal 到 document.body（第一个参数 JSX 子树内带 safe 理由可豁免）+ 原生 DOM title/fixed-inset-0。
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      ts.isIdentifier(node.left.name)
    ) {
      if (
        node.left.name.text === 'title' &&
        !(ts.isIdentifier(node.left.expression) && node.left.expression.text === 'document')
      ) {
        push(RULE_P4, 'native-title-dom', node, 'popup 闭包内禁止给 DOM 元素赋原生 .title（统一走 setPopupTip / <Tip>）');
      } else if (node.left.name.text === 'outerHTML') {
        push(RULE_P3, 'raw-outerHTML', node, 'popup 内禁止写入 .outerHTML（不可信网页字符串存在 XSS 风险）');
      } else if (node.left.name.text === 'innerHTML' && !isSafeHtmlExpr(node.right)) {
        push(RULE_P3, 'unsafe-innerHTML', node, 'popup 内禁止未经 escapeHtml / 静态常量白名单的 .innerHTML 赋值');
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isCreatePortal =
        (ts.isIdentifier(callee) && callee.text === 'createPortal') ||
        (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name) && callee.name.text === 'createPortal');
      if (isCreatePortal && node.arguments.length >= 2) {
        const targetText = normalizeText(node.arguments[1].getText(sf));
        if (targetText.includes('document.body') && !subtreeHasSafeAttr(node.arguments[0])) {
          push(RULE_P2, 'portal-document-body', node, 'popup 内禁止 createPortal(..., document.body)');
        }
      }
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) {
        if (callee.name.text === 'insertAdjacentHTML') {
          push(RULE_P3, 'insertAdjacentHTML', node, 'popup 内禁止调用 insertAdjacentHTML（不可信网页字符串存在 XSS 风险）');
        }
        if (callee.name.text === 'setAttribute' && node.arguments.length >= 2 && staticString(node.arguments[0]) === 'title') {
          push(RULE_P4, 'native-title-attr', node, "popup 闭包内禁止 setAttribute('title', ...)");
        }
        if (
          callee.name.text === 'add' &&
          ts.isPropertyAccessExpression(callee.expression) &&
          callee.expression.name.text === 'classList'
        ) {
          const classes = node.arguments.map((a) => staticString(a)).filter((s) => s !== null).join(' ');
          if (/\bfixed\b/.test(classes) && /\binset-0\b/.test(classes)) {
            push(RULE_P2, 'fixed-inset0-dom', node, 'popup 内禁止 classList.add("fixed", "inset-0") 全屏遮罩');
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

// ---------------------------------------------------------------- main guard

/**
 * 执行守卫：扫描 popupRoot 并传递遍历本地 import，返回所有 P1/P2/P3 违规。
 * 导出给 `--selftest` 与 vitest 单测复用。
 */
export function runPopupAirspaceGuard(opts = {}) {
  const repo = path.resolve(opts.repo ?? REPO_ROOT);
  const popupRoot = path.resolve(opts.root ?? path.join(repo, 'src', 'renderer', 'src', 'popup'));
  const popupFiles = walkPopup(popupRoot, []);
  const violations = [];

  // P2 / P3：只检查 popup 入口文件自身。
  for (const abs of popupFiles) {
    if (/\.css$/i.test(abs)) continue;
    const rel = relFrom(repo, abs);
    let text;
    try {
      text = readFileSync(abs, 'utf8');
    } catch (err) {
      throw new Error(`读取失败 ${rel}: ${err.message}`);
    }
    violations.push(...scanPopupAst(text, rel));
  }

  // P1 + 传递闭包的 P2/P3/P4：从所有 popup 入口出发传递遍历运行时 import 闭包。
  const visited = new Set(popupFiles);
  const queue = [...popupFiles];
  while (queue.length > 0) {
    const fromAbs = queue.shift();
    const fromRel = relFrom(repo, fromAbs);
    let text;
    try {
      text = readFileSync(fromAbs, 'utf8');
    } catch (err) {
      throw new Error(`读取失败 ${fromRel}: ${err.message}`);
    }
    const isCss = /\.css$/i.test(fromAbs);
    if (!isCss && !popupFiles.includes(fromAbs)) {
      violations.push(...scanPopupAst(text, fromRel));
    }
    const imports = isCss ? extractCssImports(text) : extractTsImports(text, fromAbs);
    for (const imp of imports) {
      const targetAbs = resolveSpec(imp.spec, fromAbs, repo);
      if (!targetAbs) continue;
      const targetRel = relFrom(repo, targetAbs);
      const bannedKind = bannedKindOf(targetRel);
      if (bannedKind) {
        violations.push({
          rule: RULE_P1,
          kind: bannedKind,
          file: fromRel,
          line: imp.line,
          message: `P1 运行时依赖闭包命中禁用模块 "${bannedKind}"：${fromRel} --"${imp.spec}"--> ${targetRel}`,
          snippet: imp.snippet,
          spec: imp.spec,
          target: targetRel,
        });
        // 命中即停：不把禁用模块接进队列，避免无关大闭包噪声。
        continue;
      }
      if (visited.has(targetAbs)) continue;
      visited.add(targetAbs);
      queue.push(targetAbs);
    }
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return {
    scanned: popupFiles.length,
    popupFiles: popupFiles.map((abs) => relFrom(repo, abs)),
    transitiveFiles: visited.size - popupFiles.length,
    violations,
  };
}

// ------------------------------------------------------------------- selftest

function writeFixture(base, rel, text) {
  const file = path.join(base, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function runGuardChild(args) {
  const guard = fileURLToPath(import.meta.url);
  return spawnSync(process.execPath, [guard, ...args], { encoding: 'utf8' });
}

export function runSelftest() {
  const temp = mkdtempSync(path.join(tmpdir(), 'popup-airspace-guard-selftest-'));
  const problems = [];
  const assert = (cond, message) => {
    if (!cond) problems.push(message);
  };
  const makeRepo = (name, files) => {
    const repo = path.join(temp, name);
    for (const [rel, text] of Object.entries(files)) writeFixture(repo, rel, text);
    return repo;
  };
  const popupRootOf = (repo) => path.join(repo, 'src', 'renderer', 'src', 'popup');
  const checkNegativeCli = (name, repo) => {
    const cli = runGuardChild(['--repo', repo, '--root', popupRootOf(repo)]);
    assert(cli.status === 1, `反例 ${name} CLI 未以退出码 1 报红：实际 ${cli.status}；输出 ${cli.stdout}${cli.stderr}`);
  };

  try {
    // 1) 正例：干净 popup + 允许的 @shared/webBrowser + DockedOverlay + type-only @/store/chatStoreTypes。
    const positiveRepo = makeRepo('positive', {
      'src/shared/webBrowser.ts': `export const WEB_TAB_LIMIT_DEFAULT = 8;\nexport type WebTab = { id: string };\n`,
      'src/shared/text.ts': `export function escapeHtml(text: string): string {\n  return text;\n}\n`,
      'src/renderer/src/store/chatStoreTypes.ts': `export type ChatState = { ready: boolean };\n`,
      'src/renderer/src/components/DockedOverlay.tsx': `export function DockedOverlay({ children }: { children?: JSX.Element }): JSX.Element {\n  return <div className="absolute inset-0 z-10">{children}</div>;\n}\n`,
      'src/renderer/src/popup/helper.ts': `export function helper(value: string): string {\n  return value;\n}\n`,
      'src/renderer/src/popup/base.css': `.popup { color: red; }\n`,
      'src/renderer/src/popup/popup.css': `@import "./base.css";\n.popup { padding: 0; }\n`,
      'src/renderer/src/popup/App.tsx': `import { WEB_TAB_LIMIT_DEFAULT } from '@shared/webBrowser';\nimport { escapeHtml } from '@shared/text';\nimport { DockedOverlay } from '../components/DockedOverlay';\nimport type { ChatState } from '@/store/chatStoreTypes';\nimport { helper } from './helper';\nimport './popup.css';\n\nconst state: ChatState = { ready: true };\n\nexport function App(): JSX.Element {\n  return (\n    <DockedOverlay>\n      <div data-popup-slot-safe="selftest element opt-out" className="fixed inset-0 z-50" />\n      <span>{escapeHtml(helper(String(WEB_TAB_LIMIT_DEFAULT)))}{String(state.ready)}</span>\n    </DockedOverlay>\n  );\n}\n`,
    });
    const positive = runPopupAirspaceGuard({ repo: positiveRepo, root: popupRootOf(positiveRepo) });
    assert(positive.violations.length === 0, `正例出现违规：${JSON.stringify(positive.violations)}`);
    const positiveCli = runGuardChild(['--repo', positiveRepo, '--root', popupRootOf(positiveRepo)]);
    assert(positiveCli.status === 0, `正例 CLI 未通过（退出 ${positiveCli.status}）：${positiveCli.stdout}${positiveCli.stderr}`);

    // 2)(a) 传递 2 跳 value import 命中 src/renderer/src/store/chatStore.ts。
    const caseA = makeRepo('case-a', {
      'src/renderer/src/store/chatStore.ts': `export const chatStore = { send(): void {} };\n`,
      'src/renderer/src/components/Middle.ts': `import { chatStore } from '../store/chatStore';\nexport function middle(): unknown {\n  return chatStore;\n}\n`,
      'src/renderer/src/popup/main.ts': `import { middle } from '../components/Middle';\nconsole.log(middle());\n`,
    });
    const resultA = runPopupAirspaceGuard({ repo: caseA, root: popupRootOf(caseA) });
    assert(
      resultA.violations.some((v) => v.rule === RULE_P1 && v.target === 'src/renderer/src/store/chatStore.ts'),
      `(a) 未检出 2 跳传递 value import 到 chatStore.ts：${JSON.stringify(resultA.violations)}`,
    );
    checkNegativeCli('(a)', caseA);

    // 3)(b) 导入 OverlaySurface 与 store/airspaceStore（同时覆盖 P2 <OverlaySurface> / mode="window"）。
    const caseB = makeRepo('case-b', {
      'src/renderer/src/components/OverlaySurface.tsx': `export default function OverlaySurface(): JSX.Element {\n  return <div />;\n}\n`,
      'src/renderer/src/store/airspaceStore.ts': `export const airspace = { active: 0 };\n`,
      'src/renderer/src/popup/Overlay.tsx': `import OverlaySurface from '../components/OverlaySurface';\nimport { airspace } from '../store/airspaceStore';\n\nexport function Overlay(): JSX.Element {\n  return <OverlaySurface mode="window">{String(airspace.active)}</OverlaySurface>;\n}\n`,
    });
    const resultB = runPopupAirspaceGuard({ repo: caseB, root: popupRootOf(caseB) });
    assert(
      resultB.violations.some((v) => v.rule === RULE_P1 && v.target === 'src/renderer/src/components/OverlaySurface.tsx'),
      `(b) 未检出 OverlaySurface 导入：${JSON.stringify(resultB.violations)}`,
    );
    assert(
      resultB.violations.some((v) => v.rule === RULE_P1 && v.target === 'src/renderer/src/store/airspaceStore.ts'),
      `(b) 未检出 airspaceStore 导入：${JSON.stringify(resultB.violations)}`,
    );
    assert(
      resultB.violations.some((v) => v.rule === RULE_P2 && v.kind === 'overlay-surface'),
      `(b) 未检出 <OverlaySurface> JSX 标签：${JSON.stringify(resultB.violations)}`,
    );
    assert(
      resultB.violations.some((v) => v.rule === RULE_P2 && v.kind === 'mode-window'),
      `(b) 未检出 mode="window"：${JSON.stringify(resultB.violations)}`,
    );
    checkNegativeCli('(b)', caseB);

    // 4)(c) CSS / TS 导入 styles/index.css。
    const caseC = makeRepo('case-c', {
      'src/renderer/src/styles/index.css': `:root { color: black; }\n`,
      'src/renderer/src/popup/main.ts': `import '../styles/index.css';\nconsole.log('popup');\n`,
      'src/renderer/src/popup/theme.css': `@import "../styles/index.css";\n.popup { color: red; }\n`,
    });
    const resultC = runPopupAirspaceGuard({ repo: caseC, root: popupRootOf(caseC) });
    assert(
      resultC.violations.some(
        (v) => v.rule === RULE_P1 && v.target === 'src/renderer/src/styles/index.css' && v.file === 'src/renderer/src/popup/main.ts',
      ),
      `(c) 未检出 TS 导入 styles/index.css：${JSON.stringify(resultC.violations)}`,
    );
    assert(
      resultC.violations.some(
        (v) => v.rule === RULE_P1 && v.target === 'src/renderer/src/styles/index.css' && v.file === 'src/renderer/src/popup/theme.css',
      ),
      `(c) 未检出 CSS @import styles/index.css：${JSON.stringify(resultC.violations)}`,
    );
    checkNegativeCli('(c)', caseC);

    // 5)(d) fixed inset-0 与 createPortal(..., document.body) 在 popup 内。
    const caseD = makeRepo('case-d', {
      'src/renderer/src/popup/Overlay.tsx': `import { createPortal } from 'react-dom';\n\nexport function Overlay(): JSX.Element {\n  const el = <div className="fixed inset-0 z-50" />;\n  return <>{el}{createPortal(<div className="absolute inset-0" />, document.body)}</>;\n}\n`,
    });
    const resultD = runPopupAirspaceGuard({ repo: caseD, root: popupRootOf(caseD) });
    assert(
      resultD.violations.some((v) => v.rule === RULE_P2 && v.kind === 'fixed-inset0'),
      `(d) 未检出 className="fixed inset-0"：${JSON.stringify(resultD.violations)}`,
    );
    assert(
      resultD.violations.some((v) => v.rule === RULE_P2 && v.kind === 'portal-document-body'),
      `(d) 未检出 createPortal(..., document.body)：${JSON.stringify(resultD.violations)}`,
    );
    checkNegativeCli('(d)', caseD);

    // 6)(e) dangerouslySetInnerHTML 在 popup 内。
    const caseE = makeRepo('case-e', {
      'src/renderer/src/popup/RawHtml.tsx': `export function RawHtml({ html }: { html: string }): JSX.Element {\n  return <div dangerouslySetInnerHTML={{ __html: html }} />;\n}\n`,
    });
    const resultE = runPopupAirspaceGuard({ repo: caseE, root: popupRootOf(caseE) });
    assert(
      resultE.violations.some((v) => v.rule === RULE_P3 && v.kind === 'dangerouslySetInnerHTML'),
      `(e) 未检出 dangerouslySetInnerHTML：${JSON.stringify(resultE.violations)}`,
    );
    checkNegativeCli('(e)', caseE);

    // 7)(f) 传递引入共享组件中的 fixed inset-0 / dangerouslySetInnerHTML / 原生 title。
    const caseF = makeRepo('case-f', {
      'src/renderer/src/components/SharedWidget.tsx': `export function SharedWidget(): JSX.Element {\n  return <div className="fixed inset-0" title="native-tip" dangerouslySetInnerHTML={{ __html: 'x' }} />;\n}\n`,
      'src/renderer/src/popup/App.tsx': `import { SharedWidget } from '../components/SharedWidget';\nexport function App(): JSX.Element {\n  return <SharedWidget />;\n}\n`,
    });
    const resultF = runPopupAirspaceGuard({ repo: caseF, root: popupRootOf(caseF) });
    assert(
      resultF.violations.some((v) => v.rule === RULE_P2 && v.kind === 'fixed-inset0' && v.file === 'src/renderer/src/components/SharedWidget.tsx'),
      `(f) 未检出传递共享组件中的 fixed inset-0：${JSON.stringify(resultF.violations)}`,
    );
    assert(
      resultF.violations.some((v) => v.rule === RULE_P4 && v.kind === 'native-title' && v.file === 'src/renderer/src/components/SharedWidget.tsx'),
      `(f) 未检出传递共享组件中的原生 title：${JSON.stringify(resultF.violations)}`,
    );
    assert(
      resultF.violations.some((v) => v.rule === RULE_P3 && v.kind === 'dangerouslySetInnerHTML' && v.file === 'src/renderer/src/components/SharedWidget.tsx'),
      `(f) 未检出传递共享组件中的 dangerouslySetInnerHTML：${JSON.stringify(resultF.violations)}`,
    );
    checkNegativeCli('(f)', caseF);

    // 8)(g) 原生 TS DOM 写法的 title 与 fixed inset-0（同时验证 document.title 白名单放行）。
    const caseG = makeRepo('case-g', {
      'src/renderer/src/popup/nativeDom.ts': `export function mountNative(el: HTMLElement): void {\n  document.title = 'Allowed Title';\n  el.title = 'banned-dom-title';\n  el.setAttribute('title', 'banned-attr-title');\n  el.classList.add('fixed', 'inset-0');\n}\n`,
    });
    const resultG = runPopupAirspaceGuard({ repo: caseG, root: popupRootOf(caseG) });
    assert(
      resultG.violations.some((v) => v.rule === RULE_P4 && v.kind === 'native-title-dom') &&
      !resultG.violations.some((v) => v.snippet?.includes('document.title')),
      `(g) DOM .title 检查异常：${JSON.stringify(resultG.violations)}`,
    );
    assert(
      resultG.violations.some((v) => v.rule === RULE_P4 && v.kind === 'native-title-attr'),
      `(g) 未检出 setAttribute('title', ...)：${JSON.stringify(resultG.violations)}`,
    );
    assert(
      resultG.violations.some((v) => v.rule === RULE_P2 && v.kind === 'fixed-inset0-dom'),
      `(g) 未检出 classList.add('fixed', 'inset-0')：${JSON.stringify(resultG.violations)}`,
    );
    checkNegativeCli('(g)', caseG);

    // 9)(h) 动态三元/模板 className 的 fixed inset-0 与不安全 innerHTML / outerHTML / insertAdjacentHTML。
    const caseH = makeRepo('case-h', {
      'src/renderer/src/popup/DynHtml.tsx': `export function DynHtml({ open, html }: { open: boolean; html: string }): JSX.Element {\n  return <div className={open ? 'fixed inset-0 z-50' : \`\${open ? 'fixed' : 'relative'} inset-0\`} />;\n}\nexport function domSink(el: HTMLElement, raw: string): void {\n  el.innerHTML = \`<span>\${raw}</span>\`;\n  el.outerHTML = '<div>bad</div>';\n  el.insertAdjacentHTML('beforeend', raw);\n}\n`,
    });
    const resultH = runPopupAirspaceGuard({ repo: caseH, root: popupRootOf(caseH) });
    assert(
      resultH.violations.some((v) => v.rule === RULE_P2 && v.kind === 'fixed-inset0'),
      `(h) 未检出动态 fixed inset-0：${JSON.stringify(resultH.violations)}`,
    );
    assert(
      resultH.violations.some((v) => v.rule === RULE_P3 && v.kind === 'unsafe-innerHTML'),
      `(h) 未检出不安全 .innerHTML 赋值：${JSON.stringify(resultH.violations)}`,
    );
    assert(
      resultH.violations.some((v) => v.rule === RULE_P3 && v.kind === 'raw-outerHTML'),
      `(h) 未检出 .outerHTML 赋值：${JSON.stringify(resultH.violations)}`,
    );
    assert(
      resultH.violations.some((v) => v.rule === RULE_P3 && v.kind === 'insertAdjacentHTML'),
      `(h) 未检出 insertAdjacentHTML 调用：${JSON.stringify(resultH.violations)}`,
    );
    checkNegativeCli('(h)', caseH);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  if (problems.length) {
    console.error(`popup-airspace-guard --selftest 失败（${problems.length} 项）：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    return 1;
  }
  console.log('popup-airspace-guard --selftest 通过：正例 0 违规且 CLI 退出 0；反例 (a)–(h) 全部命中且 CLI 退出 1。');
  return 0;
}

// ----------------------------------------------------------------------- CLI

function parseArgs(argv) {
  const out = { selftest: false, help: false, root: null, repo: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--selftest') out.selftest = true;
    else if (arg === '--root') out.root = path.resolve(argv[++i] ?? '');
    else if (arg === '--repo') out.repo = path.resolve(argv[++i] ?? '');
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  const repo = out.repo ?? REPO_ROOT;
  return { ...out, repo, root: out.root ?? path.join(repo, 'src', 'renderer', 'src', 'popup') };
}

function reportResult(result) {
  if (result.scanned === 0) {
    console.error('popup-airspace-guard: 扫描面为空（未找到任何 .ts/.tsx/.mts/.cts/.css 文件）');
    return 1;
  }
  if (result.violations.length === 0) {
    console.log(
      `popup-airspace-guard: 通过（popup ${result.scanned} 个文件，传递依赖 ${result.transitiveFiles} 个文件，0 违规）`,
    );
    return 0;
  }
  console.error(`popup-airspace-guard: 发现 ${result.violations.length} 处违规：`);
  for (const v of result.violations) {
    console.error(`  ${v.file}:${v.line} [${v.rule}${v.kind ? `:${v.kind}` : ''}] ${v.message}`);
    if (v.snippet) console.error(`    ${v.snippet}`);
  }
  return 1;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`popup-airspace-guard: ${err.message}`);
    process.exit(2);
  }
  try {
    if (opts.help) {
      console.log('用法：node scripts/popup-airspace-guard.mjs [--root <dir>] [--repo <dir>] [--selftest]');
    } else if (opts.selftest) {
      process.exit(runSelftest());
    } else {
      const result = runPopupAirspaceGuard({ repo: opts.repo, root: opts.root });
      process.exit(reportResult(result));
    }
  } catch (err) {
    console.error(`popup-airspace-guard: ${err.message}`);
    process.exit(1);
  }
}
