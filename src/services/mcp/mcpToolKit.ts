/**
 * What an MCP tool is built from: the editor adapter, the checks and the result
 * helpers. Tool modules import from here and `mcpSchema.ts` only, never from the
 * dispatcher or the catalog, which both import the modules.
 */
import type { AnimationTimeline, BlendMode, CanvasColorMode, LayerItem, NewCanvasOptions } from '../../types/editor';
import { isFolderLikeLayer } from '../../types/editor';
import type { NativeImageOpSpec } from '../../utils/nativeEngineBridge';
import type { PaintReceipt, PaintTransaction } from './batchTransaction';
import {
  getCelSpanAtFrame,
  getShownCelIds,
  getTimelineCelIds,
  listAnimationTracks,
  MAIN_TRACK_ID,
  trackView,
  type AnimationTrackInfo,
} from '../../utils/animationEngine';
import type { McpBrushInfo, McpResolvedBrush } from './mcpBrushes';
import type { McpBrushTip, McpCallToolResult, McpStroke } from './mcpIpc';
import type { JsonSchema, McpBrushCategory } from './mcpSchema';

export type McpCanvasOptions = NewCanvasOptions & { fps?: number; frames?: number };

/**
 * Feature modules add their editor methods by declaration merging, and
 * `createMcpEditorAdapter` supplies them:
 *
 *   declare module '../mcpToolKit' {
 *     interface McpAdapterGroups { scene3d: Scene3DAdapter }
 *   }
 */
export interface McpAdapterGroups {}

export interface McpEditorSnapshot {
  docId: string;
  name: string;
  width: number;
  height: number;
  colorMode: CanvasColorMode;
  /** Top of the stack first, as the layer panel shows them. */
  layers: LayerItem[];
  activeLayerId: string;
  timeline: AnimationTimeline | null;
}

export interface McpShapeRequest {
  layerId: string;
  kind: 'line' | 'rectangle' | 'rounded-rect' | 'ellipse' | 'triangle' | 'polygon' | 'star' | 'arrow';
  start: [number, number];
  end: [number, number];
  mode: 'stroke' | 'fill' | 'both';
  strokeColor: string;
  fillColor: string;
  strokeWidth: number;
  opacity: number;
  cornerRadius?: number;
  polygonSides?: number;
  starInnerRatio?: number;
  dashed?: boolean;
}

export interface McpPathRequest {
  layerId: string;
  anchors: Array<{ x: number; y: number; handleIn: [number, number] | null; handleOut: [number, number] | null }>;
  closed: boolean;
  mode: 'stroke' | 'fill' | 'both';
  strokeColor: string;
  fillColor: string;
  strokeWidth: number;
  opacity: number;
}

/** Part of a layer. The editor selects it only while the edit runs. */
export type McpRegion = {
  expand: number;
  feather: number;
  invert: boolean;
} & (
  | { shape: 'rectangle'; x: number; y: number; width: number; height: number }
  | { shape: 'polygon'; points: Array<[number, number]> }
  | { shape: 'magic_wand'; x: number; y: number; tolerance: number; contiguous: boolean; allLayers: boolean }
  | { shape: 'layer_pixels' }
);

export interface McpGradientRequest {
  layerId: string;
  kind: 'linear' | 'radial' | 'conical' | 'diamond';
  start: [number, number];
  end: [number, number];
  stops: Array<{ position: number; color: string; opacity: number }>;
  blend: 'normal' | 'multiply' | 'screen' | 'overlay';
  repeat: 'clamp' | 'repeat' | 'reflect';
  opacity: number;
}

export interface McpRetouchRequest {
  layerId: string;
  effect: 'smudge' | 'blur' | 'dodge' | 'burn' | 'saturate' | 'desaturate';
  size: number;
  strength: number;
  hardness: number;
  points: Array<{ x: number; y: number; pressure: number }>;
}

export type McpRegionAction =
  | { kind: 'fill'; color: string; opacity: number }
  | { kind: 'clear' | 'clear_outside' | 'move_to_new_layer' };

