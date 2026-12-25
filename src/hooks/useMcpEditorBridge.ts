/**
 * Connects the MCP session to the live editor. The adapter here is the only way
 * agent calls reach the document, and every write goes through the same native
 * commands and history as the artist's own edits.
 */
import { MutableRefObject, useEffect, useMemo, useRef } from 'react';
import type { LayerItem } from '../types/editor';
import {
  addNativeLayer,
  clearNativeLayer,
  deleteNativeLayer,
  duplicateNativeLayer,
  flattenNativeDocument,
  fromNativeLayerNodeMeta,
  getHistorySnapshotEntries,
  isNativeCanvasActive,
  isNativeStrokeActive,
  mergeNativeDown,
  nativeFloodFillDoc,
  nativeGetHistory,
  nativeGradientCommit,
  nativeImageOpApply,
  nativeLassoFillDoc,
  nativePickColor,
  nativeRasterizeBezier,
  nativeSelectionClearOutside,
  nativeSelectionClearPixels,
  nativeSelectionFillColor,
  nativeSelectionMoveToNewLayer,
  nativeShapeCommit,
  nativeTransformBegin,
  nativeTransformCancel,
  nativeTransformCommit,
  nativeTransformUpdate,
  reorderNativeLayers,
  subscribeNativeStrokeCommitted,
  updateNativeLayer,
} from '../utils/nativeEngineBridge';
import {
  colorSetsStoreActions,
  documentStoreActions,
  selectIsAnyModalOpen,
  toolStoreActions,
  useColorSetsStore,
  useDocumentStore,
  useToolStore,
  useUiStore,
} from '../stores';
import { normalizeTextSettings } from '../utils/textSettings';
import { syncVectorObjectLayerToGrid } from '../utils/vectorLayerRenderer';
import { MAX_COLOR_SETS } from '../stores/useColorSetsStore';
import { recoveryService } from '../services/recoveryService';
import { mcpDrawStrokes, mcpPaintTransaction } from '../services/mcp/mcpIpc';
import { hiddenCels } from '../services/mcp/celTargeting';
import { listAgentBrushes, resolveAgentBrush } from '../services/mcp/mcpBrushes';
import { getAgentExportBusy } from '../services/mcp/agentExport';
import type { McpEditorAdapter, McpEditorSnapshot, McpPalette } from '../services/mcp/mcpDispatcher';
import type { McpAdapterGroups } from '../services/mcp/mcpToolKit';
import { mcpSession, useMcpSessionStore } from '../services/mcp/mcpSession';
import { buildCelVisibilityOverrides, trackView } from '../utils/animationEngine';
import { createAdapterKit, newLayerBase, placeAbove, type McpEditorBridgeProps } from './mcp/adapterKit';
import { textLayerName } from '../utils/layerNames';
import { createLayerEffectsAdapter } from './mcp/layerEffectsAdapter';
import { createLayerShapesAdapter } from './mcp/layerShapesAdapter';
import { createCanvasSetupAdapter } from './mcp/canvasSetupAdapter';
import { createStoryboardAdapter } from './mcp/storyboardAdapter';
import { createScene3DAdapter } from './mcp/scene3dAdapter';
import { createFilesAdapter } from './mcp/filesAdapter';
import { createRasterAdapter } from './mcp/rasterAdapter';
import { createVectorAdapter } from './mcp/vectorAdapter';
import { createCopyRegionAdapter } from './mcp/copyRegionAdapter';

export type { CelActionResult, McpEditorBridgeProps } from './mcp/adapterKit';

const ARTIST_DRAWING = 'The artist is drawing. Wait for them to finish the stroke.';

let artistInputs = 0;

