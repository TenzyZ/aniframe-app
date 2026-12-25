import { expect, it, vi } from 'vitest';
import { createAdapterKit, type McpEditorBridgeProps } from '../../../hooks/mcp/adapterKit';
import { createDefaultAnimationTimeline } from '../../../utils/animationEngine';
import { runAtomicBatch, type PaintTransaction } from '../batchTransaction';
import { paintTarget } from '../celTargeting';
import { computeMcpRevision } from '../mcpDispatcher';
import type { McpRegion } from '../mcpToolKit';
import { editor, layer } from './layerToolsFixture';

vi.mock('../../../stores', () => ({
  useDocumentStore: { getState: () => ({ activeDocumentId: 'doc-1' }) },
}));
vi.mock('../../../utils/nativeEngineBridge', () => ({
  nativeSelectRect: vi.fn(async () => ({ active: true })),
  nativeDeselect: vi.fn(async () => {}),
}));

it('does not activate a cel for a rectangle selection that uses document coordinates', async () => {
  const setActiveLayerId = vi.fn();
  const kit = createAdapterKit({ current: {
    activeLayerId: 'shown', layersSessionId: 'doc-1', setActiveLayerId,
  } as unknown as McpEditorBridgeProps });
  const region: McpRegion = {
    shape: 'rectangle', x: 1, y: 2, width: 5, height: 6, expand: 0, feather: 0, invert: false,
  };
  await expect(kit.withRegion('doc-1', 'held', region, async () => 'painted')).resolves.toBe('painted');
  expect(setActiveLayerId).not.toHaveBeenCalled();
});

it('draws into an unshown held cel without following or moving the playhead', async () => {
  const e = editor([layer('shown'), layer('held')], {
    timeline: { ...createDefaultAnimationTimeline(), fps: 24, totalFrames: 3, currentFrame: 0, cels: { 0: 'shown', 1: 'held', 2: 'held' } },
  });
  const commit = vi.fn(async (_transaction: PaintTransaction) => ({
    modified: true, entryId: 'agent', changedLayerIds: ['held'],
  }));
  await runAtomicBatch([{
    tool: 'fill_polygon',
    arguments: { layerId: 'held', points: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }] },
  }], {
    ctx: { sessionId: 's1', requestId: 'q1', docId: 'doc-1' }, adapter: e.adapter,
    expectedRevision: await e.revision(), revision: computeMcpRevision,
    historyKey: await e.adapter.getHistoryKey('doc-1'), assertAccess: vi.fn(), prepareStrokes: vi.fn(), commit,
  });
  expect(commit.mock.calls[0][0].operations[0].params.layerId).toBe('held');
  expect(paintTarget(e.adapter, e.snapshot, 'held').frame).toBe(1);
  expect(e.snapshot.activeLayerId).toBe('shown');
  expect(e.snapshot.timeline?.currentFrame).toBe(0);
});

it('keeps an explicit target when the artist scrubs and selects a different layer mid-call', async () => {
  const e = editor([layer('shown'), layer('held'), layer('third')], {
    timeline: { ...createDefaultAnimationTimeline(), currentFrame: 0, cels: { 0: 'shown', 1: 'held', 2: 'third' } },
  });
  const before = await e.revision();
  e.snapshot.timeline!.currentFrame = 2;
  e.snapshot.activeLayerId = 'third';
  expect(await e.revision()).toBe(before);
  expect(paintTarget(e.adapter, e.snapshot, 'held').layer.id).toBe('held');
  expect(e.snapshot.activeLayerId).toBe('third');
  expect(e.snapshot.timeline?.currentFrame).toBe(2);
});

it.each([
  { locked: true }, { visible: false }, { isToneLayer: true }, { parentId: 'locked-folder' },
] as const)('does not bypass layer protections for an unshown cel: %o', (extra) => {
  const e = editor([layer('shown'), layer('held', extra), layer('locked-folder', { type: 'folder', locked: true })], {
    timeline: { ...createDefaultAnimationTimeline(), currentFrame: 0, cels: { 0: 'shown', 1: 'held' } },
  });
  expect(() => paintTarget(e.adapter, e.snapshot, 'held')).toThrow(/locked|hidden|tone/);
});
