/**
 * The JSON schema subset MCP tools are described with, the pieces tools share and
 * the validator for it. Imports nothing, so any tool module can use it.
 */
export const MCP_LIMITS = {
  maxStrokes: 64,
  maxPointsTotal: 4096,
  minBrushSize: 1,
  maxBrushSize: 256,
  minPreviewSize: 64,
  maxPreviewSize: 1024,
  defaultPreviewSize: 512,
  maxCoordinate: 32768,
  maxFrames: 480,
  maxFps: 60,
  maxLayerName: 80,
  maxLayersListed: 300,
  maxRetouchPoints: 512,
  maxPathAnchors: 256,
  maxPolygonPoints: 1024,
  maxPaletteColors: 64,
  maxGradientStops: 16,
  maxBatchSteps: 40,
  maxTextLength: 500,
} as const;

/** Groups in `brush_list`. Blending brushes are left out: `retouch_stroke` does that job. */
export const MCP_BRUSH_CATEGORIES = ['pen', 'sketch', 'brush', 'natural-paint', 'custom'] as const;
export type McpBrushCategory = (typeof MCP_BRUSH_CATEGORIES)[number];

export type JsonSchema = {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | Array<'string' | 'null'>;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: false;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  enum?: readonly string[];
  default?: unknown;
  anyOf?: JsonSchema[];
};

export const revision: JsonSchema = {
  type: 'string',
  minLength: 1,
  maxLength: 64,
  description: 'The revision from your latest canvas_state or write result. Stale revisions are rejected.',
};

export const layerId: JsonSchema = {
  type: 'string',
  minLength: 1,
  maxLength: 200,
  description: 'A layer ID from canvas_state.',
};

export const trackId: JsonSchema = {
  type: 'string',
  minLength: 1,
  maxLength: 200,
  description: 'An animation track ID from canvas_state.',
};

export const celTrack: JsonSchema = { ...trackId, description: 'Animation track ID. Defaults to main.' };

export const frame: JsonSchema = {
  type: 'integer',
  minimum: 0,
  maximum: MCP_LIMITS.maxFrames - 1,
  description: 'Zero-based frame index. The first frame is 0.',
};

export const coordinate: JsonSchema = {
  type: 'number',
  minimum: -MCP_LIMITS.maxCoordinate,
  maximum: MCP_LIMITS.maxCoordinate,
};

/** How an action tool shows its result. Added to every one of them by the catalog. */
export const LOOK_SCHEMA: JsonSchema = { type: 'string', enum: ['auto', 'wide', 'none'] };

export const hexColor: JsonSchema = {
  type: 'string',
  pattern: '^#[0-9A-Fa-f]{6}$',
  description: 'RGB colour as #RRGGBB.',
};

/** A colour the call may leave out, to paint with the one chosen in the editor. */
export const paintColor: JsonSchema = {
  ...hexColor,
  description: 'RGB colour as #RRGGBB. Defaults to the current foreground colour.',
};

export const unitInterval: JsonSchema = { type: 'number', minimum: 0, maximum: 1 };

export const point: JsonSchema = {
  type: 'object',
  properties: {
    x: coordinate,
    y: coordinate,
    pressure: { ...unitInterval, description: 'Pen pressure 0..1. Defaults to 1.' },
  },
  required: ['x', 'y'],
  additionalProperties: false,
};

export const docPoint: JsonSchema = {
  type: 'object',
  properties: { x: coordinate, y: coordinate },
  required: ['x', 'y'],
  additionalProperties: false,
};

export const polygonPoints = (minItems: number): JsonSchema => ({
  type: 'array',
  minItems,
  maxItems: MCP_LIMITS.maxPolygonPoints,
  items: docPoint,
});

/** Polygon points that may also be written as plain [x,y] pairs. */
export const compactPolygonPoints = (minItems: number): JsonSchema => ({
  ...polygonPoints(minItems),
  items: { anyOf: [{ type: 'array', items: coordinate, minItems: 2, maxItems: 2 }, docPoint] },
});

