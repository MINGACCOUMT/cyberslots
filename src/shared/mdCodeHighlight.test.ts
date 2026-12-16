// @vitest-environment node
/**
 * mdCodeHighlight 单测 —— 纯内核逻辑校验（遵守 R2 零外部依赖边界；
 * 真实 `highlight.js` / `highlight.js/lib/common` 集成测试见双端 `MdCodeBlock.test.tsx`）。
 */

import { describe, expect, it } from 'vitest';

import {
  DESKTOP_MD_HL_LIMITS,
  MOBILE_MD_HL_LIMITS,
  highlightMdCode,
  normalizeMdCodeLang,
  parseFenceLang,
  type HighlighterLike,
} from './mdCodeHighlight';

function makeMockHljs(registered: string[] = ['typescript', 'javascript', 'python', 'bash', 'shell', 'c++', 'cs', 'json', 'ini', 'xml']): HighlighterLike {
  const langs = new Set(registered);
  return {
    getLanguage: (name) => (langs.has(name.toLowerCase()) ? { name } : undefined),
    highlight: (code, { language }) => ({
      value: `<span class="hljs-keyword" data-noop-invalid="${language}">${code}</span>`.replace(` data-noop-invalid="${language}"`, ''),
      language,
      relevance: 10,
    }),
    highlightAuto: (code, subset) => ({
      value: `<span class="hljs-keyword">${code}</span>`,
      language: subset?.[0] ?? 'typescript',
      relevance: code.includes('export ') ? 9 : 2,
    }),
  };
}

describe('parseFenceLang — 兼容特殊字符与带元数据 info-string', () => {
  it('提取带 + / # / - / . 的完整语言标识，并剥离附加元数据', () => {
    expect(parseFenceLang('language-ts')).toBe('ts');
    expect(parseFenceLang('language-c++')).toBe('c++');
    expect(parseFenceLang('language-c#')).toBe('c#');
    expect(parseFenceLang('language-f#')).toBe('f#');
    expect(parseFenceLang('language-objective-c')).toBe('objective-c');
    expect(parseFenceLang('language-vb.net')).toBe('vb.net');
    expect(parseFenceLang('language-ts:src/app.ts')).toBe('ts');
    expect(parseFenceLang('language-tsx{1,3}')).toBe('tsx');
    expect(parseFenceLang('language-python?line=10')).toBe('python');
    expect(parseFenceLang('language-json[meta]')).toBe('json');
  });

  it('不误匹配含 language- 子串的非标准 className，空值安全', () => {
    expect(parseFenceLang('my-language-foo')).toBe('');
    expect(parseFenceLang('hljs my-language-foo language-rust')).toBe('rust');
    expect(parseFenceLang(undefined)).toBe('');
    expect(parseFenceLang(123)).toBe('');
  });
});

describe('normalizeMdCodeLang — 别名归一与 shell 分流', () => {
  it('正确映射常见 Markdown 别名与纯文本短路', () => {
    expect(normalizeMdCodeLang('')).toBeNull();
    expect(normalizeMdCodeLang('text')).toBeNull();
    expect(normalizeMdCodeLang('plaintext')).toBeNull();
    expect(normalizeMdCodeLang('txt')).toBeNull();
    expect(normalizeMdCodeLang('none')).toBeNull();
    expect(normalizeMdCodeLang('py3')).toBe('python');
    expect(normalizeMdCodeLang('python3')).toBe('python');
    expect(normalizeMdCodeLang('typescriptreact')).toBe('typescript');
    expect(normalizeMdCodeLang('json5')).toBe('json');
    expect(normalizeMdCodeLang('c#')).toBe('cs');
    expect(normalizeMdCodeLang('csharp')).toBe('cs');
    expect(normalizeMdCodeLang('vue')).toBe('xml');
    expect(normalizeMdCodeLang('toml')).toBe('ini');
  });

  it('shell 无 $ 提示符时归一为 bash，含真实 $ 提示符时保留 shell', () => {
    expect(normalizeMdCodeLang('shell', '# install deps\nnpm install\n')).toBe('bash');
    expect(normalizeMdCodeLang('shell', '$ npm install\nadded 10 packages\n')).toBe('shell');
    expect(normalizeMdCodeLang('shell', 'user@host:~/app$ ls -la\n')).toBe('shell');
  });
});

