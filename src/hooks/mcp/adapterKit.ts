/**
 * The editor access that `createMcpEditorAdapter` and the feature adapters build on.
 */
import type { MutableRefObject } from 'react';
import type { AnimationTimeline, CanvasSelection, LayerItem, TransformSession } from '../../types/editor';
import type { ResizeCanvasOptions } from '../../types/settings';
import {
  nativeDeselect,
  nativeSelectionExpand,
  nativeSelectionFeather,
  nativeSelectionInvert,
  nativeSelectLasso,
  nativeSelectLayerAlpha,
  nativeSelectMagicWand,
  nativeSelectRect,
  type NativeDocumentMetaSnapshot,
} from '../../utils/nativeEngineBridge';
import { useDocumentStore } from '../../stores';
import type { McpCanvasOptions, McpCelResult, McpRegion } from '../../services/mcp/mcpToolKit';
import { hiddenCels } from '../../services/mcp/celTargeting';
import type { AnimationCelInsertMode } from '../../utils/animationEngine';

export interface CelActionResult {
  layerId: string;
  startFrame: number;
  duration: number;
  committed: Promise<void>;
}

export interface McpEditorBridgeProps {
  handleCreateNewCanvas: (
    options: McpCanvasOptions,
    reservation: { docId: string; fps?: number; frames?: number }
  ) => Promise<boolean> | undefined;
  layersRef: MutableRefObject<LayerItem[]>;
  layersSessionId: string | null;
  activeLayerId: string;
  /** Updated as soon as a layer is selected, before React renders the new `activeLayerId`. */
  activeLayerIdRef?: MutableRefObject<string>;
  setLayers: (layers: LayerItem[]) => void;
  setActiveLayerId: (id: string) => void | Promise<void>;
  updateLayerThumbnail: (layerId: string, immediate?: boolean) => void;
  isDrawingRef: MutableRefObject<boolean>;
  transformSession: TransformSession | null | undefined;
  selection: CanvasSelection | null | undefined;
  isCollabActive: boolean;
  isCollabModalOpen: boolean;
  /** The timeline the App handlers below were created with. */
  handlersTimeline: AnimationTimeline | null | undefined;
  handleAnimationCelAction: (
    mode: AnimationCelInsertMode | 'at-playhead',
    targetFrame: number,
    silent?: boolean,
    trackId?: string
  ) => CelActionResult | undefined | void;
  /** Removes the cel at a frame with its layer; undefined when there is no timeline. */
  removeAnimationCel: (frame: number, trackId?: string) => Promise<void> | undefined;
  handleUpdateAnimationTimeline: (timeline: AnimationTimeline | null, historyLabel?: string) => Promise<void>;
  /** Moves the undo history to a position and applies the result to the editor. */
  jumpToHistoryIndex: (index: number, guard?: { docId: string; entryId: string; index: number }) => Promise<void>;
  /** The Resize Canvas command; resolves when the native canvas has the new size. */
  handleResizeCanvas: (options: ResizeCanvasOptions) => Promise<unknown> | void;
  /** Switches to an open tab, as clicking it does. */
  handleSelectDocument: (id: string) => void | Promise<void>;
  /** Opens a file in a new tab, as File > Open does. */
  handleProcessFile: (
    file: File,
    options: { sourcePath: string; docId: string; isStarred?: boolean; fileSizeHint?: number; rethrowOnError: boolean }
  ) => Promise<void>;
}

export interface AdapterKit {
  /** The editor state and handlers of the latest render. */
  props(): McpEditorBridgeProps;
  layerById(id: string): LayerItem | undefined;
  /** Throws unless the document is still the active, loaded one. */
  ensureActive(docId: string): void;
  /** Makes a layer active in the editor and the engine, for native tools that only use that one. */
  activate(docId: string, layerId: string): Promise<void>;
  /**
   * Runs an edit with `region` selected, then always clears the selection again. The native tools
   * keep to a selection, and selecting is not an undo step, so the edit stays one step.
   */
  withRegion<T>(docId: string, layerId: string, region: McpRegion | null, edit: () => Promise<T>): Promise<T>;
  setLayers(layers: LayerItem[]): void;
  /** Drops the layers the native document no longer has, and follows its active layer. */
  dropRemovedLayers(snap: NativeDocumentMetaSnapshot): void;
  requireResult<T>(result: T | null, message: string): T;
  /** Call before an App handler that reads the timeline, so it does not start from an older one. */
  waitForFreshHandlers(): Promise<void>;
  runCelAction(
    docId: string, mode: AnimationCelInsertMode | 'at-playhead', frame: number, track: string
  ): Promise<McpCelResult>;
  currentTimeline(): AnimationTimeline | null;
  newAgentLayerId(): string;
  /** The active layer as of the latest selection, even if React has not rendered it yet. */
  liveActiveLayerId(): string;
  nextFrame(): Promise<void>;
}

/** Where a new layer above `aboveLayerId` goes; the top of the stack without one. */
export function placeAbove(layers: LayerItem[], aboveLayerId: string | null) {
  if (aboveLayerId === null) return { index: 0, parentId: null };
  const index = layers.findIndex((l) => l.id === aboveLayerId);
  if (index < 0) throw new Error(`Layer "${aboveLayerId}" does not exist.`);
  return { index, parentId: layers[index].parentId ?? null };
}

