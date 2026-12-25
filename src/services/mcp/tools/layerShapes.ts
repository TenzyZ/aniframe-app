/**
 * Reshaping and combining layers: merge, text edits, liquify, warp, comic panels
 * and enclose fills.
 */
import type { ComicFrame, LayerItem, TextLayerData } from '../../../types/editor';
import { isFolderLikeLayer } from '../../../types/editor';
import { getFolderDescendantIds } from '../../../hooks/layerManager/layerTreeOps';
import { divideFramesInFolder } from '../../../utils/frameEngine';
import { panelBounds } from '../../../utils/panelBounds';
import {
  COORDS,
  MCP_LIMITS,
  coordinate,
  docPoint,
  hexColor,
  layerId,
  objectSchema,
  paintColor,
  point,
  polygonPoints,
  revision,
  unitInterval,
  type JsonSchema,
} from '../mcpSchema';
import { hiddenCels, paintTarget } from '../celTargeting';
import { getTimelineCelIds } from '../../../utils/animationEngine';
import {
  ToolError,
  findLayer,
  isHiddenCel,
  isLockedWithAncestors,
  pair,
  requireArrangeableLayer,
  requireEditableLayer,
  requirePaintableLayer,
  type DocPoint,
  type McpTool,
  type McpToolContext,
} from '../mcpToolKit';

type McpLiquifyMode =
  | 'push' | 'push-left' | 'push-right' | 'expand' | 'pinch' | 'twirl-cw' | 'twirl-ccw' | 'reconstruct';

interface McpLiquifyStroke {
  mode: McpLiquifyMode;
  size: number;
  strength: number;
  hardness: number;
  /** Segments of one native step each. `dwell` waits a frame first, as holding the pointer does. */
  steps: Array<{ from: DocPoint; to: DocPoint; pressure: number; dwell: boolean }>;
}

type McpWarp =
  | { mode: 'perspective'; corners: [DocPoint, DocPoint, DocPoint, DocPoint] }
  | { mode: 'puppet'; pins: Array<{ from: DocPoint; to: DocPoint }> };

interface McpPanelsRequest {
  name: string | null;
  aboveLayerId: string | null;
  panels: DocPoint[][];
  style: McpPanelStyle;
}

/** What a call leaves out comes from the artist's frame tool settings. */
interface McpPanelStyle {
  borderWidth?: number;
  gutterVertical?: number;
  gutterHorizontal?: number;
  borderColor?: string;
  fillColor?: string;
  transparent?: boolean;
}

interface McpEncloseRequest {
  layerId: string;
  points: Array<[number, number]>;
  /** Null fills inside the outline; a number brushes over missed gaps along the points. */
  brushRadius: number | null;
  gapsOnly: boolean;
  color: string;
  opacity: number;
  tolerance: number;
  closeGap: number;
  expand: number;
  referAllLayers: boolean;
  /** Cels not shown on the target's frame: their lines do not count. */
  hiddenLayerIds: string[];
}

export interface LayerShapesAdapter {
  mergeFolder(docId: string, folderId: string): Promise<{ layerId: string }>;
  /** Null when nothing visible has paint. */
  mergeVisible(docId: string, name: string): Promise<{ layerId: string } | null>;
  updateText(docId: string, layerId: string, patch: Partial<TextLayerData>): Promise<void>;
  liquify(docId: string, layerIds: string[], strokes: McpLiquifyStroke[]): Promise<{ modified: boolean }>;
  warp(docId: string, layerIds: string[], warp: McpWarp): Promise<{ modified: boolean }>;
  /** A frame folder and, inside it, an empty layer to draw on. */
  addPanels(docId: string, request: McpPanelsRequest): Promise<{ folderId: string; layerId: string }>;
  setPanels(docId: string, folderId: string, frames: ComicFrame[]): Promise<void>;
  encloseFill(docId: string, request: McpEncloseRequest): Promise<{ modified: boolean }>;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    layerShapes: LayerShapesAdapter;
  }
}

const shapes = (tool: McpToolContext) => tool.adapter.groups.layerShapes;

