/** Editor side of `services/mcp/tools/layerShapes.ts`. */
import type { ComicFrame, LayerItem, TextLayerData } from '../../types/editor';
import {
  fromNativeLayerNodeMeta,
  mergeNativeFolder,
  mergeNativeVisibleToNewLayer,
  nativeEncloseFillDoc,
  nativeLiquifyBegin,
  nativeLiquifyCancel,
  nativeLiquifyCommit,
  nativeLiquifyStepGpu,
  nativePaintUnfilledDoc,
  nativeTransformBegin,
  nativeTransformCancel,
  nativeTransformCommit,
  nativeTransformUpdate,
  syncNativeLayers,
} from '../../utils/nativeEngineBridge';
import { useDocumentStore, useToolStore } from '../../stores';
import { t } from '../../i18n';
import {
  MANGA_GUTTER_HORIZONTAL_MM,
  MANGA_GUTTER_VERTICAL_MM,
  createRectFrame,
  mmToPixels,
} from '../../utils/frameEngine';
import { nextNumberedName, textLayerName } from '../../utils/layerNames';
import { panelBounds } from '../../utils/panelBounds';
import { normalizeTextSettings } from '../../utils/textSettings';
import { textReplacements } from '../../utils/vectorLayerRenderer';
import { computeMergeFolderLayers } from '../layerManager/layerTreeOps';
import type { LayerShapesAdapter } from '../../services/mcp/tools/layerShapes';
import { newLayerBase, placeAbove, type AdapterKit } from './adapterKit';
import { patchLayer } from './layerEffectsAdapter';

