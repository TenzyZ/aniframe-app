/** Editor side of `services/mcp/tools/layerEffects.ts`. */
import type { LayerItem } from '../../types/editor';
import {
  addNativeLayer,
  addNativeLayerMask,
  getHistorySnapshotEntries,
  ingestNativeDirtyRect,
  nativeGetHistory,
  nativeSelectionFillColor,
  readNativeLayerBoundsRgba,
  readNativeLayerMaskRgba,
  removeNativeLayerMask,
  syncNativeLayers,
  updateNativeLayer,
  type NativeLayerPropsPatch,
} from '../../utils/nativeEngineBridge';
import { useDocumentStore } from '../../stores';
import { t } from '../../i18n';
import { ADJUSTMENT_NAME_TEMPLATES } from '../../utils/adjustmentLayer';
import { nextNumberedName } from '../../utils/layerNames';
import { finishMask, rasterizePolygon } from '../../utils/regionMask';
import type { LayerEffectsAdapter, McpMaskRegion } from '../../services/mcp/tools/layerEffects';
import { newLayerBase, placeAbove, type AdapterKit } from './adapterKit';

/** Changes layer properties in the engine and the panel, as one undo step. */
export async function patchLayer(kit: AdapterKit, docId: string, layerId: string, patch: Partial<LayerItem>, label: string) {
  kit.ensureActive(docId);
  kit.requireResult(
    await updateNativeLayer(docId, layerId, {
      ...(patch as NativeLayerPropsPatch),
      recordHistory: true,
      historyLabel: t(label),
    }),
    'The layer could not be updated.'
  );
  kit.ensureActive(docId);
  kit.setLayers(kit.props().layersRef.current.map((l) => (l.id === layerId ? { ...l, ...patch } : l)));
}

