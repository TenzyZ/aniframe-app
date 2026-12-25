/**
 * The MCP tools Aniframe offers, with the JSON schemas sent in `tools/list`.
 * The same schemas validate every call, so the advertised contract and the
 * accepted input cannot drift apart. Only tools listed here can be dispatched.
 */
import { ALL_BLEND_MODES } from '../../types/editor';
import { compactPoint, geometryFields, geometrySchema } from './compactGeometry';
import type { McpToolDefinition } from './mcpIpc';
import {
  COORDS,
  MCP_BRUSH_CATEGORIES,
  LOOK_SCHEMA,
  MCP_LIMITS,
  balance,
  byte,
  compactPolygonPoints,
  coordinate,
  docPoint,
  frame,
  gradientStops,
  hexColor,
  layerId,
  objectSchema,
  paintColor,
  percent,
  region,
  revision,
  unitInterval,
  validateAgainstSchema,
  type JsonSchema,
  celTrack,
  trackId,
} from './mcpSchema';
import type { McpCanvasOptions } from './mcpToolKit';
import { MCP_TOOL_MODULES } from './tools';

export { MCP_BRUSH_CATEGORIES, MCP_LIMITS, validateAgainstSchema } from './mcpSchema';
export type { McpBrushCategory } from './mcpSchema';

export const MCP_BRUSHES = ['brush', 'pencil', 'pen', 'airbrush', 'eraser'] as const;
export type McpBrush = (typeof MCP_BRUSHES)[number];

export const ADJUSTMENTS = [
  'brightness_contrast',
  'hue_saturation',
  'color_balance',
  'levels',
  'posterize',
  'threshold',
  'gradient_map',
  'invert',
  'blur',
  'motion_blur',
  'sharpen',
  'grain',
] as const;

const BUILTIN_WRITE_TOOLS = [
  'draw_strokes',
  'draw_path',
  'draw_shape',
  'fill_area',
  'fill_polygon',
  'gradient_fill',
  'retouch_stroke',
  'region_edit',
  'layer_adjust',
  'layer_create',
  'layer_update',
  'layer_transform',
  'layer_duplicate',
  'layer_move',
  'layer_merge_down',
  'layer_clear',
  'layer_delete',
  'cel_create',
  'cel_duplicate',
  'cel_hold',
  'cel_move',
  'cel_delete',
  'timeline_set_fps',
  'timeline_set_length',
  'onion_skin_set',
  'agent_undo',
  'text_add',
  'batch_edit',
];

const moduleToolsOfKind = (kind: 'editor' | 'write') =>
  MCP_TOOL_MODULES.filter((tool) => tool.kind === kind).map((tool) => tool.name);

/** Tools that change the document. Each needs the current revision and waits for the artist. */
export const MCP_WRITE_TOOLS = new Set([...BUILTIN_WRITE_TOOLS, ...moduleToolsOfKind('write')]);

/** Tools a batch may run: edits, plus what sets them up. */
export const MCP_BATCH_TOOLS = [
  ...BUILTIN_WRITE_TOOLS.filter((name) => name !== 'batch_edit' && name !== 'agent_undo'),
  'color_set',
  'frame_select',
  ...MCP_TOOL_MODULES.filter((tool) => tool.batch ?? tool.kind === 'write').map((tool) => tool.name),
];

/** Tools that leave the document alone but would disturb the artist mid-stroke. */
export const MCP_EDITOR_TOOLS = new Set([
  'layer_select', 'frame_select', 'color_set', 'color_pick', 'palette_create', ...moduleToolsOfKind('editor'),
]);

interface CatalogEntry {
  name: string;
  description: string;
  schema: JsonSchema;
}

const LINK_CANVAS_NEW =
  'Open a new blank tab, when canvas_state says needsCanvas or the artist asks for a new one: drawing for a still, animation for motion or a timed storyboard. Other tabs are kept; defaults are 1920x1080 and 24 frames at 12 fps.';

const newCanvas: CatalogEntry = {
  name: 'canvas_new',
  description: 'Only when canvas_state says needsCanvas: open one blank tab. Choose drawing for a still or illustration, animation for motion, a loop, keyframes or a timed storyboard. A static storyboard sheet is a drawing. Never replace an existing canvas. Defaults: 1920x1080, animation 24 frames at 12 fps.',
  schema: objectSchema({
    mode: { type: 'string', enum: ['drawing', 'animation'] },
    width: { type: 'integer', minimum: 1, maximum: 4096 },
    height: { type: 'integer', minimum: 1, maximum: 4096 },
    fps: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxFps, description: 'Animation only.' },
    frames: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxFrames, description: 'Animation only. Total duration in frames, not the number of key poses.' },
  }, ['mode']),
};

