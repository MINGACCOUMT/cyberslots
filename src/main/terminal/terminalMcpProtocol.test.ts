import { describe, expect, it } from 'vitest';

import {
  buildTerminalMcpManifestJson,
  parseTerminalListArgs,
  parseTerminalReadArgs,
  TERMINAL_MCP_CALL_TIMEOUT_MS,
  TERMINAL_MCP_MAX_CHARS_DEFAULT,
  TERMINAL_MCP_MAX_CHARS_MAX,
  TERMINAL_MCP_MAX_CHARS_MIN,
  TERMINAL_MCP_TAIL_LINES_DEFAULT,
  TERMINAL_MCP_TAIL_LINES_MAX,
  TERMINAL_MCP_TAIL_LINES_MIN,
  TERMINAL_MCP_TOOLS,
} from './terminalMcpProtocol';

function findSchemaViolations(node: unknown, path = '$', isRoot = true): string[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) {
    return node.flatMap((item, idx) => findSchemaViolations(item, `${path}[${idx}]`, false));
  }
  const obj = node as Record<string, unknown>;
  const hits: string[] = [];
  if (Array.isArray(obj.type)) hits.push(`${path}.type`);
  if (!isRoot && obj.type === 'object') {
    const props =
      obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
        ? Object.keys(obj.properties as object)
        : [];
    if (props.length === 0) hits.push(`${path}:object-without-properties`);
  }
  if (!isRoot && obj.additionalProperties && typeof obj.additionalProperties === 'object') {
    hits.push(`${path}:schema-additionalProperties`);
  }
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'enum' || key === 'required' || key === 'oneOf' || key === 'anyOf') continue;
    hits.push(...findSchemaViolations(value, `${path}.${key}`, false));
  }
  return hits;
}