export function createLayerEffectsAdapter(
  kit: AdapterKit,
  /** Taken when an edit starts; the check throws once the artist has turned access off since. */
  accessCheck: () => () => void = () => () => {}
): LayerEffectsAdapter {
  const insert = async (docId: string, layer: LayerItem, index: number) => {
    kit.requireResult(await addNativeLayer(docId, layer, index, true), 'The layer could not be created.');
    kit.ensureActive(docId);
    const next = [...kit.props().layersRef.current];
    if (!next.some((l) => l.id === layer.id)) next.splice(index, 0, layer);
    kit.setLayers(next);
    kit.props().setActiveLayerId(layer.id);
  };

  /** How much of each document pixel the region covers. */
  const coverage = async (docId: string, layerId: string, region: McpMaskRegion): Promise<Uint8Array> => {
    const { width, height } = useDocumentStore.getState().dimensions;
    let mask: Uint8Array;
    if (region.shape === 'layer_pixels') {
      const painted = kit.requireResult(
        await readNativeLayerBoundsRgba(layerId, docId),
        'Nothing is painted on this layer, so layer_pixels covers nothing.'
      );
      mask = new Uint8Array(width * height);
      const fromX = Math.max(0, -painted.x);
      const toX = Math.min(painted.width, width - painted.x);
      for (let y = Math.max(0, -painted.y); y < Math.min(painted.height, height - painted.y); y++) {
        for (let x = fromX; x < toX; x++) {
          mask[(y + painted.y) * width + x + painted.x] = painted.rgba[(y * painted.width + x) * 4 + 3];
        }
      }
    } else {
      const points: Array<[number, number]> = region.shape === 'polygon'
        ? region.points
        : [
            [region.x, region.y],
            [region.x + region.width, region.y],
            [region.x + region.width, region.y + region.height],
            [region.x, region.y + region.height],
          ];
      mask = rasterizePolygon(points, width, height);
    }
    return finishMask(mask, width, height, region.feather, region.invert);
  };

  const writeMask = async (
    docId: string,
    layerId: string,
    rect: { x: number; y: number; width: number; height: number },
    bytes: Uint8Array,
    label: string
  ) => {
    kit.ensureActive(docId);
    kit.requireResult(
      await ingestNativeDirtyRect({
        docId, layerId, ...rect, bytes, isMask: true, recordHistory: true, actionType: 'layer', label: t(label),
      }),
      'The mask could not be painted.'
    );
  };

  const setMaskFields = (layerId: string, fields: Partial<LayerItem>) => {
    kit.setLayers(kit.props().layersRef.current.map((l) => (l.id === layerId ? { ...l, ...fields } : l)));
  };

  return {
    patchLayer: (docId, layerId, patch, label) => patchLayer(kit, docId, layerId, patch, label),

    async addAdjustmentLayer(docId, request) {
      kit.ensureActive(docId);
      const layers = kit.props().layersRef.current;
      const { index, parentId } = placeAbove(layers, request.aboveLayerId);
      const layer: LayerItem = {
        id: kit.newAgentLayerId(),
        name: request.name ?? nextNumberedName(layers, ADJUSTMENT_NAME_TEMPLATES[request.data.type]),
        type: 'adjustment',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        collapsed: false,
        parentId,
        clipped: request.clipped,
        adjustmentData: request.data,
      };
      await insert(docId, layer, index);
      return { layerId: layer.id };
    },

    async addToneLayer(docId, request) {
      kit.ensureActive(docId);
      const layers = kit.props().layersRef.current;
      const { index, parentId } = placeAbove(layers, request.aboveLayerId);
      const layer: LayerItem = {
        ...newLayerBase(),
        ...request.tone,
        id: kit.newAgentLayerId(),
        name: request.name ?? nextNumberedName(layers, 'Tone {n}'),
        type: 'raster',
        parentId,
      };
      await insert(docId, layer, index);
      // The creation step, named now: whatever the artist does next is not the agent's to undo.
      const history = await nativeGetHistory(docId);
      const created = getHistorySnapshotEntries(history)[history?.index ?? -1];
      try {
        await kit.withRegion(docId, layer.id, request.region, async () =>
          kit.requireResult(
            await nativeSelectionFillColor({ docId, layerId: layer.id, color: '#000000' }),
            'The tone area could not be filled.'
          )
        );
      } catch (err) {
        // An empty tone layer is of no use: take its creation back.
        if (history && created) {
          await kit.props()
            .jumpToHistoryIndex(history.index - 1, { docId, entryId: created.id, index: history.index })
            .catch(() => {
              throw new Error(
                `${err instanceof Error ? err.message : String(err)} The empty tone layer "${layer.name}" stays, because the document changed or the artist is drawing. Read canvas_state again.`
              );
            });
        }
        throw err;
      }
      return { layerId: layer.id };
    },

    async addMask(docId, layerId, region) {
      kit.ensureActive(docId);
      const allowed = accessCheck();
      // Worked out first, so a region that covers nothing changes nothing.
      const shown = region ? await coverage(docId, layerId, region) : null;
      allowed();
      kit.requireResult(await addNativeLayerMask(docId, layerId, 255, true), 'The mask could not be added.');
      kit.ensureActive(docId);
      setMaskFields(layerId, { hasMask: true, maskEnabled: true, maskLinked: true, maskVersion: 1 });
      if (shown) {
        const { width, height } = useDocumentStore.getState().dimensions;
        await writeMask(docId, layerId, { x: 0, y: 0, width, height }, shown, 'Add Layer Mask');
      }
    },

    async paintMask(docId, layerId, region, show) {
      kit.ensureActive(docId);
      const allowed = accessCheck();
      const area = await coverage(docId, layerId, region);
      const mask = kit.requireResult(await readNativeLayerMaskRgba(layerId, docId), 'The mask could not be read.');
      const next = new Uint8Array(area.length);
      let left = mask.width;
      let top = mask.height;
      let right = -1;
      let bottom = -1;
      for (let i = 0; i < area.length; i++) {
        const old = mask.rgba[i * 4];
        next[i] = show ? Math.max(old, area[i]) : Math.min(old, 255 - area[i]);
        if (next[i] === old) continue;
        const x = i % mask.width;
        const y = (i - x) / mask.width;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
      if (right < 0) return { modified: false };
      const rect = { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
      const bytes = new Uint8Array(rect.width * rect.height);
      for (let y = 0; y < rect.height; y++) {
        const start = (top + y) * mask.width + left;
        bytes.set(next.subarray(start, start + rect.width), y * rect.width);
      }
      allowed();
      await writeMask(docId, layerId, rect, bytes, 'Edit Layer Mask');
      return { modified: true };
    },

    async removeMask(docId, layerId) {
      kit.ensureActive(docId);
      kit.requireResult(await removeNativeLayerMask(docId, layerId, false, true), 'The mask could not be removed.');
      kit.ensureActive(docId);
      setMaskFields(layerId, {
        hasMask: undefined, maskCanvas: undefined, maskEnabled: undefined, maskLinked: undefined,
        maskThumbnailUrl: undefined, maskVersion: undefined,
      });
    },

    async rasterizeLayer(docId, layerId) {
      kit.ensureActive(docId);
      // The pixels are already in the engine; only the words or vectors go.
      const next = kit.props().layersRef.current.map((l) => {
        if (l.id !== layerId) return l;
        const { textData: _text, vectorStrokes: _strokes, ...rest } = l;
        return { ...rest, type: 'raster' as const };
      });
      kit.requireResult(
        await syncNativeLayers(docId, next, kit.liveActiveLayerId(), { recordHistory: true, historyLabel: t('Rasterize Layer') }),
        'The layer could not be rasterized.'
      );
      kit.ensureActive(docId);
      kit.setLayers(next);
    },
  };
}
