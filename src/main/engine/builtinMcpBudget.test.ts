/**
 * Built-in MCP tool manifest token budget & Antigravity/Gemini schema guard.
 *
 * Ensures total serialized MCP tool definitions (browser + computer + xagent + terminal)
 * stay comfortably below Antigravity CLI's 20,000-token truncation budget and
 * that no property uses array JSON Schema types (`["object", "null"]`) rejected
 * by Gemini `convertMapToSchema`.
 */
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import type { EngineId, SessionMeta } from '@shared/types';
import { DEFAULT_XAGENT_SETTINGS } from '@shared/xagent';
import { BROWSER_TOOLS } from '../browser/policy';
import { COMPUTER_TOOLS, toolsForMode } from '../computer/policy';
import { isTerminalMcpEligible } from '../terminal/TerminalMcpProvider';
import { TERMINAL_MCP_TOOLS } from '../terminal/terminalMcpProtocol';
import { XAgentService } from '../xagent/XAgentService';
import { XAgentTaskStore } from '../xagent/XAgentTaskStore';
import type { XAgentCatalogPort, XAgentSessionPort, XAgentSettingsPort } from '../xagent/ports';

interface WireToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const AGY_TOOL_SUMMARY_PROP = {
  type: 'string',
  description:
    "Brief 2-5 word noun phrase describing the specific task. Capitalize like a sentence. Some examples: 'Directory analysis', 'Web search', 'Git status check', 'Test execution', 'Code search'.",
};

function toWireTool(t: { name: string; description: string; inputSchema: Record<string, unknown> }): WireToolDef {
  return { name: t.name, description: t.description, inputSchema: t.inputSchema };
}

function measureWireBytes(tools: ReadonlyArray<WireToolDef>): number {
  return tools.reduce((sum, t) => sum + JSON.stringify(toWireTool(t)).length, 0);
}

function measureAgyExpandedBytes(tools: ReadonlyArray<WireToolDef>, server: string): number {
  return tools.reduce((sum, t) => {
    const schema = t.inputSchema;
    const rawProps =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};
    const rawReq = Array.isArray(schema.required) ? schema.required : [];
    const expanded = {
      name: t.name,
      description: `This is a tool from the ${server} MCP server.\n${t.description}`,
      inputSchema: {
        ...schema,
        properties: { ...rawProps, toolSummary: AGY_TOOL_SUMMARY_PROP },
        required: [...rawReq, 'toolSummary'],
      },
    };
    return sum + JSON.stringify(expanded).length;
  }, 0);
}

export function findArrayTypePaths(node: unknown, path = '$'): string[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) {
    return node.flatMap((item, idx) => findArrayTypePaths(item, `${path}[${idx}]`));
  }
  const obj = node as Record<string, unknown>;
  const hits: string[] = [];
  if (Array.isArray(obj.type)) {
    hits.push(`${path}.type=${JSON.stringify(obj.type)}`);
  }
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'enum' || key === 'required') continue;
    hits.push(...findArrayTypePaths(val, `${path}.${key}`));
  }
  return hits;
}

export function findIncompatibleGeminiObjectPaths(node: unknown, path = '$', isRoot = true): string[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) {
    return node.flatMap((item, idx) => findIncompatibleGeminiObjectPaths(item, `${path}[${idx}]`, false));
  }
  const obj = node as Record<string, unknown>;
  const hits: string[] = [];
  if (!isRoot && obj.type === 'object') {
    const props =
      obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
        ? Object.keys(obj.properties as Record<string, unknown>)
        : [];
    if (props.length === 0) {
      hits.push(`${path}:object-without-properties`);
    }
  }
  if (!isRoot && obj.additionalProperties && typeof obj.additionalProperties === 'object') {
    hits.push(`${path}:schema-additionalProperties`);
  }
  for (const [key, val] of Object.entries(obj)) {
    // Antigravity/Gemini strips oneOf/anyOf nodes; validate direct schema tree outside union wrappers.
    if (key === 'enum' || key === 'required' || key === 'oneOf' || key === 'anyOf') continue;
    hits.push(...findIncompatibleGeminiObjectPaths(val, `${path}.${key}`, false));
  }
  return hits;
}

