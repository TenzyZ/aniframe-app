/**
 * Editable vector layers: draw strokes, read them and change single ones, all by layer and stroke
 * ID, without moving the playhead, the active layer or the selection.
 */
import type { LayerItem, VectorKnot, VectorStroke } from '../../../types/editor';
import { importSvg, MAX_SVG_BYTES, type SvgImportOptions } from '../../../utils/svgImport';
import { computeStrokeBounds, withStrokeWidth } from '../../../utils/vectorEngine';
import {
  COORDS,
  MCP_LIMITS,
  coordinate,
  hexColor,
  layerId,
  objectSchema,
  revision,
  unitInterval,
  type JsonSchema,
} from '../mcpSchema';
import {
  ToolError,
  findLayer,
  isLockedWithAncestors,
  requireEditableLayer,
  textResult,
  type McpTool,
  type McpToolContext,
} from '../mcpToolKit';
import { guardCommit } from './commitGuard';

export interface VectorChange {
  add?: VectorStroke[];
  replace?: { id: string; with: VectorStroke[] }[];
  front?: string[];
  back?: string[];
}

export interface VectorAdapter {
  /** One undo step on the layer's strokes; returns the IDs of the strokes it added. */
  commit(docId: string, layerId: string, change: VectorChange, label: string): Promise<{ addedIds: string[] }>;
  /** A new vector layer with its first strokes, as one undo step, left unselected. */
  addLayer(
    docId: string,
    request: { name: string; aboveLayerId: string | null },
    change: VectorChange,
    label: string
  ): Promise<{ layerId: string; addedIds: string[] }>;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    vector: VectorAdapter;
  }
}

const NOTHING = 'Nothing was changed.';
const MAX_WIDTH = 512;
/** Points one `vector_list` answer may carry. */
const LIST_POINTS = 4000;

type Pair = [number, number];
type WirePoint = [number, number, number?] | { x: number; y: number; pressure?: number; in?: Pair; out?: Pair };

const pair: JsonSchema = { type: 'array', items: coordinate, minItems: 2, maxItems: 2 };
const path: JsonSchema = {
  type: 'array',
  minItems: 1,
  maxItems: MCP_LIMITS.maxPointsTotal,
  description: '[x,y] or [x,y,pressure]; {x,y,in,out} adds Bezier handles.',
  items: {
    anyOf: [
      { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3 },
      objectSchema({ x: coordinate, y: coordinate, pressure: unitInterval, in: pair, out: pair }, ['x', 'y']),
    ],
  },
};
/** Points as in `path`, without repeating the whole description to every model; `knot` checks them. */
const holes: JsonSchema = {
  type: 'array',
  maxItems: 64,
  items: { type: 'array', minItems: 1, maxItems: MCP_LIMITS.maxPointsTotal, items: { anyOf: [{ type: 'array' }, { type: 'object' }] } },
};
const paint: JsonSchema = { type: 'string', pattern: '^(#[0-9A-Fa-f]{6}|none)$' };
const width: JsonSchema = { type: 'number', minimum: 0.5, maximum: MAX_WIDTH };

interface WireStroke {
  points: WirePoint[];
  closed?: boolean;
  straight?: boolean;
  color?: string;
  width?: number;
  opacity?: number;
  hardness?: number;
  fill?: string;
  fillRule?: 'nonzero' | 'evenodd';
  holes?: WirePoint[][];
  name?: string;
}

const upper = (color: string) => (color === 'none' ? color : color.toUpperCase());