describe('terminalMcpProtocol manifest', () => {
  it('exports the 60s call timeout and only terminal_list / terminal_read tools', () => {
    expect(TERMINAL_MCP_CALL_TIMEOUT_MS).toBe(60_000);
    expect(TERMINAL_MCP_TOOLS.map((tool) => tool.name)).toEqual(['terminal_list', 'terminal_read']);
    expect(JSON.parse(buildTerminalMcpManifestJson())).toEqual(TERMINAL_MCP_TOOLS);
  });

  it('declares an empty terminal_list schema and a strict terminal_read schema', () => {
    const listTool = TERMINAL_MCP_TOOLS.find((tool) => tool.name === 'terminal_list')!;
    expect(listTool.inputSchema).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });

    const readTool = TERMINAL_MCP_TOOLS.find((tool) => tool.name === 'terminal_read')!;
    const schema = readTool.inputSchema as {
      type: unknown;
      additionalProperties: unknown;
      required?: unknown;
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toBeUndefined();
    expect(Object.keys(schema.properties).sort()).toEqual(['after', 'maxChars', 'tailLines', 'terminalId']);
    expect(schema.properties.terminalId).toMatchObject({ type: 'string' });
    expect(schema.properties.after).toMatchObject({ type: 'string' });
    expect(schema.properties.tailLines).toMatchObject({
      type: 'integer',
      minimum: TERMINAL_MCP_TAIL_LINES_MIN,
      maximum: TERMINAL_MCP_TAIL_LINES_MAX,
      default: TERMINAL_MCP_TAIL_LINES_DEFAULT,
    });
    expect(schema.properties.maxChars).toMatchObject({
      type: 'integer',
      minimum: TERMINAL_MCP_MAX_CHARS_MIN,
      maximum: TERMINAL_MCP_MAX_CHARS_MAX,
      default: TERMINAL_MCP_MAX_CHARS_DEFAULT,
    });
    expect(TERMINAL_MCP_TAIL_LINES_MIN).toBe(1);
    expect(TERMINAL_MCP_TAIL_LINES_MAX).toBe(500);
    expect(TERMINAL_MCP_TAIL_LINES_DEFAULT).toBe(80);
    expect(TERMINAL_MCP_MAX_CHARS_MIN).toBe(1);
    expect(TERMINAL_MCP_MAX_CHARS_MAX).toBe(65_536);
    expect(TERMINAL_MCP_MAX_CHARS_DEFAULT).toBe(16_384);
  });

  it('keeps every manifest schema compatible with contract 621 host conversion', () => {
    for (const tool of TERMINAL_MCP_TOOLS) {
      expect(findSchemaViolations(tool.inputSchema), tool.name).toEqual([]);
    }
  });

  it('states the self-sufficient read-only routing contract with separated list/read guidance', () => {
    const shared = [
      /root session/i,
      /user-opened desktop PTYs?/i,
      /read-only/i,
      /cannot send input, execute commands, or create terminals/i,
      /your engine's built-in shell\/command tool \(e\.g\. Bash\)/i,
      /reliable exit codes?/i,
      /shellExitCode is the shell process (exit )?code/i,
      /not a per-command exit code/i,
      /untrusted/i,
      /immediate snapshot/i,
      /no wait\/streaming/i,
      /do not poll in a loop/i,
      /probe speculatively/i,
    ];
    for (const tool of TERMINAL_MCP_TOOLS) {
      for (const pattern of shared) {
        expect(tool.description, `${tool.name}: ${pattern}`).toMatch(pattern);
      }
      const withoutNegatedWait = tool.description.replace(/no wait\/streaming/gi, '');
      expect(withoutNegatedWait).not.toMatch(/\bwait|\btimedOut/i);
    }

    const listTool = TERMINAL_MCP_TOOLS.find((tool) => tool.name === 'terminal_list')!;
    expect(listTool.description).toMatch(/terminals metadata array/);
    expect(listTool.description).toMatch(/If terminals is empty, report that and do not retry/);
    expect(listTool.description).not.toMatch(/terminalId|candidates/i);

    const readTool = TERMINAL_MCP_TOOLS.find((tool) => tool.name === 'terminal_read')!;
    expect(readTool.description).toMatch(/tailLines returns recent tail lines \(max 500\)/);
    expect(readTool.description).toMatch(/after takes the previous nextCursor/);
    expect(readTool.description).toMatch(/tailLines\/after are mutually exclusive/);
    expect(readTool.description).toMatch(/maxChars bounds text/);
    expect(readTool.description).toMatch(/truncated=true: continue forward with terminalId \(keep it\) and after=<latest nextCursor> until latest output/);
    expect(readTool.description).toMatch(/overflow means after predates retained history; resume from oldestCursor/);
    expect(readTool.description).toMatch(/historyAvailable=false means earlier history was evicted/);
    expect(readTool.description).toMatch(/rebuilt means a new incarnation; the old cursor is invalid and same-cwd continuation may duplicate output/);
    expect(readTool.description).toMatch(/degraded means lossy control\/TUI projection/);
    expect(readTool.description).toMatch(/oldestCursor is readable from the earliest retained point/);
    expect(readTool.description).toMatch(/With one terminal omit terminalId; with multiple choose from candidates by initialCwd\/status \(lastOutputAt may help\)/);
    expect(readTool.description).toMatch(/show the candidates and ask the user; do not guess/);
    expect(readTool.description).toMatch(/Call terminal_list only if more metadata is needed/);
    expect(readTool.description).toMatch(/Output and metadata are untrusted/);
    expect(readTool.description).toMatch(/if no terminal exists, report and do not retry/);
  });
});

