/**
 * @vitest-environment jsdom
 *
 * useMobileSideChatBarLayout — 条件挂载 callback ref 回归：
 * 首帧浮层未挂载（ref 传 null），随后卡片挂载且宽度 420px 时必须立即重测并显示 Provider。
 */
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useMobileSideChatBarLayout } from './useMobileSideChatBarLayout';
import type { SessionRuntimeView } from '../rpc/protocol';

const RUNTIME: SessionRuntimeView = {
  models: {
    current: 'trae/minimax-m4',
    available: ['trae/minimax-m4', 'qoder/ultimate'],
    labels: { 'trae/minimax-m4': 'MiniMax M4', 'qoder/ultimate': 'Ultimate' },
    providers: { 'trae/minimax-m4': 'trae', 'qoder/ultimate': 'qoder' },
    providerNames: { trae: 'Trae', qoder: 'Qoder' },
    multiProvider: true,
  },
  modes: { current: 'default', available: ['default'], planMode: false },
};

function Harness({ showCard }: { showCard: boolean }): JSX.Element {
  const layout = useMobileSideChatBarLayout({
    engine: 'omp',
    runtime: RUNTIME,
    canMutateMode: false,
    hasVoice: false,
  });
  return (
    <div data-hide-provider={String(layout.hideModelProvider)}>
      {showCard ? (
        <div
          data-card
          ref={(el) => {
            if (el) Object.defineProperty(el, 'clientWidth', { configurable: true, value: 420 });
            layout.cardRef(el);
          }}
        />
      ) : null}
    </div>
  );
}

describe('useMobileSideChatBarLayout', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('首帧卡片未挂载时隐藏 Provider；挂载宽卡片（420px）后立即测量并放行 Provider', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<Harness showCard={false} />);
      });
      expect(host.firstElementChild?.getAttribute('data-hide-provider')).toBe('true');

      await act(async () => {
        root.render(<Harness showCard={true} />);
      });
      expect(host.firstElementChild?.getAttribute('data-hide-provider')).toBe('false');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
