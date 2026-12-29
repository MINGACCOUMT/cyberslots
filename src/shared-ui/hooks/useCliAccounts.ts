import { useEffect, useRef, useState } from 'react';
import { cliProfileEngine, type CliAccountRequest, type CliAccountsSnapshot } from '@shared/cliAccounts';

export function useCliAccounts(name: string, invoke: (req: CliAccountRequest) => Promise<CliAccountsSnapshot>) {
  const engine = cliProfileEngine(name);
  const [snapshot, setSnapshot] = useState<CliAccountsSnapshot>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [armed, setArmed] = useState<string>();
  const seq = useRef(0);
  useEffect(() => {
    void run('list');
    const sync = () => { void run('list'); };
    window.addEventListener('cli:accounts-updated', sync);
    const offIpc = (window as { cyberslots?: { onCliAccountsUpdated?: (fn: () => void) => () => void } })
      .cyberslots?.onCliAccountsUpdated?.(sync);
    return () => {
      seq.current++;
      window.removeEventListener('cli:accounts-updated', sync);
      offIpc?.();
    };
  }, [engine]);
  async function run(action: CliAccountRequest['action'], id?: string) {
    if (!engine) return;
    if (action === 'remove' && id !== armed) {
      setArmed(id);
      return;
    }
    const generation = ++seq.current;
    setBusy(true);
    setError(false);
    setArmed(undefined);
    try {
      const next = await invoke({ engine, action, id });
      if (!Array.isArray(next?.rows)) throw new Error('invalid_snapshot');
      if (generation === seq.current) setSnapshot(next);
    } catch {
      if (generation === seq.current) setError(true);
    } finally {
      if (generation === seq.current) setBusy(false);
    }
  }
  return { enabled: !!engine, snapshot, busy, error, armed, run };
}