/** The layers a warp moves: one, or every painted layer of a folder, which all have to be able to move. */
function warpTargets(tool: McpToolContext, layer: LayerItem): string[] {
  const { adapter, snapshot } = tool;
  // A single drawing that is not shown is checked as on its own frame.
  if (isHiddenCel(snapshot, layer.id)) return [paintTarget(adapter, snapshot, layer.id).layer.id];
  const ids = isFolderLikeLayer(layer)
    ? getFolderDescendantIds(snapshot.layers, layer.id).filter((id) => {
        const child = findLayer(snapshot, id);
        return !isFolderLikeLayer(child) && child.type !== 'adjustment';
      })
    : [layer.id];
  if (ids.length === 0) throw new ToolError(`Folder "${layer.name}" is empty.`);
  for (const id of ids) requirePaintableLayer(adapter, snapshot, id);
  return ids;
}

/** What merging a folder would silently lose, or null. */
function mergeLoss(tool: McpToolContext, layer: LayerItem): string | null {
  if (!tool.adapter.isLayerEffectivelyVisible(layer.id)) return `"${layer.name}" is hidden and would be discarded`;
  if (layer.type === 'frame-folder') return `the panels of "${layer.name}" would be lost`;
  if (layer.type === 'vector') return `the editable strokes of "${layer.name}" would be lost, unless you use layer_rasterize on it first`;
  if (layer.toneEnabled) return `the screentone of "${layer.name}" would be lost`;
  if (Object.values(layer.styles ?? {}).some((style) => style?.enabled)) return `the layer styles of "${layer.name}" would be lost`;
  if (tool.snapshot.colorMode === 'color' && layer.expressionColor && layer.expressionColor !== 'color') {
    return `the ${layer.expressionColor} display of "${layer.name}" would be lost`;
  }
  return null;
}

/** Whether something in a pass-through folder blends with, or adjusts, what lies under the folder. */
function reachesBelow(layers: LayerItem[], folder: LayerItem, inside: string[]): boolean {
  if (folder.blendMode !== 'pass-through') return false;
  const ids = new Set(inside);
  // Layers are listed top first.
  const nothingBelow = !layers.slice(layers.findIndex((l) => l.id === folder.id) + 1).some((l) => !ids.has(l.id) && l.visible);
  if (nothingBelow) return false;
  const reaches = (layer: LayerItem) => {
    if (layer.clipped || (layer.type !== 'adjustment' && (layer.blendMode === 'normal' || layer.blendMode === 'pass-through'))) {
      return false;
    }
    // A folder that is not pass-through in between keeps the effect to itself.
    for (let id = layer.parentId; id && id !== folder.id; ) {
      const parent = layers.find((l) => l.id === id);
      if (parent?.blendMode !== 'pass-through') return false;
      id = parent.parentId;
    }
    return true;
  };
  return layers.some((l) => ids.has(l.id) && reaches(l));
}

const layerMerge: McpTool = {
  name: 'layer_merge',
  title: 'Merge layers',
  description:
    'Flatten a folder into one paint layer (folderId), or copy everything visible into a new layer on top (visible true; drawings only, originals stay). For two stacked layers use layer_merge_down.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      folderId: layerId,
      visible: { type: 'boolean' },
      name: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxLayerName, description: 'With visible. Defaults to Merged.' },
    },
    ['expectedRevision']
  ),
  kind: 'write',
  destructive: true,
  async run(tool) {
    const { args, adapter, snapshot, ctx } = tool;
    const visible = args.visible === true;
    if (visible === (args.folderId !== undefined)) throw new ToolError('Give either folderId or visible true.');

    if (visible) {
      if (snapshot.timeline && getTimelineCelIds(snapshot.timeline).length > 0) {
        throw new ToolError('In an animation this would merge the drawings of every frame. Merge a folder instead.');
      }
      const made = await shapes(tool).mergeVisible(ctx.docId, (args.name as string | undefined)?.trim() || 'Merged');
      if (!made) return tool.finishWrite('Nothing visible has paint.', [], {}, false);
      return tool.finishWrite('Copied everything visible into a new layer.', [made.layerId], { layerId: made.layerId });
    }

    if (args.name !== undefined) throw new ToolError('name only applies with visible. Use layer_update to rename.');
    const folder = requireEditableLayer(adapter, snapshot, args.folderId as string);
    if (!isFolderLikeLayer(folder)) throw new ToolError(`"${folder.name}" is not a folder.`);
    const inside = getFolderDescendantIds(snapshot.layers, folder.id);
    if (inside.length === 0) throw new ToolError(`Folder "${folder.name}" is empty.`);
    for (const id of [folder.id, ...inside]) {
      const layer = requireArrangeableLayer(snapshot, id, 'Merging it would break the timeline.');
      const loss = mergeLoss(tool, layer);
      if (loss) throw new ToolError(`Cannot merge: ${loss}. Remove that first, or use visible true for a flattened copy.`);
    }
    if (reachesBelow(snapshot.layers, folder, inside)) {
      throw new ToolError(
        `Cannot merge: the blending or adjustment layers in "${folder.name}" also change the layers below it, so the picture would look different. Nothing was changed. Use visible true for a flattened copy, or set those layers to Normal first.`
      );
    }
    const { layerId: made } = await shapes(tool).mergeFolder(ctx.docId, folder.id);
    return tool.finishWrite(`Merged folder "${folder.name}" into one layer.`, [made], { layerId: made });
  },
};

