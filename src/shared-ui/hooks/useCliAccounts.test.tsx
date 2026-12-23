/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useCliAccounts } from './useCliAccounts';

it('leaves the native pool alone, handles a missing RPC and requires a second remove click', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const invoke = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ rows: [] });
  let api!: ReturnType<typeof useCliAccounts>;
  function Harness({ engine }: { engine: string }) {
    api = useCliAccounts(engine, invoke);
    return null;
  }
  try {
    await act(async () => root.render(<Harness engine="antigravity" />));
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => root.render(<Harness key="dsh" engine="dsh" />));
    expect(api.error).toBe(true);
    await act(() => api.run('list'));
    expect(api.error).toBe(false);
    await act(() => api.run('remove', 'slot'));
    expect(api.armed).toBe('slot');
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(() => api.run('remove', 'slot'));
    expect(invoke).toHaveBeenLastCalledWith({ engine: 'dsh', action: 'remove', id: 'slot' });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
