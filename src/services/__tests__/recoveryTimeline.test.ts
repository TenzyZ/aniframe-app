import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDocumentStore } from '../../stores/useDocumentStore';
import type { AnimationTimeline } from '../../types/editor';

const nativeRecoveryCheckpoint = vi.fn(async () => ({}));
const invoke = vi.fn(async (..._args: unknown[]) => undefined);

vi.mock('../../utils/nativeEngineBridge', () => ({
  isNativeCanvasActive: () => true,
  nativeRecoveryCheckpoint: (...args: unknown[]) => (nativeRecoveryCheckpoint as any)(...args),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => (invoke as any)(...args) }));

const TIMELINE_ENTRY = '4';

const timeline = (cels: Record<number, string>, extra: Partial<AnimationTimeline> = {}): AnimationTimeline => ({
  fps: 12,
  totalFrames: 48,
  currentFrame: 0,
  cels,
  onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000000', nextTint: '#ffffff', opacity: 0.3 },
  isPlaying: false,
  loop: true,
  ...extra,
});

const show = (docId: string, animation: AnimationTimeline) =>
  useDocumentStore.setState({
    activeDocumentId: docId,
    animationTimeline: animation,
    documents: [{ id: docId, animation } as never],
  });

/** Timeline frames appended to a session's write-ahead log. */
const journaled = (sessionId: string) =>
  invoke.mock.calls
    .filter((call) => {
      const headers = (call[2] as { headers?: Record<string, string> } | undefined)?.headers;
      return call[0] === 'recovery_append_wal_entry' && headers?.['x-session-id'] === sessionId && headers['x-entry-type'] === TIMELINE_ENTRY;
    })
    .map((call) => JSON.parse(new TextDecoder().decode(call[1] as Uint8Array)) as AnimationTimeline);

describe('crash recovery of animation timing', () => {
  const g = globalThis as any;
  let hadWindow = false;
  let session = 0;

  const open = async () => {
    const { recoveryService } = await import('../recoveryService');
    const id = `doc-timing-${++session}`;
    show(id, timeline({ 0: 'cel-a' }));
    await recoveryService.initSession(id, () => null);
    recoveryService.setDrawingActive(false);
    return { recoveryService, id };
  };

  beforeEach(() => {
    hadWindow = 'window' in g;
    if (!hadWindow) g.window = {};
    g.window.__TAURI_INTERNALS__ = {};
    nativeRecoveryCheckpoint.mockClear();
    invoke.mockClear();
  });

  afterEach(async () => {
    const { recoveryService } = await import('../recoveryService');
    await recoveryService.closeSession(`doc-timing-${session}`);
    vi.useRealTimers();
    delete g.window.__TAURI_INTERNALS__;
    if (!hadWindow) delete g.window;
  });

  it('journals each timing change at once, without waiting for a checkpoint', async () => {
    const { id } = await open();

    show(id, timeline({ 0: 'cel-a', 6: 'cel-b' }));
    show(id, timeline({ 0: 'cel-a', 6: 'cel-b', 12: 'cel-c' }));

    await vi.waitFor(() => expect(journaled(id).slice(-1)[0]?.cels).toEqual({ 0: 'cel-a', 6: 'cel-b', 12: 'cel-c' }));
  });

  it('does not journal the playhead moving, nor another tab', async () => {
    const { id } = await open();
    await vi.waitFor(() => expect(journaled(id)).toHaveLength(1));

    show(id, timeline({ 0: 'cel-a' }, { currentFrame: 9, isPlaying: true }));
    show('doc-other', timeline({ 0: 'cel-z' }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(journaled(id)).toHaveLength(1);
    expect(journaled('doc-other')).toHaveLength(0);
  });

  it('journals a second track with its timing once while scrubbing', async () => {
    const { id } = await open();
    const tracks = [{ id: 'mouth', name: 'Mouth', cels: { 1: 'shut', 3: 'open' } }];
    show(id, timeline({ 0: 'cel-a' }, { tracks, activeTrackId: 'mouth' }));
    await vi.waitFor(() => expect(journaled(id).slice(-1)[0]).toMatchObject({ tracks, activeTrackId: 'mouth' }));
    const count = journaled(id).length;
    for (let currentFrame = 1; currentFrame < 24; currentFrame++) {
      show(id, timeline({ 0: 'cel-a' }, { tracks, activeTrackId: 'mouth', currentFrame, isPlaying: true }));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(journaled(id)).toHaveLength(count);
  });

  it('journals an undone timing change and a timeline turned off', async () => {
    const { id } = await open();
    show(id, timeline({ 0: 'cel-a', 6: 'cel-b' }));
    show(id, timeline({ 0: 'cel-a' }));
    await vi.waitFor(() =>
      expect(journaled(id).map((t) => Object.values(t.cels))).toEqual([['cel-a'], ['cel-a', 'cel-b'], ['cel-a']])
    );

    useDocumentStore.setState({ activeDocumentId: id, animationTimeline: null, documents: [{ id, animation: null } as never] });
    await vi.waitFor(() => expect(journaled(id).slice(-1)[0]).toMatchObject({ disabled: true, cels: {} }));
  });

  it('records the timing again when the artist comes back from another tab', async () => {
    const { recoveryService, id } = await open();
    show('doc-second', timeline({ 0: 'cel-z' }));
    await recoveryService.initSession('doc-second', () => null);
    show(id, timeline({ 0: 'cel-a', 6: 'cel-b' }));
    await recoveryService.initSession(id, () => null);

    await vi.waitFor(() => expect(journaled(id).slice(-1)[0]?.cels).toEqual({ 0: 'cel-a', 6: 'cel-b' }));
    expect(journaled('doc-second').map((t) => t.cels)).toEqual([{ 0: 'cel-z' }]);
    await recoveryService.closeSession('doc-second');
  });

  it('still checkpoints while an agent edits without pause', async () => {
    const { recoveryService, id } = await open();
    vi.useFakeTimers();

    for (let i = 0; i < 24; i++) {
      recoveryService.notifyExternalEdit(id);
      await vi.advanceTimersByTimeAsync(5_000);
    }

    expect(nativeRecoveryCheckpoint.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
