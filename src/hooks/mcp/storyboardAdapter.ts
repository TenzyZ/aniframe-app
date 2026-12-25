import { t } from '../../i18n';
import type { StoryboardAdapter, StoryboardText } from '../../services/mcp/tools/storyboard';
import { isBackgroundLayer } from '../../services/mcp/mcpToolKit';
import { documentStoreActions, useDocumentStore } from '../../stores';
import type { LayerItem, TextLayerData } from '../../types/editor';
import { buildCelVisibilityOverrides } from '../../utils/animationEngine';
import { flattenNativeDocument, syncNativeLayers } from '../../utils/nativeEngineBridge';
import { normalizeTextSettings } from '../../utils/textSettings';
import { textReplacements } from '../../utils/vectorLayerRenderer';
import { newLayerBase, type AdapterKit } from './adapterKit';

function textData({ text, x, y, size, maxWidth }: StoryboardText): TextLayerData {
  return { ...normalizeTextSettings({ text, fontSize: size, color: '#111111', maxWidth }), x: Math.round(x), y: Math.round(y) };
}

export function createStoryboardAdapter(kit: AdapterKit): StoryboardAdapter {
  const { props, layerById, ensureActive, setLayers, requireResult, newAgentLayerId, currentTimeline } = kit;

  const render = async (docId: string, maxSize: number, visibility: Record<string, boolean>) => {
    ensureActive(docId);
    const image = await flattenNativeDocument(docId, {
      maxDim: maxSize,
      fillWhiteBackground: false,
      celVisibilityOverrides: visibility,
    });
    ensureActive(docId);
    return image;
  };

  return {
    async addLayers(docId, specs, extras = {}) {
      ensureActive(docId);
      // Cel layers carry the prefix the app recognises them by.
      const ids = specs.map((spec, i) =>
        spec.kind === 'cel' ? `layer-cel-${Date.now()}-${i}${Math.random().toString(36).slice(2, 6)}` : newAgentLayerId()
      );
      const added = specs.map((spec, i): LayerItem => ({
        ...newLayerBase(),
        id: ids[i],
        name: spec.kind === 'cel' ? t('Cel Frame {n}', { n: spec.frame! + 1 }) : spec.name,
        type: spec.kind === 'cel' ? 'raster' : spec.kind,
        blendMode: spec.kind === 'folder' ? 'pass-through' : 'normal',
        parentId: spec.parent === undefined ? null : ids[spec.parent],
        ...(spec.kind === 'text' && spec.text ? { textData: textData(spec.text) } : {}),
      }));
      const layers = [...added, ...props().layersRef.current];
      const drawable = added.find((layer) => layer.type === 'raster');

      const { dimensions } = useDocumentStore.getState();
      const written = (layerId: string, text: StoryboardText) => textReplacements(layerId, textData(text), dimensions) ?? [];
      const replacements = [
        ...specs.flatMap((spec, i) => {
          if (spec.picture) {
            const { width, height, rgba } = spec.picture;
            return [{ layerId: ids[i], x: 0, y: 0, width, height, bytes: rgba }];
          }
          return spec.text ? written(ids[i], spec.text) : [];
        }),
        ...(extras.notes ? written(extras.notes.layerId, extras.notes.text) : []),
      ];
      const timeline = extras.timing && { before: currentTimeline(), after: extras.timing(ids) };

      // One call, one undo step, however much there is.
      requireResult(
        await syncNativeLayers(docId, layers, drawable?.id, {
          recordHistory: true,
          historyLabel: timeline ? 'Agent: animatic' : 'Agent: storyboard',
          ...(replacements.length > 0 ? { replacements } : {}),
          ...(timeline ? { timeline } : {}),
        }),
        'The layers could not be added.'
      );
      ensureActive(docId);
      setLayers(layers);
      // The engine already holds the timing; only the editor has to hear of it.
      if (timeline) documentStoreActions.setAnimationTimeline(timeline.after, true);
      return ids;
    },

    async hasArtwork(docId, frame) {
      const tl = currentTimeline();
      const layers = props().layersRef.current;
      const image = requireResult(
        await render(docId, 1024, {
          ...(tl ? buildCelVisibilityOverrides(tl, frame, new Set(layers.map((l) => l.id))) : {}),
          ...Object.fromEntries(layers.filter(isBackgroundLayer).map((l) => [l.id, false])),
        }),
        'The canvas could not be read. The GPU canvas may not be ready.'
      );
      for (let i = 3; i < image.rgba.length; i += 4) if (image.rgba[i] > 0) return true;
      return false;
    },

    renderLayers(docId, layerIds, maxSize) {
      const shown = new Set(layerIds);
      // A drawing only shows if the folders around it do.
      for (const id of layerIds) {
        for (let parent = layerById(id)?.parentId; parent; parent = layerById(parent)?.parentId) shown.add(parent);
      }
      return render(docId, maxSize, Object.fromEntries(props().layersRef.current.map((l) => [l.id, shown.has(l.id)])));
    },
  };
}