/** Counts what the artist does, so their changes are not taken for an agent's. */
export function watchArtistInput(target: EventTarget = window): () => void {
  // A modifier alone never changes the document.
  const count = (event: Event) => {
    if (!['Control', 'Shift', 'Alt', 'Meta'].includes((event as KeyboardEvent).key)) artistInputs++;
  };
  const types = ['pointerdown', 'pointerup', 'keydown', 'drop', 'paste', 'cut'];
  const options = { capture: true };
  for (const type of types) target.addEventListener(type, count, options);
  // A pen can draw straight into the engine, without an event in the page.
  const offStrokes = subscribeNativeStrokeCommitted(() => void artistInputs++);
  return () => {
    for (const type of types) target.removeEventListener(type, count, options);
    offStrokes();
  };
}

/** Taken when a command starts; the check throws once access has been turned off since. */
function accessCheck(): () => void {
  const started = mcpSession.revocations;
  return () => {
    if (mcpSession.revocations !== started) throw new Error('Agent access was turned off.');
  };
}

export function createMcpEditorAdapter(propsRef: MutableRefObject<McpEditorBridgeProps>): McpEditorAdapter {
  const kit = createAdapterKit(propsRef);
  const {
    props, layerById, ensureActive, withRegion, setLayers, dropRemovedLayers, requireResult,
    waitForFreshHandlers, runCelAction, currentTimeline, newAgentLayerId, liveActiveLayerId, nextFrame,
  } = kit;
  // One entry per feature module, e.g. `scene3d: createScene3DAdapter(kit)`.
  const groups: McpAdapterGroups = {
    layerEffects: createLayerEffectsAdapter(kit, accessCheck),
    layerShapes: createLayerShapesAdapter(kit, accessCheck),
    scene3d: createScene3DAdapter(kit),
    storyboard: createStoryboardAdapter(kit),
    canvasSetup: createCanvasSetupAdapter(kit),
    files: createFilesAdapter(kit),
    raster: createRasterAdapter(kit),
    vector: createVectorAdapter(kit),
    copyRegion: createCopyRegionAdapter(kit),
  };

  return {
    async createCanvas(docId, options) {
      const ready = await props().handleCreateNewCanvas(options, {
        docId, fps: options.fps, frames: options.frames,
      });
      if (!ready) throw new Error('Native canvas creation failed.');
      for (let i = 0; i < 60 && props().layersSessionId !== docId; i++) {
        await nextFrame();
      }
      ensureActive(docId);
      await waitForFreshHandlers();
    },

    getActiveDocId: () => useDocumentStore.getState().activeDocumentId,

    getSnapshot(): McpEditorSnapshot | null {
      const ds = useDocumentStore.getState();
      const docId = ds.activeDocumentId;
      if (!docId || props().layersSessionId !== docId) return null;
      const doc = ds.documents.find((d) => d.id === docId);
      if (!doc) return null;
      return {
        docId,
        name: doc.name,
        width: ds.dimensions.width,
        height: ds.dimensions.height,
        colorMode: ds.colorMode,
        layers: props().layersRef.current,
        activeLayerId: liveActiveLayerId(),
        timeline: currentTimeline(),
      };
    },

    async getHistoryKey(docId) {
      const snap = await nativeGetHistory(docId);
      if (!snap) return 'none';
      const entries = getHistorySnapshotEntries(snap);
      return `${snap.index}:${entries[snap.index]?.id ?? ''}:${entries.length}`;
    },

    async getHistoryPosition(docId, entryId) {
      const at = getHistorySnapshotEntries(await nativeGetHistory(docId)).findIndex((e) => e.id === entryId);
      return at < 0 ? null : at;
    },

    async getBusyReason(creating = false) {
      const p = props();
      if (!creating && !isNativeCanvasActive()) return 'The canvas engine is still starting.';
      if (p.isDrawingRef.current || recoveryService.isStrokeInProgress()) return ARTIST_DRAWING;
      if (selectIsAnyModalOpen(useUiStore.getState(), p.isCollabModalOpen)) return 'A dialog is open in Aniframe. Ask the artist to answer it.';
      if (p.transformSession?.active) return 'The artist is transforming a layer. Ask them to apply or cancel it.';
      if (p.selection) return 'A selection is active. Ask the artist to deselect it.';
      if (currentTimeline()?.isPlaying) return 'The animation is playing. Ask the artist to stop it.';
      if (p.isCollabActive) return 'Agent edits are paused during a live collaboration session. Ask the artist to end it.';
      if (await isNativeStrokeActive()) return ARTIST_DRAWING;
      return getAgentExportBusy();
    },

    isLayerEffectivelyVisible(layerId) {
      const seen = new Set<string>();
      let cur = layerById(layerId);
      while (cur && !seen.has(cur.id)) {
        if (!cur.visible) return false;
        seen.add(cur.id);
        cur = cur.parentId ? layerById(cur.parentId) : undefined;
      }
      return Boolean(layerById(layerId));
    },

    async renderPreview(docId, maxSize, view = {}) {
      ensureActive(docId);
      // Read the frame and its cel at capture time and pass them to the render, instead of
      // waiting for the on-screen compositor to pick them up. Only that frame's cel is shown;
      // layers outside the timeline keep their own visibility, and hidden layers stay hidden.
      const tl = currentTimeline();
      const validLayerIds = new Set(props().layersRef.current.map((l) => l.id));
      const frame = tl ? (view.frame ?? tl.currentFrame) : null;
      const img = await flattenNativeDocument(docId, {
        maxDim: maxSize,
        ...(view.crop ? { region: view.crop } : {}),
        fillWhiteBackground: true,
        celVisibilityOverrides: tl && frame !== null ? buildCelVisibilityOverrides(tl, frame, validLayerIds) : {},
      });
      ensureActive(docId);
      return img ? { width: img.width, height: img.height, rgba: img.rgba, frame } : null;
    },

    getColors() {
      const { primaryColor, secondaryColor, recentColors } = useToolStore.getState();
      const { sets, activeSetId } = useColorSetsStore.getState();
      return {
        foreground: primaryColor,
        background: secondaryColor,
        recent: recentColors.slice(0, 24),
        palettes: sets.map((set): McpPalette => ({
          id: set.id,
          name: set.name,
          active: set.id === activeSetId,
          colors: set.swatches.map((s) => ({ color: s.hex, ...(s.name ? { name: s.name } : {}) })),
        })),
      };
    },

    setColor(slot, color) {
      if (slot === 'foreground') toolStoreActions.setPrimaryColor(color);
      else toolStoreActions.setSecondaryColor(color);
      const { primaryColor, secondaryColor } = useToolStore.getState();
      return slot === 'foreground' ? primaryColor : secondaryColor;
    },

    createPalette(name, colors) {
      if (useColorSetsStore.getState().sets.length >= MAX_COLOR_SETS) return null;
      const set = colorSetsStoreActions.createSet(name, colors);
      return {
        id: set.id,
        name: set.name,
        active: true,
        colors: set.swatches.map((s) => ({ color: s.hex, ...(s.name ? { name: s.name } : {}) })),
      };
    },

    async pickColor(docId, at) {
      ensureActive(docId);
      const picked = requireResult(
        await nativePickColor({
          docId,
          x: at.x,
          y: at.y,
          layerId: at.layerId,
          sampleAllLayers: at.layerId === null,
          sampleRadius: at.radius,
        }),
        'The eyedropper is not available.'
      );
      return { color: picked.hex.slice(0, 7), opacity: Math.round((picked.a / 255) * 1000) / 1000 };
    },

    listBrushes: listAgentBrushes,
    resolveBrush: resolveAgentBrush,

    async drawStrokes(ctx, layerId, strokes, tips = []) {
      ensureActive(ctx.docId);
      return mcpDrawStrokes({ ...ctx, layerId, strokes, ...(tips.length > 0 ? { tips } : {}) });
    },

    async paintTransaction({ sessionId, requestId, docId, historyKey, operations, tips }) {
      ensureActive(docId);
      // Listed by hand: the native command refuses fields it does not know, such as clientId.
      return mcpPaintTransaction({ sessionId, requestId, docId, historyKey, operations, tips });
    },

    async drawPath(docId, path) {
      ensureActive(docId);
      return requireResult(
        await nativeRasterizeBezier(
          {
            anchors: path.anchors,
            closed: path.closed,
            stroke: path.mode !== 'fill',
            fill: path.mode !== 'stroke',
            strokeColor: path.strokeColor,
            fillColor: path.mode === 'stroke' ? null : path.fillColor,
            strokeWidth: path.strokeWidth,
            opacity: path.opacity,
            antiAlias: true,
            layerId: path.layerId,
          },
          docId
        ),
        'The path tool is not available.'
      );
    },

    async fillPolygon(docId, fill) {
      ensureActive(docId);
      return requireResult(await nativeLassoFillDoc({ ...fill, antiAlias: true }, docId), 'The lasso fill is not available.');
    },

    async fillGradient(docId, g, region) {
      ensureActive(docId);
      const allowed = accessCheck();
      return withRegion(docId, g.layerId, region, async () => (
        allowed(),
        requireResult(
          await nativeGradientCommit(
            {
              gradientType: g.kind,
              stops: g.stops,
              start: g.start,
              end: g.end,
              repeat: g.repeat,
              blendMode: g.blend,
              opacity: g.opacity,
              dither: true,
              layerId: g.layerId,
            },
            docId
          ),
          'The gradient tool is not available.'
        )
      ));
    },

    async adjustLayer(docId, layerId, op, region) {
      ensureActive(docId);
      const allowed = accessCheck();
      return withRegion(docId, layerId, region, async () => (
        allowed(),
        requireResult(await nativeImageOpApply(op, layerId, docId), 'The adjustment is not available.')
      ));
    },

    async editRegion(docId, layerId, region, action) {
      ensureActive(docId);
      const allowed = accessCheck();
      return withRegion(docId, layerId, region, async () => {
        allowed();
        switch (action.kind) {
          case 'fill':
            return requireResult(
              await nativeSelectionFillColor({ docId, layerId, color: action.color, opacity: action.opacity }),
              'The region could not be filled.'
            );
          case 'clear':
            return requireResult(await nativeSelectionClearPixels(layerId, docId), 'The region could not be cleared.');
          case 'clear_outside':
            return requireResult(await nativeSelectionClearOutside(layerId, docId), 'The layer could not be cleared.');
          case 'move_to_new_layer': {
            const newLayerId = newAgentLayerId();
            const snap = await nativeSelectionMoveToNewLayer(newLayerId, layerId, docId);
            const added = snap?.layers.find((l) => l.id === newLayerId);
            if (!snap || !added) return { modified: false };
            const layers = [...props().layersRef.current];
            const at = layers.findIndex((l) => l.id === layerId);
            layers.splice(Math.max(0, at), 0, fromNativeLayerNodeMeta(added));
            setLayers(layers);
            props().setActiveLayerId(newLayerId);
            return { modified: true, newLayerId };
          }
        }
      });
    },

    async drawShape(docId, shape) {
      ensureActive(docId);
      const res = await nativeShapeCommit(
        {
          kind: shape.kind,
          start: shape.start,
          end: shape.end,
          mode: shape.mode,
          strokeColor: shape.strokeColor,
          fillColor: shape.fillColor,
          strokeWidth: shape.strokeWidth,
          opacity: shape.opacity,
          cornerRadius: shape.cornerRadius,
          polygonSides: shape.polygonSides,
          starInnerRatio: shape.starInnerRatio,
          dashed: shape.dashed,
          antiAlias: true,
          layerId: shape.layerId,
        },
        docId
      );
      if (!res) throw new Error('The shape tool is not available.');
      if (res.modified && res.layerId !== shape.layerId) {
        throw new Error('The shape was committed to an unexpected layer.');
      }
      return { modified: res.modified };
    },

    async fillArea(docId, fill) {
      ensureActive(docId);
      const res = await nativeFloodFillDoc(
        {
          x: fill.x,
          y: fill.y,
          color: fill.color,
          tolerance: fill.tolerance,
          closeGap: fill.closeGap,
          areaScale: fill.expand,
          opacity: fill.opacity,
          antiAlias: true,
          referMode: fill.referAllLayers ? 'refer-all' : 'refer-active',
          boundaryLayerId: fill.boundaryLayerId,
          layerId: fill.layerId,
          // Drawings of other frames are not part of the picture being filled.
          hiddenLayerIds: hiddenCels(currentTimeline(), fill.layerId),
        },
        docId
      );
      if (!res) throw new Error('The fill tool is not available.');
      return { modified: res.modified };
    },

    async transformLayer(docId, tr, onCursor) {
      ensureActive(docId);
      const allowed = accessCheck();
      return withRegion(docId, tr.layerIds[0], tr.region, async () => {
        allowed();
        const snap = await nativeTransformBegin('affine', tr.layerIds, !tr.region);
        if (!snap || !snap.active) return { modified: false };
        try {
          const src = snap.sourceBounds ?? { x: 0, y: 0, width: 1, height: 1 };
          const aff = snap.affine ?? {
            x: src.x,
            y: src.y,
            width: Math.max(1, src.width),
            height: Math.max(1, src.height),
            rotation: 0,
            skewX: 0,
            skewY: 0,
            flipX: false,
            flipY: false,
          };
          const cx = aff.x + aff.width / 2 + tr.translateX;
          const cy = aff.y + aff.height / 2 + tr.translateY;
          onCursor?.([[
            { x: aff.x + aff.width / 2, y: aff.y + aff.height / 2 },
            { x: cx, y: cy },
          ]]);
          const width = Math.max(1, aff.width * tr.scaleX);
          const height = Math.max(1, aff.height * tr.scaleY);
          await nativeTransformUpdate({
            mode: 'affine',
            affine: {
              ...aff,
              x: cx - width / 2,
              y: cy - height / 2,
              width,
              height,
              rotation: aff.rotation + tr.rotationRadians,
              flipX: aff.flipX !== tr.flipX,
              flipY: aff.flipY !== tr.flipY,
            },
          });
          allowed();
          const res = await nativeTransformCommit(docId);
          return { modified: Boolean(res?.modified) };
        } catch (err) {
          void nativeTransformCancel();
          throw err;
        }
      });
    },

    async addText(docId, request) {
      ensureActive(docId);
      const settings = normalizeTextSettings({
        text: request.text,
        fontSize: request.size,
        color: request.color,
        ...(request.fontFamily ? { fontFamily: request.fontFamily } : {}),
        bold: request.bold,
        italic: request.italic,
        align: request.align,
        writingMode: request.vertical ? 'vertical-rl' : 'horizontal-tb',
        maxWidth: request.maxWidth,
        outline: request.outline !== null,
        ...(request.outline ? { outlineColor: request.outline.color, outlineWidth: request.outline.width } : {}),
      });
      const layer: LayerItem = {
        id: newAgentLayerId(),
        name: textLayerName(request.text),
        type: 'text',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        collapsed: false,
        parentId: null,
        thumbnailUrl: '',
        textData: { ...settings, x: Math.round(request.x), y: Math.round(request.y) },
      };
      requireResult(await addNativeLayer(docId, layer, 0, true), 'The text layer could not be created.');
      ensureActive(docId);
      setLayers([layer, ...props().layersRef.current.filter((l) => l.id !== layer.id)]);
      props().setActiveLayerId(layer.id);
      // Adding the layer is the undo step. Its pixels are redrawn from the words when needed.
      await syncVectorObjectLayerToGrid(layer, useDocumentStore.getState().dimensions, docId, false);
      return { layerId: layer.id };
    },

    async createLayer(docId, name, aboveLayerId, kind = 'raster') {
      ensureActive(docId);
      const before = props().layersRef.current;
      const { index: insertIndex, parentId } = placeAbove(before, aboveLayerId);
      const layer: LayerItem = {
        ...newLayerBase(),
        id: newAgentLayerId(),
        name,
        type: kind,
        blendMode: kind === 'folder' ? 'pass-through' : 'normal',
        parentId,
      };
      const snap = await addNativeLayer(docId, layer, insertIndex, true);
      if (!snap) throw new Error('The layer could not be created.');
      ensureActive(docId);
      const current = props().layersRef.current;
      if (!current.some((l) => l.id === layer.id)) {
        const at = aboveLayerId ? Math.max(0, current.findIndex((l) => l.id === aboveLayerId)) : 0;
        const next = [...current];
        next.splice(at, 0, layer);
        setLayers(next);
      }
      props().setActiveLayerId(layer.id);
      return { layerId: layer.id };
    },

    selectLayer(docId, layerId) {
      ensureActive(docId);
      props().setActiveLayerId(layerId);
    },

    async updateLayer(docId, layerId, patch) {
      ensureActive(docId);
      const snap = await updateNativeLayer(docId, layerId, {
        ...patch,
        recordHistory: true,
        historyLabel: 'Agent: update layer',
      });
      if (!snap) throw new Error('The layer could not be updated.');
      ensureActive(docId);
      setLayers(props().layersRef.current.map((l) => (l.id === layerId ? { ...l, ...patch } : l)));
    },

    async duplicateLayer(docId, layerId) {
      ensureActive(docId);
      const newLayerId = newAgentLayerId();
      const snap = await duplicateNativeLayer(docId, layerId, newLayerId, true);
      const added = requireResult(
        snap?.layers.find((l) => l.id === newLayerId) ?? null,
        'The layer could not be duplicated.'
      );
      ensureActive(docId);
      const layers = [...props().layersRef.current];
      const at = layers.findIndex((l) => l.id === layerId);
      layers.splice(Math.max(0, at), 0, fromNativeLayerNodeMeta(added));
      setLayers(layers);
      props().setActiveLayerId(newLayerId);
      return { layerId: newLayerId, name: added.name };
    },

    async arrangeLayers(docId, layers) {
      ensureActive(docId);
      const parents = Object.fromEntries(layers.map((l) => [l.id, l.parentId ?? null]));
      requireResult(
        await reorderNativeLayers(docId, layers.map((l) => l.id), parents, true),
        'The layers could not be moved.'
      );
      ensureActive(docId);
      setLayers(layers);
    },

    async mergeLayerDown(docId, layerId) {
      ensureActive(docId);
      const snap = requireResult(await mergeNativeDown(docId, layerId), 'The layers could not be merged.');
      ensureActive(docId);
      dropRemovedLayers(snap);
    },

    async clearLayer(docId, layerId) {
      ensureActive(docId);
      requireResult(await clearNativeLayer(docId, layerId, true), 'The layer could not be cleared.');
    },

    async deleteLayer(docId, layerId) {
      ensureActive(docId);
      const snap = requireResult(await deleteNativeLayer(docId, layerId, true), 'The layer could not be deleted.');
      ensureActive(docId);
      dropRemovedLayers(snap);
    },

    async selectFrame(docId, frame) {
      ensureActive(docId);
      const tl = currentTimeline();
      if (!tl) throw new Error('This document has no animation timeline.');
      documentStoreActions.setAnimationTimeline({ ...tl, currentFrame: frame, isPlaying: false });
      // A held frame maps to its cel too. An empty frame keeps the current layer.
      const celId = trackView(tl).cels[frame];
      if (celId && layerById(celId)) {
        await props().setActiveLayerId(celId);
        ensureActive(docId);
        if (liveActiveLayerId() !== celId || currentTimeline()?.currentFrame !== frame) {
          throw new Error('The selection changed while switching frames. Read the canvas state again.');
        }
      }
      return { activeLayerId: liveActiveLayerId() };
    },

    async createCel(docId, frame, track) {
      const allowed = accessCheck();
      await waitForFreshHandlers();
      allowed();
      return runCelAction(docId, 'at-playhead', frame, track);
    },

    async duplicateCel(docId, frame, track) {
      const allowed = accessCheck();
      await waitForFreshHandlers();
      allowed();
      return runCelAction(docId, 'duplicate-after', frame, track);
    },

    async deleteCel(docId, frame, track) {
      ensureActive(docId);
      const allowed = accessCheck();
      await waitForFreshHandlers();
      allowed();
      ensureActive(docId);
      await requireResult(props().removeAnimationCel(frame, track) ?? null, 'This document has no animation timeline.');
    },

    async undoTo(docId, historyIndex, guard) {
      ensureActive(docId);
      await props().jumpToHistoryIndex(historyIndex, guard);
      ensureActive(docId);
    },

    getArtistInputCount: () => artistInputs,

    isDocumentDirty: (docId) => Boolean(useDocumentStore.getState().documents.find((d) => d.id === docId)?.isDirty),

    markDocumentClean(docId) {
      documentStoreActions.markDocumentDirty(docId, false);
    },

    async setTimeline(docId, timeline, label) {
      ensureActive(docId);
      const allowed = accessCheck();
      await waitForFreshHandlers();
      allowed();
      ensureActive(docId);
      const before = currentTimeline();
      const next = { ...timeline, isPlaying: false };
      try {
        await props().handleUpdateAnimationTimeline(next, label);
      } catch (err) {
        // Native history and timing commit together. Revert only our optimistic UI change.
        if (useDocumentStore.getState().activeDocumentId === docId && currentTimeline() === next) {
          documentStoreActions.setAnimationTimeline(before);
        }
        throw err;
      }
    },

    afterAgentEdit(docId, changedLayerIds) {
      documentStoreActions.markDocumentDirty(docId, true);
      recoveryService.notifyExternalEdit(docId);
      if (useDocumentStore.getState().activeDocumentId !== docId) return;
      for (const id of new Set(changedLayerIds)) props().updateLayerThumbnail(id, true);
    },

    groups,
  };
}

