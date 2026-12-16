// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { translate } from '../i18n';
import { useWebFreezeFrame } from './useWebFreezeFrame';
import { WebFreezeOverlay } from './WebFreezeOverlay';

const roots: Root[] = [];

function Harness({
  sessionId,
  hasView = true,
  popped = false,
  hidden,
  blocking = false,
  resetKey,
  showFallbackHint = true,
}: {
  sessionId: string;
  hasView?: boolean;
  popped?: boolean;
  hidden: boolean;
  blocking?: boolean;
  resetKey: string;
  showFallbackHint?: boolean;
}): JSX.Element {
  const { freezeSrc, capturing, hideBounds } = useWebFreezeFrame({
    sessionId,
    hasView,
    popped,
    hidden,
    blocking,
    resetKey,
  });
  return (
    <div>
      <button type="button" data-trigger-hide onClick={() => hideBounds(blocking)}>
        hide
      </button>
      <WebFreezeOverlay freezeSrc={freezeSrc} capturing={capturing} showFallbackHint={showFallbackHint} />
    </div>
  );
}

async function mount(ui: React.ReactElement): Promise<Root> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return root;
}

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  delete (window as { cyberslots?: unknown }).cyberslots;
});

describe('useWebFreezeFrame & WebFreezeOverlay', () => {
  it('renders dimmed freeze image on success and clears immediately when restored', async () => {
    let resolveFreeze!: (v: string | null) => void;
    const webFreezeFrame = vi.fn(() => new Promise<string | null>((r) => { resolveFreeze = r; }));
    const webSetBounds = vi.fn(async () => undefined);
    window.cyberslots = { webFreezeFrame, webSetBounds } as unknown as typeof window.cyberslots;

    const root = await mount(<Harness sessionId="s1" hidden={true} resetKey="s1|1|t1" />);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-trigger-hide]')!.click();
    });
    // While capturing: no premature flash of hidden hint text
    expect(document.querySelector('[data-airspace-hidden-hint]')).toBeNull();
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();

    await act(async () => {
      resolveFreeze('data:image/jpeg;base64,Zm9v');
      await Promise.resolve();
      await Promise.resolve();
    });
    const frame = document.querySelector<HTMLElement>('[data-web-freeze-frame]');
    expect(frame).not.toBeNull();
    expect(frame!.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,Zm9v');
    expect(document.querySelector('[data-airspace-hidden-hint]')).toBeNull();
    expect(webSetBounds).toHaveBeenCalledWith('s1', null);

    // Restoring visibility drops the freeze frame from DOM/memory immediately
    await act(async () => {
      root.render(<Harness sessionId="s1" hidden={false} resetKey="s1|1|t1" showFallbackHint={false} />);
    });
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();
  });

  it('falls back to airspaceHiddenHint when webFreezeFrame returns null or rejects', async () => {
    const webFreezeFrame = vi.fn(async () => null);
    const webSetBounds = vi.fn(async () => undefined);
    window.cyberslots = { webFreezeFrame, webSetBounds } as unknown as typeof window.cyberslots;

    await mount(<Harness sessionId="s1" hidden={true} resetKey="s1|1|t1" />);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-trigger-hide]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();
    const hint = document.querySelector('[data-airspace-hidden-hint]');
    expect(hint).not.toBeNull();
    expect(hint!.textContent).toContain(translate('airspaceHiddenHint'));
  });

  it('drops stale screenshot if resetKey (tab) changes or if hidden becomes false mid-flight', async () => {
    let resolveFreeze!: (v: string | null) => void;
    const webFreezeFrame = vi.fn(() => new Promise<string | null>((r) => { resolveFreeze = r; }));
    const webSetBounds = vi.fn(async () => undefined);
    window.cyberslots = { webFreezeFrame, webSetBounds } as unknown as typeof window.cyberslots;

    const root = await mount(<Harness sessionId="s1" hidden={true} resetKey="s1|1|t1" />);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-trigger-hide]')!.click();
    });

    // Switch tab while hidden before freeze completes -> stale resolution ignored
    await act(async () => {
      root.render(<Harness sessionId="s1" hidden={true} resetKey="s1|1|t2" />);
    });
    await act(async () => {
      resolveFreeze('data:image/jpeg;base64,c3RhbGU=');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();
    expect(document.querySelector('[data-airspace-hidden-hint]')).not.toBeNull();

    // Test cancelling hide mid-flight
    const webFreezeFrame2 = vi.fn(() => new Promise<string | null>((r) => { resolveFreeze = r; }));
    window.cyberslots = { webFreezeFrame: webFreezeFrame2, webSetBounds: vi.fn(async () => undefined) } as unknown as typeof window.cyberslots;
    const root2 = await mount(<Harness sessionId="s2" hidden={true} resetKey="s2|1|t1" />);
    await act(async () => {
      document.querySelectorAll<HTMLButtonElement>('[data-trigger-hide]')[1]!.click();
    });
    await act(async () => {
      root2.render(<Harness sessionId="s2" hidden={false} resetKey="s2|1|t1" showFallbackHint={false} />);
    });
    await act(async () => {
      resolveFreeze('data:image/jpeg;base64,bGF0ZQ==');
      await Promise.resolve();
    });
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();
  });
});
