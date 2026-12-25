import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentStateDelta } from '../../types/editor';

// Run the hook without a renderer: refs hold their value, state and effects are inert.
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useCallback: <T>(fn: T) => fn,
    useRef: <T>(current: T) => ({ current }),
    useState: <T>(init: T) => [init, () => {}],
    useEffect: () => {},
  };
});

const native = vi.hoisted(() => ({ nativePushHistoryMeta: vi.fn(), nativeJumpHistory: vi.fn() }));
vi.mock('../../utils/nativeEngineBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/nativeEngineBridge')>()),
  ...native,
}));

import { useDrawingHistory } from '../drawing/useDrawingHistory';

function makeHistory(activeSessionId: string | null, drawing = false, abort = vi.fn()) {
  const ref = <T>(current: T) => ({ current });
  return useDrawingHistory({
    activeSessionId,
    activeLayerId: 'ink',
    activeLayerLocked: false,
    dimensions: { width: 10, height: 10 },
    dimensionsRef: ref({ width: 10, height: 10 }),
    activeLayerIdRef: ref('ink'),
    colorModeRef: ref('color'),
    layersRef: ref([]),
    onUpdateLayerThumbnail: () => {},
    onUpdateMaskThumbnailRef: ref(undefined),
    isDrawingRef: ref(drawing),
    lastStrokeEndRef: ref(null),
    abortActiveStrokeRef: ref(abort),
  } as never);
}

function pushTimelineStep(activeSessionId: string | null) {
  const history = makeHistory(activeSessionId);
  const delta = { beforeAnimationTimeline: null, afterAnimationTimeline: null } as unknown as DocumentStateDelta;
  return history.pushHistoryStep('animation', 'Agent: 24 fps', null, null, 'ink', undefined, undefined, undefined, undefined, undefined, false, undefined, delta);
}

describe('guarded agent undo', () => {
  const tip = { docId: 'doc', entryId: 'agent-edit', index: 2 };
  afterEach(() => {
    vi.restoreAllMocks();
    native.nativeJumpHistory.mockReset();
  });

  it('does not abort an artist stroke that started before the queued jump', async () => {
    const abort = vi.fn();
    const history = makeHistory('doc', true, abort);
    await expect(history.jumpToHistoryIndex(1, tip)).rejects.toThrow();
    expect(abort).not.toHaveBeenCalled();
    expect(native.nativeJumpHistory).not.toHaveBeenCalled();
  });

  it('refuses to jump on a different document', async () => {
    await expect(makeHistory('other').jumpToHistoryIndex(1, tip)).rejects.toThrow();
    expect(native.nativeJumpHistory).not.toHaveBeenCalled();
  });

  it('does not report success if the artist changed the native history while queued', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    native.nativeJumpHistory.mockRejectedValueOnce(new Error('history changed'));
    await expect(makeHistory('doc').jumpToHistoryIndex(1, tip)).rejects.toThrow();
    expect(native.nativeJumpHistory).toHaveBeenCalledWith('doc', 1, tip);
  });
});

describe('timeline history steps', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    native.nativePushHistoryMeta.mockReset();
  });

  it('resolves once native history recorded the step', async () => {
    native.nativePushHistoryMeta.mockResolvedValueOnce({ entries: [], index: -1, canUndo: true, canRedo: false });
    await expect(pushTimelineStep('doc-1')).resolves.toBeUndefined();
  });

  it('rejects when native history refuses the step, and logs it once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    native.nativePushHistoryMeta.mockRejectedValueOnce(new Error('history push failed'));
    await expect(pushTimelineStep('doc-1')).rejects.toThrow('history push failed');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('rejects when there is no native history to record into', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    native.nativePushHistoryMeta.mockResolvedValueOnce(null);
    await expect(pushTimelineStep('doc-1')).rejects.toThrow(/undo history/);
    await expect(pushTimelineStep(null)).rejects.toThrow(/No document/);
  });

  it('never leaves an unhandled rejection for callers that do not wait', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unhandled = vi.fn();
    const proc = (globalThis as unknown as { process: { on: (e: string, f: () => void) => void; off: (e: string, f: () => void) => void } }).process;
    proc.on('unhandledRejection', unhandled);
    try {
      native.nativePushHistoryMeta.mockRejectedValueOnce(new Error('history push failed'));
      void pushTimelineStep('doc-1');
      void pushTimelineStep(null);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      proc.off('unhandledRejection', unhandled);
    }
  });
});