function knot(point: WirePoint, strokeWidth: number, where: string): VectorKnot {
  const p = Array.isArray(point) ? { x: point[0], y: point[1], pressure: point[2] } : point;
  const pressure = p.pressure ?? 1;
  const inRange = (v: number) => Number.isFinite(v) && Math.abs(v) <= MCP_LIMITS.maxCoordinate;
  const handles: { in?: Pair; out?: Pair } = Array.isArray(point) ? {} : point;
  const placed = [handles.in, handles.out].every((h) => h === undefined || (Array.isArray(h) && h.length === 2 && h.every(inRange)));
  if (!inRange(p.x) || !inRange(p.y) || !(pressure >= 0 && pressure <= 1) || !placed) {
    throw new ToolError(`${where} must be [x,y], [x,y,pressure] or {x,y,in,out} within range. ${NOTHING}`);
  }
  return {
    x: p.x,
    y: p.y,
    pressure,
    width: strokeWidth * Math.max(0.05, pressure),
    timestamp: 0,
    ...(handles.in ? { handleIn: { x: handles.in[0], y: handles.in[1] } } : {}),
    ...(handles.out ? { handleOut: { x: handles.out[0], y: handles.out[1] } } : {}),
  };
}

const knots = (points: WirePoint[], strokeWidth: number, where: string) =>
  points.map((p, i) => knot(p, strokeWidth, `${where}[${i}]`));

const hasHandles = (list: VectorKnot[]) => list.some((k) => k.handleIn || k.handleOut);

export function bounded(stroke: VectorStroke): VectorStroke {
  return { ...stroke, bounds: computeStrokeBounds(stroke.knots, stroke.closed, stroke.curveType) };
}

function countPoints(total: number, extra: number): number {
  if (total + extra > MCP_LIMITS.maxPointsTotal) {
    throw new ToolError(`A call can have at most ${MCP_LIMITS.maxPointsTotal} points. Split it. ${NOTHING}`);
  }
  return total + extra;
}

/** A vector layer, whatever its lock or visibility: enough to read it. */
function vectorLayer(tool: McpToolContext, id: string): LayerItem {
  const layer = findLayer(tool.snapshot, id);
  if (layer.type !== 'vector') {
    throw new ToolError(`Layer "${layer.name}" is a ${layer.type} layer. Strokes live on vector layers. ${NOTHING}`);
  }
  return layer;
}

function editableVectorLayer(tool: McpToolContext, id: string): LayerItem {
  vectorLayer(tool, id);
  return requireEditableLayer(tool.adapter, tool.snapshot, id);
}

const destination = {
  expectedRevision: revision,
  layerId,
  newLayer: objectSchema(
    { name: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxLayerName }, aboveLayerId: layerId },
    ['name']
  ),
};

export function vectorDestination(tool: McpToolContext) {
  const { args, snapshot } = tool;
  const newLayer = args.newLayer as { name: string; aboveLayerId?: string } | undefined;
  if ((args.layerId === undefined) === (newLayer === undefined)) {
    throw new ToolError(`Give layerId or newLayer, one of the two. ${NOTHING}`);
  }
  if (!newLayer) return { id: editableVectorLayer(tool, args.layerId as string).id };
  const aboveLayerId = newLayer.aboveLayerId ?? null;
  if (aboveLayerId !== null) {
    const parent = findLayer(snapshot, aboveLayerId).parentId;
    if (parent && isLockedWithAncestors(snapshot, findLayer(snapshot, parent))) {
      throw new ToolError(`That folder is locked by the artist. ${NOTHING}`);
    }
  }
  return { request: { name: newLayer.name.trim() || 'Vector', aboveLayerId } };
}

export async function addStrokes(tool: McpToolContext, target: ReturnType<typeof vectorDestination>, add: VectorStroke[], label: string) {
  const vector = tool.adapter.groups.vector;
  if (target.request) return vector.addLayer(tool.ctx.docId, target.request, { add }, label);
  const layerId = target.id;
  return { layerId, ...(await vector.commit(tool.ctx.docId, layerId, { add }, label)) };
}