export function parseCanvasOptions(input: unknown): McpCanvasOptions | string {
  const invalid = validateAgainstSchema(input, newCanvas.schema);
  if (invalid) return invalid;
  const { mode, width = 1920, height = 1080, fps, frames } = input as {
    mode: string; width?: number; height?: number; fps?: number; frames?: number;
  };
  const startAnimation = mode === 'animation';
  if (!startAnimation && (fps !== undefined || frames !== undefined)) {
    return 'Use mode animation for fps or frames, or omit both for a still drawing.';
  }
  return {
    name: 'Untitled', width, height, startAnimation,
    dpi: startAnimation ? 72 : 300, colorMode: 'color', backgroundColor: '#ffffff',
    aspectRatioPreset: 'custom', aspectRatioX: width, aspectRatioY: height, lockAspectRatio: false,
    ...(startAnimation ? { fps: fps ?? 12, frames: frames ?? 24 } : {}),
  };
}

function batchSchema(tools: readonly string[]): JsonSchema {
  return objectSchema(
    {
      expectedRevision: revision,
      atomic: { type: 'boolean', description: 'Default true: a failed batch leaves the drawing as it was. false keeps the steps before the failure.' },
      // Written like the geometry of draw_strokes, which the list spells out once.
      geometry: { type: 'array', maxItems: MCP_LIMITS.maxStrokes, items: { type: 'object' }, description: 'geometry as in draw_strokes, shared by every draw_strokes step.' },
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: MCP_LIMITS.maxBatchSteps,
        items: objectSchema(
          {
            tool: { type: 'string', enum: tools },
            arguments: { type: 'object', description: "The tool's own arguments, without expectedRevision." },
            as: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{0,39}$', description: 'Name for the layer this step makes.' },
          },
          ['tool', 'arguments']
        ),
      },
    },
    ['expectedRevision', 'steps']
  );
}

