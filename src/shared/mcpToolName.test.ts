import { describe, expect, it } from 'vitest';
import { BUILTIN_MCP_SERVER_NAMES } from './extensionRegistry';
import {
  extractXAgentToolName,
  isBuiltinAgentsServerName,
  isBuiltinMcpTool,
  parseMcpToolName,
  readableMcpToolName,
  XAGENT_TOOL_NAMES,
} from './mcpToolName';

describe('mcpToolName', () => {
  it('parses standard double-underscore MCP names with hyphen or underscore server names', () => {
    expect(parseMcpToolName('mcp__cyberslots-agents__agent_spawn')).toEqual({
      server: 'cyberslots-agents',
      tool: 'agent_spawn',
    });
    expect(parseMcpToolName('mcp__cyberslots_agents__agent_wait')).toEqual({
      server: 'cyberslots_agents',
      tool: 'agent_wait',
    });
    expect(parseMcpToolName('mcp__chrome_devtools__click')).toEqual({
      server: 'chrome_devtools',
      tool: 'click',
    });
  });

  it('parses colon, flattened builtin, slash, and bare forms', () => {
    expect(parseMcpToolName('mcp:cyberslots-agents:agent_send')).toEqual({
      server: 'cyberslots-agents',
      tool: 'agent_send',
    });
    expect(parseMcpToolName('mcp__cyberslots_agents_agent_cancel')).toEqual({
      server: 'cyberslots_agents',
      tool: 'agent_cancel',
    });
    expect(parseMcpToolName('cyberslots-agents/agent_status')).toEqual({
      server: 'cyberslots-agents',
      tool: 'agent_status',
    });
    expect(parseMcpToolName('agent_spawn')).toEqual({
      server: 'cyberslots-agents',
      tool: 'agent_spawn',
    });
  });

  it('parses Antigravity ACP Run-prefixed, single-underscore, Codex dot, and OpenCode underscore forms', () => {
    expect(parseMcpToolName('Run mcp_cyberslots-agents_agent_spawn')).toEqual({
      server: 'cyberslots-agents',
      tool: 'agent_spawn',
    });
    expect(parseMcpToolName('Run mcp_cyberslots-agents_agent_wait')).toEqual({
      server: 'cyberslots-agents',
      tool: 'agent_wait',
    });
    expect(parseMcpToolName('Run mcp_cyberslots-browser_navigate_page')).toEqual({
      server: 'cyberslots-browser',
      tool: 'navigate_page',
    });
    expect(parseMcpToolName('Run mcp_github_get_issue')).toEqual({
      server: 'github',
      tool: 'get_issue',
    });
    expect(parseMcpToolName('cyberslots-agents.agent_wait')).toEqual({
      server: 'cyberslots-agents',
      tool: 'agent_wait',
    });
    expect(parseMcpToolName('cyberslots-agents_agent_send')).toEqual({
      server: 'cyberslots-agents',
      tool: 'agent_send',
    });
    expect(parseMcpToolName('Run npm test')).toBeUndefined();
  });

  it('extracts canonical XAgentToolName only for cyberslots-agents tools', () => {
    expect(extractXAgentToolName('mcp__cyberslots-agents__agent_resume')).toBe('agent_resume');
    expect(extractXAgentToolName('mcp__cyberslots-agents__agent_retask')).toBe('agent_retask');
    for (const tool of XAGENT_TOOL_NAMES) {
      expect(extractXAgentToolName(`mcp__cyberslots-agents__${tool}`)).toBe(tool);
      expect(extractXAgentToolName(`mcp__cyberslots_agents__${tool}`)).toBe(tool);
      expect(extractXAgentToolName(`Run mcp_cyberslots-agents_${tool}`)).toBe(tool);
      expect(extractXAgentToolName(`cyberslots-agents.${tool}`)).toBe(tool);
      expect(extractXAgentToolName(`cyberslots-agents_${tool}`)).toBe(tool);
      expect(extractXAgentToolName(tool)).toBe(tool);
    }
    expect(extractXAgentToolName('mcp__cyberslots-browser__click')).toBeUndefined();
    expect(extractXAgentToolName('mcp__other_server__agent_spawn')).toBeUndefined();
    expect(extractXAgentToolName('Bash')).toBeUndefined();
    expect(isBuiltinAgentsServerName('cyberslots-agents')).toBe(true);
    expect(isBuiltinAgentsServerName('cyberslots_agents')).toBe(true);
    expect(isBuiltinAgentsServerName('cyberslots-browser')).toBe(false);
  });

  it('produces readable tool display name', () => {
    expect(readableMcpToolName('mcp__cyberslots-agents__agent_spawn')).toBe('agent spawn');
    expect(readableMcpToolName('Bash')).toBe('Bash');
  });

  it('recognizes cyberslots-terminal across double-underscore, flattened, direct, and Run-prefixed forms', () => {
    expect(parseMcpToolName('mcp__cyberslots-terminal__terminal_read')).toEqual({
      server: 'cyberslots-terminal',
      tool: 'terminal_read',
    });
    expect(parseMcpToolName('mcp__cyberslots_terminal_terminal_list')).toEqual({
      server: 'cyberslots_terminal',
      tool: 'terminal_list',
    });
    expect(parseMcpToolName('mcp_cyberslots_terminal_terminal_read')).toEqual({
      server: 'cyberslots_terminal',
      tool: 'terminal_read',
    });
    expect(parseMcpToolName('cyberslots-terminal_terminal_read')).toEqual({
      server: 'cyberslots-terminal',
      tool: 'terminal_read',
    });
    expect(parseMcpToolName('cyberslots_terminal_terminal_list')).toEqual({
      server: 'cyberslots_terminal',
      tool: 'terminal_list',
    });
    expect(parseMcpToolName('cyberslots-terminal/terminal_read')).toEqual({
      server: 'cyberslots-terminal',
      tool: 'terminal_read',
    });
    expect(parseMcpToolName('cyberslots-terminal.terminal_read')).toEqual({
      server: 'cyberslots-terminal',
      tool: 'terminal_read',
    });
    expect(parseMcpToolName('mcp:cyberslots-terminal:terminal_list')).toEqual({
      server: 'cyberslots-terminal',
      tool: 'terminal_list',
    });
    expect(parseMcpToolName('Run mcp__cyberslots-terminal__terminal_read')).toEqual({
      server: 'cyberslots-terminal',
      tool: 'terminal_read',
    });
    expect(parseMcpToolName('Run mcp_cyberslots_terminal_terminal_read')).toEqual({
      server: 'cyberslots_terminal',
      tool: 'terminal_read',
    });
    expect(parseMcpToolName('Run cyberslots-terminal_terminal_read')).toEqual({
      server: 'cyberslots-terminal',
      tool: 'terminal_read',
    });
    expect(isBuiltinMcpTool('mcp__cyberslots-terminal__terminal_read')).toBe(true);
    expect(isBuiltinMcpTool('cyberslots_terminal_terminal_list')).toBe(true);
    expect(extractXAgentToolName('mcp__cyberslots-terminal__terminal_read')).toBeUndefined();
    expect(readableMcpToolName('mcp__cyberslots-terminal__terminal_read')).toBe('terminal read');
  });

  it('derives builtin id alternation from BUILTIN_MCP_SERVER_NAMES keys', () => {
    for (const [id, serverName] of Object.entries(BUILTIN_MCP_SERVER_NAMES)) {
      expect(parseMcpToolName(`mcp__${serverName}__probe`)).toEqual({ server: serverName, tool: 'probe' });
      expect(parseMcpToolName(`cyberslots_${id}_probe`)).toEqual({ server: `cyberslots_${id}`, tool: 'probe' });
      expect(isBuiltinMcpTool(`mcp__${serverName}__probe`)).toBe(true);
    }
  });

  it('recognizes cyberslots-sessions across OpenCode, DSH, flattened, and Run-prefixed forms', () => {
    expect(parseMcpToolName('cyberslots-sessions_session_read')).toEqual({
      server: 'cyberslots-sessions',
      tool: 'session_read',
    });
    expect(parseMcpToolName('cyberslots_sessions_session_read')).toEqual({
      server: 'cyberslots_sessions',
      tool: 'session_read',
    });
    expect(parseMcpToolName('mcp__cyberslots-sessions__session_read')).toEqual({
      server: 'cyberslots-sessions',
      tool: 'session_read',
    });
    expect(parseMcpToolName('mcp__cyberslots_sessions_session_outline')).toEqual({
      server: 'cyberslots_sessions',
      tool: 'session_outline',
    });
    expect(parseMcpToolName('Run cyberslots-sessions_session_list')).toEqual({
      server: 'cyberslots-sessions',
      tool: 'session_list',
    });
    expect(isBuiltinMcpTool('cyberslots-sessions_session_read')).toBe(true);
    expect(isBuiltinMcpTool('cyberslots_sessions_session_read')).toBe(true);
    expect(isBuiltinMcpTool('mcp__cyberslots-sessions__session_dispatch')).toBe(true);
    expect(isBuiltinMcpTool('cyberslots_agents_agent_wait')).toBe(true);
    expect(isBuiltinMcpTool('cyberslots-browser_navigate_page')).toBe(true);
    expect(extractXAgentToolName('cyberslots_agents_agent_wait')).toBe('agent_wait');
    expect(extractXAgentToolName('cyberslots-sessions_session_read')).toBeUndefined();
  });
});
