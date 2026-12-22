import { describe, expect, it, vi } from "vitest";

import { BUDGET } from "./budget";
import { formatEvalResultText } from "./scrollPageTool";

function parse(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

describe("formatEvalResultText SCR-03/04", () => {
  it("文本分片按 schema 1..16000 生效，hasMore/nextOffset 稳定且带文本元数据", () => {
    // 变异点：把 limit 重新硬夹到 BUDGET.evalResultMaxChars(4000) → slice.length/limit/nextOffset 同时红。
    const source = "x".repeat(9_000);
    const first = parse(formatEvalResultText("s1", source, false, "", undefined, "p1", {
      resultOffset: 10,
      resultLimit: 8_000,
    }));
    expect(first).toMatchObject({
      sliced: true,
      offset: 10,
      limit: 8_000,
      totalChars: 9_000,
      valueType: "string",
      format: "text",
      encoding: "utf16-code-units",
      totalLines: 1,
      hasMore: true,
      nextOffset: 8_010,
      pageId: "p1",
    });
    expect(first.slice).toHaveLength(8_000);

    const second = parse(formatEvalResultText("s1", source, false, "", undefined, "p1", {
      resultOffset: Number(first.nextOffset),
      resultLimit: 8_000,
    }));
    expect(second).toMatchObject({ offset: 8_010, hasMore: false, totalChars: 9_000 });
    expect(second).not.toHaveProperty("nextOffset");
    expect(second.slice).toHaveLength(990);

    // 小结果不走破坏性 envelope，保持原样。
    expect(formatEvalResultText("s1", "small", false)).toBe("small");
  });

  it("JSON 大结果保留 JSON 格式元数据，preview 上限永不为负", () => {
    // 变异点：只给文本分片补元数据，或 preview 上限不做非负钳制 → 下列断言红。
    const raw = JSON.stringify({ rows: Array.from({ length: 300 }, (_, i) => ({ i, value: `row-${i}` })) });
    const sliced = parse(formatEvalResultText("s1", raw, false, "", undefined, undefined, {
      resultOffset: 0,
      resultLimit: 5_000,
    }));
    expect(sliced).toMatchObject({
      limit: 5_000,
      valueType: "object",
      format: "json",
      encoding: "utf16-code-units",
      hasMore: true,
    });
    expect(sliced.totalLines).toBeGreaterThan(1);
    expect(sliced.slice).toHaveLength(5_000);

    const writer = vi.fn(() => "/tmp/cs-eval-result.json");
    const oldBudget = BUDGET.evalResultMaxChars;
    try {
      (BUDGET as { evalResultMaxChars: number }).evalResultMaxChars = 100;
      const spilled = parse(formatEvalResultText("s1", raw, false, "", writer as never));
      expect(spilled).toMatchObject({
        truncated: true,
        valueType: "object",
        format: "json",
        encoding: "utf16-code-units",
        previewLimit: 0,
        previewChars: 0,
        preview: "",
      });
      expect(spilled.previewChars as number).toBeGreaterThanOrEqual(0);
    } finally {
      (BUDGET as { evalResultMaxChars: number }).evalResultMaxChars = oldBudget;
    }
  });

  it("UTF-16 边界不产孤立代理项，limit=1 也不会让 nextOffset 停滞", () => {
    // 变异点：恢复 source.slice(offset, offset+limit) → 孤立代理项与重复 nextOffset 反例红。
    const source = "A😀B";
    const one = parse(formatEvalResultText("s1", source, false, "", undefined, undefined, {
      resultOffset: 1,
      resultLimit: 1,
    }));
    expect(one.nextOffset).toBe(3);
    expect(one.nextOffset).not.toBe(1);
    expect(one.slice).toBe("");

    const pair = parse(formatEvalResultText("s1", source, false, "", undefined, undefined, {
      resultOffset: 1,
      resultLimit: 2,
    }));
    expect(pair).toMatchObject({ slice: "😀", nextOffset: 3 });
    for (const value of [one.slice, pair.slice]) {
      expect(value as string).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
    }
  });
});