const BUILTIN_TOOLS: readonly CatalogEntry[] = [
  {
    name: 'aniframe_guide',
    description: 'Read the Aniframe workflow before drawing: choose a canvas, use brushes and colours, or turn storyboard poses into timed keyframes and in-betweens.',
    schema: objectSchema({}),
  },
  {
    name: 'canvas_state',
    description:
      'Call first, and again after a rejected write: the document size, layers, animation and revision, or needsCanvas. Do canvas work only with Aniframe tools, not with scripts or desktop automation.',
    schema: objectSchema({
      layersFrom: { type: 'integer', minimum: 0, description: 'Only to read more layers, as layersTruncated says.' },
    }),
  },
  {
    name: 'canvas_preview',
    description: `Render a frame as PNG without moving the playhead, or a crop for a closer look. The result says how to map preview pixels back to document pixels. ${COORDS}`,
    schema: objectSchema({
      frame: { ...frame, description: 'Zero-based frame to show. Defaults to the current one.' },
      crop: objectSchema(
        {
          x: { type: 'integer', minimum: 0, maximum: MCP_LIMITS.maxCoordinate },
          y: { type: 'integer', minimum: 0, maximum: MCP_LIMITS.maxCoordinate },
          width: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxCoordinate },
          height: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxCoordinate },
        },
        ['x', 'y', 'width', 'height']
      ),
      maxSize: {
        type: 'integer',
        minimum: MCP_LIMITS.minPreviewSize,
        maximum: MCP_LIMITS.maxPreviewSize,
        description: `Longest side of the preview in pixels. Defaults to ${MCP_LIMITS.defaultPreviewSize}.`,
      },
    }),
  },
  {
    name: 'color_state',
    description:
      "Read the current and recent colours and the artist's palettes, with the swatches of the active palette or of paletteId.",
    schema: objectSchema({ paletteId: { type: 'string', minLength: 1, maxLength: 64 } }),
  },
  {
    name: 'color_set',
    description:
      'Choose the foreground or background colour in the editor, for you and the artist. Drawing tools use the foreground colour whenever you leave the colour out.',
    schema: objectSchema({ foreground: hexColor, background: hexColor }),
  },
  {
    name: 'color_pick',
    description: `Read the colour at a point of the canvas, like the eyedropper, from the visible picture or from one layer. Use it to match colours already in the drawing. ${COORDS}`,
    schema: objectSchema(
      {
        x: coordinate,
        y: coordinate,
        layerId: { ...layerId, description: 'Read only this layer. Leave out for the visible picture.' },
        radius: { type: 'integer', minimum: 0, maximum: 16, description: 'Average this many pixels around the point. Defaults to 0.' },
        use: { type: 'string', enum: ['foreground', 'background'], description: 'Also make it the current colour.' },
      },
      ['x', 'y']
    ),
  },
  {
    name: 'palette_create',
    description:
      "Save a named palette to the artist's Color Sets panel, for example the colours of a character. Keep to one palette per subject.",
    schema: objectSchema(
      {
        name: { type: 'string', minLength: 1, maxLength: 48 },
        colors: {
          type: 'array',
          minItems: 1,
          maxItems: MCP_LIMITS.maxPaletteColors,
          items: objectSchema({ color: hexColor, name: { type: 'string', minLength: 1, maxLength: 48 } }, ['color']),
        },
      },
      ['name', 'colors']
    ),
  },
  {
    name: 'brush_list',
    description:
      "List the artist's brushes; pass an id as brushId in draw_strokes. Agent strokes use a brush's tip, pressure and grain, not its wet mixing.",
    schema: objectSchema({
      category: { type: 'string', enum: MCP_BRUSH_CATEGORIES, description: 'Leave out for every category.' },
    }),
  },
  {
    name: 'draw_strokes',
    description: `Paint or erase pressure strokes on one unlocked raster layer, or on any cel by its ID, as one undo step. Points are [x,y], [x,y,pressure] or {x,y,pressure}; up to ${MCP_LIMITS.maxStrokes} strokes and ${MCP_LIMITS.maxPointsTotal} points per call.`,
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        geometry: geometrySchema,
        strokes: {
          type: 'array',
          minItems: 1,
          maxItems: MCP_LIMITS.maxStrokes,
          items: objectSchema(
            {
              tool: {
                type: 'string',
                enum: MCP_BRUSHES,
                description: 'brush (default): pressure width; pencil: graphite on paper at 65% opacity, for sketching and hatching; pen: firm nib with a 70% pressure floor; airbrush: soft edge that builds up slowly, for shading and glow; eraser: removes paint.',
              },
              brushId: {
                type: 'string',
                minLength: 1,
                maxLength: 200,
                description: 'Paint with this brush from brush_list. With tool eraser it erases with that brush.',
              },
              color: paintColor,
              size: {
                type: 'number',
                minimum: MCP_LIMITS.minBrushSize,
                maximum: MCP_LIMITS.maxBrushSize,
                description: 'Brush diameter in document pixels.',
              },
              opacity: { ...unitInterval, description: 'Stroke opacity 0..1. Defaults to 1.' },
              points: {
                type: 'array',
                minItems: 1,
                maxItems: MCP_LIMITS.maxPointsTotal,
                items: compactPoint,
                description: 'Points the line passes through, in drawing order. Or give geometryId.',
              },
              ...geometryFields,
            },
            ['size']
          ),
        },
        mirror: {
          ...objectSchema(
            { axis: { type: 'string', enum: ['vertical', 'horizontal'] }, at: coordinate },
            ['axis', 'at']
          ),
          description:
            'Also draw every stroke reflected, in the same undo step: across the vertical line x=at, or the horizontal line y=at. The reflections count towards the limits.',
        },
      },
      ['expectedRevision', 'layerId', 'strokes']
    ),
  },
  {
    name: 'draw_path',
    description: `Draw one smooth curve or outline through anchors, with an even line, a filled inside, or both. Handles are absolute points that bend the curve towards them; without them segments are straight. ${COORDS}`,
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        anchors: {
          type: 'array',
          minItems: 2,
          maxItems: MCP_LIMITS.maxPathAnchors,
          items: objectSchema({ x: coordinate, y: coordinate, handleIn: docPoint, handleOut: docPoint }, ['x', 'y']),
        },
        closed: { type: 'boolean', description: 'Join the last anchor to the first. Defaults to false.' },
        mode: { type: 'string', enum: ['stroke', 'fill', 'both'], description: 'Defaults to stroke.' },
        strokeColor: paintColor,
        fillColor: paintColor,
        strokeWidth: { type: 'number', minimum: 1, maximum: MCP_LIMITS.maxBrushSize, description: 'Defaults to 4.' },
        opacity: unitInterval,
      },
      ['expectedRevision', 'layerId', 'anchors']
    ),
  },
  {
    name: 'draw_shape',
    description: `Draw one shape with the native shape tool onto a visible, unlocked raster layer. start and end are opposite corners of the bounding box (or the ends of a line or arrow). ${COORDS}`,
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        kind: {
          type: 'string',
          enum: ['line', 'rectangle', 'rounded-rect', 'ellipse', 'triangle', 'polygon', 'star', 'arrow'],
        },
        start: docPoint,
        end: docPoint,
        mode: { type: 'string', enum: ['stroke', 'fill', 'both'], description: 'Defaults to stroke.' },
        strokeColor: paintColor,
        fillColor: { ...hexColor, description: 'RGB colour as #RRGGBB. Defaults to strokeColor.' },
        strokeWidth: { type: 'number', minimum: 1, maximum: MCP_LIMITS.maxBrushSize },
        opacity: unitInterval,
        cornerRadius: { type: 'number', minimum: 0, maximum: 4096 },
        polygonSides: { type: 'integer', minimum: 3, maximum: 32, description: 'polygon sides (default 6) or star points (default 5).' },
        starInnerRatio: { type: 'number', minimum: 0.1, maximum: 0.95, description: 'star only: how deep the notches are.' },
        dashed: { type: 'boolean' },
      },
      ['expectedRevision', 'layerId', 'kind', 'start', 'end']
    ),
  },
  {
    name: 'fill_area',
    description: `Flood-fill the enclosed area at a point, like the paint bucket. For line art, paint a layer below it with the line layer as boundaryLayerId; otherwise every visible layer bounds the fill (referAllLayers, default true). ${COORDS}`,
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        x: coordinate,
        y: coordinate,
        color: paintColor,
        tolerance: { type: 'integer', minimum: 0, maximum: 255, description: 'Defaults to 32.' },
        opacity: unitInterval,
        closeGap: { type: 'integer', minimum: 0, maximum: 64, description: 'Close small gaps in line art.' },
        boundaryLayerId: { ...layerId, description: 'Use only the lines on this layer as the edges.' },
        expand: {
          type: 'integer', minimum: 0, maximum: 32,
          description: 'Grow the filled area under the lines, in pixels, so no gap shows. Try 2.',
        },
        referAllLayers: { type: 'boolean' },
      },
      ['expectedRevision', 'layerId', 'x', 'y']
    ),
  },
  {
    name: 'fill_polygon',
    description: `Fill the outline through the given points with a flat colour, like the lasso fill. Good for blocking in shadows and colour areas without line art. ${COORDS}`,
    schema: objectSchema(
      { expectedRevision: revision, layerId, points: compactPolygonPoints(3), color: paintColor, opacity: unitInterval },
      ['expectedRevision', 'layerId', 'points']
    ),
  },
  {
    name: 'gradient_fill',
    description: `Paint a gradient on a visible, unlocked raster layer, over the whole layer or one region. Good for skies, lighting and soft shading. ${COORDS}`,
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        kind: { type: 'string', enum: ['linear', 'radial', 'conical', 'diamond'], description: 'Defaults to linear.' },
        start: { ...docPoint, description: 'Where position 0 is; the centre for radial, conical and diamond.' },
        end: { ...docPoint, description: 'Where position 1 is.' },
        stops: gradientStops,
        blend: { type: 'string', enum: ['normal', 'multiply', 'screen', 'overlay'], description: 'Defaults to normal.' },
        repeat: { type: 'string', enum: ['clamp', 'repeat', 'reflect'], description: 'Beyond start and end. Defaults to clamp.' },
        opacity: unitInterval,
        region,
      },
      ['expectedRevision', 'layerId', 'start', 'end', 'stops']
    ),
  },
  {
    name: 'retouch_stroke',
    description: `Rework paint that is already on a visible, unlocked raster layer along one stroke: smudge drags it, blur softens it, dodge lightens, burn darkens, saturate and desaturate change its colour strength. ${COORDS}`,
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        effect: { type: 'string', enum: ['smudge', 'blur', 'dodge', 'burn', 'saturate', 'desaturate'] },
        size: { type: 'number', minimum: 3, maximum: 512, description: 'Diameter in document pixels.' },
        strength: { type: 'number', minimum: 0.01, maximum: 1, description: 'Defaults to 0.5.' },
        hardness: { ...unitInterval, description: 'Defaults to 0.5.' },
        points: { type: 'array', minItems: 1, maxItems: MCP_LIMITS.maxRetouchPoints, items: compactPoint },
      },
      ['expectedRevision', 'layerId', 'effect', 'size', 'points']
    ),
  },
  {
    name: 'region_edit',
    description: `Fill, erase or lift part of a visible, unlocked raster layer. clear erases the area, clear_outside erases everything else, move_to_new_layer cuts it onto a new layer above. ${COORDS}`,
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        region: { ...region, description: 'The area to edit.' },
        action: { type: 'string', enum: ['fill', 'clear', 'clear_outside', 'move_to_new_layer'] },
        color: { ...paintColor, description: 'fill only. Defaults to the current foreground colour.' },
        opacity: { ...unitInterval, description: 'fill only. Defaults to 1.' },
      },
      ['expectedRevision', 'layerId', 'region', 'action']
    ),
  },
  {
    name: 'layer_adjust',
    description:
      'Change the colours of a visible, unlocked raster layer or apply a filter, on the whole layer or one region. Give only the values the chosen effect uses.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        effect: {
          type: 'string',
          enum: ADJUSTMENTS,
          description:
            'brightness_contrast: brightness, contrast. hue_saturation: hue, saturation, lightness. color_balance: shadows, midtones, highlights. levels: inBlack, inWhite, gamma, outBlack, outWhite. posterize: levels. threshold: threshold. gradient_map: stops (dark to light). invert: no values. blur: radius. motion_blur: distance, angle. sharpen: amount, radius. grain: amount.',
        },
        brightness: percent,
        contrast: percent,
        hue: { type: 'number', minimum: -180, maximum: 180, description: 'Degrees around the colour wheel.' },
        saturation: percent,
        lightness: percent,
        shadows: balance,
        midtones: balance,
        highlights: balance,
        inBlack: byte,
        inWhite: byte,
        gamma: { type: 'number', minimum: 0.1, maximum: 10 },
        outBlack: byte,
        outWhite: byte,
        levels: { type: 'integer', minimum: 2, maximum: 32 },
        threshold: byte,
        stops: gradientStops,
        radius: { type: 'number', minimum: 0.5, maximum: 100 },
        distance: { type: 'number', minimum: 1, maximum: 200 },
        angle: { type: 'number', minimum: -360, maximum: 360 },
        amount: { type: 'number', minimum: 0, maximum: 500, description: 'Percent. Grain uses up to 100.' },
        region,
      },
      ['expectedRevision', 'layerId', 'effect']
    ),
  },
  {
    name: 'layer_create',
    description:
      'Create an empty raster layer or folder and make it active. aboveLayerId places it directly above that layer; null puts it on top.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        name: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxLayerName },
        aboveLayerId: { type: ['string', 'null'], maxLength: 200 },
        kind: { type: 'string', enum: ['raster', 'folder'], description: 'Defaults to raster.' },
      },
      ['expectedRevision', 'name', 'aboveLayerId']
    ),
  },
  {
    name: 'layer_select',
    description: 'Make a layer the active layer in the editor. Does not change the artwork.',
    schema: objectSchema({ layerId }, ['layerId']),
  },
  {
    name: 'layer_update',
    description:
      "Change an unlocked layer's name, visibility, opacity, blend mode, alphaLocked or clipped. alphaLocked keeps paint inside what is there and clipped shows the layer only over the one below, for shading.",
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        name: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxLayerName },
        opacity: unitInterval,
        visible: { type: 'boolean' },
        blendMode: { type: 'string', enum: ALL_BLEND_MODES, description: 'pass-through is for folders only.' },
        alphaLocked: { type: 'boolean' },
        clipped: { type: 'boolean' },
      },
      ['expectedRevision', 'layerId']
    ),
  },
  {
    name: 'layer_duplicate',
    description: 'Copy a raster layer directly above itself and make the copy active. For an animation cel use cel_duplicate.',
    schema: objectSchema({ expectedRevision: revision, layerId }, ['expectedRevision', 'layerId']),
  },
  {
    name: 'layer_move',
    description:
      'Move a layer, or a folder with its contents, above or below another layer or into a folder. Colour usually goes below the line art.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        targetLayerId: layerId,
        position: { type: 'string', enum: ['above', 'below', 'inside'], description: 'inside needs a folder as target.' },
      },
      ['expectedRevision', 'layerId', 'targetLayerId', 'position']
    ),
  },
  {
    name: 'layer_merge_down',
    description: 'Merge a raster layer into the raster layer below it.',
    schema: objectSchema({ expectedRevision: revision, layerId }, ['expectedRevision', 'layerId']),
  },
  {
    name: 'layer_clear',
    description: 'Erase everything on one visible, unlocked raster layer and keep the layer.',
    schema: objectSchema({ expectedRevision: revision, layerId }, ['expectedRevision', 'layerId']),
  },
  {
    name: 'layer_delete',
    description:
      'Delete an unlocked raster layer, or a folder with everything in it. Only delete what you made or what the artist asked you to remove. For an animation cel use cel_delete.',
    schema: objectSchema({ expectedRevision: revision, layerId }, ['expectedRevision', 'layerId']),
  },
  {
    name: 'layer_transform',
    description:
      'Move, scale, rotate or flip what is on one visible, unlocked raster layer, or only the part inside a region. Give a folder to transform everything in it together, for example to tilt a head. Works around the centre of the content.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId,
        translateX: { ...coordinate, description: 'Document pixels. Defaults to 0.' },
        translateY: { ...coordinate, description: 'Document pixels. Defaults to 0.' },
        scale: { type: 'number', minimum: 0.05, maximum: 20, description: 'Uniform scale. Defaults to 1.' },
        scaleX: { type: 'number', minimum: 0.05, maximum: 20, description: 'Extra stretch across. Defaults to 1.' },
        scaleY: { type: 'number', minimum: 0.05, maximum: 20, description: 'Extra stretch down. Defaults to 1.' },
        rotationDegrees: { type: 'number', minimum: -360, maximum: 360, description: 'Clockwise. Defaults to 0.' },
        flipHorizontal: { type: 'boolean' },
        flipVertical: { type: 'boolean' },
        region,
      },
      ['expectedRevision', 'layerId']
    ),
  },
  {
    name: 'frame_select',
    description:
      'Move the playhead to a zero-based frame; the cel shown there becomes the active layer. Drawing tools do not need it: they take any cel by its layer ID.',
    schema: objectSchema({ frame }, ['frame']),
  },
  {
    name: 'cel_create',
    description:
      'Create a blank key pose or in-between at a zero-based frame and return its layer ID; inside a hold it takes the rest of the hold, at a cel start it pushes later cels. To edit a pose, draw on its layer instead.',
    schema: objectSchema({ expectedRevision: revision, frame, track: celTrack }, ['expectedRevision', 'frame']),
  },
  {
    name: 'cel_duplicate',
    description:
      'Copy the drawing shown at a zero-based frame into a new independent cel placed right after it, so it can be edited into the next pose. Returns the new layer ID.',
    schema: objectSchema({ expectedRevision: revision, frame, track: celTrack }, ['expectedRevision', 'frame']),
  },
  {
    name: 'cel_hold',
    description:
      'Set how many frames the cel at a zero-based frame is held. Holds share one drawing. Longer holds push later cels right; shorter holds leave empty frames.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        frame,
        duration: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxFrames },
        track: celTrack,
      },
      ['expectedRevision', 'frame', 'duration']
    ),
  },
  {
    name: 'cel_move',
    description:
      'Move the cel at a zero-based frame so it starts at toFrame, without overwriting other drawings.',
    schema: objectSchema(
      {
        expectedRevision: revision, frame, toFrame: frame, track: celTrack,
        toTrack: { ...trackId, description: 'Move it to this track instead.' },
      },
      ['expectedRevision', 'frame', 'toFrame']
    ),
  },
  {
    name: 'cel_delete',
    description: 'Delete the cel shown at a zero-based frame with its drawing. Its frames become empty.',
    schema: objectSchema({ expectedRevision: revision, frame, track: celTrack }, ['expectedRevision', 'frame']),
  },
  {
    name: 'timeline_set_length',
    description: 'Set how many frames the animation has. It cannot cut off a cel.',
    schema: objectSchema(
      { expectedRevision: revision, frames: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxFrames } },
      ['expectedRevision', 'frames']
    ),
  },
  {
    name: 'onion_skin_set',
    description:
      'Show or hide faint copies of nearby cels in the editor, to help the artist follow the motion. Previews and exports never show them.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        enabled: { type: 'boolean' },
        previousFrames: { type: 'integer', minimum: 0, maximum: 5 },
        nextFrames: { type: 'integer', minimum: 0, maximum: 5 },
        opacity: unitInterval,
      },
      ['expectedRevision', 'enabled']
    ),
  },
  {
    name: 'text_add',
    description: `Add text as its own editable text layer, for titles, dialogue and notes. x, y is its top left (top centre or right with align). ${COORDS}`,
    schema: objectSchema(
      {
        expectedRevision: revision,
        text: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxTextLength, description: 'Use \\n for new lines.' },
        x: coordinate,
        y: coordinate,
        size: { type: 'integer', minimum: 6, maximum: 400, description: 'Font size in document pixels. Defaults to 36.' },
        color: paintColor,
        fontFamily: {
          type: 'string', minLength: 1, maxLength: 80, pattern: '^[\\p{L}\\p{N} _-]+$',
          description: "An installed font. Defaults to the app's own.",
        },
        bold: { type: 'boolean' },
        italic: { type: 'boolean' },
        align: { type: 'string', enum: ['left', 'center', 'right'] },
        vertical: { type: 'boolean', description: 'Vertical writing, right to left, as in manga.' },
        maxWidth: { type: 'number', minimum: 10, maximum: MCP_LIMITS.maxCoordinate, description: 'Wrap lines at this width.' },
        outlineColor: { ...hexColor, description: 'Draws an outline in this colour.' },
        outlineWidth: { type: 'number', minimum: 1, maximum: 40, description: 'Defaults to 3.' },
      },
      ['expectedRevision', 'text', 'x', 'y']
    ),
  },
  {
    name: 'batch_edit',
    description: `Run up to ${MCP_LIMITS.maxBatchSteps} edits in order in one call, all or nothing by default; only for edits needing no judgement. Leave expectedRevision out of steps, and name a step with "as" to pass "$name" as a layer ID later; agent_undo takes back the whole batch.`,
    schema: batchSchema(MCP_BATCH_TOOLS),
  },
  {
    name: 'agent_undo',
    description:
      'Undo your own latest change or batch; call again to go further back. Refused when the artist has changed anything since.',
    schema: objectSchema({ expectedRevision: revision }, ['expectedRevision']),
  },
  {
    name: 'timeline_set_fps',
    description: 'Set the playback rate of the animation in frames per second.',
    schema: objectSchema(
      { expectedRevision: revision, fps: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxFps } },
      ['expectedRevision', 'fps']
    ),
  },
];

