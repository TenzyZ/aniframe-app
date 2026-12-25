import { useCallback } from 'react';
import {
  ComicFrame,
  FrameDivideMode,
  LayerItem,
  LayerTreeDelta,
  TextLayerData,
  TileDelta,
} from '../../types/editor';
import { divideFramesInFolder, Point2D } from '../../utils/frameEngine';
import { syncNativeLayers } from '../../utils/nativeEngineBridge';
import { textReplacements } from '../../utils/vectorLayerRenderer';
import {
  ApplyLayerTreeDeltaResult,
  applyLayerTreeDelta as applyLayerTreeDeltaPure,
  cloneComicFrames,
  cloneLayerItemForHistory,
  createLayerTreeSnapshotDelta,
  placeNewLayer,
} from './layerTreeOps';
import { LayerManagerContext } from './types';
import { t } from '../../i18n';
import { nextNumberedName, textLayerName } from '../../utils/layerNames';

export interface CreateFrameFolderResult {
  folder: LayerItem;
  childLayer: LayerItem | null;
  layerTreeDelta: LayerTreeDelta;
}

export interface DivideFrameFolderActionResult {
  divided: boolean;
  layerTreeDelta?: LayerTreeDelta;
  tileDeltas?: TileDelta[];
}

export function useLayerSpecialLayers(
  ctx: LayerManagerContext,
  updateLayerThumbnail: (id: string, immediate?: boolean) => void
) {
  const {
    dimensionsRef,
    activeSessionIdRef,
    thumbDebounceTimersRef,
    setLayers,
    layersRef,
    setActiveLayerId,
    activeLayerIdRef,
    recordLayerHistory,
  } = ctx;

  /** Sends layers and their pixels to the engine as one step of the artist's history. */
  const commitLayers = useCallback(
    (
      docId: string,
      layers: LayerItem[],
      activeId: string,
      historyLabel: string,
      pixels: Pick<NonNullable<Parameters<typeof syncNativeLayers>[3]>, 'replacements' | 'copies'> = {},
      thumbnailId?: string
    ) => {
      void syncNativeLayers(docId, layers, activeId, { recordHistory: true, historyLabel, byArtist: true, ...pixels })
        .then(() => {
          if (thumbnailId) updateLayerThumbnail(thumbnailId, true);
        })
        .catch((err) => console.warn('[Layers] The edit could not be saved:', err));
    },
    [updateLayerThumbnail]
  );

  const upsertTextLayer = useCallback(
    (textData: TextLayerData, editingLayerId?: string | null): LayerItem => {
      const dims = dimensionsRef.current;
      const docId = activeSessionIdRef.current;
      const snippet = textLayerName(textData.text);
      const beforeLayers = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;

      const write = (layer: LayerItem, nextLayers: LayerItem[], activeId: string, label: string) => {
        layersRef.current = nextLayers;
        setLayers(nextLayers);
        if (!docId) return;
        const replacements = textReplacements(layer.id, textData, dims) ?? [];
        commitLayers(docId, nextLayers, activeId, label, { replacements }, layer.id);
      };

      if (editingLayerId) {
        const existing = beforeLayers.find((l) => l.id === editingLayerId);
        if (existing && existing.type === 'text') {
          const updated: LayerItem = { ...existing, name: snippet, textData: { ...textData } };
          write(
            updated,
            beforeLayers.map((l) => (l.id === editingLayerId ? updated : l)),
            activeLayerIdRef.current,
            t('Edit Text Layer')
          );
          return updated;
        }
      }

      // Not `addLayer`: the new layer and its words have to reach the engine together.
      const { parentId, insertIndex, display } = placeNewLayer(beforeLayers, beforeActiveLayerId);
      const created: LayerItem = {
        id: `text-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        name: snippet,
        type: 'text',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        collapsed: false,
        parentId,
        thumbnailUrl: '',
        ...display,
        textData: { ...textData },
      };
      const nextLayers = [...beforeLayers];
      nextLayers.splice(insertIndex, 0, created);
      write(created, nextLayers, created.id, t('Add Text Layer'));
      setActiveLayerId(created.id);
      recordLayerHistory(
        t('Add Text Layer'),
        created.id,
        createLayerTreeSnapshotDelta(beforeLayers, nextLayers, beforeActiveLayerId, created.id),
        undefined,
        'text'
      );
      return created;
    },
    [
      activeLayerIdRef,
      activeSessionIdRef,
      commitLayers,
      dimensionsRef,
      layersRef,
      recordLayerHistory,
      setActiveLayerId,
      setLayers,
    ]
  );

  const createFrameFolder = useCallback(
    (
      frames: ComicFrame[],
      customName?: string,
      addInitialChildLayer = true
    ): CreateFrameFolderResult => {
      const beforeLayers = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;
      const activeIdx = beforeLayers.findIndex((l) => l.id === beforeActiveLayerId);
      const currentActiveLayer = activeIdx >= 0 ? beforeLayers[activeIdx] : undefined;
      const insertIndex = activeIdx >= 0 ? activeIdx : 0;
      const insertBeforeLayerId = beforeLayers[insertIndex]?.id ?? null;

      const folderId = `frame-folder-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const expressionColor =
        currentActiveLayer?.expressionColor === 'monochrome'
          ? 'monochrome'
          : currentActiveLayer?.expressionColor === 'gray'
            ? 'gray'
            : 'color';
      const monoThreshold = currentActiveLayer?.monoThreshold ?? 128;
      const monoExpressBlack = currentActiveLayer?.monoExpressBlack ?? true;
      const monoExpressWhite = currentActiveLayer?.monoExpressWhite ?? true;

      const normalizedFrames = frames.map((f) => ({
        ...f,
        layerId: folderId,
        clipChildren: f.clipChildren !== false,
        polygon: f.polygon.map((p) => ({ x: p.x, y: p.y })),
      }));

      const updatedFolder: LayerItem = {
        id: folderId,
        name: customName || nextNumberedName(beforeLayers.filter((l) => l.type === 'frame-folder'), 'Frame {n}'),
        type: 'frame-folder',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        collapsed: false,
        parentId: null,
        thumbnailUrl: '',
        expressionColor,
        monoThreshold,
        monoExpressBlack,
        monoExpressWhite,
        comicFrames: normalizedFrames,
      };

      let childLayer: LayerItem | null = null;
      if (addInitialChildLayer) {
        const childId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        childLayer = {
          id: childId,
          name: t('Panel Layer'),
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          collapsed: false,
          parentId: folderId,
          thumbnailUrl: '',
          expressionColor,
          monoThreshold,
          monoExpressBlack,
          monoExpressWhite,
        };
      }

      const addedLayers = childLayer ? [updatedFolder, childLayer] : [updatedFolder];
      const syncNext = [...beforeLayers];
      syncNext.splice(insertIndex, 0, ...addedLayers);
      layersRef.current = syncNext;

      setLayers((prev) => {
        if (prev.some((l) => l.id === folderId)) return prev;
        const anchorIdx = insertBeforeLayerId
          ? prev.findIndex((l) => l.id === insertBeforeLayerId)
          : -1;
        const targetIdx = anchorIdx >= 0 ? anchorIdx : Math.min(insertIndex, prev.length);
        const next = [...prev];
        next.splice(targetIdx, 0, ...addedLayers);
        layersRef.current = next;
        return next;
      });

      const afterActiveLayerId = childLayer ? childLayer.id : updatedFolder.id;
      setActiveLayerId(afterActiveLayerId);

      const docId = activeSessionIdRef.current;
      if (docId) {
        commitLayers(docId, syncNext, afterActiveLayerId, t('Create Frame Folder'));
      }

      const layerTreeDelta: LayerTreeDelta = {
        addedLayers: addedLayers.map((l) => cloneLayerItemForHistory(l)),
        insertBeforeLayerId,
        insertIndex,
        beforeActiveLayerId,
        afterActiveLayerId,
      };

      return { folder: updatedFolder, childLayer, layerTreeDelta };
    },
    [activeLayerIdRef, activeSessionIdRef, commitLayers, layersRef, setActiveLayerId, setLayers]
  );

  const divideFrameFolder = useCallback(
    (
      folderId: string,
      cutStart: Point2D,
      cutEnd: Point2D,
      dpi = 600,
      mode: FrameDivideMode = 'same-folder'
    ): DivideFrameFolderActionResult => {
      const current = layersRef.current;
      const folderIdx = current.findIndex((l) => l.id === folderId && l.type === 'frame-folder');
      if (folderIdx < 0) return { divided: false };
      const folder = current[folderIdx];
      const frames = folder.comicFrames || [];
      if (frames.length === 0) return { divided: false };

      const result = divideFramesInFolder(frames, cutStart, cutEnd, dpi, mode);
      if (!result.divided) return { divided: false };

      const beforeFrames = cloneComicFrames(frames);
      const currentActiveId = activeLayerIdRef.current;
      const docId = activeSessionIdRef.current;

      if (mode === 'same-folder' || result.folderGroups.length < 2) {
        const nextFrames = result.frames.map((f) => ({ ...f, layerId: folder.id }));
        const syncNext = current.map((l) =>
          l.id === folder.id ? { ...l, comicFrames: nextFrames } : l
        );
        layersRef.current = syncNext;
        setLayers(syncNext);
        if (docId) {
          commitLayers(docId, syncNext, currentActiveId, t('Divide Frame Border'));
        }
        return {
          divided: true,
          layerTreeDelta: {
            updatedLayers: [
              {
                layerId: folder.id,
                beforeComicFrames: beforeFrames,
                afterComicFrames: cloneComicFrames(nextFrames),
              },
            ],
            beforeActiveLayerId: currentActiveId,
            afterActiveLayerId: currentActiveId,
          },
        };
      }

      const [group1, group2] = result.folderGroups;
      const newFolderId = `frame-folder-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const group1Frames = group1.map((f) => ({ ...f, layerId: folder.id }));
      const group2Frames = group2.map((f) => ({ ...f, layerId: newFolderId }));
      const updatedFolder1: LayerItem = {
        ...folder,
        comicFrames: group1Frames,
      };
      const newFolder2: LayerItem = {
        ...folder,
        id: newFolderId,
        name: t('{name} B', { name: folder.name }),
        comicFrames: group2Frames,
      };

      const directChildren = current.filter((l) => l.parentId === folder.id);
      const copies: Array<{ from: string; to: string }> = [];
      const clonedChildren: LayerItem[] = directChildren.map((child) => {
        const cloneId = `${child.type}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        copies.push({ from: child.id, to: cloneId });
        return {
          ...child,
          id: cloneId,
          parentId: newFolderId,
          textData: child.textData ? JSON.parse(JSON.stringify(child.textData)) : undefined,
          vectorStrokes: child.vectorStrokes
            ? JSON.parse(JSON.stringify(child.vectorStrokes))
            : undefined,
        };
      });

      const addedLayers = [newFolder2, ...clonedChildren];
      const syncNext = current.map((l) => (l.id === folder.id ? updatedFolder1 : l));
      syncNext.splice(folderIdx, 0, ...addedLayers);
      layersRef.current = syncNext;
      setLayers(syncNext);

      if (docId) {
        commitLayers(docId, syncNext, currentActiveId, t('Divide Frame Folder'), { copies });
      }

      return {
        divided: true,
        layerTreeDelta: {
          addedLayers: addedLayers.map((l) => cloneLayerItemForHistory(l)),
          insertBeforeLayerId: folder.id,
          insertIndex: folderIdx,
          updatedLayers: [
            {
              layerId: folder.id,
              beforeComicFrames: beforeFrames,
              afterComicFrames: cloneComicFrames(group1Frames),
            },
          ],
          beforeActiveLayerId: currentActiveId,
          afterActiveLayerId: currentActiveId,
        },
      };
    },
    [activeLayerIdRef, activeSessionIdRef, commitLayers, layersRef, setLayers]
  );

  const applyLayerTreeDelta = useCallback(
    (delta: LayerTreeDelta, direction: 'undo' | 'redo'): ApplyLayerTreeDeltaResult => {
      const syncResult = applyLayerTreeDeltaPure(
        layersRef.current,
        activeLayerIdRef.current,
        delta,
        direction
      );
      layersRef.current = syncResult.nextLayers;
      setLayers(syncResult.nextLayers);

      for (const delId of syncResult.removedLayerIds) {
        const timer = thumbDebounceTimersRef.current.get(delId);
        if (timer) {
          clearTimeout(timer);
          thumbDebounceTimersRef.current.delete(delId);
        }
      }

      if (syncResult.nextActiveLayerId !== null) {
        setActiveLayerId(syncResult.nextActiveLayerId);
      }

      return syncResult;
    },
    [activeLayerIdRef, layersRef, setActiveLayerId, setLayers, thumbDebounceTimersRef]
  );

  const rasterizeLayer = useCallback(
    (id: string): boolean => {
      const beforeLayers = layersRef.current;
      const target = beforeLayers.find((l) => l.id === id);
      if (!target) return false;
      if (target.type !== 'text' && target.type !== 'vector') {
        return false;
      }

      const docId = activeSessionIdRef.current;
      const nextLayers = beforeLayers.map((l) => {
        if (l.id !== id) return l;
        const { textData: _td, vectorStrokes: _vs, ...rest } = l;
        return {
          ...rest,
          type: 'raster' as const,
        };
      });
      layersRef.current = nextLayers;
      setLayers(nextLayers);

      if (docId) {
        // Drawn again from the words, in the same step, so Undo brings back both.
        const replacements =
          (target.type === 'text' && target.textData
            ? textReplacements(id, target.textData, dimensionsRef.current)
            : null) ?? [];
        commitLayers(docId, nextLayers, activeLayerIdRef.current, t('Rasterize Layer'), { replacements }, id);
      }
      return true;
    },
    [activeLayerIdRef, activeSessionIdRef, commitLayers, dimensionsRef, layersRef, setLayers]
  );

  return {
    upsertTextLayer,
    createFrameFolder,
    divideFrameFolder,
    applyLayerTreeDelta,
    rasterizeLayer,
  };
}
