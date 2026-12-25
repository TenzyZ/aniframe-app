/** Editor side of `services/mcp/tools/vector.ts`. */
import type { LayerItem } from '../../types/editor';
import { commitNativeVectorEdit, type NativeVectorEdit } from '../../utils/nativeEngineBridge';
import type { VectorAdapter } from '../../services/mcp/tools/vector';
import { applyNativeStrokes } from '../layerManager/useVectorLayerSync';
import { newLayerBase, placeAbove, type AdapterKit } from './adapterKit';

export function createVectorAdapter(kit: AdapterKit): VectorAdapter {
  const write = async (
    docId: string,
    layerId: string,
    change: NativeVectorEdit,
    options: Parameters<typeof commitNativeVectorEdit>[3]
  ) => {
    kit.ensureActive(docId);
    const result = kit.requireResult(
      await commitNativeVectorEdit(docId, layerId, change, options),
      'The strokes could not be saved. Nothing was changed.'
    );
    kit.ensureActive(docId);
    return result;
  };

  return {
    async commit(docId, layerId, change, label) {
      const result = await write(docId, layerId, change, { label });
      // The next call reads this list, so it does not wait for the change event.
      kit.setLayers(applyNativeStrokes(kit.props().layersRef.current, [{ layerId, strokes: result.strokes }]));
      return { addedIds: result.addedIds };
    },

    async addLayer(docId, { name, aboveLayerId }, change, label) {
      const layerId = kit.newAgentLayerId();
      const { index, parentId } = placeAbove(kit.props().layersRef.current, aboveLayerId);
      const layer: LayerItem = { ...newLayerBase(), id: layerId, name, type: 'vector', parentId };
      const result = await write(docId, layerId, change, { label, newLayer: { layer, insertIndex: index } });
      const layers = kit.props().layersRef.current;
      kit.setLayers([
        ...layers.slice(0, index),
        { ...layer, vectorStrokes: result.strokes },
        ...layers.slice(index),
      ]);
      return { layerId, addedIds: result.addedIds };
    },
  };
}