const vectorDraw: McpTool = {
  name: 'vector_draw',
  title: 'Draw vector strokes',
  description:
    'Add editable strokes or filled shapes to a vector layer (layerId), or to a new one (newLayer). Returns their IDs for vector_edit. ' +
    COORDS,
  schema: objectSchema(
    {
      ...destination,
      strokes: {
        type: 'array',
        minItems: 1,
        maxItems: MCP_LIMITS.maxStrokes,
        items: objectSchema(
          {
            points: path,
            closed: { type: 'boolean' },
            straight: { type: 'boolean', description: 'Sharp corners instead of a smooth curve.' },
            color: { ...paint, description: 'Line colour, or none. Defaults to the foreground.' },
            width,
            opacity: unitInterval,
            hardness: unitInterval,
            fill: paint,
            fillRule: { type: 'string', enum: ['nonzero', 'evenodd'] },
            holes,
            name: { type: 'string', maxLength: MCP_LIMITS.maxLayerName },
          },
          ['points']
        ),
      },
    },
    ['expectedRevision', 'strokes']
  ),
  kind: 'write',
  async run(tool) {
    const { args, options } = tool;
    const target = vectorDestination(tool);

    let points = 0;
    const add = (args.strokes as WireStroke[]).map((s, i) => {
      const strokeWidth = s.width ?? 4;
      const color = s.color === 'none' ? 'none' : tool.colorOf(s.color);
      const main = knots(s.points, strokeWidth, `strokes[${i}].points`);
      const contours = s.holes?.map((hole, n) => ({ knots: knots(hole, strokeWidth, `strokes[${i}].holes[${n}]`) }));
      points = countPoints(points, main.length + (contours?.reduce((n, c) => n + c.knots.length, 0) ?? 0));
      const bezier = s.straight === true || hasHandles(main) || (contours?.some((c) => hasHandles(c.knots)) ?? false);
      return bounded({
        id: '',
        layerId: target.id ?? '',
        tool: 'pen',
        ...(bezier ? { curveType: 'bezier' as const } : {}),
        closed: s.closed ?? Boolean(s.fill && s.fill !== 'none'),
        ...(s.fill && s.fill !== 'none' ? { fillColor: upper(s.fill) } : {}),
        ...(s.fillRule ? { fillRule: s.fillRule } : {}),
        ...(contours ? { contours } : {}),
        ...(s.hardness === undefined ? {} : { hardness: s.hardness }),
        ...(s.name ? { name: s.name } : {}),
        knots: main,
        color,
        baseWidth: strokeWidth,
        opacity: s.opacity ?? 1,
        bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
      });
    });

    options.onCursor?.(add.map((s) => s.knots));
    await (await guardCommit(tool))();
    const made = await addStrokes(tool, target, add, 'Agent vector strokes');
    return tool.finishWrite(
      `Drew ${add.length} stroke(s) on vector layer ${made.layerId}.`,
      [made.layerId],
      { layerId: made.layerId, ids: made.addedIds }
    );
  },
};

const round = (v: number) => Math.round(v * 100) / 100;

function wirePoint(k: VectorKnot) {
  const pressure = round(k.pressure ?? 1);
  if (!k.handleIn && !k.handleOut) {
    return pressure === 1 ? [round(k.x), round(k.y)] : [round(k.x), round(k.y), pressure];
  }
  return {
    x: round(k.x),
    y: round(k.y),
    ...(pressure === 1 ? {} : { pressure }),
    ...(k.handleIn ? { in: [round(k.handleIn.x), round(k.handleIn.y)] } : {}),
    ...(k.handleOut ? { out: [round(k.handleOut.x), round(k.handleOut.y)] } : {}),
  };
}

export const pointCount = (s: VectorStroke) =>
  s.knots.length + (s.contours?.reduce((n, c) => n + c.knots.length, 0) ?? 0);

function boundsOf(s: VectorStroke) {
  const b = s.bounds ?? computeStrokeBounds(s.knots, s.closed, s.curveType);
  const x = Math.floor(b.minX);
  const y = Math.floor(b.minY);
  return { x, y, width: Math.ceil(b.maxX) - x, height: Math.ceil(b.maxY) - y };
}

