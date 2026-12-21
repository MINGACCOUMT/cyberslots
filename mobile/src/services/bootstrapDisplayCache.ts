/**
 * bootstrapDisplayCache — 移动端独立 Display-Only 模型展示名本地兜底缓存。
 *
 * 严格红线（契约 173 / 336 / 477）：
 * - 按 `{ hostId, protocolVersion: 1, engine, slot? }` 隔离；
 * - 总大小硬上限 64 KiB，损坏/超限静默丢弃；
 * - 仅在服务端 `runtime.models.labels` 尚未水合时为展示名提供兜底，绝不进入模型选项枚举或可用性判定。
 */

import { MOBILE_BOOTSTRAP_DISPLAY_KEY } from '@shared/interactionState';

const PROTOCOL_VERSION = 1 as const;
const MAX_STORAGE_BYTES = 64 * 1024;
const MAX_ENTRIES = 32;
const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(text: string): number {
  return textEncoder ? textEncoder.encode(text).byteLength : text.length * 2;
}

interface MobileBootstrapRecord {
  updatedAt: number;
  labels: Record<string, string>;
}

interface MobileBootstrapEnvelope {
  v: typeof PROTOCOL_VERSION;
  entries: Record<string, MobileBootstrapRecord>;
}

function makeKey(hostId: string, engine: string, slot?: string): string {
  return `${hostId}\0v${PROTOCOL_VERSION}\0${engine}\0${slot ?? ''}`;
}

function readEnvelope(): MobileBootstrapEnvelope {
  try {
    if (typeof localStorage === 'undefined') return { v: PROTOCOL_VERSION, entries: {} };
    const raw = localStorage.getItem(MOBILE_BOOTSTRAP_DISPLAY_KEY);
    if (!raw || utf8ByteLength(raw) > MAX_STORAGE_BYTES) return { v: PROTOCOL_VERSION, entries: {} };
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed as MobileBootstrapEnvelope).v === PROTOCOL_VERSION &&
      (parsed as MobileBootstrapEnvelope).entries &&
      typeof (parsed as MobileBootstrapEnvelope).entries === 'object'
    ) {
      return { v: PROTOCOL_VERSION, entries: { ...(parsed as MobileBootstrapEnvelope).entries } };
    }
  } catch {
    /* 损坏或无存储权限静默回落空表 */
  }
  return { v: PROTOCOL_VERSION, entries: {} };
}

export function readMobileBootstrapDisplayLabels(
  hostId: string | undefined,
  engine: string | undefined,
  slot?: string,
): Record<string, string> | undefined {
  if (!hostId || !engine) return undefined;
  const env = readEnvelope();
  const hit = env.entries[makeKey(hostId, engine, slot)];
  return hit && hit.labels && Object.keys(hit.labels).length > 0 ? hit.labels : undefined;
}

export function recordMobileBootstrapDisplayLabels(
  hostId: string | undefined,
  engine: string | undefined,
  slot: string | undefined,
  labels: Readonly<Record<string, string>> | undefined,
): void {
  if (!hostId || !engine || !labels) return;
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels)) {
    if (typeof v === 'string' && v.trim()) clean[k] = v;
  }
  if (Object.keys(clean).length === 0) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const env = readEnvelope();
    const key = makeKey(hostId, engine, slot);
    env.entries[key] = { updatedAt: Date.now(), labels: clean };
    const keys = Object.keys(env.entries);
    if (keys.length > MAX_ENTRIES) {
      keys
        .sort((a, b) => (env.entries[a]?.updatedAt ?? 0) - (env.entries[b]?.updatedAt ?? 0))
        .slice(0, keys.length - MAX_ENTRIES)
        .forEach((oldKey) => {
          delete env.entries[oldKey];
        });
    }
    const serialized = JSON.stringify(env);
    if (utf8ByteLength(serialized) <= MAX_STORAGE_BYTES) {
      localStorage.setItem(MOBILE_BOOTSTRAP_DISPLAY_KEY, serialized);
    }
  } catch {
    /* 隐私模式 / 配额满静默跳过 */
  }
}