/** What calling a tool does, sent to the client as annotations. */
type ToolHint = 'read' | 'destructive' | 'idempotent';

/** A short title and the hint of each built-in tool. Module tools carry their own. */
const BUILTIN_HINTS: Record<string, [title: string, hint?: ToolHint]> = {
  aniframe_guide: ['Aniframe guide', 'read'],
  canvas_new: ['New canvas'],
  canvas_state: ['Canvas state', 'read'],
  canvas_preview: ['Canvas preview', 'read'],
  color_state: ['Colours', 'read'],
  color_set: ['Set colour', 'idempotent'],
  color_pick: ['Pick colour', 'idempotent'],
  palette_create: ['Create palette'],
  brush_list: ['List brushes', 'read'],
  draw_strokes: ['Draw strokes'],
  draw_path: ['Draw path'],
  draw_shape: ['Draw shape'],
  fill_area: ['Fill area'],
  fill_polygon: ['Fill outline'],
  gradient_fill: ['Gradient fill'],
  retouch_stroke: ['Retouch stroke'],
  region_edit: ['Edit region', 'destructive'],
  layer_adjust: ['Adjust layer colours'],
  layer_create: ['Create layer'],
  layer_select: ['Select layer', 'idempotent'],
  layer_update: ['Update layer', 'idempotent'],
  layer_duplicate: ['Duplicate layer'],
  layer_move: ['Move layer'],
  layer_merge_down: ['Merge layer down', 'destructive'],
  layer_clear: ['Clear layer', 'destructive'],
  layer_delete: ['Delete layer', 'destructive'],
  layer_transform: ['Transform layer'],
  frame_select: ['Select frame', 'idempotent'],
  cel_create: ['Create cel'],
  cel_duplicate: ['Duplicate cel'],
  cel_hold: ['Hold cel', 'idempotent'],
  cel_move: ['Move cel'],
  cel_delete: ['Delete cel', 'destructive'],
  timeline_set_length: ['Set animation length', 'idempotent'],
  timeline_set_fps: ['Set frame rate', 'idempotent'],
  onion_skin_set: ['Onion skin', 'idempotent'],
  text_add: ['Add text'],
  batch_edit: ['Batch edit', 'destructive'],
  agent_undo: ['Undo agent change', 'destructive'],
};