export interface McpPalette {
  id: string;
  name: string;
  active: boolean;
  colors: Array<{ color: string; name?: string }>;
}

export interface McpColors {
  foreground: string;
  background: string;
  recent: string[];
  palettes: McpPalette[];
}

export interface McpLayerPatch {
  name?: string;
  opacity?: number;
  visible?: boolean;
  blendMode?: BlendMode;
  alphaLocked?: boolean;
  clipped?: boolean;
}

export interface McpTextRequest {
  text: string;
  x: number;
  y: number;
  size: number;
  color: string;
  fontFamily?: string;
  bold: boolean;
  italic: boolean;
  align: 'left' | 'center' | 'right';
  vertical: boolean;
  maxWidth: number | null;
  outline: { color: string; width: number } | null;
}

export interface McpCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface McpFillRequest {
  layerId: string;
  x: number;
  y: number;
  color: string;
  tolerance: number;
  opacity: number;
  closeGap: number;
  expand: number;
  referAllLayers: boolean;
  /** Find the area on this layer alone. */
  boundaryLayerId: string | null;
}

export interface McpTransformRequest {
  /** One layer, or every raster layer of a folder, which then move as one. */
  layerIds: string[];
  translateX: number;
  translateY: number;
  scaleX: number;
  scaleY: number;
  rotationRadians: number;
  flipX: boolean;
  flipY: boolean;
  region: McpRegion | null;
}

export interface McpCelResult {
  layerId: string;
  startFrame: number;
  duration: number;
}

export interface McpCallContext {
  sessionId: string;
  requestId: string;
  docId: string;
  /** Which client made the call; agents can only undo their own changes. */
  clientId?: string;
}