export function objectSchema(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const COORDS =
  'Coordinates are full-resolution document pixels: (0,0) is the top left, x grows right, y grows down.';

export const percent: JsonSchema = { type: 'number', minimum: -100, maximum: 100 };
export const byte: JsonSchema = { type: 'integer', minimum: 0, maximum: 255 };
export const balance: JsonSchema = {
  type: 'array',
  minItems: 3,
  maxItems: 3,
  items: percent,
  description: '[cyan to red, magenta to green, yellow to blue], each -100..100.',
};

/** Limits an edit to part of a layer. The area is never left selected in the editor. */
export const region: JsonSchema = {
  ...objectSchema(
    {
      shape: {
        type: 'string',
        enum: ['rectangle', 'polygon', 'magic_wand', 'layer_pixels'],
        description:
          'rectangle: x, y, width, height. polygon: points. magic_wand: pixels like the one at x, y. layer_pixels: everything painted on the layer.',
      },
      x: coordinate,
      y: coordinate,
      width: { type: 'number', minimum: 1, maximum: MCP_LIMITS.maxCoordinate },
      height: { type: 'number', minimum: 1, maximum: MCP_LIMITS.maxCoordinate },
      points: compactPolygonPoints(3),
      tolerance: { type: 'integer', minimum: 0, maximum: 255, description: 'magic_wand only. Defaults to 32.' },
      contiguous: { type: 'boolean', description: 'magic_wand only: just the connected area. Defaults to true.' },
      allLayers: { type: 'boolean', description: 'magic_wand only: read every visible layer. Defaults to false.' },
      expand: { type: 'integer', minimum: -256, maximum: 256, description: 'Grow (or shrink) the area, in pixels.' },
      feather: { type: 'number', minimum: 0, maximum: 256, description: 'Soften the edge, in pixels.' },
      invert: { type: 'boolean', description: 'Use everything outside the area instead.' },
    },
    ['shape']
  ),
  description: 'Limit the edit to this area. Leave out for the whole layer.',
};

export const gradientStops: JsonSchema = {
  type: 'array',
  minItems: 2,
  maxItems: MCP_LIMITS.maxGradientStops,
  items: objectSchema(
    { position: { ...unitInterval, description: '0 at start, 1 at end.' }, color: hexColor, opacity: unitInterval },
    ['position', 'color']
  ),
};

/**
 * Checks a value against the schema subset used above. Returns the first problem
 * as a short sentence, or null when the value is valid.
 */
export function validateAgainstSchema(value: unknown, schema: JsonSchema, path = 'arguments'): string | null {
  const types: string[] = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.includes('null') && value === null) return null;
  const primary = types.find((t) => t !== 'null');

  if (schema.anyOf) {
    const errors = schema.anyOf.map((branch) => validateAgainstSchema(value, branch, path));
    if (errors.includes(null)) return null;
    // The branch of the value's own kind says most about what is wrong.
    const kind = Array.isArray(value) ? 'array' : typeof value;
    return errors[schema.anyOf.findIndex((branch) => branch.type === kind)] ?? errors[0];
  }

  switch (primary) {
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return `${path} must be an object.`;
      }
      const record = value as Record<string, unknown>;
      // No properties listed: any object. `batch_edit` checks each step against its own tool.
      if (!schema.properties) return null;
      const props = schema.properties;
      for (const key of Object.keys(record)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          return `${path}.${key} is not a known field.`;
        }
      }
      for (const key of schema.required ?? []) {
        if (record[key] === undefined) return `${path}.${key} is required.`;
      }
      for (const [key, sub] of Object.entries(props)) {
        if (record[key] === undefined) continue;
        const err = validateAgainstSchema(record[key], sub, `${path}.${key}`);
        if (err) return err;
      }
      return null;
    }
    case 'array': {
      if (!Array.isArray(value)) return `${path} must be an array.`;
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        return `${path} needs at least ${schema.minItems} item(s).`;
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        return `${path} allows at most ${schema.maxItems} items.`;
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          const err = validateAgainstSchema(value[i], schema.items, `${path}[${i}]`);
          if (err) return err;
        }
      }
      return null;
    }
    case 'string': {
      if (typeof value !== 'string') return `${path} must be a string.`;
      if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} is too short.`;
      if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} is too long.`;
      if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return `${path} has the wrong format.`;
      if (schema.enum && !schema.enum.includes(value)) {
        return `${path} must be one of: ${schema.enum.join(', ')}.`;
      }
      return null;
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${path} must be a finite number.`;
      if (primary === 'integer' && !Number.isInteger(value)) return `${path} must be a whole number.`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be at least ${schema.minimum}.`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be at most ${schema.maximum}.`;
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : `${path} must be true or false.`;
    default:
      return null;
  }
}