const TEXT_ARGS = [
  'text', 'x', 'y', 'size', 'color', 'fontFamily', 'bold', 'italic', 'align', 'vertical', 'maxWidth', 'outlineColor', 'outlineWidth',
] as const;

const textUpdate: McpTool = {
  name: 'text_update',
  title: 'Edit text',
  description:
    'Change the words, place or style of a text layer, made with text_add or by the artist. Takes the same fields as text_add; those left out stay. outlineWidth 0 removes the outline, maxWidth 0 removes wrapping.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      text: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxTextLength },
      x: coordinate,
      y: coordinate,
      size: { type: 'integer', minimum: 6, maximum: 400 },
      color: { type: 'string', pattern: hexColor.pattern },
      fontFamily: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[\\p{L}\\p{N} _-]+$' },
      bold: { type: 'boolean' },
      italic: { type: 'boolean' },
      align: { type: 'string', enum: ['left', 'center', 'right'] },
      vertical: { type: 'boolean' },
      maxWidth: { type: 'number', minimum: 0, maximum: MCP_LIMITS.maxCoordinate },
      outlineColor: { type: 'string', pattern: hexColor.pattern },
      outlineWidth: { type: 'number', minimum: 0, maximum: 24 },
    },
    ['expectedRevision', 'layerId']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, snapshot, ctx } = tool;
    const layer = requireEditableLayer(adapter, snapshot, args.layerId as string);
    if (layer.type !== 'text' || !layer.textData) throw new ToolError(`"${layer.name}" is not a text layer.`);
    if (TEXT_ARGS.every((key) => args[key] === undefined)) throw new ToolError(`Give at least one of ${TEXT_ARGS.join(', ')}.`);
    if (args.text !== undefined && !(args.text as string).trim()) throw new ToolError('The text cannot be blank.');
    const maxWidth = args.maxWidth as number | undefined;
    if (maxWidth !== undefined && maxWidth > 0 && maxWidth < 24) throw new ToolError('maxWidth is 0 (no wrapping) or at least 24.');
    const outlineWidth = args.outlineWidth as number | undefined;
    if (outlineWidth === 0 && args.outlineColor !== undefined) throw new ToolError('outlineColor does not apply when outlineWidth is 0.');

    const patch: Partial<TextLayerData> = {
      ...(args.text === undefined ? {} : { text: args.text as string }),
      ...(args.x === undefined ? {} : { x: Math.round(args.x as number) }),
      ...(args.y === undefined ? {} : { y: Math.round(args.y as number) }),
      ...(args.size === undefined ? {} : { fontSize: args.size as number }),
      ...(args.color === undefined ? {} : { color: (args.color as string).toUpperCase() }),
      ...(args.fontFamily === undefined ? {} : { fontFamily: args.fontFamily as string }),
      ...(args.bold === undefined ? {} : { bold: args.bold as boolean }),
      ...(args.italic === undefined ? {} : { italic: args.italic as boolean }),
      ...(args.align === undefined ? {} : { align: args.align as TextLayerData['align'] }),
      ...(args.vertical === undefined ? {} : { writingMode: args.vertical ? 'vertical-rl' : 'horizontal-tb' }),
      ...(maxWidth === undefined ? {} : { maxWidth: maxWidth || null }),
      ...(args.outlineColor === undefined ? {} : { outline: true, outlineColor: (args.outlineColor as string).toUpperCase() }),
      ...(outlineWidth === undefined ? {} : outlineWidth === 0 ? { outline: false } : { outline: true, outlineWidth }),
    };
    await shapes(tool).updateText(ctx.docId, layer.id, patch);
    return tool.finishWrite(`Updated the text of "${layer.name}".`, [layer.id], { layerId: layer.id });
  },
};