/** Writes a recovery checkpoint for agent edits when the window loses focus. */
export async function checkpointAgentEditsIfSafe(): Promise<void> {
  const { status, docId, sessionId, agentEditsSinceCheckpoint } = useMcpSessionStore.getState();
  if (!docId || !agentEditsSinceCheckpoint || status === 'off') return;
  const ok = await recoveryService.checkpointIfSafe(docId);
  if (ok && mcpSession.getState().sessionId === sessionId) mcpSession.markCheckpointed();
}

export function useMcpEditorBridge(props: McpEditorBridgeProps): void {
  const propsRef = useRef(props);
  propsRef.current = props;

  const adapter = useMemo(() => createMcpEditorAdapter(propsRef), []);

  useEffect(() => watchArtistInput(), []);

  useEffect(() => {
    mcpSession.setAdapter(adapter);
    void mcpSession.resetOnStartup().then(() => mcpSession.restoreLink());
    const onUnload = () => {
      void mcpSession.stop('document-closed');
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      mcpSession.setAdapter(null);
      void mcpSession.stop('stopped');
    };
  }, [adapter]);

  // A grant belongs to one document: switching tabs or closing it ends the session. The
  // permanent connection goes along to the tab the artist opens.
  const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
  const documents = useDocumentStore(
    (s) => s.documents,
    (a, b) => a.length === b.length && a.every((tab, i) => tab.id === b[i].id && tab.name === b[i].name)
  );
  useEffect(() => {
    const { status, docId, pendingCanvas, link } = mcpSession.getState();
    if (status === 'off') return;
    if (link) {
      const active = documents.find((d) => d.id === activeDocumentId);
      mcpSession.followDocument(active?.id ?? null, active?.name ?? null);
      return;
    }
    if (pendingCanvas) {
      if (activeDocumentId !== pendingCanvas.from) void mcpSession.stop('tab-changed');
      return;
    }
    if (!docId) return;
    if (!documents.some((d) => d.id === docId)) {
      void mcpSession.stop('document-closed');
    } else if (activeDocumentId !== docId) {
      void mcpSession.stop('tab-changed');
    }
  }, [activeDocumentId, documents]);

  useEffect(() => {
    const onBlur = () => {
      void checkpointAgentEditsIfSafe();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') void checkpointAgentEditsIfSafe();
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
}
