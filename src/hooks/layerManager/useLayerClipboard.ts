import { useRef, useCallback } from 'react';
import {
  BlendMode,
  CanvasSelection,
  LayerItem,
  LayerTreeDelta,
  TileDelta,
  isFolderLikeLayer,
} from '../../types/editor';
import { getExtensionLower, LayerInsertTarget, sanitizeImportedLayerName } from '../../utils/fileDropImport';
import { importSvg, MAX_SVG_BYTES } from '../../utils/svgImport';
import { guardCollabEdit } from '../../utils/collabEditGuard';
import { documentStoreActions, uiStoreActions, useToolStore } from '../../stores';
import { HalftoneDotShape } from '../../utils/screentoneEngine';
import type { ToneLayerSettings } from '../../types/editor';
import { sanitizeTonePatch } from '../../utils/toneCatalog';
import { ensureToneTextureRegistered } from '../../services/toneTextureLibrary';
import {
  addNativeLayer,
  commitNativeVectorEdit,
  duplicateNativeLayer,
  fromNativeLayerNodeMeta,
  importNativeImageLayer,
  nativeSelectionCopy,
  nativeSelectionFillColor,
  nativeSelectionPaste,
  requestNativeThumbnails,
  syncNativeLayers,
} from '../../utils/nativeEngineBridge';
import { createLayerTreeSnapshotDelta } from './layerTreeOps';
import { LayerManagerContext } from './types';
import { t } from '../../i18n';