describe('highlightMdCode — 显式语言、未知语言、两阶段裸块与流式/安全保护', () => {
  it('未知显式语言与显式 text 标签直接回退 null，绝不转入 highlightAuto', () => {
    const autoCalls: string[] = [];
    const spy: HighlighterLike = {
      ...makeMockHljs(),
      highlightAuto: (code) => {
        autoCalls.push(code);
        return { value: code, language: 'typescript', relevance: 10 };
      },
    };
    expect(highlightMdCode('export const a = 1;', 'unknown-lang', spy, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });
    expect(highlightMdCode('export const a = 1;', 'text', spy, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });
    expect(autoCalls).toEqual([]);
  });

  it('裸围栏：框线图/列对齐日志不跑 highlightAuto，低相关性短文本拒绝，高相关性全文着并支持两阶段采样', () => {
    const hljs = makeMockHljs();
    const ascii = ['┌────────────┐', '│ 🐋 选手 A  │', '└────────────┘'].join('\n');
    expect(highlightMdCode(ascii, '', hljs, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });

    const alignedLog = [
      '14:36:14  cron task fired          任务1 ▶',
      '14:36:15  cron task settled        任务1 ✓',
    ].join('\n');
    expect(highlightMdCode(alignedLog, '', hljs, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });

    expect(highlightMdCode('plain english sentence\nanother line', '', hljs, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });

    // 两阶段采样：超过 autoSampleChars（2000）先取样本检测，命中后再全文 highlight
    const sampled: string[] = [];
    const fullCalled: string[] = [];
    const twoStage: HighlighterLike = {
      getLanguage: (n) => (n === 'typescript' ? {} : undefined),
      highlightAuto: (sample) => {
        sampled.push(sample);
        return { value: sample, language: 'typescript', relevance: 9 };
      },
      highlight: (code, { language }) => {
        fullCalled.push(code);
        return { value: `<span class="hljs-keyword">${code}</span>`, language };
      },
    };
    const longCode = `${'export const a = 1;\n'.repeat(130)}export const tail = 2;\n`;
    expect(longCode.length).toBeGreaterThan(DESKTOP_MD_HL_LIMITS.autoSampleChars);
    expect(longCode.length).toBeLessThan(DESKTOP_MD_HL_LIMITS.autoMaxChars);
    const res = highlightMdCode(longCode, '', twoStage, { limits: DESKTOP_MD_HL_LIMITS });
    expect(sampled).toHaveLength(1);
    expect(sampled[0]!.length).toBeLessThanOrEqual(DESKTOP_MD_HL_LIMITS.autoSampleChars);
    expect(fullCalled).toEqual([longCode]);
    expect(res.detectedLang).toBe('typescript');
    expect(res.html).toContain('export const tail = 2;');
  });

  it('流式策略：桌面短显式块实时高亮、超阈值或移动端流式保持纯文本，裸围栏流式期一律纯文本', () => {
    const hljs = makeMockHljs();
    expect(highlightMdCode('const x = 1;\n', 'ts', hljs, { limits: DESKTOP_MD_HL_LIMITS, streaming: true }).html).toContain(
      'hljs-keyword',
    );
    expect(highlightMdCode('const x = 1;\n', 'ts', hljs, { limits: MOBILE_MD_HL_LIMITS, streaming: true })).toEqual({
      html: null,
      detectedLang: null,
    });
    const longTs = 'const x = 1;\n'.repeat(420);
    expect(highlightMdCode(longTs, 'ts', hljs, { limits: DESKTOP_MD_HL_LIMITS, streaming: true })).toEqual({
      html: null,
      detectedLang: null,
    });
    expect(
      highlightMdCode('export const a = 1;\n', '', hljs, { limits: DESKTOP_MD_HL_LIMITS, streaming: true }),
    ).toEqual({ html: null, detectedLang: null });
  });

  it('HTML 保真校验：允许子语言 span 与单趟实体反转义，拦截非 span 标签、失衡标签与二次解码失真', () => {
    const okSubLang: HighlighterLike = {
      getLanguage: () => ({}),
      highlight: () => ({
        value: '<span class="language-javascript"><span class="hljs-string">&quot;&amp;lt;div&amp;gt;&quot;</span></span>',
      }),
    };
    const okRes = highlightMdCode('"&lt;div&gt;"', 'xml', okSubLang, { limits: DESKTOP_MD_HL_LIMITS });
    expect(okRes.html).toContain('language-javascript');

    const badImg: HighlighterLike = {
      getLanguage: () => ({}),
      highlight: () => ({ value: '<img src=x onerror=alert(1)>abc' }),
    };
    expect(highlightMdCode('abc', 'ts', badImg, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });

    const unbalanced: HighlighterLike = {
      getLanguage: () => ({}),
      highlight: () => ({ value: '<span class="hljs-keyword">abc' }),
    };
    expect(highlightMdCode('abc', 'ts', unbalanced, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });

    const mismatchText: HighlighterLike = {
      getLanguage: () => ({}),
      highlight: () => ({ value: '<span class="hljs-keyword">abcd</span>' }),
    };
    expect(highlightMdCode('abc', 'ts', mismatchText, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });

    const unclosedBracket: HighlighterLike = {
      getLanguage: () => ({}),
      highlight: () => ({ value: '<span class="hljs-keyword">a < b</span>' }),
    };
    expect(highlightMdCode('a < b', 'ts', unclosedBracket, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });

    const escapedBracket: HighlighterLike = {
      getLanguage: () => ({}),
      highlight: () => ({ value: '<span class="hljs-keyword">a &lt; b</span>' }),
    };
    expect(highlightMdCode('a < b', 'ts', escapedBracket, { limits: DESKTOP_MD_HL_LIMITS }).html).toContain('&lt;');
  });

  it('properties 在缺省 grammar 时回退 ini，超长与异常均回退 null', () => {
    const mobileLike = makeMockHljs(['ini']);
    const propRes = highlightMdCode('key=value\n', 'properties', mobileLike, { limits: MOBILE_MD_HL_LIMITS });
    expect(propRes.detectedLang).toBe('ini');

    const throwing: HighlighterLike = {
      getLanguage: () => ({}),
      highlight: () => {
        throw new Error('boom');
      },
    };
    expect(highlightMdCode('const a = 1;', 'ts', throwing, { limits: DESKTOP_MD_HL_LIMITS })).toEqual({
      html: null,
      detectedLang: null,
    });
    expect(
      highlightMdCode('const a = 1;\n'.repeat(3005), 'ts', makeMockHljs(), { limits: DESKTOP_MD_HL_LIMITS }),
    ).toEqual({ html: null, detectedLang: null });
  });
});