const RATE_MODES = new Set<McpLiquifyMode>(['expand', 'pinch', 'twirl-cw', 'twirl-ccw', 'reconstruct']);
const MAX_LIQUIFY_STEPS = 600;
const TOO_LONG = 'The strokes are too long for one call. Use a larger size or split them.';

type LiquifyInput = {
  mode: McpLiquifyMode;
  size: number;
  strength?: number;
  hardness?: number;
  repeat?: number;
  points: Array<DocPoint & { pressure?: number }>;
};

/** The engine loses strength on a long step, so a path is cut into short ones. */
function liquifySteps({ mode, size, repeat, points }: LiquifyInput): McpLiquifyStroke['steps'] {
  const rate = RATE_MODES.has(mode);
  const maxStep = rate ? Math.max(4, size / 8) : Math.max(4, size * 0.2) * 6;
  const held = points.every((p) => p.x === points[0].x && p.y === points[0].y);
  if (held) {
    if (!rate) throw new ToolError(`${mode} drags the paint, so it needs points that move.`);
    const { x, y, pressure = 1 } = points[0];
    return Array.from({ length: repeat ?? 15 }, () => ({ from: { x, y }, to: { x, y }, pressure, dwell: true }));
  }
  if (repeat !== undefined) throw new ToolError('repeat only applies to a single point held in place.');
  const steps: McpLiquifyStroke['steps'] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const count = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / maxStep);
    // Checked before building: a long path would make millions of steps and freeze the app.
    if (steps.length + count > MAX_LIQUIFY_STEPS) throw new ToolError(TOO_LONG);
    for (let s = 0; s < count; s++) {
      const at = (t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      const pressure = (a.pressure ?? 1) + ((b.pressure ?? 1) - (a.pressure ?? 1)) * ((s + 1) / count);
      steps.push({ from: at(s / count), to: at((s + 1) / count), pressure, dwell: false });
    }
  }
  return steps;
}

const liquifyStroke: McpTool = {
  name: 'liquify_stroke',
  title: 'Liquify',
  description:
    'Reshape paint like soft clay: push it along a path, or expand, pinch, twirl or reconstruct (undo the warp of earlier strokes in the same call) under the brush. For fixing proportions, hair, cloth and smoke. A folder moves as one. A single point is held for repeat frames. ' + COORDS,
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      strokes: {
        type: 'array',
        minItems: 1,
        maxItems: 16,
        items: objectSchema(
          {
            mode: {
              type: 'string',
              enum: ['push', 'push-left', 'push-right', 'expand', 'pinch', 'twirl-cw', 'twirl-ccw', 'reconstruct'],
            },
            size: { type: 'number', minimum: 8, maximum: 1000, description: 'Brush diameter in pixels.' },
            strength: { type: 'number', minimum: 0.01, maximum: 1, description: 'Defaults to 0.5.' },
            hardness: { ...unitInterval, description: 'Defaults to 0.5.' },
            points: { type: 'array', minItems: 1, maxItems: 64, items: point },
            repeat: { type: 'integer', minimum: 1, maximum: 60, description: 'Held point only. Defaults to 15.' },
          },
          ['mode', 'size', 'points']
        ),
      },
    },
    ['expectedRevision', 'layerId', 'strokes']
  ),
  kind: 'write',
  async run(tool) {
    const { args, snapshot, ctx, options } = tool;
    const layer = findLayer(snapshot, args.layerId as string);
    const ids = warpTargets(tool, layer);
    const input = args.strokes as LiquifyInput[];
    if (input[0].mode === 'reconstruct') {
      throw new ToolError('reconstruct only takes back warping done earlier in the same call. Use agent_undo for a finished one.');
    }
    const strokes: McpLiquifyStroke[] = input.map((s) => ({
      mode: s.mode,
      size: s.size,
      strength: s.strength ?? 0.5,
      hardness: s.hardness ?? 0.5,
      steps: liquifySteps(s),
    }));
    const total = strokes.reduce((n, s) => n + s.steps.length, 0);
    if (total > MAX_LIQUIFY_STEPS) throw new ToolError(TOO_LONG);
    options.onCursor?.(input.map((s) => s.points));
    const res = await shapes(tool).liquify(ctx.docId, ids, strokes);
    if (!res.modified) return tool.finishPaint(res, layer, '', 'The liquify did not change any pixels.');
    return tool.finishWrite(`Liquified "${layer.name}".`, ids, { modified: true, layerId: layer.id });
  },
};

