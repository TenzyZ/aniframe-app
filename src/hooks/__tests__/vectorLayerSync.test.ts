import { describe, expect, it } from 'vitest';
import type { LayerItem, VectorStroke } from '../../types/editor';
import { applyNativeStrokes, changedStrokeLayers } from '../layerManager/useVectorLayerSync';

const stroke = (id: string) => ({ id }) as VectorStroke;
const layer = (id: string, type: LayerItem['type'], vectorStrokes?: VectorStroke[]) =>
  ({ id, type, name: id, vectorStrokes }) as LayerItem;

describe('the layer list follows the document\'s strokes', () => {
  it('takes the native list for the layers it names and leaves the rest', () => {
    const layers = [layer('v', 'vector', [stroke('a')]), layer('other', 'raster')];
    const next = applyNativeStrokes(layers, [{ layerId: 'v', strokes: [stroke('a'), stroke('b')] }]);
    expect(next[0].vectorStrokes).toHaveLength(2);
    expect(next[1]).toBe(layers[1]);
    expect(layers[0].vectorStrokes).toHaveLength(1);
    expect(applyNativeStrokes(layers, [{ layerId: 'gone', strokes: [] }])).toBe(layers);
  });

  it('reports the layers whose strokes have to be journaled for recovery', () => {
    const seen = new Map<string, VectorStroke[] | undefined>();
    const list = [stroke('a')];
    const first = [layer('v', 'vector', list), layer('empty', 'vector')];
    expect(changedStrokeLayers(seen, 'doc', first).map((l) => l.id)).toEqual(['v']);
    expect(changedStrokeLayers(seen, 'doc', [{ ...first[0], name: 'renamed' }, first[1]])).toEqual([]);
    // Undo back to nothing is a change too.
    expect(changedStrokeLayers(seen, 'doc', [layer('v', 'vector'), first[1]]).map((l) => l.id)).toEqual(['v']);
    // Another document's layers are tracked apart.
    expect(changedStrokeLayers(seen, 'doc-2', first).map((l) => l.id)).toEqual(['v']);
    expect([...seen.keys()]).toEqual(['doc-2/v']);
    changedStrokeLayers(seen, 'doc-2', []);
    expect(seen.size).toBe(0);
  });
});