const TOOL_HINTS = new Map<string, [title: string, hint?: ToolHint]>([
  ...Object.entries(BUILTIN_HINTS),
  ...MCP_TOOL_MODULES.map((tool): [string, [string, ToolHint?]] => [
    tool.name,
    [tool.title, tool.kind === 'read' ? 'read' : tool.destructive ? 'destructive' : undefined],
  ]),
]);

/** A tool that does something answers with a picture of it. An export's progress counts too. */
export const isActionTool = (name: string) => name === 'export_status' || TOOL_HINTS.get(name)?.[1] !== 'read';

function withLook(entry: CatalogEntry): CatalogEntry {
  if (!isActionTool(entry.name)) return entry;
  // `scene3d_set` has its own `look`, an object for the 3D shading; it takes the view's word too.
  const own = entry.schema.properties?.look;
  // Also run on entries that already have it, when the list is built.
  const done = !own || own === LOOK_SCHEMA || own.anyOf !== undefined;
  const look: JsonSchema = done ? (own ?? LOOK_SCHEMA) : { anyOf: [own, LOOK_SCHEMA] };
  return { ...entry, schema: { ...entry.schema, properties: { ...entry.schema.properties, look } } };
}

export const MCP_CATALOG: readonly CatalogEntry[] = [...BUILTIN_TOOLS, ...MCP_TOOL_MODULES].map(withLook);