/** Corners in order round a convex shape, so the picture does not fold over itself. */
function isConvex(corners: DocPoint[]): boolean {
  const turns = corners.map((a, i) => {
    const b = corners[(i + 1) % corners.length];
    const c = corners[(i + 2) % corners.length];
    return Math.sign((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x));
  });
  return turns[0] !== 0 && turns.every((turn) => turn === turns[0]);
}

const layerWarp: McpTool = {
  name: 'layer_warp',
  title: 'Warp',
  description:
    'Bend a layer or folder. corners: perspective or free distort, where the four corners of the painted area go (top left, top right, bottom right, bottom left). pins: puppet warp, each dragging the drawing from one point to another; a pin with equal from and to holds still. For move, scale and rotate use layer_transform. ' +
    COORDS,
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      corners: { type: 'array', minItems: 4, maxItems: 4, items: docPoint },
      pins: { type: 'array', minItems: 1, maxItems: 32, items: objectSchema({ from: docPoint, to: docPoint }, ['from', 'to']) },
    },
    ['expectedRevision', 'layerId']
  ),
  kind: 'write',
  async run(tool) {
    const { args, snapshot, ctx, options } = tool;
    if ((args.corners === undefined) === (args.pins === undefined)) throw new ToolError('Give either corners or pins.');
    const layer = findLayer(snapshot, args.layerId as string);
    const ids = warpTargets(tool, layer);
    let warp: McpWarp;
    if (args.corners !== undefined) {
      const corners = args.corners as [DocPoint, DocPoint, DocPoint, DocPoint];
      if (!isConvex(corners)) throw new ToolError('The corners must go round a convex four-sided shape.');
      options.onCursor?.([corners]);
      warp = { mode: 'perspective', corners };
    } else {
      const pins = args.pins as Array<{ from: DocPoint; to: DocPoint }>;
      options.onCursor?.(pins.map((pin) => [pin.from, pin.to]));
      warp = { mode: 'puppet', pins };
    }
    const res = await shapes(tool).warp(ctx.docId, ids, warp);
    if (!res.modified) return tool.finishPaint(res, layer, '', 'The warp did not change any pixels.');
    return tool.finishWrite(`Warped "${layer.name}".`, ids, { modified: true, layerId: layer.id });
  },
};

const panelSize: JsonSchema = { type: 'number', minimum: 8, maximum: MCP_LIMITS.maxCoordinate };
const gutter: JsonSchema = { type: 'number', minimum: 0, maximum: 1000 };

type PanelInput = { x?: number; y?: number; width?: number; height?: number; points?: DocPoint[] };

function panelPolygon(panel: PanelInput, index: number): DocPoint[] {
  const { x, y, width, height, points } = panel;
  const rect = [x, y, width, height].filter((v) => v !== undefined).length;
  if (points && rect === 0) return points;
  if (!points && rect === 4) {
    return [{ x: x!, y: y! }, { x: x! + width!, y: y! }, { x: x! + width!, y: y! + height! }, { x: x!, y: y! + height! }];
  }
  throw new ToolError(`Panel ${index + 1} needs x, y, width and height, or points.`);
}