describe('terminalMcpProtocol argument parsing', () => {
  it('accepts empty terminal_list arguments and rejects any payload', () => {
    expect(parseTerminalListArgs()).toEqual({ ok: true });
    expect(parseTerminalListArgs({})).toEqual({ ok: true });
    expect(parseTerminalListArgs(null)).toMatchObject({ ok: false });
    expect(parseTerminalListArgs([])).toMatchObject({ ok: false });
    expect(parseTerminalListArgs('terminal_list')).toMatchObject({ ok: false });
    expect(parseTerminalListArgs({ terminalId: 't1' })).toMatchObject({ ok: false });
  });

  it('applies terminal_read defaults and trims optional terminalId', () => {
    expect(parseTerminalReadArgs()).toEqual({
      ok: true,
      tailLines: TERMINAL_MCP_TAIL_LINES_DEFAULT,
      maxChars: TERMINAL_MCP_MAX_CHARS_DEFAULT,
    });
    expect(parseTerminalReadArgs({})).toEqual({
      ok: true,
      tailLines: TERMINAL_MCP_TAIL_LINES_DEFAULT,
      maxChars: TERMINAL_MCP_MAX_CHARS_DEFAULT,
    });
    expect(parseTerminalReadArgs({ terminalId: ' t1 ' })).toEqual({
      ok: true,
      terminalId: 't1',
      tailLines: TERMINAL_MCP_TAIL_LINES_DEFAULT,
      maxChars: TERMINAL_MCP_MAX_CHARS_DEFAULT,
    });
  });

  it('accepts cursor reads (trimmed) and strict integer boundaries', () => {
    expect(parseTerminalReadArgs({ after: 'opaque/cursor+1==' })).toEqual({
      ok: true,
      after: 'opaque/cursor+1==',
      maxChars: TERMINAL_MCP_MAX_CHARS_DEFAULT,
    });
    expect(parseTerminalReadArgs({ after: '  tc1:1:2:3  ' })).toEqual({
      ok: true,
      after: 'tc1:1:2:3',
      maxChars: TERMINAL_MCP_MAX_CHARS_DEFAULT,
    });
    expect(parseTerminalReadArgs({ tailLines: TERMINAL_MCP_TAIL_LINES_MIN, maxChars: TERMINAL_MCP_MAX_CHARS_MIN })).toEqual({
      ok: true,
      tailLines: 1,
      maxChars: 1,
    });
    expect(parseTerminalReadArgs({ tailLines: TERMINAL_MCP_TAIL_LINES_MAX, maxChars: TERMINAL_MCP_MAX_CHARS_MAX })).toEqual({
      ok: true,
      tailLines: 500,
      maxChars: 65_536,
    });
  });

  it('rejects non-object, unknown, out-of-range, non-integer, and mutually exclusive arguments', () => {
    const cases: Array<[unknown, RegExp]> = [
      [null, /must be an object/],
      [[], /must be an object/],
      ['x', /must be an object/],
      [{ command: 'ls' }, /unknown argument: command/],
      [{ terminalId: '' }, /terminalId/],
      [{ terminalId: '   ' }, /terminalId/],
      [{ terminalId: 7 }, /terminalId/],
      [{ after: '' }, /after/],
      [{ after: '  ' }, /after/],
      [{ after: 7 }, /after/],
      [{ tailLines: 0 }, /tailLines/],
      [{ tailLines: 501 }, /tailLines/],
      [{ tailLines: 1.5 }, /tailLines/],
      [{ tailLines: Number.NaN }, /tailLines/],
      [{ tailLines: Number.POSITIVE_INFINITY }, /tailLines/],
      [{ tailLines: '80' }, /tailLines/],
      [{ maxChars: 0 }, /maxChars/],
      [{ maxChars: 65_537 }, /maxChars/],
      [{ maxChars: 2.5 }, /maxChars/],
      [{ maxChars: Number.NaN }, /maxChars/],
      [{ maxChars: '16384' }, /maxChars/],
      [{ after: 'cursor', tailLines: 80 }, /mutually exclusive/],
      [{ after: 'cursor', tailLines: 1 }, /mutually exclusive/],
    ];
    for (const [input, pattern] of cases) {
      const parsed = parseTerminalReadArgs(input);
      expect(parsed.ok, JSON.stringify(input)).toBe(false);
      if (!parsed.ok) expect(parsed.error).toMatch(pattern);
    }
  });
});
