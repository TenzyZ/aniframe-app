import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nativeRecoveryCheckpoint = vi.fn(async () => ({}));
const invoke = vi.fn(async () => undefined);

vi.mock('../../utils/nativeEngineBridge', () => ({
  isNativeCanvasActive: () => true,
  nativeRecoveryCheckpoint: (...args: unknown[]) => (nativeRecoveryCheckpoint as any)(...args),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => (invoke as any)(...args) }));

describe('recovery checkpoints for agent edits', () => {
  const g = globalThis as any;
  let hadWindow = false;

  beforeEach(() => {
    hadWindow = 'window' in g;
    if (!hadWindow) g.window = {};
    g.window.__TAURI_INTERNALS__ = {};
    nativeRecoveryCheckpoint.mockClear();
    invoke.mockClear();
  });

  afterEach(() => {
    delete g.window.__TAURI_INTERNALS__;
    if (!hadWindow) delete g.window;
  });

  it('checkpoints the shared document on request without touching the project file', async () => {
    const { recoveryService } = await import('../recoveryService');
    await recoveryService.initSession('doc-a', () => null);
    recoveryService.setDrawingActive(false);

    // Nothing to protect yet.
    expect(await recoveryService.checkpointIfSafe('doc-a')).toBe(false);
    expect(nativeRecoveryCheckpoint).not.toHaveBeenCalled();

    recoveryService.notifyExternalEdit('doc-a');
    // Never for a document the recovery session is not tracking.
    expect(await recoveryService.checkpointIfSafe('doc-b')).toBe(false);

    // Not while the artist is drawing.
    recoveryService.setDrawingActive(true);
    expect(await recoveryService.checkpointIfSafe('doc-a')).toBe(false);
    recoveryService.setDrawingActive(false);

    expect(await recoveryService.checkpointIfSafe('doc-a')).toBe(true);
    expect(nativeRecoveryCheckpoint).toHaveBeenCalledTimes(1);
    expect((nativeRecoveryCheckpoint.mock.calls[0] as unknown[])[0]).toBe('doc-a');
    // A checkpoint is not a save: the recovery session is not closed.
    expect(invoke).not.toHaveBeenCalledWith('recovery_close_session', expect.anything());

    // Already up to date.
    expect(await recoveryService.checkpointIfSafe('doc-a')).toBe(false);
    expect(nativeRecoveryCheckpoint).toHaveBeenCalledTimes(1);
  });

  it('ignores agent edits for a document it is not tracking', async () => {
    const { recoveryService } = await import('../recoveryService');
    await recoveryService.initSession('doc-a', () => null);
    recoveryService.notifyExternalEdit('doc-b');
    expect(await recoveryService.checkpointIfSafe('doc-a')).toBe(false);
  });
});
