import type { ChildProcess } from 'node:child_process';

/**
 * Shared test double for `src/main/engine/killTree.ts#killEngineTree`.
 *
 * Why this exists: on Windows, the real `killEngineTree` calls
 * `child_process.spawn('taskkill', ...)`. Any test that mocks
 * `node:child_process.spawn` without also mocking `../killTree` will hijack
 * `taskkill`, inflate `spawn` counters, and leave fake children alive until
 * `awaitEngineTreeExit` times out.
 *
 * Keeps the exact public arity `(child, opts?)` of `killEngineTree` (Contract 204)
 * and calls `child.kill()` only while the child is still alive.
 */
export function mockKillEngineTree(child: ChildProcess, _opts?: { group?: boolean }): void {
  if (child.exitCode == null && child.signalCode == null) {
    child.kill();
  }
}