/** Everything the dispatcher may do to the editor. Implemented by `useMcpEditorBridge`. */
export interface McpEditorAdapter {
  createCanvas(docId: string, options: McpCanvasOptions): Promise<void>;
  getActiveDocId(): string | null;
  getSnapshot(): McpEditorSnapshot | null;
  /** Identifies the current native history position (changes after every committed edit). */
  getHistoryKey(docId: string): Promise<string>;
  /** Where a history entry sits now, or null once it has been dropped. */
  getHistoryPosition(docId: string, entryId: string): Promise<number | null>;
  /** Why the editor cannot take agent edits right now, or null. */
  getBusyReason(creating?: boolean): Promise<string | null>;
  isLayerEffectivelyVisible(layerId: string): boolean;
  /**
   * Renders the document as it looks at the current frame: only that frame's cel among the
   * timeline's cels. `frame` is the frame that was rendered, or null without a timeline.
   */
  renderPreview(
    docId: string,
    maxSize: number,
    view?: { frame?: number; crop?: McpCrop }
  ): Promise<{ width: number; height: number; rgba: Uint8Array | Uint8ClampedArray; frame: number | null } | null>;
  getColors(): McpColors;
  /** Returns the colour now in use, which a greyscale or monochrome document may have changed. */
  setColor(slot: 'foreground' | 'background', color: string): string;
  /** Null when the artist has no room for another palette. */
  createPalette(name: string, colors: Array<{ hex: string; name?: string }>): McpPalette | null;
  pickColor(
    docId: string,
    at: { x: number; y: number; layerId: string | null; radius: number }
  ): Promise<{ color: string; opacity: number }>;
  listBrushes(category?: McpBrushCategory): McpBrushInfo[];
  resolveBrush(id: string): Promise<McpResolvedBrush | null>;
  drawStrokes(
    ctx: McpCallContext,
    layerId: string,
    strokes: McpStroke[],
    tips?: McpBrushTip[]
  ): Promise<{ modified: boolean }>;
  drawPath(docId: string, path: McpPathRequest): Promise<{ modified: boolean }>;
  fillPolygon(
    docId: string,
    fill: { layerId: string; points: Array<[number, number]>; color: string; opacity: number }
  ): Promise<{ modified: boolean }>;
  fillGradient(docId: string, gradient: McpGradientRequest, region: McpRegion | null): Promise<{ modified: boolean }>;
  /** Paint steps committed natively as one history entry, or not at all. Explicit layers only. */
  paintTransaction(transaction: PaintTransaction): Promise<PaintReceipt>;
  adjustLayer(docId: string, layerId: string, op: NativeImageOpSpec, region: McpRegion | null): Promise<{ modified: boolean }>;
  editRegion(
    docId: string,
    layerId: string,
    region: McpRegion,
    action: McpRegionAction
  ): Promise<{ modified: boolean; newLayerId?: string }>;
  drawShape(docId: string, shape: McpShapeRequest): Promise<{ modified: boolean }>;
  fillArea(docId: string, fill: McpFillRequest): Promise<{ modified: boolean }>;
  transformLayer(docId: string, transform: McpTransformRequest, onCursor?: DispatchOptions['onCursor']): Promise<{ modified: boolean }>;
  createLayer(
    docId: string,
    name: string,
    aboveLayerId: string | null,
    kind?: 'raster' | 'folder'
  ): Promise<{ layerId: string }>;
  addText(docId: string, text: McpTextRequest): Promise<{ layerId: string }>;
  selectLayer(docId: string, layerId: string): void;
  updateLayer(docId: string, layerId: string, patch: McpLayerPatch): Promise<void>;
  duplicateLayer(docId: string, layerId: string): Promise<{ layerId: string; name: string }>;
  /** Applies a new order and nesting of the same layers. */
  arrangeLayers(docId: string, layers: LayerItem[]): Promise<void>;
  mergeLayerDown(docId: string, layerId: string): Promise<void>;
  clearLayer(docId: string, layerId: string): Promise<void>;
  deleteLayer(docId: string, layerId: string): Promise<void>;
  /** Resolves once the frame is current and its cel (if any) is the active layer in the engine. */
  selectFrame(docId: string, frame: number): Promise<{ activeLayerId: string }>;
  createCel(docId: string, frame: number, track: string): Promise<McpCelResult>;
  duplicateCel(docId: string, frame: number, track: string): Promise<McpCelResult>;
  deleteCel(docId: string, frame: number, track: string): Promise<void>;
  /** Steps the undo history back, unless its tip is no longer the one `guard` names. */
  undoTo(docId: string, historyIndex: number, guard: { docId: string; entryId: string; index: number }): Promise<void>;
  /** Grows with everything the artist does, so their changes are not taken for the agent's. */
  getArtistInputCount?(): number;
  setTimeline(docId: string, timeline: AnimationTimeline, label: string): Promise<void>;
  /** Marks the document dirty, refreshes thumbnails and schedules a recovery checkpoint. */
  afterAgentEdit(docId: string, changedLayerIds: string[]): void;
  /** Whether the document has unsaved changes, and the way back to none once a batch is taken back. */
  isDocumentDirty?(docId: string): boolean;
  markDocumentClean?(docId: string): void;
  /** Methods that feature modules add, one group each. */
  groups: McpAdapterGroups;
}

export type CursorStep = readonly { x: number; y: number }[];

export interface DispatchOptions {
  onCursor?: (steps: CursorStep[]) => void;
  /** Called once a write committed, for the local activity list. */
  onAgentEdit?: (docId: string) => void;
  /** The call came over the permanent connection, which alone may run `linkOnly` tools. */
  link?: boolean;
  /** The connection is permanent, but the artist has not allowed it to reach files. */
  noFileConsent?: boolean;
  /** The artist lets agents see and use the pictures in the References panel. */
  references?: boolean;
  /** Whether the artist has turned access off since the call began. */
  isRevoked?: () => boolean;
}

export class ToolError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

export function textResult(text: string, structured?: Record<string, unknown>): McpCallToolResult {
  return { content: [{ type: 'text', text }], ...(structured ? { structuredContent: structured } : {}) };
}

export function errorResult(message: string, details: Record<string, unknown> = {}): McpCallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { error: message, ...details },
    isError: true,
  };
}

