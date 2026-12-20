import { describe, expect, it } from 'vitest';

import {
  ASCII_TOKENS_PER_CHAR,
  HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR,
  NON_ASCII_TOKENS_PER_CHAR,
  countTextTokens,
  estimateSeedTokens,
} from './seedTokens';

describe('seedTokens：内容密度校准的 token 估算', () => {
  it('纯 ASCII 代码/文本按 ~1/3.2 token/字符估算', () => {
    const code = 'function greet(name: string) { return `hello ${name}`; }\n'.repeat(200);
    const est = estimateSeedTokens(code);
    expect(est).toBe(Math.ceil(code.length * ASCII_TOKENS_PER_CHAR));
    expect(est).toBeLessThan(code.length * 0.35);
  });

  it('纯中文按 ~0.9 token/字符保守估算', () => {
    const zh = '这是一段用于校准上下文窗口预算的中文对话正文。'.repeat(200);
    const est = estimateSeedTokens(zh);
    expect(est).toBe(Math.ceil(zh.length * NON_ASCII_TOKENS_PER_CHAR));
    expect(est).toBeGreaterThan(zh.length * 0.85);
  });

  it('高熵无空白 ASCII（base64 / SHA 哈希 / 压缩 JSON）按 ~0.5 token/字符补偿，不按普通英文低估', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let seed = 0x12345678;
    let b64 = '';
    for (let i = 0; i < 4_000; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      b64 += alphabet[seed % alphabet.length];
    }
    expect(countTextTokens(b64) / b64.length).toBeCloseTo(HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR, 3);

    const sha = 'a3f90c81d4e72b6f5019c8e3d2b1a09876543210fedcba9876543210abcdef12';
    expect(sha.length).toBe(64);
    expect(countTextTokens(sha) / sha.length).toBeCloseTo(HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR, 3);

    // 36 位 UUID 与 40 位 git SHA-1（≥32 且纯十六进制/连字符）也按高熵 0.5 计，防密集日志低估
    const uuid = '8cbf455f-bedf-44ce-81bd-6d2f4415e261';
    expect(countTextTokens(uuid) / uuid.length).toBeCloseTo(HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR, 3);
    const sha1 = 'a3f90c81d4e72b6f5019c8e3d2b1a09876543210';
    expect(countTextTokens(sha1) / sha1.length).toBeCloseTo(HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR, 3);

    const minifiedJson = JSON.stringify(
      Array.from({ length: 20 }, (_, i) => ({ id: i, key: `val_${i}_xy`, ok: i % 2 === 0 })),
    );
    expect(countTextTokens(minifiedJson) / minifiedJson.length).toBeCloseTo(HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR, 3);
  });

  it('低熵长重复字符、普通 kebab-case 词串与常规驼峰文件路径不被误判为高熵载荷', () => {
    const repeated = 'x'.repeat(10_000);
    expect(countTextTokens(repeated) / repeated.length).toBeCloseTo(ASCII_TOKENS_PER_CHAR, 4);

    const kebabWords = 'very-long-normal-feature-flag-identifier-name';
    expect(countTextTokens(kebabWords) / kebabWords.length).toBeCloseTo(ASCII_TOKENS_PER_CHAR, 4);

    const normalPath = '/home/alice/workspace/cyberslots/src/main/engine/session/sessionSwitchCoordinator.ts';
    expect(normalPath.length).toBeGreaterThan(64);
    expect(countTextTokens(normalPath) / normalPath.length).toBeCloseTo(ASCII_TOKENS_PER_CHAR, 4);
  });

  it('64 位低数字占比单大小写十六进制串保持单调，不因 63→64 越界而突降为普通 ASCII', () => {
    const hex63 = `${'afbcde'.repeat(9)}123456789`; // 63 chars, 9 digits (<15% of 64)
    const hex64 = `${hex63}a`;
    expect(hex63.length).toBe(63);
    expect(hex64.length).toBe(64);
    expect(countTextTokens(hex63) / hex63.length).toBeCloseTo(HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR, 4);
    expect(countTextTokens(hex64) / hex64.length).toBeCloseTo(HIGH_ENTROPY_ASCII_TOKENS_PER_CHAR, 4);
    expect(countTextTokens(hex64)).toBeGreaterThan(countTextTokens(hex63));
  });

  it('仅传字符数（无正文可检视）时退回 1:1 保守上界，边界值安全归零', () => {
    expect(estimateSeedTokens(12_345)).toBe(12_345);
    expect(estimateSeedTokens(0)).toBe(0);
    expect(estimateSeedTokens(-10)).toBe(0);
    expect(estimateSeedTokens(Number.NaN)).toBe(0);
    expect(estimateSeedTokens('')).toBe(0);
  });
});