/** Tools that also run with no canvas open. */
export const MCP_APP_TOOLS = new Set(
  MCP_TOOL_MODULES.filter((tool) => tool.needsDocument === false).map((tool) => tool.name)
);

const LINK_ONLY_TOOLS = new Set(MCP_TOOL_MODULES.filter((tool) => tool.linkOnly).map((tool) => tool.name));

const CATALOG_BY_NAME = new Map(MCP_CATALOG.map((entry) => [entry.name, entry]));

export function isCatalogTool(name: unknown): name is string {
  return typeof name === 'string' && CATALOG_BY_NAME.has(name);
}

export function getToolSchema(name: string): JsonSchema | null {
  return CATALOG_BY_NAME.get(name)?.schema ?? null;
}

/**
 * Tool definitions in the shape the native server expects: for one shared document, for a grant
 * of one new canvas, or for the permanent connection, which may open canvases at any time.
 */
/** Text the server instructions already give, so no tool needs to repeat it. */
const SAID_ONCE = new Set([
  'The revision from your latest canvas_state or write result. Stale revisions are rejected.',
  'A layer ID from canvas_state.',
  'RGB colour as #RRGGBB.',
  'Zero-based frame index. The first frame is 0.',
  'Pen pressure 0..1. Defaults to 1.',
]);