export function useLayerClipboard(ctx: LayerManagerContext) {
  const {
    activeSessionIdRef,
    defaultToneFrequencyRef,
    dimensionsRef,
    setLayers,
    layersRef,
    setActiveLayerId,
    activeLayerIdRef,
  } = ctx;

  const layerClipboardRef = useRef<{
    sourceLayerId: string;
    name: string;
    type: LayerItem['type'];
    blendMode: BlendMode;
    opacity: number;
    isSelection: boolean;
    expressionColor?: LayerItem['expressionColor'];
  } | null>(null);

  const planLayerInsertion = useCallback(
    (
      newId: string,
      layerName: string,
      blendMode: BlendMode,
      opacity: number,
      thumb: string,
      layerOverrides?: Partial<LayerItem>,
      insertTarget?: LayerInsertTarget
    ): { nextLayers: LayerItem[]; insertIdx: number; newLayer: LayerItem } => {
      const prev = layersRef.current;
      const getSubtreeEndIndex = (list: LayerItem[], folderIndex: number): number => {
        const folderId = list[folderIndex].id;
        const subtreeIds = new Set<string>([folderId]);
        let endIdx = folderIndex + 1;
        while (endIdx < list.length) {
          const item = list[endIdx];
          if (item.parentId && subtreeIds.has(item.parentId)) {
            subtreeIds.add(item.id);
            endIdx++;
          } else {
            break;
          }
        }
        return endIdx;
      };

      let insertIdx = 0;
      let resolvedParentId: string | null = null;
      let expandFolderId: string | null = null;

      const targetIdx = insertTarget?.targetLayerId
        ? prev.findIndex((l) => l.id === insertTarget.targetLayerId)
        : -1;

      if (targetIdx >= 0) {
        const targetItem = prev[targetIdx];
        const pos = insertTarget?.position || (isFolderLikeLayer(targetItem) ? 'inside' : 'above');
        if (pos === 'inside' && isFolderLikeLayer(targetItem)) {
          resolvedParentId = targetItem.id;
          insertIdx = targetIdx + 1;
          if (targetItem.collapsed) expandFolderId = targetItem.id;
        } else if (pos === 'below') {
          resolvedParentId = targetItem.parentId;
          insertIdx = isFolderLikeLayer(targetItem)
            ? getSubtreeEndIndex(prev, targetIdx)
            : targetIdx + 1;
        } else {
          resolvedParentId = targetItem.parentId;
          insertIdx = targetIdx;
        }
      } else {
        const activeIdx = prev.findIndex((l) => l.id === activeLayerIdRef.current);
        const activeItem = activeIdx >= 0 ? prev[activeIdx] : undefined;
        if (activeItem && isFolderLikeLayer(activeItem)) {
          resolvedParentId = activeItem.id;
          insertIdx = activeIdx + 1;
          if (activeItem.collapsed) expandFolderId = activeItem.id;
        } else {
          resolvedParentId = activeItem?.parentId || null;
          insertIdx = activeIdx >= 0 ? activeIdx : 0;
        }
      }

      const newLayer: LayerItem = {
        id: newId,
        name: layerName,
        type: layerOverrides?.type || 'raster',
        visible: true,
        opacity,
        blendMode,
        locked: false,
        collapsed: false,
        parentId:
          layerOverrides?.parentId !== undefined ? layerOverrides.parentId : resolvedParentId,
        thumbnailUrl: thumb,
        ...layerOverrides,
      };

      const nextLayers = expandFolderId
        ? prev.map((l) => (l.id === expandFolderId ? { ...l, collapsed: false } : l))
        : [...prev];
      nextLayers.splice(insertIdx, 0, newLayer);
      return { nextLayers, insertIdx, newLayer };
    },
    [activeLayerIdRef, layersRef]
  );

  const insertNewLayerItem = useCallback(
    (...args: Parameters<typeof planLayerInsertion>) => {
      const plan = planLayerInsertion(...args);
      layersRef.current = plan.nextLayers;
      setLayers(plan.nextLayers);
      return plan;
    },
    [planLayerInsertion, layersRef, setLayers]
  );

  // Ingest a bounded scratch canvas (e.g. 3D bake or small UI stamp) directly into Rust tiles
  const pasteLayerFromCanvas = useCallback(
    (
      sourceCanvas: HTMLCanvasElement,
      layerName: string = t('Pasted Layer'),
      blendMode: BlendMode = 'normal',
      opacity: number = 1,
      customId?: string,
      layerOverrides?: Partial<LayerItem>,
      insertTarget?: LayerInsertTarget
    ) => {
      const newId =
        customId || `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const { nextLayers, insertIdx, newLayer } = insertNewLayerItem(
        newId,
        layerName,
        blendMode,
        opacity,
        '',
        layerOverrides,
        insertTarget
      );
      setActiveLayerId(newId);

      const docId = activeSessionIdRef.current;
      const ctx2d = sourceCanvas.getContext('2d', { willReadFrequently: true });
      const srcWidth = sourceCanvas.width;
      const srcHeight = sourceCanvas.height;
      if (docId && ctx2d && srcWidth > 0 && srcHeight > 0) {
        const imgData = ctx2d.getImageData(0, 0, srcWidth, srcHeight);
        const bytes = new Uint8Array(
          imgData.data.buffer,
          imgData.data.byteOffset,
          imgData.data.byteLength
        );
        // Layer and pixels are one undo step, so Redo brings the pixels back. Strip large base64
        // thumbnails from the JSON IPC payload; Rust generates a compact 64px one afterwards.
        const ipcLayers = nextLayers.map((l) => (l.id === newId ? { ...l, thumbnailUrl: '' } : l));
        void syncNativeLayers(docId, ipcLayers, newId, {
          recordHistory: true,
          byArtist: true,
          historyLabel: layerName,
          replacements: [{ layerId: newId, x: 0, y: 0, width: srcWidth, height: srcHeight, bytes }],
        })
          .then(() => requestNativeThumbnails(docId, [newId]))
          .catch((err) => {
            console.warn('[LayerClipboard] pasteLayerFromCanvas native ingest failed:', err);
          });
      } else if (docId) {
        void addNativeLayer(docId, { ...newLayer, thumbnailUrl: '' }, insertIdx, true);
      }
      return newId;
    },
    [activeSessionIdRef, insertNewLayerItem, setActiveLayerId]
  );

  // Fill selection with non-destructive screentone layer directly in Rust ink-engine
  const fillScreentoneSelection = useCallback(
    (
      _selection: CanvasSelection | null,
      density: number = 40,
      frequency: number = defaultToneFrequencyRef.current ?? 60,
      angle: number = 45,
      dotShape: HalftoneDotShape = 'circle',
      densityType: 'specified' | 'image' = 'specified',
      extras?: ToneLayerSettings
    ): { id: string; tileDeltas: TileDelta[]; layerTreeDelta: LayerTreeDelta } => {
      const beforeLayers = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;
      const resolvedFreq = frequency || defaultToneFrequencyRef.current || 60;
      const resolvedDensity = Math.max(
        1,
        Math.min(100, Math.round(density <= 1.0 && density > 0 ? density * 100 : density))
      );
      const newId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

      const grayVal =
        densityType === 'specified' ? 0 : Math.round(255 * (1 - resolvedDensity / 100));
      const hex = `#${grayVal.toString(16).padStart(2, '0').repeat(3)}`;

      const baseToneEn = 'Screen Tone';
      const baseToneLoc = t('Screen Tone');
      const tonePrefixes = baseToneEn === baseToneLoc ? [baseToneEn] : [baseToneLoc, baseToneEn];
      let count = 1;
      beforeLayers.forEach((l) => {
        const matched = tonePrefixes.find((p) => l.name.startsWith(p));
        if (matched) {
          const num = parseInt(l.name.slice(matched.length).trim(), 10);
          if (!isNaN(num) && num >= count) {
            count = num + 1;
          } else if (num === 1 || count === 1) {
            count = Math.max(count, 2);
          }
        }
      });
      const name = count > 1 ? t('Screen Tone {n}', { n: count }) : baseToneLoc;

      const { nextLayers, insertIdx, newLayer } = insertNewLayerItem(
        newId,
        name,
        'normal',
        1,
        '',
        {
          ...(extras ? sanitizeTonePatch(extras) : {}),
          isToneLayer: densityType === 'specified',
          toneEnabled: true,
          toneFrequency: resolvedFreq,
          toneAngle: angle,
          toneDotShape: dotShape,
          toneDensity: resolvedDensity,
          toneDensityType: densityType,
        }
      );
      setActiveLayerId(newId);

      const docId = activeSessionIdRef.current;
      if (docId) {
        void ensureToneTextureRegistered(newLayer.toneTextureId)
          .then(() => addNativeLayer(docId, newLayer, insertIdx, true))
          .then(() => nativeSelectionFillColor({ color: hex, layerId: newId, docId }))
          .then(() => requestNativeThumbnails(docId, [newId]))
          .catch((err) => {
            console.warn('[LayerClipboard] fillScreentoneSelection native sync failed:', err);
          });
      }

      const layerTreeDelta = createLayerTreeSnapshotDelta(
        beforeLayers,
        nextLayers,
        beforeActiveLayerId,
        newId
      );
      return { id: newId, tileDeltas: [], layerTreeDelta };
    },
    [
      activeLayerIdRef,
      activeSessionIdRef,
      defaultToneFrequencyRef,
      insertNewLayerItem,
      layersRef,
      setActiveLayerId,
    ]
  );

  // Record that Rust's native selection clipboard was populated by copy/cut selection
  const markSelectionCopied = useCallback(
    (targetId?: string) => {
      const id = targetId || activeLayerIdRef.current;
      const targetLayer = layersRef.current.find((l) => l.id === id);
      layerClipboardRef.current = {
        sourceLayerId: id,
        name: targetLayer?.name || t('Selection'),
        type: 'raster',
        blendMode: targetLayer?.blendMode || 'normal',
        opacity: targetLayer?.opacity ?? 1,
        isSelection: true,
        expressionColor: targetLayer?.expressionColor,
      };
    },
    [activeLayerIdRef, layersRef]
  );

  // Copy ONLY the selected pixels from a single layer inside Rust ink-engine
  const copySelectionToClipboard = useCallback(
    (
      _selection: CanvasSelection,
      targetId?: string
    ): { copied: boolean; empty?: boolean; layerName?: string } => {
      const id = targetId || activeLayerIdRef.current;
      const targetLayer = layersRef.current.find((l) => l.id === id);
      if (!targetLayer || targetLayer.type !== 'raster') {
        return { copied: false };
      }

      layerClipboardRef.current = {
        sourceLayerId: id,
        name: targetLayer.name,
        type: 'raster',
        blendMode: targetLayer.blendMode,
        opacity: targetLayer.opacity,
        isSelection: true,
        expressionColor: targetLayer.expressionColor,
      };
      void nativeSelectionCopy(id, activeSessionIdRef.current);
      return { copied: true, layerName: targetLayer.name };
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef]
  );

  // Copy full layer metadata + Rust clipboard buffer (zero JS pixel buffers)
  const copyLayer = useCallback(
    (targetId?: string): LayerItem | null => {
      const id = targetId || activeLayerIdRef.current;
      const targetLayer = layersRef.current.find((l) => l.id === id);
      if (!targetLayer) return null;

      layerClipboardRef.current = {
        sourceLayerId: id,
        name: targetLayer.name,
        type: targetLayer.type,
        blendMode: targetLayer.blendMode,
        opacity: targetLayer.opacity,
        isSelection: false,
        expressionColor: targetLayer.expressionColor,
      };
      void nativeSelectionCopy(id, activeSessionIdRef.current);
      return targetLayer;
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef]
  );

  // Import image bytes directly via Windows WIC -> Rust tiles (ZERO HTMLCanvasElement, ZERO Image())
  const importImageBytesAsLayer = useCallback(
    async (
      bytes: Uint8Array,
      rawName: string,
      insertTarget?: LayerInsertTarget
    ): Promise<{ id: string; name: string }> => {
      const layerName = sanitizeImportedLayerName(rawName);
      const newId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const docId = activeSessionIdRef.current;

      if (docId) {
        const snap = await importNativeImageLayer({
          docId,
          layerId: newId,
          name: layerName,
          bytes,
          recordHistory: true,
        });
        if (snap) {
          const hydrated = snap.layers.map(fromNativeLayerNodeMeta);
          layersRef.current = hydrated;
          setLayers(hydrated);
          setActiveLayerId(newId);
          void requestNativeThumbnails(docId, [newId]);
          return { id: newId, name: layerName };
        }
      }

      insertNewLayerItem(newId, layerName, 'normal', 1, '', undefined, insertTarget);
      setActiveLayerId(newId);
      return { id: newId, name: layerName };
    },
    [activeSessionIdRef, insertNewLayerItem, layersRef, setActiveLayerId, setLayers]
  );

  // Paste from native Rust selection clipboard, layer copy, or system image clipboard
  const pasteLayer = useCallback(async (): Promise<{
    success: boolean;
    layerId?: string;
    layerName?: string;
    isExternalImage?: boolean;
    tileDeltas?: TileDelta[];
    layerTreeDelta?: LayerTreeDelta;
  }> => {
    const docId = activeSessionIdRef.current;
    const clip = layerClipboardRef.current;

    const tryNativeSelectionPaste = async (fallbackName?: string) => {
      if (!docId) return null;
      const newId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const snap = await nativeSelectionPaste(newId, docId);
      if (!snap) return null;
      const hydrated = snap.layers.map(fromNativeLayerNodeMeta);
      layersRef.current = hydrated;
      setLayers(hydrated);
      const pastedId = snap.activeLayerId || newId;
      const pastedLayer = hydrated.find((l) => l.id === pastedId);
      setActiveLayerId(pastedId);
      void requestNativeThumbnails(docId, [pastedId]);
      return {
        success: true,
        layerId: pastedId,
        layerName:
          pastedLayer?.name ||
          (fallbackName ? t('{name} (Selection)', { name: fallbackName }) : t('Pasted Layer')),
      };
    };

    if (clip && docId) {
      if (clip.isSelection) {
        const pasted = await tryNativeSelectionPaste(clip.name);
        if (pasted) return pasted;
      } else {
        const source = layersRef.current.find((l) => l.id === clip.sourceLayerId);
        if (source) {
          const newId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          const newName = t('{name} Copy', { name: clip.name });
          // The document copies the whole layer, so the list must too: type, strokes and all.
          const { id: _id, name: _name, parentId: _parent, thumbnailUrl: _thumb, ...copied } = source;
          insertNewLayerItem(newId, newName, clip.blendMode, clip.opacity, '', copied);
          setActiveLayerId(newId);
          await duplicateNativeLayer(docId, clip.sourceLayerId, newId, true);
          void requestNativeThumbnails(docId, [newId]);
          return { success: true, layerId: newId, layerName: newName };
        }
        const pasted = await tryNativeSelectionPaste(clip.name);
        if (pasted) return pasted;
      }
    } else if (docId) {
      // Fall back to Rust's native selection clipboard even if JS metadata was not populated
      // (e.g. copy/cut performed across documents or outside copyLayer).
      const pasted = await tryNativeSelectionPaste();
      if (pasted) return pasted;
    }

    // Check system clipboard for an image blob -> pass raw bytes directly to Rust WIC decoder!
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((mt) => mt.startsWith('image/'));
          if (imageType) {
            const blob = await item.getType(imageType);
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const res = await importImageBytesAsLayer(bytes, t('Pasted Image'));
            return { success: true, layerId: res.id, layerName: res.name, isExternalImage: true };
          }
        }
      }
    } catch (err) {
      console.warn('System clipboard read failed:', err);
    }

    return { success: false };
  }, [activeSessionIdRef, importImageBytesAsLayer, insertNewLayerItem, layersRef, setActiveLayerId, setLayers]);

  const importImageFileAsLayer = useCallback(
    async (file: File, insertTarget?: LayerInsertTarget): Promise<{ id: string; name: string }> => {
      if (getExtensionLower(file.name) !== '.svg' && file.type !== 'image/svg+xml') {
        const bytes = new Uint8Array(await file.arrayBuffer());
        return importImageBytesAsLayer(bytes, file.name, insertTarget);
      }

      const docId = activeSessionIdRef.current;
      const failed = t('Could not import the SVG. Choose a valid drawing up to 8 MB.');
      if (!docId || file.size > MAX_SVG_BYTES) throw new Error(failed);
      const xml = await file.text();
      if (docId !== activeSessionIdRef.current || !guardCollabEdit([])) throw new Error(failed);
      const { strokes, skipped } = importSvg(xml, {
        canvas: dimensionsRef.current,
        currentColor: useToolStore.getState().primaryColor,
        fit: 'contain',
      });
      const name = sanitizeImportedLayerName(file.name);
      const id = `vector-${crypto.randomUUID()}`;
      const before = layersRef.current;
      const { nextLayers, insertIdx, newLayer } = planLayerInsertion(
        id, name, 'normal', 1, '', { type: 'vector' }, insertTarget
      );
      const result = await commitNativeVectorEdit(docId, id, { add: strokes }, {
        label: t('Import SVG'), newLayer: { layer: newLayer, insertIndex: insertIdx },
      });
      if (!result?.modified) throw new Error(failed);

      const layer = { ...newLayer, vectorStrokes: result.strokes };
      if (docId === activeSessionIdRef.current) {
        // Keep layer changes received while the engine was drawing the SVG.
        const next = before === layersRef.current ? nextLayers : layersRef.current.filter((item) => item.id !== id);
        next.splice(insertIdx, next === nextLayers ? 1 : 0, layer);
        layersRef.current = next;
        setLayers(next);
        setActiveLayerId(id);
        documentStoreActions.markDocumentDirty(docId, true);
        void requestNativeThumbnails(docId, [id]);
      } else {
        // The artist opened another tab meanwhile. The engine has the layer, so its own tab must list it.
        documentStoreActions.setDocuments((tabs) => tabs.map((tab) => {
          if (tab.id !== docId) return tab;
          const layers = (tab.layers ?? []).filter((item) => item.id !== id);
          layers.splice(insertIdx, 0, layer);
          return { ...tab, layers, isDirty: true };
        }));
      }
      if (skipped.length) {
        await uiStoreActions.alertDialog({
          title: t('SVG details omitted or simplified'),
          message: skipped.map(({ what, count }) => `${t(what)} × ${count}`).join('\n'),
        });
      }
      return { id, name };
    },
    [activeSessionIdRef, dimensionsRef, importImageBytesAsLayer, layersRef, planLayerInsertion, setActiveLayerId, setLayers]
  );

  const pasteLayerFromFile = useCallback(
    async (file: File, insertTarget?: LayerInsertTarget): Promise<string> => {
      const { name } = await importImageFileAsLayer(file, insertTarget);
      return name;
    },
    [importImageFileAsLayer]
  );

  return {
    pasteLayerFromCanvas,
    fillScreentoneSelection,
    copyLayer,
    copySelectionToClipboard,
    markSelectionCopied,
    pasteLayer,
    importImageFileAsLayer,
    pasteLayerFromFile,
  };
}