export function createLayerShapesAdapter(
  kit: AdapterKit,
  /** Taken when an edit starts; the check throws once the artist has turned access off since. */
  accessCheck: () => () => void = () => () => {}
): LayerShapesAdapter {
  return {
    async mergeFolder(docId, folderId) {
      kit.ensureActive(docId);
      const layerId = kit.newAgentLayerId();
      const plan = kit.requireResult(
        computeMergeFolderLayers(kit.props().layersRef.current, folderId, layerId),
        'The folder could not be merged.'
      );
      kit.requireResult(await mergeNativeFolder(docId, folderId, layerId), 'The folder could not be merged.');
      kit.ensureActive(docId);
      kit.setLayers(plan.nextLayers);
      kit.props().setActiveLayerId(layerId);
      return { layerId };
    },

    async mergeVisible(docId, name) {
      kit.ensureActive(docId);
      const layerId = kit.newAgentLayerId();
      const snap = await mergeNativeVisibleToNewLayer(docId, layerId, name);
      const added = snap?.layers.find((l) => l.id === layerId);
      if (!added) return null;
      kit.ensureActive(docId);
      kit.setLayers([fromNativeLayerNodeMeta(added), ...kit.props().layersRef.current]);
      kit.props().setActiveLayerId(layerId);
      return { layerId };
    },

    async updateText(docId, layerId, patch) {
      kit.ensureActive(docId);
      const layer = kit.layerById(layerId);
      const old = kit.requireResult(layer?.textData ?? null, 'This layer has no text.');
      const merged = { ...old, ...patch };
      const textData: TextLayerData = { ...normalizeTextSettings(merged), x: merged.x, y: merged.y };
      // A layer still called after its words follows them; a name someone gave it stays.
      const name = layer?.name === textLayerName(old.text) ? { name: textLayerName(textData.text) } : {};
      const next = kit.props().layersRef.current.map((l) => (l.id === layerId ? { ...l, ...name, textData } : l));
      const replacements = kit.requireResult(
        textReplacements(layerId, textData, useDocumentStore.getState().dimensions),
        'The text could not be drawn. Nothing was changed.'
      );
      // Words and pixels in one step, so one Undo brings both back.
      kit.requireResult(
        await syncNativeLayers(docId, next, kit.liveActiveLayerId(), {
          recordHistory: true, historyLabel: t('Edit Text Layer'), replacements,
        }),
        'The text could not be changed.'
      );
      kit.ensureActive(docId);
      kit.setLayers(next);
    },

    async liquify(docId, layerIds, strokes) {
      kit.ensureActive(docId);
      // The session names its layers, so the artist's own layer stays selected.
      const multiLayer = layerIds.length > 1;
      const allowed = accessCheck();
      try {
        await nativeLiquifyBegin(multiLayer, layerIds);
        for (const { mode, size, strength, hardness, steps } of strokes) {
          const settings = { mode, size, strength, hardness, usePressure: true, multiLayer };
          for (const step of steps) {
            if (step.dwell) await kit.nextFrame();
            allowed();
            kit.ensureActive(docId);
            kit.requireResult(
              await nativeLiquifyStepGpu({
                fromX: step.from.x,
                fromY: step.from.y,
                toX: step.to.x,
                toY: step.to.y,
                pressure: Math.max(0.05, step.pressure),
                settings,
              }),
              'The liquify tool is not available.'
            );
          }
        }
        allowed();
        const res = kit.requireResult(await nativeLiquifyCommit(docId), 'The liquify could not be saved.');
        return { modified: res.layerIds.length > 0 };
      } catch (err) {
        await nativeLiquifyCancel();
        throw err;
      }
    },

    async warp(docId, layerIds, warp) {
      kit.ensureActive(docId);
      const allowed = accessCheck();
      try {
        const snap = await nativeTransformBegin(warp.mode, layerIds, true);
        if (!snap?.active) return { modified: false };
        kit.requireResult(
          await nativeTransformUpdate(
            warp.mode === 'perspective'
              ? { mode: warp.mode, corners: warp.corners }
              : {
                  mode: warp.mode,
                  puppetPins: warp.pins.map(({ from, to }, i) => ({
                    id: `pin-${i}`, restX: from.x, restY: from.y, x: to.x, y: to.y, rotation: 0, depth: 0,
                  })),
                }
          ),
          'The warp could not be applied.'
        );
        allowed();
        const res = await nativeTransformCommit(docId);
        return { modified: Boolean(res?.modified) };
      } catch (err) {
        await nativeTransformCancel();
        throw err;
      }
    },

    async addPanels(docId, { name, aboveLayerId, panels, style }) {
      kit.ensureActive(docId);
      const layers = kit.props().layersRef.current;
      const { index, parentId } = placeAbove(layers, aboveLayerId);
      const settings = useToolStore.getState().frameSettings;
      const dpi = useDocumentStore.getState().dimensions.dpi ?? 600;
      const folderId = `frame-folder-${kit.newAgentLayerId()}`;
      const comicFrames: ComicFrame[] = panels.map((polygon) => {
        const box = panelBounds(polygon);
        return {
          ...createRectFrame(folderId, box.x, box.y, box.width, box.height, {
            dpi,
            borderWidth: style.borderWidth ?? (settings.thickness || 4),
            gutterVerticalPx: style.gutterVertical ?? mmToPixels(settings.gutterVerticalMm ?? MANGA_GUTTER_VERTICAL_MM, dpi),
            gutterHorizontalPx:
              style.gutterHorizontal ?? mmToPixels(settings.gutterHorizontalMm ?? MANGA_GUTTER_HORIZONTAL_MM, dpi),
            fillBackground: style.transparent ? false : style.fillColor !== undefined || settings.fillBackground,
            fillColor: style.fillColor ?? (settings.fillColor || '#ffffff'),
            strokeColor: style.borderColor ?? (settings.strokeColor || useToolStore.getState().primaryColor || '#000000'),
          }),
          polygon,
        };
      });
      const folder: LayerItem = {
        ...newLayerBase(),
        id: folderId,
        name: name ?? nextNumberedName(layers.filter((l) => l.type === 'frame-folder'), 'Frame {n}'),
        type: 'frame-folder',
        parentId,
        comicFrames,
      };
      const child: LayerItem = {
        ...newLayerBase(),
        id: kit.newAgentLayerId(),
        name: t('Panel Layer'),
        type: 'raster',
        parentId: folderId,
      };
      const next = [...layers];
      next.splice(index, 0, folder, child);
      // One step for the folder and its layer.
      kit.requireResult(
        await syncNativeLayers(docId, next, child.id, { recordHistory: true, historyLabel: t('Create Frame Folder') }),
        'The panels could not be created.'
      );
      kit.ensureActive(docId);
      kit.setLayers(next);
      kit.props().setActiveLayerId(child.id);
      return { folderId, layerId: child.id };
    },

    setPanels: (docId, folderId, frames) => patchLayer(kit, docId, folderId, { comicFrames: frames }, 'Divide Frame Folder'),

    async encloseFill(docId, request) {
      kit.ensureActive(docId);
      const common = {
        points: request.points,
        color: request.color,
        opacity: request.opacity,
        tolerance: request.tolerance,
        closeGap: request.closeGap,
        areaScale: request.expand,
        antiAlias: true,
        referMode: request.referAllLayers ? ('refer-all' as const) : ('refer-active' as const),
        layerId: request.layerId,
        hiddenLayerIds: request.hiddenLayerIds,
      };
      const res = kit.requireResult(
        request.brushRadius === null
          ? await nativeEncloseFillDoc({ ...common, encloseTarget: request.gapsOnly ? 'unfilled-only' : 'all-enclosed' }, docId)
          : await nativePaintUnfilledDoc({ ...common, brushRadius: request.brushRadius }, docId),
        'The enclose fill is not available.'
      );
      return { modified: res.modified };
    },
  };
}