export function isBackgroundLayer(layer: LayerItem): boolean {
  return layer.id === 'layer-bg' || layer.id.startsWith('layer-bg');
}

export function findLayer(snapshot: McpEditorSnapshot, layerId: string): LayerItem {
  const layer = snapshot.layers.find((l) => l.id === layerId);
  if (!layer) throw new ToolError(`Layer "${layerId}" does not exist. Call canvas_state for current IDs.`);
  return layer;
}

export function isLockedWithAncestors(snapshot: McpEditorSnapshot, layer: LayerItem): boolean {
  const byId = new Map(snapshot.layers.map((l) => [l.id, l]));
  let cur: LayerItem | undefined = layer;
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    if (cur.locked) return true;
    seen.add(cur.id);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return false;
}

export function isCel(snapshot: McpEditorSnapshot, layerId: string): boolean {
  return snapshot.timeline !== null && getTimelineCelIds(snapshot.timeline).includes(layerId);
}

export function isHiddenCel(snapshot: McpEditorSnapshot, layerId: string): boolean {
  const tl = snapshot.timeline;
  return tl !== null && isCel(snapshot, layerId) && !getShownCelIds(tl, tl.currentFrame).includes(layerId);
}

/** Why a cel that is not on screen cannot be used, and what shows it. */
export function hiddenCelMessage(snapshot: McpEditorSnapshot, layer: LayerItem): string {
  const track = listAnimationTracks(snapshot.timeline!).find((t) => Object.values(t.cels).includes(layer.id));
  return track?.hidden
    ? `Layer "${layer.name}" is on a hidden animation track. Show it with track_update first.`
    : `Layer "${layer.name}" is a cel that is not shown at frame ${snapshot.timeline?.currentFrame}. Use frame_select first; the drawing tools take any cel by its ID.`;
}

export function requirePaintableLayer(
  adapter: McpEditorAdapter,
  snapshot: McpEditorSnapshot,
  layerId: string
): LayerItem {
  const layer = findLayer(snapshot, layerId);
  if (layer.type !== 'raster') {
    throw new ToolError(`Layer "${layer.name}" is a ${layer.type} layer. Agents can only paint on raster layers.`);
  }
  return requireEditableLayer(adapter, snapshot, layerId);
}

/** A shown, unlocked layer of any type whose look the agent may change. Never Background or a cel out of view. */
export function requireEditableLayer(
  adapter: McpEditorAdapter,
  snapshot: McpEditorSnapshot,
  layerId: string
): LayerItem {
  const layer = findLayer(snapshot, layerId);
  if (isBackgroundLayer(layer)) {
    throw new ToolError('The Background paper layer is reserved for the artist. Create a layer first.');
  }
  if (isLockedWithAncestors(snapshot, layer)) {
    throw new ToolError(`Layer "${layer.name}" is locked by the artist.`);
  }
  if (isHiddenCel(snapshot, layerId)) throw new ToolError(hiddenCelMessage(snapshot, layer));
  if (!adapter.isLayerEffectivelyVisible(layerId)) {
    throw new ToolError(`Layer "${layer.name}" is hidden.`);
  }
  return layer;
}

/** An unlocked raster, vector, text or adjustment layer or folder the agent may rearrange or remove, but never a cel. */
export function requireArrangeableLayer(snapshot: McpEditorSnapshot, layerId: string, celTool: string): LayerItem {
  const layer = findLayer(snapshot, layerId);
  if (isBackgroundLayer(layer)) throw new ToolError('The Background paper layer is reserved for the artist.');
  if (isLockedWithAncestors(snapshot, layer)) throw new ToolError(`Layer "${layer.name}" is locked by the artist.`);
  if (!['raster', 'vector', 'text', 'adjustment'].includes(layer.type) && !isFolderLikeLayer(layer)) {
    throw new ToolError(
      `Layer "${layer.name}" is a ${layer.type} layer. Agents can only do this to raster, vector, text and adjustment layers and folders.`
    );
  }
  if (isCel(snapshot, layerId)) throw new ToolError(`Layer "${layer.name}" is an animation cel. ${celTool}`);
  return layer;
}

