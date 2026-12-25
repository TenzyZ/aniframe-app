/**
 * The look of a layer: styles, mask, screentone, adjustment layers, colour effects
 * and turning text into paint.
 */
import type { AdjustmentLayerData, LayerItem, LayerStyles } from '../../../types/editor';
import { isDedicatedToneLayer, isFolderLikeLayer } from '../../../types/editor';
import { defaultAdjustmentData } from '../../../utils/adjustmentLayer';
import { DEFAULT_DROP_SHADOW, DEFAULT_OUTER_GLOW, DEFAULT_STROKE } from '../../../utils/layerStyleDefaults';
import { TONE_SHAPE_CATALOG } from '../../../utils/toneCatalog';
import {
  COORDS,
  MCP_LIMITS,
  balance,
  byte,
  coordinate,
  gradientStops,
  hexColor,
  layerId,
  objectSchema,
  polygonPoints,
  region,
  revision,
  unitInterval,
  type JsonSchema,
} from '../mcpSchema';
import {
  ToolError,
  findLayer,
  isLockedWithAncestors,
  parseRegion,
  parseStops,
  requireEditableLayer,
  textResult,
  type McpRegion,
  type McpTool,
  type McpToolContext,
} from '../mcpToolKit';

export type McpMaskRegion = Extract<McpRegion, { shape: 'rectangle' | 'polygon' | 'layer_pixels' }>;

interface McpAdjustmentRequest {
  data: AdjustmentLayerData;
  name: string | null;
  clipped: boolean;
  aboveLayerId: string | null;
}

interface McpToneRequest {
  name: string | null;
  aboveLayerId: string | null;
  tone: Partial<LayerItem>;
  region: McpRegion;
}

export interface LayerEffectsAdapter {
  /** Changes layer properties as one undo step with this history label. */
  patchLayer(docId: string, layerId: string, patch: Partial<LayerItem>, label: string): Promise<void>;
  addAdjustmentLayer(docId: string, request: McpAdjustmentRequest): Promise<{ layerId: string }>;
  /** A new dedicated tone layer with `region` filled. */
  addToneLayer(docId: string, request: McpToneRequest): Promise<{ layerId: string }>;
  /** Adds a mask that shows `region`, or everything. */
  addMask(docId: string, layerId: string, region: McpMaskRegion | null): Promise<void>;
  paintMask(docId: string, layerId: string, region: McpMaskRegion, show: boolean): Promise<{ modified: boolean }>;
  removeMask(docId: string, layerId: string): Promise<void>;
  /** Drops the words or vectors of a layer and keeps its pixels. */
  rasterizeLayer(docId: string, layerId: string): Promise<void>;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    layerEffects: LayerEffectsAdapter;
  }
}

const effects = (tool: McpToolContext) => tool.adapter.groups.layerEffects;
const upper = (color: unknown) => (color as string).toUpperCase();

function hasPixels(layer: LayerItem, what: string): LayerItem {
  if (isFolderLikeLayer(layer) || layer.type === 'adjustment') {
    throw new ToolError(`${what} work on layers with pixels, not on "${layer.name}" (${layer.type}).`);
  }
  return layer;
}

function requireOpenFolder(tool: McpToolContext, aboveLayerId: string | null): void {
  if (aboveLayerId === null) return;
  const target = findLayer(tool.snapshot, aboveLayerId);
  const parent = target.parentId ? tool.snapshot.layers.find((l) => l.id === target.parentId) : undefined;
  if (parent && isLockedWithAncestors(tool.snapshot, parent)) throw new ToolError('That folder is locked by the artist.');
}

/** A region that lies wholly off the canvas would select nothing. */
function requireOnCanvas(tool: McpToolContext, area: McpRegion): void {
  if (area.invert || (area.shape !== 'rectangle' && area.shape !== 'polygon')) return;
  const points = area.shape === 'polygon'
    ? area.points
    : [[area.x, area.y], [area.x + area.width, area.y + area.height]];
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const { width, height } = tool.snapshot;
  if (Math.max(...xs) <= 0 || Math.max(...ys) <= 0 || Math.min(...xs) >= width || Math.min(...ys) >= height) {
    throw new ToolError(`The region lies outside the ${width}x${height} canvas.`);
  }
}