function budgetSessionMeta(engine: EngineId): SessionMeta {
  return {
    id: `budget-${engine}`,
    engine,
    cwd: '/work',
    title: 'budget',
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    permissionMode: 'default',
    chatMode: 'work',
    modelId: '',
    planMode: false,
    pinned: false,
  };
}

function createBudgetXAgentService(): XAgentService {
  const store = new XAgentTaskStore(() => join(tmpdir(), 'nonexistent-builtin-budget-xagent.json'));
  const sessions: XAgentSessionPort = {
    metaOf: () => undefined,
    hasSession: () => false,
    statusOf: () => undefined,
    createDerivedSession: async () => {
      throw new Error('not used');
    },
    prompt: async () => undefined,
    steer: async () => false,
    cancel: async () => undefined,
    closeDerived: async () => undefined,
    closeAndDeleteDerived: async () => undefined,
    configureDerivedForReuse: async () => undefined,
    subscribe: () => () => undefined,
    transcript: () => '',
    automatedPromptBlockingStatus: () => null,
    pendingAccountRecovery: () => undefined,
    answerPermission: () => undefined,
    injectHostEvent: () => false,
    announceUser: () => undefined,
    linkChanges: () => undefined,
    settleWindowMs: () => 50,
    createSubagentStream: () => ({
      transcript: [],
      pushText: () => undefined,
      pushThink: () => undefined,
      pushToolCall: () => undefined,
      pushToolResult: () => undefined,
      setLine: () => undefined,
      close: () => undefined,
      cancel: () => undefined,
    }),
  };
  const ALL_ENGINES: EngineId[] = ['codex', 'kimi', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'];
  const catalog: XAgentCatalogPort = {
    getCatalog: async () =>
      ALL_ENGINES.map((id) => ({
        id,
        available: true,
        defaultModelId: `provider/very-long-default-model-identifier-${id}`,
        defaultEffort: 'high',
        models: [
          {
            id: `provider/very-long-default-model-identifier-${id}`,
            efforts: ['low', 'medium', 'high', 'max'],
          },
        ],
      })),
  };
  const settings: XAgentSettingsPort = {
    getSettings: () => ({
      xagent: DEFAULT_XAGENT_SETTINGS,
    }),
  };
  return new XAgentService({ sessions, catalog, settings, store });
}

describe('built-in MCP tool manifest budget & schema compatibility', () => {
  it('fits wire JSON and Antigravity-expanded payloads under 20k-token budget across foreground & background modes', async () => {
    const svc = createBudgetXAgentService();
    await svc.refreshCatalogSummary();
    const xagentTools = JSON.parse(svc.manifestJson()) as WireToolDef[];

    expect(BROWSER_TOOLS).toHaveLength(50);
    expect(COMPUTER_TOOLS).toHaveLength(13);
    expect(xagentTools).toHaveLength(7);
    expect(TERMINAL_MCP_TOOLS).toHaveLength(2);

    const xagentBytes = measureWireBytes(xagentTools);
    expect(xagentBytes).toBeLessThanOrEqual(3000);

    const agentSpawn = xagentTools.find((t) => t.name === 'agent_spawn')!;
    expect(JSON.stringify(toWireTool(agentSpawn)).length).toBeLessThanOrEqual(1450);

    const mockRoute = BROWSER_TOOLS.find((t) => t.name === 'mock_route')!;
    expect(JSON.stringify(toWireTool(mockRoute)).length).toBeLessThanOrEqual(3200);

    const emulateTool = BROWSER_TOOLS.find((t) => t.name === 'emulate')!;
    expect(JSON.stringify(toWireTool(emulateTool)).length).toBeLessThanOrEqual(1950);

    // Antigravity 首期显式排除 terminal：是否把 terminal 计入 Antigravity 展开预算必须由
    // 生产资格判据 isTerminalMcpEligible 现算得出，而不是手工写死排除后再做恒真断言。
    const antigravityEligible = isTerminalMcpEligible(budgetSessionMeta('antigravity'));
    expect(antigravityEligible).toBe(false);
    expect(isTerminalMcpEligible(budgetSessionMeta('opencode'))).toBe(true);
    const antigravityTerminalTools: WireToolDef[] = antigravityEligible
      ? TERMINAL_MCP_TOOLS.map(toWireTool)
      : [];

    for (const computerMode of ['foreground', 'background'] as const) {
      const computerTools = toolsForMode(computerMode);
      const allWireTools = [
        ...BROWSER_TOOLS.map(toWireTool),
        ...computerTools.map(toWireTool),
        ...xagentTools.map(toWireTool),
        ...TERMINAL_MCP_TOOLS.map(toWireTool),
      ];
      expect(allWireTools).toHaveLength(72);

      for (const tool of allWireTools) {
        const len = JSON.stringify(tool).length;
        expect(len, `${computerMode}:${tool.name} wire bytes=${len}`).toBeLessThanOrEqual(3200);
      }

      const rawTotal =
        measureWireBytes(BROWSER_TOOLS) +
        measureWireBytes(computerTools) +
        xagentBytes +
        measureWireBytes(TERMINAL_MCP_TOOLS);
      expect(rawTotal, `${computerMode} rawTotal=${rawTotal}`).toBeLessThanOrEqual(45000);

      // expandedTotal 使用上述由生产判据派生的 antigravityTerminalTools：一旦 antigravity
      // 被判为合格，terminal 工具会真实计入展开预算并触发阈值/工具数断言。
      const antigravityTools = [
        ...BROWSER_TOOLS.map(toWireTool),
        ...computerTools.map(toWireTool),
        ...xagentTools.map(toWireTool),
        ...antigravityTerminalTools,
      ];
      expect(antigravityTools).toHaveLength(70);
      expect(
        antigravityTools.some((tool) => TERMINAL_MCP_TOOLS.some((terminalTool) => terminalTool.name === tool.name)),
      ).toBe(false);
      const expandedTotal =
        measureAgyExpandedBytes(BROWSER_TOOLS, 'cyberslots-browser') +
        measureAgyExpandedBytes(computerTools, 'cyberslots-computer') +
        measureAgyExpandedBytes(xagentTools, 'cyberslots-agents') +
        measureAgyExpandedBytes(antigravityTerminalTools, 'cyberslots-terminal');
      expect(expandedTotal, `${computerMode} expandedTotal=${expandedTotal}`).toBeLessThanOrEqual(65000);
    }
  });

  it('contains zero array JSON Schema type fields or bare Gemini-incompatible object schemas (+ selftests)', async () => {
    const svc = createBudgetXAgentService();
    await svc.refreshCatalogSummary();
    const xagentTools = JSON.parse(svc.manifestJson()) as WireToolDef[];

    // Negative self-test: proves validator catches unsupported array `type`.
    expect(
      findArrayTypePaths({
        type: 'object',
        properties: { bad: { type: ['object', 'null'] } },
      }),
    ).toEqual(['$.properties.bad.type=["object","null"]']);

    // Negative self-test: proves validator catches nested empty objects and schema additionalProperties.
    expect(
      findIncompatibleGeminiObjectPaths({
        type: 'object',
        properties: {
          bare: { type: 'object' },
          headers: { type: 'object', properties: {}, additionalProperties: { type: 'string' } },
        },
      }),
    ).toEqual([
      '$.properties.bare:object-without-properties',
      '$.properties.headers:object-without-properties',
      '$.properties.headers:schema-additionalProperties',
    ]);

    for (const tool of [
      ...BROWSER_TOOLS,
      ...toolsForMode('foreground'),
      ...toolsForMode('background'),
      ...xagentTools,
      ...TERMINAL_MCP_TOOLS,
    ]) {
      const violations = findArrayTypePaths(tool.inputSchema, tool.name);
      expect(violations, `array type found in ${tool.name}: ${violations.join(', ')}`).toEqual([]);
      const objViolations = findIncompatibleGeminiObjectPaths(tool.inputSchema, tool.name);
      expect(objViolations, `incompatible object schema in ${tool.name}: ${objViolations.join(', ')}`).toEqual([]);
    }
  });
});