const STYLE_ARGS = ['borderWidth', 'gutterVertical', 'gutterHorizontal', 'borderColor', 'fillColor', 'transparent'] as const;

const comicPanels: McpTool = {
  name: 'comic_panels',
  title: 'Comic panels',
  description:
    'Manga and storyboard page layout. panels: make a frame folder with bordered panels and a layer inside to draw on (newLayerId); paint there stays inside the panels. folderId with cuts: split panels along straight lines that cross them from edge to edge, leaving gutters. Left-out style follows the artist\'s frame tool. ' +
    COORDS,
  schema: objectSchema(
    {
      expectedRevision: revision,
      panels: {
        type: 'array',
        minItems: 1,
        maxItems: 32,
        items: objectSchema({ x: coordinate, y: coordinate, width: panelSize, height: panelSize, points: polygonPoints(3) }),
      },
      folderId: { ...layerId, description: 'The frame folder to cut.' },
      cuts: { type: 'array', minItems: 1, maxItems: 16, items: objectSchema({ start: docPoint, end: docPoint }, ['start', 'end']) },
      name: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxLayerName },
      aboveLayerId: { ...layerId, description: 'Put the new folder above this layer. Defaults to the top.' },
      borderWidth: { type: 'number', minimum: 0, maximum: 100 },
      gutterVertical: { ...gutter, description: 'Gap left by a vertical cut, in pixels.' },
      gutterHorizontal: gutter,
      borderColor: { type: 'string', pattern: hexColor.pattern },
      fillColor: { type: 'string', pattern: hexColor.pattern, description: 'Paper inside the panels.' },
      transparent: { type: 'boolean', description: 'No paper inside the panels.' },
    },
    ['expectedRevision']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, snapshot, ctx, options } = tool;
    if ((args.panels === undefined) === (args.cuts === undefined)) {
      throw new ToolError('Give panels to make a page, or folderId with cuts to split one.');
    }

    if (args.panels !== undefined) {
      if (args.folderId !== undefined) throw new ToolError('folderId only applies with cuts.');
      if (args.transparent === true && args.fillColor !== undefined) throw new ToolError('fillColor does not apply when transparent is true.');
      const panels = (args.panels as PanelInput[]).map(panelPolygon);
      panels.forEach((polygon, i) => {
        const box = panelBounds(polygon);
        if (box.x >= snapshot.width || box.y >= snapshot.height || box.x + box.width <= 0 || box.y + box.height <= 0) {
          throw new ToolError(`Panel ${i + 1} lies outside the ${snapshot.width}x${snapshot.height} canvas.`);
        }
      });
      const aboveLayerId = (args.aboveLayerId as string | undefined) ?? null;
      if (aboveLayerId !== null) {
        const target = findLayer(snapshot, aboveLayerId);
        const parent = target.parentId ? snapshot.layers.find((l) => l.id === target.parentId) : undefined;
        if (parent && isLockedWithAncestors(snapshot, parent)) throw new ToolError('That folder is locked by the artist.');
      }
      options.onCursor?.(panels);
      const style = Object.fromEntries(STYLE_ARGS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]])) as McpPanelStyle;
      const made = await shapes(tool).addPanels(ctx.docId, {
        name: (args.name as string | undefined)?.trim() || null,
        aboveLayerId,
        panels,
        style,
      });
      return tool.finishWrite(
        `Made a frame folder with ${panels.length} panel(s). Draw on layer ${made.layerId}.`,
        [made.layerId],
        { layerId: made.folderId, newLayerId: made.layerId }
      );
    }

    const unused = ['name', 'aboveLayerId', 'borderWidth', 'borderColor', 'fillColor', 'transparent']
      .find((key) => args[key] !== undefined);
    if (unused) throw new ToolError(`${unused} does not apply to cuts.`);
    if (args.folderId === undefined) throw new ToolError('cuts need the folderId of a frame folder.');
    const folder = requireEditableLayer(adapter, snapshot, args.folderId as string);
    if (folder.type !== 'frame-folder' || !folder.comicFrames?.length) {
      throw new ToolError(`"${folder.name}" is not a frame folder with panels.`);
    }
    let frames: ComicFrame[] = folder.comicFrames.map((f) => ({
      ...f,
      gutterVertical: (args.gutterVertical as number | undefined) ?? f.gutterVertical,
      gutterHorizontal: (args.gutterHorizontal as number | undefined) ?? f.gutterHorizontal,
    }));
    const cuts = args.cuts as Array<{ start: DocPoint; end: DocPoint }>;
    cuts.forEach(({ start, end }, i) => {
      const result = divideFramesInFolder(frames, start, end);
      if (!result.divided) throw new ToolError(`Cut ${i + 1} splits no panel. Run it past both edges of one.`);
      frames = result.frames.map((f, n) => ({ ...f, id: `${f.id}-${i}-${n}`, layerId: folder.id }));
    });
    options.onCursor?.(cuts.map(({ start, end }) => [start, end]));
    await shapes(tool).setPanels(ctx.docId, folder.id, frames);
    return tool.finishWrite(`"${folder.name}" now has ${frames.length} panels.`, [folder.id], {
      layerId: folder.id,
      panels: frames.map((f) => panelBounds(f.polygon)),
    });
  },
};