const color: JsonSchema = { type: 'string', pattern: hexColor.pattern };
const styleSize: JsonSchema = { type: 'number', minimum: 0, maximum: 100 };
const styleAngle: JsonSchema = { type: 'number', minimum: 0, maximum: 360 };

const STYLE_KEYS = { outline: 'stroke', dropShadow: 'dropShadow', outerGlow: 'outerGlow' } as const;
const STYLE_DEFAULTS = { stroke: DEFAULT_STROKE, dropShadow: DEFAULT_DROP_SHADOW, outerGlow: DEFAULT_OUTER_GLOW };
type StyleName = keyof typeof STYLE_KEYS;

const layerStyle: McpTool = {
  name: 'layer_style',
  title: 'Layer style',
  description:
    'Give a layer an outline (stroke), drop shadow or outer glow that follows its pixels and stays editable, or take one off with remove. Fields left out keep their current value. Sizes are document pixels, angles degrees clockwise from the right, spread a percentage.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      outline: objectSchema({
        size: { type: 'number', minimum: 1, maximum: 100, description: 'Defaults to 4.' },
        color,
        position: { type: 'string', enum: ['outside', 'inside', 'center'] },
        opacity: unitInterval,
      }),
      dropShadow: objectSchema({ color, opacity: unitInterval, angle: styleAngle, distance: styleSize, blur: styleSize, spread: styleSize }),
      outerGlow: objectSchema({ color, opacity: unitInterval, blur: styleSize, spread: styleSize }),
      remove: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: Object.keys(STYLE_KEYS) } },
    },
    ['expectedRevision', 'layerId']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, snapshot, ctx } = tool;
    const layer = hasPixels(requireEditableLayer(adapter, snapshot, args.layerId as string), 'Layer styles');
    const given = (Object.keys(STYLE_KEYS) as StyleName[]).filter((name) => args[name] !== undefined);
    const removed = (args.remove as StyleName[] | undefined) ?? [];
    if (given.length + removed.length === 0) throw new ToolError('Give outline, dropShadow, outerGlow or remove.');
    const both = given.find((name) => removed.includes(name));
    if (both) throw new ToolError(`${both} cannot be set and removed in one call.`);

    const styles: LayerStyles = { ...layer.styles };
    const write = styles as Record<string, object>;
    for (const name of given) {
      const key = STYLE_KEYS[name];
      const next = { ...STYLE_DEFAULTS[key], ...styles[key], ...(args[name] as object), enabled: true };
      next.color = upper(next.color);
      write[key] = next;
    }
    for (const name of removed) {
      const key = STYLE_KEYS[name];
      if (styles[key]?.enabled) write[key] = { ...styles[key], enabled: false };
    }
    if (JSON.stringify(styles) === JSON.stringify(layer.styles ?? {})) {
      return tool.finishWrite(`"${layer.name}" already looks like that.`, [], { layerId: layer.id }, false);
    }
    await effects(tool).patchLayer(ctx.docId, layer.id, { styles }, 'Layer Styles');
    return tool.finishWrite(`Changed the layer styles of "${layer.name}".`, [layer.id], { layerId: layer.id });
  },
};

const maskRegion: JsonSchema = {
  ...objectSchema(
    {
      shape: { type: 'string', enum: ['rectangle', 'polygon', 'layer_pixels'] },
      x: coordinate,
      y: coordinate,
      width: { type: 'number', minimum: 1, maximum: MCP_LIMITS.maxCoordinate },
      height: { type: 'number', minimum: 1, maximum: MCP_LIMITS.maxCoordinate },
      points: polygonPoints(3),
      feather: { type: 'number', minimum: 0, maximum: 256, description: 'Soften the edge, in pixels.' },
      invert: { type: 'boolean', description: 'Everything outside the area instead.' },
    },
    ['shape']
  ),
  description: 'rectangle: x, y, width, height. polygon: points. layer_pixels: what is painted on this layer.',
};