/**
 * The tool list sits in the model's context, so repeated text and schema parts are left out of it.
 * `region_edit` alone spells out an area; calls are still checked against the full schemas.
 */
function compact(value: unknown, terseRegions: boolean, nested = false, name = ''): unknown {
  if (Array.isArray(value)) return value.map((item) => compact(item, terseRegions, true));
  if (typeof value !== 'object' || value === null) return value;
  const node = value as { properties?: { shape?: { enum?: string[] } } };
  const shape = node.properties?.shape;
  if (terseRegions && shape?.enum?.includes('magic_wand')) {
    return {
      type: 'object',
      description: 'Limit the edit to this area, with the fields of region_edit.',
      properties: { shape: { type: 'string', enum: shape.enum } },
      required: ['shape'],
    };
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => {
      if (key === 'description' && typeof child === 'string') return SAID_ONCE.has(child) ? [] : [[key, child]];
      // Coordinate bounds are far outside any canvas; a value past them still gets an error.
      if ((key === 'minimum' || key === 'maximum') && Math.abs(child as number) === MCP_LIMITS.maxCoordinate) return [];
      // Unknown fields are refused anyway; saying so once per tool is enough.
      if (key === 'additionalProperties' && nested) return [];
      // IDs and revisions are copied from a result, so their length bounds tell an agent nothing.
      if ((key === 'minLength' || key === 'maxLength') && /(^expectedRevision|Id)$/.test(name)) return [];
      return [[key, compact(child, terseRegions, true, key)]];
    })
  );
}

