/**
 * terminalAgentTypes — Agent 只读终端观察面的领域叶子类型。
 *
 * 不依赖 MCP 协议/服务实现；TerminalService、TerminalReadService、协议投影与
 * remote RPC 共享该领域契约（含 remote: PTY key 前缀单一真源）。
 */

export const REMOTE_TERMINAL_PREFIX = 'remote:';

export type TerminalAgentStatus = 'running' | 'exited';

export interface TerminalAgentEntry {
  terminalId: string;
  initialCwd: string;
  status: TerminalAgentStatus;
  incarnation: number;
  shellExitCode?: number;
  lastOutputAt?: number;
}

export interface TerminalAgentCreatedEvent {
  type: 'created';
  id: string;
  incarnation: number;
  initialCwd: string;
  owner?: string;
  /** true = 同 cwd 的 exited 记录续接历史；false = 新 cwd/无历史，旧投影清空。 */
  continuedHistory: boolean;
}

export interface TerminalAgentDataEvent {
  type: 'data';
  id: string;
  incarnation: number;
  data: string;
  owner?: string;
}

export interface TerminalAgentExitEvent {
  type: 'exit';
  id: string;
  incarnation: number;
  shellExitCode: number;
  owner?: string;
  lastOutputAt?: number;
}

export interface TerminalAgentDisposedEvent {
  type: 'disposed';
  id: string;
  incarnation: number;
  owner?: string;
}

export interface TerminalAgentEvictedEvent {
  type: 'evicted';
  id: string;
  incarnation: number;
  owner?: string;
}

export type TerminalAgentEvent =
  | TerminalAgentCreatedEvent
  | TerminalAgentDataEvent
  | TerminalAgentExitEvent
  | TerminalAgentDisposedEvent
  | TerminalAgentEvictedEvent;

export type TerminalAgentEventListener = (event: TerminalAgentEvent) => void;

/** Agent 只读终端观察/查询面（TerminalReadService 的最小宿主接口）。 */
export interface TerminalAgentHost {
  listAgentTerminals(owner: string): TerminalAgentEntry[];
  agentTerminalForOwner(owner: string, id: string): TerminalAgentEntry | undefined;
  subscribeAgent(listener: TerminalAgentEventListener): () => void;
}