const vectorList: McpTool = {
  name: 'vector_list',
  title: 'Read vector strokes',
  description:
    'List a vector layer\'s strokes, bottom to top: ID, bounds [x,y,width,height], colour, width, point count. points:true adds geometry; page with offset.',
  schema: objectSchema(
    {
      layerId,
      ids: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'string', minLength: 1, maxLength: 120 } },
      area: objectSchema(
        { x: coordinate, y: coordinate, width: { type: 'number', minimum: 0 }, height: { type: 'number', minimum: 0 } },
        ['x', 'y', 'width', 'height']
      ),
      points: { type: 'boolean' },
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    },
    ['layerId']
  ),
  kind: 'read',
  async run(tool) {
    const { args } = tool;
    const layer = vectorLayer(tool, args.layerId as string);
    let strokes = layer.vectorStrokes ?? [];
    const ids = args.ids as string[] | undefined;
    if (ids) {
      const unknown = ids.find((id) => !strokes.some((s) => s.id === id));
      if (unknown !== undefined) throw new ToolError(`Stroke "${unknown}" is not in this layer.`);
      strokes = strokes.filter((s) => ids.includes(s.id));
    }
    const area = args.area as { x: number; y: number; width: number; height: number } | undefined;
    if (area) {
      strokes = strokes.filter((s) => {
        const b = boundsOf(s);
        return b.x <= area.x + area.width && b.x + b.width >= area.x && b.y <= area.y + area.height && b.y + b.height >= area.y;
      });
    }

    const offset = (args.offset as number | undefined) ?? 0;
    const limit = (args.limit as number | undefined) ?? 100;
    const listed: Record<string, unknown>[] = [];
    let budget = LIST_POINTS;
    for (const s of strokes.slice(offset, offset + limit)) {
      const count = pointCount(s);
      if (args.points === true && listed.length > 0 && count > budget) break;
      const b = boundsOf(s);
      const geometry =
        args.points !== true
          ? {}
          : count > LIST_POINTS
            ? { geometryTooLong: true }
            : {
                geometry: s.knots.map(wirePoint),
                ...(s.contours ? { holes: s.contours.map((c) => c.knots.map(wirePoint)) } : {}),
              };
      budget -= count;
      listed.push({
        id: s.id,
        ...(s.name ? { name: s.name } : {}),
        bounds: [b.x, b.y, b.width, b.height],
        color: s.color,
        ...(s.fillColor ? { fill: s.fillColor } : {}),
        width: round(s.baseWidth),
        opacity: round(s.opacity),
        closed: Boolean(s.closed),
        points: count,
        ...geometry,
      });
    }
    const next = offset + listed.length;
    const result = {
      layerId: layer.id,
      total: strokes.length,
      strokes: listed,
      ...(next < strokes.length ? { nextOffset: next } : {}),
    };
    return textResult(JSON.stringify(result), result);
  },
};

interface WireChange {
  id: string;
  points?: WirePoint[];
  holes?: WirePoint[][];
  closed?: boolean;
  straight?: boolean;
  scale?: number | number[];
  rotate?: number;
  about?: Pair;
  move?: Pair;
  color?: string;
  width?: number;
  opacity?: number;
  fill?: string;
  order?: 'front' | 'back';
  delete?: boolean;
}

