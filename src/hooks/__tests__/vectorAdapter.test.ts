import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../types/editor';
import { fakeKit } from './layerKitFixture';

const native = vi.hoisted(() => ({
  commitNativeVectorEdit: vi.fn(),
  subscribeNativeVectorStrokes: vi.fn(),
}));
vi.mock('../../utils/nativeEngineBridge', () => native);

import { createVectorAdapter } from '../mcp/vectorAdapter';

const ink = { id: 'ink', name: 'Ink', type: 'raster', parentId: null } as LayerItem;
const hair = { id: 'hair', name: 'Hair', type: 'vector', parentId: null, vectorStrokes: [] } as unknown as LayerItem;

beforeEach(() => vi.clearAllMocks());

describe('vector adapter', () => {
  it('commits one change and takes the document\'s strokes', async () => {
    native.commitNativeVectorEdit.mockResolvedValue({ modified: true, addedIds: ['a'], strokes: [{ id: 'a' }] });
    const { kit, layersRef, setActiveLayerId } = fakeKit([hair, ink]);
    const res = await createVectorAdapter(kit).commit('doc-1', 'hair', { add: [] }, 'Draw');
    expect(native.commitNativeVectorEdit).toHaveBeenCalledWith('doc-1', 'hair', { add: [] }, { label: 'Draw' });
    expect(res.addedIds).toEqual(['a']);
    expect(layersRef.current[0].vectorStrokes).toEqual([{ id: 'a' }]);
    expect(setActiveLayerId).not.toHaveBeenCalled();
  });

  it('adds a layer above another with its strokes, without selecting it', async () => {
    native.commitNativeVectorEdit.mockResolvedValue({ modified: true, addedIds: ['a'], strokes: [{ id: 'a' }] });
    const { kit, layersRef, setActiveLayerId } = fakeKit([hair, ink]);
    const res = await createVectorAdapter(kit).addLayer('doc-1', { name: 'Lines', aboveLayerId: 'ink' }, { add: [] }, 'Draw');
    const [docId, layerId, , options] = native.commitNativeVectorEdit.mock.calls[0];
    expect([docId, layerId]).toEqual(['doc-1', res.layerId]);
    expect(options).toMatchObject({ label: 'Draw', newLayer: { insertIndex: 1, layer: { name: 'Lines', type: 'vector' } } });
    expect(layersRef.current.map((l) => l.id)).toEqual(['hair', res.layerId, 'ink']);
    expect(layersRef.current[1].vectorStrokes).toEqual([{ id: 'a' }]);
    expect(setActiveLayerId).not.toHaveBeenCalled();
  });

  it('reports a change the document would not take', async () => {
    native.commitNativeVectorEdit.mockResolvedValue(null);
    const { kit } = fakeKit([hair]);
    await expect(createVectorAdapter(kit).commit('doc-1', 'hair', {}, 'Draw')).rejects.toThrow(/Nothing was changed/);
  });
});