export function buildMcpToolDefinitions(
  access: 'document' | 'new-canvas' | 'link' | 'link-no-files' = 'document'
): McpToolDefinition[] {
  const tools =
    access === 'document'
      ? MCP_CATALOG
      : [access === 'new-canvas' ? newCanvas : { ...newCanvas, description: LINK_CANVAS_NEW }, ...MCP_CATALOG];
  const offered = access === 'link' ? tools : tools.filter((entry) => !LINK_ONLY_TOOLS.has(entry.name));
  return offered.map((entry) => {
    const [title, hint] = TOOL_HINTS.get(entry.name)!;
    // A one-time grant's batch must not name the tools it cannot use.
    const { schema } = withLook(
      entry.name === 'batch_edit' && access !== 'link'
        ? { ...entry, schema: batchSchema(MCP_BATCH_TOOLS.filter((name) => !LINK_ONLY_TOOLS.has(name))) }
        : entry
    );
    return {
      name: entry.name,
      title,
      // The server instructions and canvas_state already say what the coordinates are.
      description: entry.description.replace(` ${COORDS}`, ''),
      inputSchema: compact(schema, entry.name !== 'region_edit') as Record<string, unknown>,
      // Hints that match the protocol's defaults are left out.
      annotations: {
        ...(hint === 'read' ? { readOnlyHint: true } : { destructiveHint: hint === 'destructive' }),
        ...(hint === 'read' || hint === 'idempotent' ? { idempotentHint: true } : {}),
        openWorldHint: false,
      },
    };
  });
}