/** Scale, then rotate (clockwise), about one point; then move. */
function transformed(stroke: VectorStroke, change: WireChange): VectorStroke {
  if (change.scale === undefined && change.rotate === undefined && change.move === undefined) return stroke;
  const [sx, sy] = Array.isArray(change.scale) ? change.scale : [change.scale ?? 1, change.scale ?? 1];
  const b = boundsOf(stroke);
  const [ax, ay] = change.about ?? [b.x + b.width / 2, b.y + b.height / 2];
  const angle = ((change.rotate ?? 0) * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const [dx, dy] = change.move ?? [0, 0];
  const factor = Math.sqrt(Math.abs(sx * sy));
  const point = (x: number, y: number) => {
    const u = (x - ax) * sx;
    const v = (y - ay) * sy;
    return { x: ax + u * cos - v * sin + dx, y: ay + u * sin + v * cos + dy };
  };
  const apply = (list: VectorKnot[]) =>
    list.map((k) => ({
      ...k,
      ...point(k.x, k.y),
      width: k.width * factor,
      ...(k.handleIn ? { handleIn: point(k.handleIn.x, k.handleIn.y) } : {}),
      ...(k.handleOut ? { handleOut: point(k.handleOut.x, k.handleOut.y) } : {}),
    }));
  return {
    ...stroke,
    baseWidth: stroke.baseWidth * factor,
    knots: apply(stroke.knots),
    ...(stroke.contours ? { contours: stroke.contours.map((c) => ({ ...c, knots: apply(c.knots) })) } : {}),
  };
}

const CHANGES = ['points', 'holes', 'closed', 'scale', 'rotate', 'move', 'color', 'width', 'opacity', 'fill', 'order', 'delete'] as const;

function reshaped(stroke: VectorStroke, change: WireChange, where: string): VectorStroke {
  let next = stroke;
  if (change.points || change.holes) {
    const strokeWidth = stroke.baseWidth || 4;
    const main = change.points ? knots(change.points, strokeWidth, `${where}.points`) : stroke.knots;
    const contours = change.holes
      ? change.holes.map((hole, n) => ({ knots: knots(hole, strokeWidth, `${where}.holes[${n}]`) }))
      : stroke.contours;
    const bezier = change.straight === true || hasHandles(main) || (contours?.some((c) => hasHandles(c.knots)) ?? false);
    next = { ...next, knots: main, contours, curveType: bezier ? 'bezier' : change.straight === false ? undefined : next.curveType };
  }
  next = transformed(next, change);
  if (change.width !== undefined) next = withStrokeWidth(next, change.width);
  return {
    ...next,
    ...(change.closed === undefined ? {} : { closed: change.closed }),
    ...(change.color === undefined ? {} : { color: upper(change.color) }),
    ...(change.opacity === undefined ? {} : { opacity: change.opacity }),
    ...(change.fill === undefined ? {} : { fillColor: change.fill === 'none' ? null : upper(change.fill) }),
  };
}

const vectorEdit: McpTool = {
  name: 'vector_edit',
  title: 'Edit vector strokes',
  description:
    'Change single strokes by ID: reshape, move, scale or rotate (degrees) about a point, restyle, reorder or delete. All or nothing, one undo step.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      changes: {
        type: 'array',
        minItems: 1,
        maxItems: 200,
        items: objectSchema(
          {
            id: { type: 'string', minLength: 1, maxLength: 120 },
            points: path,
            holes,
            closed: { type: 'boolean' },
            straight: { type: 'boolean' },
            move: pair,
            scale: {
              anyOf: [
                { type: 'number', minimum: 0.01, maximum: 100 },
                { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number', minimum: -100, maximum: 100 } },
              ],
            },
            rotate: { type: 'number', minimum: -360, maximum: 360 },
            about: { ...pair, description: 'Centre of scale and rotate. Defaults to the stroke\'s middle.' },
            color: paint,
            width,
            opacity: unitInterval,
            fill: { ...paint, description: `${hexColor.description ?? '#RRGGBB'} or none.` },
            order: { type: 'string', enum: ['front', 'back'] },
            delete: { type: 'boolean' },
          },
          ['id']
        ),
      },
    },
    ['expectedRevision', 'layerId', 'changes']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, ctx, options } = tool;
    const layer = editableVectorLayer(tool, args.layerId as string);
    const existing = new Map((layer.vectorStrokes ?? []).map((s) => [s.id, s]));
    // Built up per stroke, so several changes to one stroke follow each other. Null deletes it.
    const next = new Map<string, VectorStroke | null>();
    const front: string[] = [];
    const back: string[] = [];
    let points = 0;
    (args.changes as WireChange[]).forEach((change, i) => {
      const where = `changes[${i}]`;
      const current = next.has(change.id) ? next.get(change.id) : existing.get(change.id);
      if (current === null) throw new ToolError(`Stroke "${change.id}" was deleted by an earlier change. ${NOTHING}`);
      if (!current) {
        throw new ToolError(`Stroke "${change.id}" is not in this layer. ${NOTHING} Call vector_list for the IDs.`);
      }
      if (!CHANGES.some((key) => change[key] !== undefined && change[key] !== false)) {
        if (change.closed === undefined) throw new ToolError(`${where} changes nothing. ${NOTHING}`);
      }
      points = countPoints(points, (change.points?.length ?? 0) + (change.holes?.flat().length ?? 0));
      if (change.delete) {
        next.set(change.id, null);
        return;
      }
      if (change.order) (change.order === 'front' ? front : back).push(change.id);
      // A change of order alone leaves the stroke as it is.
      if (CHANGES.some((key) => key !== 'order' && key !== 'delete' && change[key] !== undefined)) {
        next.set(change.id, bounded(reshaped(current, change, where)));
      }
    });

    const kept = (ids: string[]) => ids.filter((id) => next.get(id) !== null);
    const change: VectorChange = {
      replace: [...next].map(([id, stroke]) => ({ id, with: stroke ? [stroke] : [] })),
      ...(kept(front).length ? { front: kept(front) } : {}),
      ...(kept(back).length ? { back: kept(back) } : {}),
    };
    options.onCursor?.(change.replace!.flatMap((r) => r.with.map((s) => s.knots)));
    await (await guardCommit(tool))();
    await adapter.groups.vector.commit(ctx.docId, layer.id, change, 'Agent vector edit');
    const changed = new Set([...next.keys(), ...front, ...back]);
    return tool.finishWrite(`Changed ${changed.size} stroke(s) on "${layer.name}".`, [layer.id], {
      layerId: layer.id,
      ids: [...changed],
    });
  },
};