const layerMask: McpTool = {
  name: 'layer_mask',
  title: 'Layer mask',
  description: `Hide parts of a layer or folder without erasing them. add makes a mask showing everything, or only region; show and hide change an area of it; enable, disable and remove do what they say. ${COORDS}`,
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      action: { type: 'string', enum: ['add', 'show', 'hide', 'enable', 'disable', 'remove'] },
      region: maskRegion,
    },
    ['expectedRevision', 'layerId', 'action']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, snapshot, ctx } = tool;
    const layer = requireEditableLayer(adapter, snapshot, args.layerId as string);
    const action = args.action as 'add' | 'show' | 'hide' | 'enable' | 'disable' | 'remove';
    const area = parseRegion(args.region) as McpMaskRegion | null;
    if (area && action !== 'add' && action !== 'show' && action !== 'hide') {
      throw new ToolError(`region does not apply to ${action}.`);
    }
    if (!area && (action === 'show' || action === 'hide')) throw new ToolError(`${action} needs a region.`);
    if (action === 'add' && layer.hasMask) throw new ToolError(`"${layer.name}" already has a mask. Use show or hide.`);
    if (action !== 'add' && !layer.hasMask) throw new ToolError(`"${layer.name}" has no mask. Use add first.`);
    if (area) requireOnCanvas(tool, area);
    const done = (message: string, changed = true) =>
      tool.finishWrite(message, changed ? [layer.id] : [], { layerId: layer.id }, changed);

    if (action === 'add') {
      await effects(tool).addMask(ctx.docId, layer.id, area);
      return done(`Added a mask to "${layer.name}".`);
    }
    if (action === 'remove') {
      await effects(tool).removeMask(ctx.docId, layer.id);
      return done(`Removed the mask of "${layer.name}".`);
    }
    if (action === 'enable' || action === 'disable') {
      const enabled = action === 'enable';
      if ((layer.maskEnabled !== false) === enabled) return done(`The mask is already ${action}d.`, false);
      await effects(tool).patchLayer(ctx.docId, layer.id, { maskEnabled: enabled }, 'Toggle Layer Mask');
      return done(`${enabled ? 'Enabled' : 'Disabled'} the mask of "${layer.name}".`);
    }
    const { modified } = await effects(tool).paintMask(ctx.docId, layer.id, area!, action === 'show');
    return modified
      ? done(`${action === 'show' ? 'Showed' : 'Hid'} an area of "${layer.name}".`)
      : done('The mask did not change.', false);
  },
};

const TONE_SHAPES = TONE_SHAPE_CATALOG.map((s) => s.id).filter((id) => id !== 'texture');
const TONE_ARGS = ['linesPerInch', 'angle', 'shape', 'density'] as const;

