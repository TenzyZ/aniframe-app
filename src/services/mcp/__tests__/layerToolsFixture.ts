import { vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';

export function layer(id: string, extra: Partial<LayerItem> = {}): LayerItem {
  return {
    id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null, ...extra,
  } as LayerItem;
}

/** An editor in which every group method adds one history entry. */
export function editor(layers: LayerItem[], extra: Partial<McpEditorSnapshot> = {}) {
  let history = 1;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 800, height: 600, colorMode: 'color', layers, activeLayerId: layers[0]?.id ?? '',
    timeline: null, ...extra,
  };
  const commit = <T>(result: T) => vi.fn(async (..._args: unknown[]) => {
    history++;
    return result;
  });
  const effects = {
    patchLayer: commit(undefined),
    addAdjustmentLayer: commit({ layerId: 'adj-new' }),
    addToneLayer: commit({ layerId: 'tone-new' }),
    addMask: commit(undefined),
    paintMask: commit({ modified: true }),
    removeMask: commit(undefined),
    rasterizeLayer: commit(undefined),
  };
  const shapes = {
    mergeFolder: commit({ layerId: 'merged' }),
    mergeVisible: commit({ layerId: 'copy' }),
    updateText: commit(undefined),
    liquify: commit({ modified: true }),
    warp: commit({ modified: true }),
    addPanels: commit({ folderId: 'frames', layerId: 'panel-layer' }),
    setPanels: commit(undefined),
    encloseFill: commit({ modified: true }),
  };
  const undoTo = vi.fn(async (_docId: string, index: number) => {
    history = index;
  });
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${history}:e${history}`,
    getHistoryPosition: async (_docId: string, id: string) => Number(id.slice(1)),
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: (id: string) => snapshot.layers.find((l) => l.id === id)?.visible ?? false,
    getColors: () => ({ foreground: '#aa3311', background: '#ffffff', recent: [], palettes: [] }),
    afterAgentEdit: vi.fn(),
    undoTo,
    groups: { layerEffects: effects, layerShapes: shapes },
  } as unknown as McpEditorAdapter;
  const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  const call = async (name: string, args: Record<string, unknown>) =>
    dispatchMcpTool(ctx, name, { expectedRevision: await revision(), ...args }, adapter);
  const error = async (name: string, args: Record<string, unknown>) => {
    const res = await call(name, args);
    return res.isError ? String(res.structuredContent?.error) : '';
  };
  return { adapter, snapshot, effects, shapes, undoTo, call, error, revision };
}
