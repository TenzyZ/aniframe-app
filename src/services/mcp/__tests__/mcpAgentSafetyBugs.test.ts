import { describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { MCP_LIMITS } from '../mcpSchema';

const stroke = { color: '#112233', size: 4, points: [{ x: 1, y: 2 }, { x: 10, y: 20 }] };

const layer = (id: string): LayerItem =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, collapsed: false, parentId: null }) as LayerItem;

/** An editor with a history of one entry per stroke. */
function editor(docId: string, timeline: AnimationTimeline | null = null) {
  const entries = ['open'];
  let index = 0;
  const snapshot: McpEditorSnapshot = {
    docId, name: 'Test', width: 800, height: 600, colorMode: 'color',
    layers: [layer('ink'), layer('a'), layer('b')], activeLayerId: 'ink', timeline,
  };
  const drawStrokes = vi.fn(async () => {
    entries.splice(index + 1, Infinity, `entry-${entries.length}`);
    index = entries.length - 1;
    return { modified: true };
  });
  const adapter = {
    getActiveDocId: () => docId,
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${index}:${entries[index]}:${entries.length}`,
    getHistoryPosition: async (_doc: string, id: string) => (entries.includes(id) ? entries.indexOf(id) : null),
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: () => true,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    resolveBrush: vi.fn(async () => null),
    drawStrokes,
    setTimeline: vi.fn(async () => {}),
    undoTo: vi.fn(async (_doc: string, to: number) => void (index = to)),
    afterAgentEdit: vi.fn(),
    groups: {},
  } as unknown as McpEditorAdapter;
  const call = async (name: string, args: Record<string, unknown>, clientId?: string, isRevoked?: () => boolean) =>
    dispatchMcpTool(
      { sessionId: 's', requestId: 'q', docId, clientId },
      name,
      { expectedRevision: computeMcpRevision(snapshot, await adapter.getHistoryKey(docId)), ...args },
      adapter,
      { isRevoked }
    );
  return { adapter, call, drawStrokes, position: () => index };
}

const draw = { layerId: 'ink', strokes: [stroke] };

const animation = (cels: Record<number, string>): AnimationTimeline => ({
  fps: 12, totalFrames: MCP_LIMITS.maxFrames, currentFrame: 0, cels, isPlaying: false, loop: true,
  onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000', nextTint: '#fff', opacity: 0.3 },
});
const span = (id: string, from: number, to: number) =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, id]));

describe('undo guard', () => {
  it('hands the editor the history tip it verified, not the target', async () => {
    const h = editor('guard');
    await h.call('draw_strokes', draw);
    await h.call('agent_undo', {});
    expect(h.adapter.undoTo).toHaveBeenCalledWith('guard', 0, { docId: 'guard', entryId: 'entry-1', index: 1 });
  });
});

describe('several agents', () => {
  it('never lets one agent undo another\'s work', async () => {
    const h = editor('clients');
    await h.call('draw_strokes', draw, 'agent-a');
    expect((await h.call('agent_undo', {}, 'agent-b')).isError).toBe(true);
    expect(h.position()).toBe(1);
    expect((await h.call('agent_undo', {}, 'agent-a')).isError).toBeFalsy();
    expect(h.position()).toBe(0);
  });
});

describe('access turned off', () => {
  it('stops a batch before its next step', async () => {
    const h = editor('revoke-batch');
    let revoked = false;
    const commit = h.drawStrokes.getMockImplementation()!;
    h.drawStrokes.mockImplementation(async () => {
      revoked = true;
      return commit();
    });
    const step = { tool: 'draw_strokes', arguments: draw };
    const res = await h.call('batch_edit', { atomic: false, steps: [step, step, step] }, undefined, () => revoked);
    expect(res.isError).toBe(true);
    expect(h.drawStrokes).toHaveBeenCalledTimes(1);
  });

  it('leaves nothing of a paint batch when it goes off while the steps are prepared', async () => {
    const h = editor('revoke-atomic');
    let revoked = false;
    vi.mocked(h.adapter.resolveBrush).mockImplementation(async () => {
      revoked = true;
      return { name: 'x', config: {}, tips: [] };
    });
    const paintTransaction = vi.fn();
    h.adapter.paintTransaction = paintTransaction;
    const step = { tool: 'draw_strokes', arguments: { layerId: 'ink', strokes: [{ ...stroke, brushId: 'x' }] } };
    const res = await h.call('batch_edit', { steps: [step, step] }, undefined, () => revoked);
    expect(res.structuredContent).toMatchObject({ applied: 0, error: expect.stringContaining('turned off') });
    expect(paintTransaction).not.toHaveBeenCalled();
    expect(h.position()).toBe(0);
  });

  it('commits nothing more for a failed batch once it is off, not even taking steps back', async () => {
    const h = editor('revoke-rollback');
    let revoked = false;
    const commit = h.drawStrokes.getMockImplementation()!;
    h.drawStrokes.mockImplementation(async () => {
      revoked = true;
      return commit();
    });
    const res = await h.call(
      'batch_edit',
      { steps: [{ tool: 'draw_strokes', arguments: draw }, { tool: 'timeline_set_fps', arguments: { fps: 24 } }] },
      undefined,
      () => revoked
    );
    expect(res.structuredContent?.error).toMatch(/applied and stay: agent access was turned off/);
    expect(h.adapter.undoTo).not.toHaveBeenCalled();
    expect(h.position()).toBe(1);
  });

  it('does not start to draw when it went off while the call was being prepared', async () => {
    const h = editor('revoke-await');
    let revoked = false;
    vi.mocked(h.adapter.resolveBrush).mockImplementation(async () => {
      revoked = true;
      return { name: 'x', config: {}, tips: [] };
    });
    const res = await h.call(
      'draw_strokes',
      { layerId: 'ink', strokes: [{ ...stroke, brushId: 'x' }] },
      undefined,
      () => revoked
    );
    expect(res.isError).toBe(true);
    expect(h.drawStrokes).not.toHaveBeenCalled();
  });
});

describe('cel timing is done exactly or not at all', () => {
  it('does not shorten a hold that does not fit', async () => {
    const h = editor('hold', animation({ 0: 'a', ...span('b', 1, MCP_LIMITS.maxFrames - 10) }));
    const res = await h.call('cel_hold', { frame: 0, duration: 20 });
    expect(res.structuredContent?.error).toMatch(/longest that fits is 10 frames/);
    expect(h.adapter.setTimeline).not.toHaveBeenCalled();
  });

  it('does not move a cel to another frame than the one asked for', async () => {
    const h = editor('move', animation({ ...span('a', 0, 3), ...span('b', 4, 7) }));
    const res = await h.call('cel_move', { frame: 0, toFrame: 1 });
    expect(res.structuredContent?.error).toMatch(/frame 4 instead/);
    expect(h.adapter.setTimeline).not.toHaveBeenCalled();
    expect((await h.call('cel_move', { frame: 0, toFrame: 4 })).isError).toBeFalsy();
  });
});