const fillEnclosed: McpTool = {
  name: 'fill_enclosed',
  title: 'Enclose fill',
  description:
    'Colour every closed area of the line art inside an outline at once, instead of one fill_area per area. gapsOnly fills only the areas still empty. With brushRadius, points is a brush path that fills small missed gaps it passes over. Paint on a layer below the lines. ' +
    COORDS,
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      points: polygonPoints(1),
      brushRadius: { type: 'number', minimum: 2, maximum: 256 },
      gapsOnly: { type: 'boolean' },
      color: paintColor,
      opacity: unitInterval,
      tolerance: { type: 'integer', minimum: 0, maximum: 255, description: 'Defaults to 32.' },
      closeGap: { type: 'integer', minimum: 0, maximum: 40, description: 'Defaults to 4.' },
      expand: { type: 'integer', minimum: 0, maximum: 32, description: 'Grow under the lines. Try 2.' },
      referAllLayers: { type: 'boolean', description: 'Lines on every visible layer count. Defaults to true.' },
    },
    ['expectedRevision', 'layerId', 'points']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, snapshot, ctx, options } = tool;
    const { layer } = paintTarget(adapter, snapshot, args.layerId as string);
    const points = args.points as DocPoint[];
    const brushRadius = (args.brushRadius as number | undefined) ?? null;
    if (brushRadius === null && points.length < 3) throw new ToolError('An outline needs at least 3 points.');
    if (brushRadius !== null && args.gapsOnly !== undefined) throw new ToolError('gapsOnly does not apply with brushRadius.');
    options.onCursor?.([points]);
    const res = await shapes(tool).encloseFill(ctx.docId, {
      layerId: layer.id,
      points: points.map(pair),
      brushRadius,
      gapsOnly: args.gapsOnly === true,
      color: tool.colorOf(args.color),
      opacity: (args.opacity as number | undefined) ?? 1,
      tolerance: (args.tolerance as number | undefined) ?? 32,
      closeGap: (args.closeGap as number | undefined) ?? 4,
      expand: (args.expand as number | undefined) ?? 0,
      referAllLayers: (args.referAllLayers as boolean | undefined) ?? true,
      hiddenLayerIds: hiddenCels(snapshot.timeline, layer.id),
    });
    return tool.finishPaint(res, layer, `Filled the closed areas on "${layer.name}".`, 'No closed area was found to fill.');
  },
};

export const layerShapesTools: McpTool[] = [
  layerMerge, textUpdate, liquifyStroke, layerWarp, comicPanels, fillEnclosed,
];

export const layerShapesGuide =
  'SHAPING: For a manga or storyboard page, comic_panels makes the panels first, then draw inside the frame folder. fill_enclosed flats many closed areas in one go. Fix a drawing without redrawing it with liquify_stroke (soft pushes and swelling) or layer_warp (perspective, puppet pins). text_update edits lettering; layer_merge flattens.';