const layerTone: McpTool = {
  name: 'layer_tone',
  title: 'Screentone',
  description:
    'Screentone (halftone dots) for manga shading. With layerId: turn a layer into dots that follow its greys, change its tone, or off. Without layerId: make a new tone layer of even dots over region (whole canvas if left out). density is for tone layers only. Defaults: 60 lines per inch, 45 degrees, circle, density 40.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      off: { type: 'boolean' },
      linesPerInch: { type: 'number', minimum: 5, maximum: 85 },
      angle: { type: 'integer', minimum: 0, maximum: 90 },
      shape: { type: 'string', enum: TONE_SHAPES },
      density: { type: 'integer', minimum: 1, maximum: 100, description: 'Percent.' },
      name: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxLayerName },
      aboveLayerId: { ...layerId, description: 'New tone layer: put it above this layer. Defaults to the top.' },
      region,
    },
    ['expectedRevision']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, snapshot, ctx } = tool;
    const off = args.off === true;
    const settings = TONE_ARGS.filter((key) => args[key] !== undefined);
    const fields = (layer?: LayerItem): Partial<LayerItem> => ({
      toneEnabled: true,
      toneFrequency: (args.linesPerInch as number | undefined) ?? layer?.toneFrequency ?? 60,
      toneAngle: (args.angle as number | undefined) ?? layer?.toneAngle ?? 45,
      toneDotShape: (args.shape as LayerItem['toneDotShape']) ?? layer?.toneDotShape ?? 'circle',
      toneDensity: (args.density as number | undefined) ?? layer?.toneDensity ?? 40,
    });

    if (args.layerId !== undefined) {
      const extra = ['name', 'aboveLayerId', 'region'].find((key) => args[key] !== undefined);
      if (extra) throw new ToolError(`${extra} only applies to a new tone layer. Leave layerId out to make one.`);
      const layer = hasPixels(requireEditableLayer(adapter, snapshot, args.layerId as string), 'Screentones');
      const done = (message: string, changed = true) =>
        tool.finishWrite(message, changed ? [layer.id] : [], { layerId: layer.id }, changed);
      if (off) {
        if (settings.length > 0) throw new ToolError(`off cannot be combined with ${settings.join(', ')}.`);
        if (!layer.toneEnabled) return done(`"${layer.name}" has no screentone.`, false);
        await effects(tool).patchLayer(ctx.docId, layer.id, { toneEnabled: false }, 'Screentone');
        return done(`Turned the screentone of "${layer.name}" off.`);
      }
      const dedicated = isDedicatedToneLayer(layer);
      if (args.density !== undefined && !dedicated) {
        throw new ToolError('density only applies to tone layers; here the dots follow the painted greys. Leave layerId out to make a tone layer.');
      }
      await effects(tool).patchLayer(
        ctx.docId,
        layer.id,
        { ...fields(layer), toneDensityType: dedicated ? 'specified' : 'image' },
        'Screentone'
      );
      return done(`Set the screentone of "${layer.name}".`);
    }

    if (off) throw new ToolError('off needs a layerId.');
    const area = parseRegion(args.region) ?? {
      shape: 'rectangle' as const, x: 0, y: 0, width: snapshot.width, height: snapshot.height,
      expand: 0, feather: 0, invert: false,
    };
    if (area.shape === 'layer_pixels') throw new ToolError('A new tone layer has no pixels yet. Use rectangle, polygon or magic_wand.');
    if (area.shape === 'magic_wand' && !area.allLayers) {
      throw new ToolError('A new tone layer is empty, so magic_wand needs allLayers true.');
    }
    requireOnCanvas(tool, area);
    const aboveLayerId = (args.aboveLayerId as string | undefined) ?? null;
    requireOpenFolder(tool, aboveLayerId);
    const { layerId: made } = await effects(tool).addToneLayer(ctx.docId, {
      name: (args.name as string | undefined)?.trim() || null,
      aboveLayerId,
      tone: { ...fields(), isToneLayer: true, toneDensityType: 'specified' },
      region: area,
    });
    return tool.finishWrite('Added a tone layer.', [made], { layerId: made });
  },
};

const ADJUSTMENT_TYPES = {
  curves: { type: 'curves', fields: ['curves'] },
  levels: { type: 'levels', fields: ['inBlack', 'inWhite', 'gamma', 'outBlack', 'outWhite', 'channel'] },
  color_balance: { type: 'color-balance', fields: ['shadows', 'midtones', 'highlights', 'preserveLuminosity'] },
  gradient_map: { type: 'gradient-map', fields: ['stops', 'interpolation'] },
} as const;
type AdjustmentKind = keyof typeof ADJUSTMENT_TYPES;

const curve: JsonSchema = {
  type: 'array',
  minItems: 2,
  maxItems: 16,
  items: { type: 'array', minItems: 2, maxItems: 2, items: byte },
};

const LEVEL_KEYS = {
  inBlack: 'blackPoint', inWhite: 'whitePoint', gamma: 'gamma', outBlack: 'outputMin', outWhite: 'outputMax', channel: 'channel',
} as const;

function adjustmentData(kind: AdjustmentKind, args: Record<string, unknown>, base: AdjustmentLayerData): AdjustmentLayerData {
  const given = (keys: readonly string[]) =>
    Object.fromEntries(keys.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]));
  switch (base.type) {
    case 'curves': {
      const curves = { ...base.curves };
      for (const [channel, points] of Object.entries((args.curves as Partial<typeof curves> | undefined) ?? {})) {
        const sorted = [...(points as [number, number][])].sort((a, b) => a[0] - b[0]);
        if (sorted.some((p, i) => i > 0 && p[0] === sorted[i - 1][0])) {
          throw new ToolError(`The ${channel} curve has two points with the same input value.`);
        }
        curves[channel as keyof typeof curves] = sorted;
      }
      return { ...base, curves };
    }
    case 'levels': {
      const next = { ...base } as unknown as Record<string, unknown>;
      for (const [arg, key] of Object.entries(LEVEL_KEYS)) {
        if (args[arg] !== undefined) next[key] = args[arg];
      }
      const data = next as unknown as typeof base;
      if (data.blackPoint >= data.whitePoint) throw new ToolError('levels needs inBlack below inWhite.');
      return data;
    }
    case 'color-balance':
      return { ...base, ...given(ADJUSTMENT_TYPES[kind].fields) };
    case 'gradient-map':
      return {
        ...base,
        ...given(['interpolation']),
        ...(args.stops === undefined
          ? {}
          : { stops: parseStops(args.stops).map(({ position, color: stop }) => ({ position, color: stop })) }),
      };
  }
}

