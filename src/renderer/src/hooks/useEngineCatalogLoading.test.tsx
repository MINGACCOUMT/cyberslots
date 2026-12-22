// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { EngineId } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useEngineCatalogLoading, type UseEngineCatalogLoadingOptions } from './useEngineCatalogLoading';

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let latest = false;
let renders = 0;

function Probe({ engine, opts }: { engine: EngineId | undefined; opts?: UseEngineCatalogLoadingOptions }) {
  renders += 1;
  latest = useEngineCatalogLoading(engine, opts);
  return <span data-loading={String(latest)} />;
}

beforeEach(() => {
  renders = 0;
  latest = false;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({
    ompCatalog: null,
    ompCatalogLoading: false,
    opencodeCatalog: null,
    opencodeCatalogLoading: false,
    dshCatalog: null,
    dshCatalogLoading: false,
    kimiCatalogLoading: false,
    piCatalogLoading: false,
    antigravityCatalogLoading: {},
    codexProviderCatalogLoading: {},
  });
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  useChatStore.setState({
    ompCatalog: null,
    ompCatalogLoading: false,
    opencodeCatalog: null,
    opencodeCatalogLoading: false,
    dshCatalog: null,
    dshCatalogLoading: false,
    kimiCatalogLoading: false,
    piCatalogLoading: false,
    antigravityCatalogLoading: {},
    codexProviderCatalogLoading: {},
  });
});

describe('useEngineCatalogLoading', () => {
  it('antigravity 严格隔离 pool / active / slot 作用域', () => {
    act(() => root!.render(<Probe engine="antigravity" opts={{ scope: 'pool' }} />));
    expect(latest).toBe(false);

    act(() => useChatStore.setState({ antigravityCatalogLoading: { active: true, 'slot:1': true } }));
    expect(latest).toBe(false);

    act(() => useChatStore.setState({ antigravityCatalogLoading: { pool: true } }));
    expect(latest).toBe(true);

    act(() => root!.render(<Probe engine="antigravity" />));
    expect(latest).toBe(false);

    act(() => useChatStore.setState({ antigravityCatalogLoading: { active: true } }));
    expect(latest).toBe(true);

    act(() => root!.render(<Probe engine="antigravity" opts={{ slot: 2 }} />));
    expect(latest).toBe(false);

    act(() => useChatStore.setState({ antigravityCatalogLoading: { 'slot:2': true } }));
    expect(latest).toBe(true);
  });

  it('codex 仅读取传入 providerId 的加载态，未传时返回 false', () => {
    act(() => root!.render(<Probe engine="codex" />));
    act(() => useChatStore.setState({ codexProviderCatalogLoading: { p1: true, p2: true } }));
    expect(latest).toBe(false);

    act(() => root!.render(<Probe engine="codex" opts={{ providerId: 'p1' }} />));
    expect(latest).toBe(true);

    act(() => useChatStore.setState({ codexProviderCatalogLoading: { p2: true } }));
    expect(latest).toBe(false);
  });

  it('treatUnloadedAsLoading 控制首帧未落地语义，且无关引擎变化不触发静态 claude 重渲染', () => {
    act(() => root!.render(<Probe engine="dsh" />));
    expect(latest).toBe(false);

    act(() => root!.render(<Probe engine="dsh" opts={{ treatUnloadedAsLoading: true }} />));
    expect(latest).toBe(true);

    act(() => root!.render(<Probe engine="claude" opts={{ treatUnloadedAsLoading: true }} />));
    const afterMount = renders;
    expect(latest).toBe(false);

    act(() => {
      useChatStore.setState({
        ompCatalogLoading: true,
        dshCatalogLoading: true,
        opencodeCatalogLoading: true,
        piCatalogLoading: true,
        antigravityCatalogLoading: { pool: true, active: true },
        codexProviderCatalogLoading: { p1: true },
      });
    });
    expect(renders).toBe(afterMount);
  });

  it('kimi 仅在 scope=pool 时订阅 kimiCatalogLoading，session 作用域保持 false 防空闪', () => {
    act(() => root!.render(<Probe engine="kimi" opts={{ scope: 'session' }} />));
    act(() => useChatStore.setState({ kimiCatalogLoading: true }));
    expect(latest).toBe(false);

    act(() => root!.render(<Probe engine="kimi" opts={{ scope: 'pool' }} />));
    expect(latest).toBe(true);
  });
});