/** What every new layer of this document starts with. */
export function newLayerBase() {
  const { colorMode } = useDocumentStore.getState();
  return {
    visible: true,
    opacity: 1,
    blendMode: 'normal' as const,
    locked: false,
    collapsed: false,
    thumbnailUrl: '',
    expressionColor: colorMode === 'monochrome' ? 'monochrome' as const : colorMode === 'grayscale' ? 'gray' as const : 'color' as const,
    monoThreshold: 128,
    monoExpressBlack: true,
    monoExpressWhite: true,
  };
}

function currentTimeline(): AnimationTimeline | null {
  const ds = useDocumentStore.getState();
  const doc = ds.documents.find((d) => d.id === ds.activeDocumentId);
  return (doc?.animation !== undefined ? doc.animation : ds.animationTimeline) ?? null;
}

function newAgentLayerId(): string {
  return `layer-agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 16));
}

export function createAdapterKit(propsRef: MutableRefObject<McpEditorBridgeProps>): AdapterKit {
  const props = () => propsRef.current;

  /** The active layer as of the latest selection, even if React has not rendered it yet. */
  const liveActiveLayerId = (): string => props().activeLayerIdRef?.current ?? props().activeLayerId;

  const layerById = (id: string) => props().layersRef.current.find((l) => l.id === id);

  const ensureActive = (docId: string) => {
    if (useDocumentStore.getState().activeDocumentId !== docId || props().layersSessionId !== docId) {
      throw new Error('The shared document is no longer the active tab.');
    }
  };

  // App handlers close over the last rendered timeline. Wait for React to catch up with the
  // store so a cel edit never starts from an older timeline than the one the agent just changed.
  const waitForFreshHandlers = async () => {
    for (let i = 0; i < 20; i++) {
      if ((props().handlersTimeline ?? null) === currentTimeline()) return;
      await nextFrame();
    }
    throw new Error('The editor is still updating.');
  };

  const runCelAction = async (
    docId: string,
    mode: AnimationCelInsertMode | 'at-playhead',
    frame: number,
    track: string
  ): Promise<McpCelResult> => {
    ensureActive(docId);
    await waitForFreshHandlers();
    ensureActive(docId);
    const res = props().handleAnimationCelAction(mode, frame, true, track);
    if (!res) throw new Error('There is no room for another cel on the timeline.');
    await res.committed;
    return { layerId: res.layerId, startFrame: res.startFrame, duration: res.duration };
  };

  /** Makes a layer active in the editor and the engine, for native tools that only use that one. */
  const activate = async (docId: string, layerId: string) => {
    if (liveActiveLayerId() === layerId) return;
    await props().setActiveLayerId(layerId);
    ensureActive(docId);
  };

  const requireResult = <T>(result: T | null, message: string): T => {
    if (!result) throw new Error(message);
    return result;
  };

  /**
   * Runs an edit with `region` selected, then always clears the selection again. The native tools
   * keep to a selection, and selecting is not an undo step, so the edit stays one step.
   */
  const withRegion = async <T>(
    docId: string,
    layerId: string,
    region: McpRegion | null,
    edit: () => Promise<T>
  ): Promise<T> => {
    if (!region) return edit();
    ensureActive(docId);
    try {
      let selected;
      switch (region.shape) {
        case 'rectangle':
          selected = await nativeSelectRect({ docId, x: region.x, y: region.y, width: region.width, height: region.height });
          break;
        case 'polygon':
          selected = await nativeSelectLasso({ docId, points: region.points });
          break;
        case 'magic_wand':
          selected = await nativeSelectMagicWand({
            docId,
            layerId,
            hiddenCelIds: hiddenCels(currentTimeline(), layerId),
            x: region.x,
            y: region.y,
            tolerance: region.tolerance,
            contiguous: region.contiguous,
            referMode: region.allLayers ? 'all' : 'active',
          });
          break;
        case 'layer_pixels':
          selected = await nativeSelectLayerAlpha({ docId, layerId });
          break;
      }
      if (selected?.active && region.expand !== 0) selected = await nativeSelectionExpand(region.expand, docId);
      if (selected?.active && region.feather > 0) selected = await nativeSelectionFeather(region.feather, docId);
      // An empty area inverts to the whole canvas, which is what "everything outside it" means.
      if (region.invert) selected = await nativeSelectionInvert(docId);
      if (!selected?.active) throw new Error('The region is empty: it covers nothing on the canvas.');
      ensureActive(docId);
      return await edit();
    } finally {
      await nativeDeselect(docId).catch(() => {});
      // The editor hears about it by event. Wait, or the next call would find a selection.
      for (let i = 0; i < 30 && props().selection; i++) await nextFrame();
    }
  };

  const setLayers = (layers: LayerItem[]) => {
    props().layersRef.current = layers;
    props().setLayers(layers);
  };

  /** Drops the layers the native document no longer has, and follows its active layer. */
  const dropRemovedLayers = (snap: NativeDocumentMetaSnapshot) => {
    const kept = new Set(snap.layers.map((l) => l.id));
    const layers = props().layersRef.current.filter((l) => kept.has(l.id));
    setLayers(layers);
    if (!kept.has(liveActiveLayerId())) {
      props().setActiveLayerId(snap.activeLayerId ?? layers[0]?.id ?? '');
    }
  };

  return {
    props,
    layerById,
    ensureActive,
    activate,
    withRegion,
    setLayers,
    dropRemovedLayers,
    requireResult,
    waitForFreshHandlers,
    runCelAction,
    currentTimeline,
    newAgentLayerId,
    liveActiveLayerId,
    nextFrame,
  };
}