const adjustmentLayer: McpTool = {
  name: 'adjustment_layer',
  title: 'Adjustment layer',
  description:
    'Colour-correct everything below without touching pixels: create an adjustment layer (curves, levels, color_balance or gradient_map), or change one with layerId. clipped limits it to the layer below. Fields left out keep their value. To change pixels for good use layer_adjust instead.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId: { ...layerId, description: 'An adjustment layer to change. Leave out to create one.' },
      type: { type: 'string', enum: Object.keys(ADJUSTMENT_TYPES), description: 'Needed to create.' },
      name: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxLayerName },
      aboveLayerId: { ...layerId, description: 'Put the new layer above this one. Defaults to the top.' },
      clipped: { type: 'boolean' },
      curves: {
        ...objectSchema({ rgb: curve, r: curve, g: curve, b: curve }),
        description: 'curves: [input, output] points 0..255 per channel.',
      },
      channel: { type: 'string', enum: ['rgb', 'r', 'g', 'b'], description: 'levels.' },
      inBlack: { type: 'integer', minimum: 0, maximum: 253 },
      inWhite: { type: 'integer', minimum: 2, maximum: 255 },
      gamma: { type: 'number', minimum: 0.1, maximum: 9.99 },
      outBlack: byte,
      outWhite: byte,
      shadows: balance,
      midtones: balance,
      highlights: balance,
      preserveLuminosity: { type: 'boolean' },
      stops: { ...gradientStops, description: 'gradient_map: dark (0) to light (1). Stop opacity is ignored.' },
      interpolation: { type: 'string', enum: ['linear', 'smooth'] },
    },
    ['expectedRevision']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, snapshot, ctx } = tool;
    const existing = args.layerId === undefined ? null : requireEditableLayer(adapter, snapshot, args.layerId as string);
    if (existing && (existing.type !== 'adjustment' || !existing.adjustmentData)) {
      throw new ToolError(`"${existing.name}" is not an adjustment layer. Leave layerId out to create one.`);
    }
    if (existing && (args.aboveLayerId !== undefined || args.name !== undefined)) {
      throw new ToolError('name and aboveLayerId only apply to a new layer. Use layer_update or layer_move.');
    }
    const current = existing?.adjustmentData;
    const kind = (args.type as AdjustmentKind | undefined)
      ?? (Object.keys(ADJUSTMENT_TYPES) as AdjustmentKind[]).find((k) => ADJUSTMENT_TYPES[k].type === current?.type);
    if (!kind) throw new ToolError('Give the type of adjustment layer to create.');
    const { type, fields } = ADJUSTMENT_TYPES[kind];
    const foreign = Object.values(ADJUSTMENT_TYPES)
      .flatMap((entry) => entry.fields as readonly string[])
      .find((key) => args[key] !== undefined && !(fields as readonly string[]).includes(key));
    if (foreign) throw new ToolError(`${foreign} does not apply to ${kind}.`);
    const data = adjustmentData(kind, args, current?.type === type ? current : defaultAdjustmentData(type));
    const clipped = args.clipped as boolean | undefined;

    if (existing) {
      const patch: Partial<LayerItem> = {
        ...(JSON.stringify(data) === JSON.stringify(current) ? {} : { adjustmentData: data }),
        ...(clipped === undefined || clipped === Boolean(existing.clipped) ? {} : { clipped }),
      };
      const changed = Object.keys(patch).length > 0;
      if (changed) await effects(tool).patchLayer(ctx.docId, existing.id, patch, 'Update Adjustment');
      return tool.finishWrite(
        changed ? `Updated "${existing.name}".` : `"${existing.name}" already has these values.`,
        [],
        { layerId: existing.id },
        changed
      );
    }
    const aboveLayerId = (args.aboveLayerId as string | undefined) ?? null;
    requireOpenFolder(tool, aboveLayerId);
    const { layerId: made } = await effects(tool).addAdjustmentLayer(ctx.docId, {
      data,
      name: (args.name as string | undefined)?.trim() || null,
      clipped: clipped ?? false,
      aboveLayerId,
    });
    return tool.finishWrite(`Added a ${kind} adjustment layer.`, [], { layerId: made });
  },
};