export function requireTimeline(snapshot: McpEditorSnapshot): AnimationTimeline {
  if (!snapshot.timeline) {
    throw new ToolError('This document has no animation timeline. The artist can turn it on from the Animation menu.');
  }
  return snapshot.timeline;
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Layer fields that module tools can change. They count only when set, so other documents keep their revision. */
const OPTIONAL_REVISION_FIELDS = [
  'hasMask', 'maskEnabled', 'styles', 'adjustmentData', 'textData', 'isToneLayer', 'toneEnabled', 'toneFrequency',
  'toneAngle', 'toneDotShape', 'toneDensity', 'toneDensityType', 'toneNoiseSize', 'toneNoiseFactor', 'toneOffsetX',
  'toneOffsetY', 'toneTextureId', 'toneTextureScale', 'toneTextureMix', 'toneTextureInvert', 'toneReflectOpacity',
  'layerColorEnabled', 'layerColor', 'layerSubColor', 'expressionColor', 'monoThreshold', 'comicFrames',
] as const satisfies readonly (keyof LayerItem)[];

/**
 * The revision covers committed edits (native history position), layer properties,
 * cel timing and document size. Selecting a layer or a frame does not change it.
 */
export function computeMcpRevision(snapshot: McpEditorSnapshot, historyKey: string): string {
  const layers = snapshot.layers
    .map((l) => {
      const fields = [
        l.id, l.name, l.type, l.visible ? 1 : 0, l.locked ? 1 : 0, l.opacity, l.parentId ?? '', l.blendMode,
        l.alphaLocked ? 1 : 0, l.clipped ? 1 : 0,
      ];
      const optional = OPTIONAL_REVISION_FIELDS.filter((key) => l[key] !== undefined).map((key) => [key, l[key]]);
      if (optional.length > 0) fields.push(fnv1a(JSON.stringify(optional)));
      return fields.join('|');
    })
    .join(';');
  const tl = snapshot.timeline;
  const exposures = (cels: Record<number, string>) =>
    Object.keys(cels).map(Number).sort((a, b) => a - b).map((f) => `${f}=${cels[f]}`).join(',');
  let timeline = tl ? `${tl.fps}|${tl.totalFrames}|${exposures(tl.cels)}` : 'off';
  // Which track the artist has open is a selection, not a change.
  if (tl && (tl.tracks || tl.mainTrackName)) {
    timeline += fnv1a(JSON.stringify([
      tl.mainTrackName, tl.mainTrackHidden,
      tl.tracks?.map((track) => [track.id, track.name, track.hidden, exposures(track.cels)]),
    ]));
  }
  return `r${fnv1a(`${snapshot.docId}#${snapshot.width}x${snapshot.height}#${historyKey}#${layers}#${timeline}`)}`;
}

export const trackName = (track: AnimationTrackInfo): string => track.name ?? 'Track 1';

export function requireTrack(timeline: AnimationTimeline, trackId: string): AnimationTrackInfo {
  const track = listAnimationTracks(timeline).find((t) => t.id === trackId);
  if (!track) throw new ToolError(`There is no animation track "${trackId}". canvas_state lists the tracks. Nothing was changed.`);
  return track;
}

/** The cel at a frame of one track, with `view`, the timeline as only that track. */
export function requireSpanAt(snapshot: McpEditorSnapshot, frame: number, trackId: string = MAIN_TRACK_ID) {
  const tl = requireTimeline(snapshot);
  const track = requireTrack(tl, trackId);
  const view = trackView(tl, trackId);
  const valid = new Set(snapshot.layers.map((l) => l.id));
  const span = getCelSpanAtFrame(view, frame, valid);
  if (!span) throw new ToolError(`Frame ${frame} has no cel${tl.tracks ? ` on track "${trackName(track)}"` : ''}.`);
  return { tl, view, span, valid };
}

export type DocPoint = { x: number; y: number };
export const pair = (p: DocPoint): [number, number] => [p.x, p.y];

export function parseRegion(raw: unknown): McpRegion | null {
  if (raw === undefined) return null;
  const r = raw as {
    shape: McpRegion['shape'];
    x?: number; y?: number; width?: number; height?: number;
    points?: Array<DocPoint | [number, number]>;
    tolerance?: number; contiguous?: boolean; allLayers?: boolean;
    expand?: number; feather?: number; invert?: boolean;
  };
  const edge = { expand: r.expand ?? 0, feather: r.feather ?? 0, invert: r.invert ?? false };
  switch (r.shape) {
    case 'rectangle':
      if (r.x === undefined || r.y === undefined || r.width === undefined || r.height === undefined) {
        throw new ToolError('A rectangle region needs x, y, width and height.');
      }
      return { ...edge, shape: 'rectangle', x: r.x, y: r.y, width: r.width, height: r.height };
    case 'polygon':
      if (!r.points) throw new ToolError('A polygon region needs points.');
      return { ...edge, shape: 'polygon', points: r.points.map((p) => (Array.isArray(p) ? [p[0], p[1]] : pair(p))) };
    case 'magic_wand':
      if (r.x === undefined || r.y === undefined) throw new ToolError('A magic_wand region needs x and y.');
      return {
        ...edge, shape: 'magic_wand', x: r.x, y: r.y,
        tolerance: r.tolerance ?? 32, contiguous: r.contiguous ?? true, allLayers: r.allLayers ?? false,
      };
    case 'layer_pixels':
      return { ...edge, shape: 'layer_pixels' };
  }
}

export function parseStops(raw: unknown): McpGradientRequest['stops'] {
  return (raw as Array<{ position: number; color: string; opacity?: number }>)
    .map((s) => ({ position: s.position, color: s.color.toUpperCase(), opacity: s.opacity ?? 1 }))
    .sort((a, b) => a.position - b.position);
}

/** read: no checks. editor: waits while the artist is busy. write: busy and `expectedRevision` checks, joins agent undo. */
type McpToolKind = 'read' | 'editor' | 'write';

export interface McpToolContext {
  ctx: McpCallContext;
  /** Already checked against the tool's schema. */
  args: Record<string, unknown>;
  adapter: McpEditorAdapter;
  /** Checked against the active document. */
  snapshot: McpEditorSnapshot;
  options: DispatchOptions;
  /** Reads the document again, throwing a `ToolError` if it is no longer the active one. */
  readSnapshot(): McpEditorSnapshot;
  /** Ends a write: marks the document edited, records the change for agent undo and reports the new revision. */
  finishWrite(
    summary: string,
    changedLayerIds: string[],
    extra?: Record<string, unknown>,
    changed?: boolean
  ): Promise<McpCallToolResult>;
  /** `finishWrite` for a paint tool that may turn out to change no pixels. */
  finishPaint(res: { modified: boolean }, layer: LayerItem, done: string, nothing: string): Promise<McpCallToolResult>;
  /** The colour a call gave, or the foreground colour, in upper case. */
  colorOf(value: unknown): string;
  /** `canvas_state` of a tab the call has just switched to. */
  showCanvas(docId: string): Promise<McpCallToolResult>;
}

export interface McpTool {
  name: string;
  /** Short name for the client's tool list. */
  title: string;
  description: string;
  /** A write tool's schema takes `expectedRevision` (the `revision` fragment). */
  schema: JsonSchema;
  kind: McpToolKind;
  /** May run inside `batch_edit`. Defaults to true for write tools only. */
  batch?: boolean;
  /** Offered only on the permanent connection, never on one-time grants. */
  linkOnly?: boolean;
  /**
   * Works on the app, not on a shared document: it also runs with no canvas open, and it may end on
   * another tab. Such a tool has no `snapshot` and cannot finish a write. Set it on `linkOnly`
   * tools only: a one-time grant covers one document.
   */
  needsDocument?: false;
  destructive?: boolean;
  run(tool: McpToolContext): Promise<McpCallToolResult>;
}