const svgImport: McpTool = {
  name: 'svg_import',
  title: 'Import SVG',
  description: 'Import SVG XML (data) or a local path (file access) into layerId or newLayer. Returns stroke IDs and skipped features.',
  schema: objectSchema({
    ...destination,
    data: { type: 'string', minLength: 1, maxLength: MAX_SVG_BYTES },
    path: { type: 'string', minLength: 1, maxLength: 1024 },
    fit: { type: 'string', enum: ['contain', 'cover', 'original'] },
    x: coordinate,
    y: coordinate,
  }, ['expectedRevision']),
  kind: 'write',
  async run(tool) {
    const { args, options, snapshot, adapter } = tool;
    const path = args.path as string | undefined;
    if ((path === undefined) === (args.data === undefined)) throw new ToolError(`Give either data or path. ${NOTHING}`);
    if (path !== undefined && (!options.link || options.noFileConsent || !/\.svg$/i.test(path))) {
      throw new ToolError(`A local .svg path needs file access on the permanent connection. You can send SVG XML as data. ${NOTHING}`);
    }
    const target = vectorDestination(tool);
    const check = await guardCommit(tool);
    const xml = path === undefined ? args.data as string : new TextDecoder().decode(await adapter.groups.files.readImage(path));
    const { strokes, skipped, ...placement } = importSvg(xml, {
      canvas: { width: snapshot.width, height: snapshot.height },
      currentColor: adapter.getColors().foreground,
      fit: (args.fit as SvgImportOptions['fit'] | undefined) ?? 'contain',
      x: args.x as number | undefined,
      y: args.y as number | undefined,
    });
    await check();
    const made = await addStrokes(tool, target, strokes, 'Agent SVG import');
    return tool.finishWrite(
      `Imported ${strokes.length} stroke(s) on vector layer ${made.layerId}.`,
      [made.layerId],
      { layerId: made.layerId, ids: made.addedIds, skipped, ...placement }
    );
  },
};

export const vectorTools: McpTool[] = [vectorDraw, vectorList, vectorEdit, svgImport];

export const vectorGuide =
  'VECTOR: Use vector_draw or svg_import for editable strokes and keep the IDs. SVG accepts XML data or a permitted path, centred at fit:contain by default. Check skipped for simplifications. vector_list finds strokes by area. vector_edit fixes one strand. Paint tools refuse vector layers. line_trace turns a scan layer or a shared reference into such strokes, on a newLayer or a targetLayerId: detail 0..1 (0.5) says how closely, minLength (6) drops shorter bits, ink wider than maxLineWidth (24) becomes a filled shape. Trace a crop at a time for a busy page, then correct single lines.';