const layerColor: McpTool = {
  name: 'layer_color',
  title: 'Layer color',
  description:
    'Show a layer tinted in one colour, like blue pencil roughs (color for the dark parts, subColor for the light), or show it in colour, grey or monochrome (black and white at threshold). The pixels are not changed; tint false and expression color restore them.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      tint: { type: 'boolean', description: 'Giving a colour turns it on.' },
      color: { ...color, description: 'Defaults to #1C73C2.' },
      subColor: { ...color, description: 'Defaults to white.' },
      expression: { type: 'string', enum: ['color', 'gray', 'monochrome'] },
      threshold: { type: 'integer', minimum: 1, maximum: 255, description: 'monochrome only. Defaults to 128.' },
    },
    ['expectedRevision', 'layerId']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, snapshot, ctx } = tool;
    const layer = hasPixels(requireEditableLayer(adapter, snapshot, args.layerId as string), 'Layer colours');
    const tinting = args.color !== undefined || args.subColor !== undefined;
    if (args.tint === false && tinting) throw new ToolError('color and subColor do not apply when tint is false.');
    const expression = args.expression as LayerItem['expressionColor'];
    if (!tinting && args.tint === undefined && !expression && args.threshold === undefined) {
      throw new ToolError('Give tint, color, subColor, expression or threshold.');
    }
    const patch: Partial<LayerItem> = {};
    if (tinting || args.tint === true) {
      patch.layerColorEnabled = true;
      patch.layerColor = upper(args.color ?? layer.layerColor ?? '#1c73c2');
      patch.layerSubColor = upper(args.subColor ?? layer.layerSubColor ?? '#ffffff');
    } else if (args.tint === false) {
      patch.layerColorEnabled = false;
    }
    const mode = expression ?? layer.expressionColor;
    if (args.threshold !== undefined && mode !== 'monochrome') throw new ToolError('threshold only applies to monochrome.');
    if (expression) patch.expressionColor = expression;
    if (args.threshold !== undefined || expression === 'monochrome') {
      patch.monoThreshold = (args.threshold as number | undefined) ?? layer.monoThreshold ?? 128;
    }
    await effects(tool).patchLayer(ctx.docId, layer.id, patch, expression ? 'Expression Color' : 'Color');
    return tool.finishWrite(`Changed how "${layer.name}" shows its colours.`, [layer.id], { layerId: layer.id });
  },
};

const layerRasterize: McpTool = {
  name: 'layer_rasterize',
  title: 'Rasterize layer',
  description: 'Turn a text (or vector) layer into ordinary paint, so it can be painted on, warped or liquified. The words can no longer be edited.',
  schema: objectSchema({ expectedRevision: revision, layerId }, ['expectedRevision', 'layerId']),
  kind: 'write',
  destructive: true,
  async run(tool) {
    const { args, adapter, snapshot, ctx } = tool;
    const layer = requireEditableLayer(adapter, snapshot, args.layerId as string);
    if (layer.type === 'raster') return textResult(`"${layer.name}" is already paint.`, { layerId: layer.id });
    if (layer.type !== 'text' && layer.type !== 'vector') {
      throw new ToolError(`A ${layer.type} layer cannot be rasterized. Merge it instead (layer_merge).`);
    }
    await effects(tool).rasterizeLayer(ctx.docId, layer.id);
    return tool.finishWrite(`"${layer.name}" is now a paint layer.`, [layer.id], { layerId: layer.id });
  },
};

export const layerEffectsTools: McpTool[] = [layerStyle, layerMask, layerTone, adjustmentLayer, layerColor, layerRasterize];

export const layerEffectsGuide =
  'EFFECTS: These leave pixels alone and can be changed later: layer_style (outline, shadow, glow), layer_mask (hide instead of erase), layer_tone (manga screentone; a tone layer is shaped with fill_polygon and region_edit, not brushes), adjustment_layer (grade everything below, or only the layer below with clipped) and layer_color (tint, grey, monochrome). layer_rasterize turns text into paint.';
