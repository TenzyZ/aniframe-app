import {
  coordinate, MCP_LIMITS, objectSchema, point, unitInterval, validateAgainstSchema, type JsonSchema,
} from './mcpSchema';
import { ToolError } from './mcpToolKit';

type Point = { x: number; y: number; pressure?: number };
type Args = Record<string, unknown>;
const geometryId: JsonSchema = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,39}$' };
const points: JsonSchema = { type: 'array', minItems: 1, maxItems: MCP_LIMITS.maxPointsTotal };
const definition = objectSchema({ id: geometryId, points }, ['id', 'points']);
const geometry: JsonSchema = { type: 'array', minItems: 1, maxItems: MCP_LIMITS.maxStrokes, items: definition };

/** A point on the wire. Only `anyOf`: some clients reject `prefixItems` and `oneOf`. */
export const compactPoint: JsonSchema = {
  anyOf: [{ type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3 }, point],
};

export const geometrySchema: JsonSchema = {
  ...geometry,
  description: 'Named point lists for this call, placed by strokes with geometryId; dx and dy shift a copy.',
  items: objectSchema({ id: geometryId, points: { ...points, items: compactPoint } }, ['id', 'points']),
};

export const geometryFields = { geometryId, dx: coordinate, dy: coordinate };

function validate(value: unknown, schema: JsonSchema, path: string) {
  const error = validateAgainstSchema(value, schema, path);
  if (error) throw new ToolError(error);
}

function parsePoint(value: unknown, path: string): Point {
  if (Array.isArray(value)) {
    if (value.length !== 2 && value.length !== 3) throw new ToolError(`${path} needs [x,y] or [x,y,pressure].`);
    const [x, y, pressure] = value;
    validate(x, coordinate, `${path}[0]`);
    validate(y, coordinate, `${path}[1]`);
    if (value.length === 2) return { x, y };
    validate(pressure, unitInterval, `${path}[2]`);
    return { x, y, pressure };
  }
  validate(value, point, path);
  return value as Point;
}

/** Expand only within a single request. Count references and reflections before allocating copies. */
export function expandStrokeGeometry(input: Args): Args {
  const { geometry: definitions, strokes, ...rest } = input;
  const paths = new Map<string, Point[]>();
  if (definitions !== undefined) {
    validate(definitions, geometry, 'geometry');
    let stored = 0;
    for (const { id, points: list } of definitions as { id: string; points: unknown[] }[]) {
      if (paths.has(id)) throw new ToolError(`Duplicate geometry: ${id}.`);
      stored += list.length;
      if (stored > MCP_LIMITS.maxPointsTotal) throw new ToolError(`Geometry allows at most ${MCP_LIMITS.maxPointsTotal} points.`);
      paths.set(id, list.map((p, i) => parsePoint(p, `geometry.${id}[${i}]`)));
    }
  }
  const copies = input.mirror === undefined ? 1 : 2;
  if (copies === 2 && Array.isArray(strokes) && strokes.length * copies > MCP_LIMITS.maxStrokes) {
    throw new ToolError(`With mirror a call takes at most ${MCP_LIMITS.maxStrokes / copies} strokes; this one has ${strokes.length}.`);
  }
  validate(strokes, { type: 'array', minItems: 1, maxItems: MCP_LIMITS.maxStrokes, items: { type: 'object' } }, 'strokes');
  let expanded = 0;
  const result = (strokes as Args[]).map((stroke, i) => {
    const { geometryId: id, points: inline, dx = 0, dy = 0, ...style } = stroke;
    const path = `strokes[${i}]`;
    if ((id === undefined) === (inline === undefined)) throw new ToolError(`${path} needs exactly one of points or geometryId.`);
    if (id !== undefined) validate(id, geometryId, `${path}.geometryId`);
    else validate(inline, points, `${path}.points`);
    validate(dx, coordinate, `${path}.dx`);
    validate(dy, coordinate, `${path}.dy`);
    const source = id === undefined ? inline as unknown[] : paths.get(id as string);
    if (!source) throw new ToolError(`Unknown geometry: ${String(id)}.`);
    expanded += source.length * copies;
    if (expanded > MCP_LIMITS.maxPointsTotal) {
      throw new ToolError(`A call can have at most ${MCP_LIMITS.maxPointsTotal} points in total, copies and reflections included; this one has at least ${expanded}.`);
    }
    const translated = source.map((value, j) => {
      const p = id === undefined ? parsePoint(value, `${path}.points[${j}]`) : value as Point;
      if (dx === 0 && dy === 0) return p;
      const x = p.x + (dx as number);
      const y = p.y + (dy as number);
      validate(x, coordinate, `${path}.points[${j}].x`);
      validate(y, coordinate, `${path}.points[${j}].y`);
      return { ...p, x, y };
    });
    return { ...style, points: translated };
  });
  return { ...rest, strokes: result };
}

/**
 * Rewrites the compact forms of a paint call to point objects. The arguments have passed the
 * tool's schema, or are checked against it afterwards.
 */
export function expandPaintArgs(tool: string, args: Args): Args {
  if (tool === 'draw_strokes') return expandStrokeGeometry(args);
  if ((tool === 'fill_polygon' || tool === 'retouch_stroke') && Array.isArray(args.points)) {
    return { ...args, points: args.points.map((p, i) => parsePoint(p, `points[${i}]`)) };
  }
  return args;
}
