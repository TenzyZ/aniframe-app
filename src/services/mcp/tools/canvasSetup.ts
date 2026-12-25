/**
 * The canvas itself: its size, paper, grid and drawing rulers.
 */
import type { CanvasTextureSettings } from '../../../types/editor';
import type { PerspectiveRuler, PerspectiveType } from '../../../types/perspective';
import type { ResizeCanvasOptions } from '../../../types/settings';
import type { CanvasGridSettings } from '../../../utils/canvasGrid';
import { computeCropOriginForAnchor } from '../../../utils/canvasResizeCrop';
import { createDefaultPerspectiveRuler, getHorizonLine } from '../../../utils/perspectiveMath';
import { SURFACE_TEXTURE_CATALOG } from '../../../utils/proceduralBrushTips';
import type { SymmetryRulerState } from '../../../utils/symmetryRuler';
import { docPoint, objectSchema, revision, unitInterval, type JsonSchema } from '../mcpSchema';
import {
  ToolError,
  isBackgroundLayer,
  isLockedWithAncestors,
  type DocPoint,
  type McpTool,
  type McpToolContext,
} from '../mcpToolKit';

export interface CanvasSetupAdapter {
  /** The app's own canvas resize, as one undo step. */
  resize(docId: string, options: ResizeCanvasOptions): Promise<void>;
  setPaper(docId: string, layerId: string, color: string): Promise<void>;
  getTexture(): CanvasTextureSettings | null;
  setTexture(docId: string, texture: CanvasTextureSettings | null): Promise<void>;
  setGrid(patch: Partial<CanvasGridSettings>): CanvasGridSettings;
  getPerspective(): PerspectiveRuler | null;
  setPerspective(docId: string, ruler: PerspectiveRuler | null): Promise<void>;
  getSymmetry(): SymmetryRulerState;
  setSymmetry(patch: Partial<SymmetryRulerState>): SymmetryRulerState;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    canvasSetup: CanvasSetupAdapter;
  }
}

const MAX_SIDE = 8192;
const side: JsonSchema = { type: 'integer', minimum: 1, maximum: MAX_SIDE };
const ANCHORS = [
  'top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right',
] as const;

type Crop = { x: number; y: number; width: number; height: number };

function resizeOptions(tool: McpToolContext): ResizeCanvasOptions {
  const { args, snapshot } = tool;
  const crop = args.crop as Crop | undefined;
  if (crop) {
    const extra = ['width', 'height', 'anchor', 'scaleArtwork'].find((key) => args[key] !== undefined);
    if (extra) throw new ToolError(`crop sets the new size by itself. Leave out ${extra}.`);
    if (crop.x + crop.width > snapshot.width || crop.y + crop.height > snapshot.height) {
      throw new ToolError(`The crop must fit inside the ${snapshot.width}x${snapshot.height} canvas. To add space use width and height.`);
    }
    return { width: crop.width, height: crop.height, scaleContent: false, offsetX: -crop.x || 0, offsetY: -crop.y || 0 };
  }
  const { width, height } = args as { width?: number; height?: number };
  if (width === undefined || height === undefined) throw new ToolError('Give width and height, or crop.');
  if (args.scaleArtwork) {
    if (args.anchor !== undefined) throw new ToolError('Scaled artwork fills the new canvas, so anchor does not apply.');
    return { width, height, scaleContent: true };
  }
  const anchor = (args.anchor as (typeof ANCHORS)[number] | undefined) ?? 'center';
  const origin = computeCropOriginForAnchor(snapshot.width, snapshot.height, width, height, anchor);
  return { width, height, scaleContent: false, offsetX: -origin.cropX || 0, offsetY: -origin.cropY || 0 };
}

const canvasResize: McpTool = {
  name: 'canvas_resize',
  title: 'Resize canvas',
  description:
    'Change the canvas size, in pixels: add or trim space around the artwork (width, height, anchor), scale the artwork with it (scaleArtwork), or crop to a rectangle. Every layer and animation frame changes together, as one undo step. Read canvas_state afterwards: positions move. Perspective rulers move too and stay moved after an undo.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      width: side,
      height: side,
      anchor: { type: 'string', enum: ANCHORS, description: 'Where the artwork stays. Defaults to center.' },
      scaleArtwork: { type: 'boolean', description: 'Stretch the artwork to the new size.' },
      crop: objectSchema(
        { x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 }, width: side, height: side },
        ['x', 'y', 'width', 'height']
      ),
    },
    ['expectedRevision']
  ),
  kind: 'write',
  destructive: true,
  async run(tool) {
    const { adapter, ctx, snapshot } = tool;
    const options = resizeOptions(tool);
    const size = { width: options.width, height: options.height };
    const moved = { x: options.offsetX ?? 0, y: options.offsetY ?? 0 };
    if (size.width === snapshot.width && size.height === snapshot.height && moved.x === 0 && moved.y === 0) {
      return tool.finishWrite(`The canvas is already ${size.width}x${size.height}.`, [], size, false);
    }
    const locked = snapshot.layers.find((l) => !isBackgroundLayer(l) && isLockedWithAncestors(snapshot, l));
    if (locked) {
      throw new ToolError(`Layer "${locked.name}" is locked by the artist, and resizing changes every layer. Ask them to unlock it.`);
    }
    // New space takes the paper's colour.
    const paper = snapshot.layers.find(isBackgroundLayer)?.backgroundColor;
    await adapter.groups.canvasSetup.resize(ctx.docId, { ...options, ...(paper ? { backgroundColor: paper } : {}) });
    const how = options.scaleContent ? 'The artwork was scaled with it.' : `The artwork moved by (${moved.x}, ${moved.y}).`;
    return tool.finishWrite(`The canvas is now ${size.width}x${size.height}. ${how}`, [], {
      ...size,
      ...(options.scaleContent ? {} : { movedBy: moved }),
    });
  },
};

type TextureInput = { kind: string; strength?: number; scale?: number };
type GridInput = { show?: boolean; size?: number; subdivisions?: number };

const canvasSetup: McpTool = {
  name: 'canvas_setup',
  title: 'Canvas setup',
  description:
    "Set up the paper and the drawing guides: the Background paper's colour or transparency, a paper surface texture over the whole picture, and the artist's on-screen grid. Paper and texture show in exports and can be undone; the grid is only a guide on screen. For the canvas size use canvas_resize, for onion skin onion_skin_set.",
  schema: objectSchema(
    {
      expectedRevision: revision,
      paper: { type: 'string', pattern: '^(#[0-9A-Fa-f]{6}|transparent)$', description: '#RRGGBB or "transparent".' },
      texture: objectSchema(
        {
          kind: { type: 'string', enum: ['none', ...SURFACE_TEXTURE_CATALOG.map((entry) => entry.id)] },
          strength: { ...unitInterval, description: 'Defaults to 0.45.' },
          scale: { type: 'number', minimum: 0.25, maximum: 4, description: 'Defaults to 1.' },
        },
        ['kind']
      ),
      grid: objectSchema({
        show: { type: 'boolean', description: 'Defaults to true.' },
        size: { type: 'integer', minimum: 2, maximum: 2048, description: 'Spacing of the main lines in document pixels.' },
        subdivisions: { type: 'integer', minimum: 1, maximum: 16, description: 'Cells between two main lines.' },
      }),
    },
    ['expectedRevision']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, ctx, snapshot } = tool;
    const canvas = adapter.groups.canvasSetup;
    const paper = (args.paper as string | undefined)?.toLowerCase();
    const textureInput = args.texture as TextureInput | undefined;
    const gridInput = args.grid as GridInput | undefined;
    if (paper === undefined && !textureInput && !gridInput) throw new ToolError('Give paper, texture or grid.');

    const background = snapshot.layers.find(isBackgroundLayer);
    if (paper !== undefined && !background) throw new ToolError('This document has no Background paper layer to colour.');
    if (textureInput?.kind === 'none' && (textureInput.strength !== undefined || textureInput.scale !== undefined)) {
      throw new ToolError('Texture "none" has no strength or scale.');
    }

    const done: string[] = [];
    const changed: string[] = [];
    let recorded = false;
    if (paper !== undefined && background && background.backgroundColor?.toLowerCase() !== paper) {
      await canvas.setPaper(ctx.docId, background.id, paper);
      changed.push(background.id);
      recorded = true;
      done.push(paper === 'transparent' ? 'The paper is transparent (previews show it white).' : `The paper is ${paper}.`);
    }
    if (textureInput) {
      const current = canvas.getTexture();
      const next =
        textureInput.kind === 'none'
          ? null
          : {
              textureId: textureInput.kind as CanvasTextureSettings['textureId'],
              strength: textureInput.strength ?? 0.45,
              scale: textureInput.scale ?? 1,
            };
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        await canvas.setTexture(ctx.docId, next);
        recorded = true;
        done.push(next ? `Paper texture ${next.textureId}.` : 'Paper texture removed.');
      }
    }
    let grid: CanvasGridSettings | undefined;
    if (gridInput) {
      const { show = true, ...spacing } = gridInput;
      grid = canvas.setGrid({ ...spacing, enabled: show });
      done.push(grid.enabled ? `Grid on, ${grid.size} px in ${grid.subdivisions}.` : 'Grid off.');
    }
    return tool.finishWrite(
      done.join(' ') || 'Nothing changed: the canvas is already set up that way.',
      changed,
      { ...(grid ? { grid: { show: grid.enabled, size: grid.size, subdivisions: grid.subdivisions } } : {}) },
      recorded
    );
  },
};

type PerspectiveInput = {
  type: PerspectiveType | 'off';
  points?: DocPoint[];
  horizonAngle?: number;
  guideRays?: number;
  snap?: boolean;
};
type SymmetryInput = {
  mode: SymmetryRulerState['mode'];
  center?: DocPoint;
  angle?: number;
  sectors?: number;
};

function buildPerspective(input: PerspectiveInput, current: PerspectiveRuler | null, size: { width: number; height: number }) {
  const { type, points, horizonAngle, guideRays, snap } = input;
  if (type === 'off') {
    if (Object.keys(input).length > 1) throw new ToolError('perspective type off removes the ruler and takes nothing else.');
    return null;
  }
  const count = Number(type[0]);
  if (points && points.length !== count) throw new ToolError(`A ${type} ruler needs exactly ${count} vanishing point(s).`);
  if (horizonAngle !== undefined && type !== '1-point') {
    throw new ToolError('horizonAngle is for 1-point. With 2 or 3 points the horizon runs through the first two.');
  }
  const base = current?.type === type ? current : createDefaultPerspectiveRuler(type, size);
  return {
    ...base,
    enabled: true,
    snapEnabled: snap ?? base.snapEnabled,
    horizonAngle: horizonAngle ?? base.horizonAngle,
    guideRayCount: guideRays ?? base.guideRayCount,
    vps: base.vps.map((vp, i) => (points ? { ...vp, x: points[i].x, y: points[i].y } : vp)),
  };
}

function symmetryPatch(input: SymmetryInput, size: { width: number; height: number }): Partial<SymmetryRulerState> {
  const { mode, center, angle, sectors } = input;
  if (mode === 'off') {
    if (Object.keys(input).length > 1) throw new ToolError('symmetry mode off turns the ruler off and takes nothing else.');
    return { enabled: false };
  }
  if (sectors !== undefined && mode !== 'radial' && mode !== 'kaleidoscope') {
    throw new ToolError('sectors is for radial and kaleidoscope symmetry.');
  }
  if (center && (center.x < 0 || center.y < 0 || center.x > size.width || center.y > size.height)) {
    throw new ToolError(`The symmetry center must be on the ${size.width}x${size.height} canvas.`);
  }
  return {
    enabled: true,
    visible: true,
    mode,
    ...(center ? { centerX: center.x / size.width, centerY: center.y / size.height } : {}),
    ...(angle !== undefined ? { angleDeg: angle } : {}),
    ...(sectors !== undefined ? { radialCount: sectors } : {}),
  };
}

function describeRulers(
  perspective: PerspectiveRuler | null,
  symmetry: SymmetryRulerState,
  size: { width: number; height: number }
) {
  const horizon = perspective && getHorizonLine(perspective);
  const radial = symmetry.mode === 'radial' || symmetry.mode === 'kaleidoscope';
  return {
    perspective:
      perspective && horizon
        ? {
            type: perspective.type,
            shown: perspective.enabled,
            snap: perspective.snapEnabled,
            points: perspective.vps.map(({ x, y }) => ({ x, y })),
            horizon: { x: horizon.p1.x, y: horizon.p1.y, angle: horizon.angle },
            guideRays: perspective.guideRayCount,
          }
        : null,
    symmetry:
      symmetry.enabled && symmetry.mode !== 'off'
        ? {
            mode: symmetry.mode,
            center: { x: Math.round(symmetry.centerX * size.width), y: Math.round(symmetry.centerY * size.height) },
            angle: symmetry.angleDeg,
            ...(radial ? { sectors: symmetry.radialCount } : {}),
          }
        : null,
  };
}

const rulerSet: McpTool = {
  name: 'ruler_set',
  title: 'Drawing rulers',
  description:
    "Set, move or remove the artist's perspective ruler (1, 2 or 3 vanishing points) and symmetry ruler, or give neither to read them. Your own strokes do not follow these rulers: draw perspective lines yourself towards the returned points, and use draw_strokes mirror for symmetry. Symmetry also mirrors the artist's strokes until turned off, and undo does not cover it.",
  schema: objectSchema(
    {
      expectedRevision: revision,
      perspective: objectSchema(
        {
          type: { type: 'string', enum: ['1-point', '2-point', '3-point', 'off'] },
          points: {
            type: 'array', minItems: 1, maxItems: 3, items: docPoint,
            description: 'Vanishing points in document pixels, often outside the canvas; left, right, then vertical. Defaults to a standard setup.',
          },
          horizonAngle: { type: 'number', minimum: -180, maximum: 180, description: '1-point only, degrees.' },
          guideRays: { type: 'integer', minimum: 2, maximum: 64 },
          snap: { type: 'boolean', description: "Whether the artist's strokes snap to it. Defaults to true." },
        },
        ['type']
      ),
      symmetry: objectSchema(
        {
          mode: { type: 'string', enum: ['vertical', 'horizontal', 'quadrant', 'radial', 'kaleidoscope', 'off'] },
          center: { ...docPoint, description: 'Defaults to where it was, at first the canvas centre.' },
          angle: { type: 'number', minimum: -180, maximum: 180, description: 'Turns the axis, in degrees.' },
          sectors: { type: 'integer', minimum: 2, maximum: 16, description: 'radial and kaleidoscope.' },
        },
        ['mode']
      ),
    },
    ['expectedRevision']
  ),
  kind: 'write',
  async run(tool) {
    const { args, adapter, ctx, snapshot } = tool;
    const canvas = adapter.groups.canvasSetup;
    const current = canvas.getPerspective();
    const perspectiveInput = args.perspective as PerspectiveInput | undefined;
    const locked = perspectiveInput && current?.locked
      ? 'perspective'
      : args.symmetry && canvas.getSymmetry().locked ? 'symmetry' : null;
    if (locked) {
      throw new ToolError(`The artist has locked the ${locked} ruler. Nothing was changed. Ask them to unlock it.`);
    }
    // Both are checked before either changes.
    const patch = args.symmetry ? symmetryPatch(args.symmetry as SymmetryInput, snapshot) : null;
    const next = perspectiveInput ? buildPerspective(perspectiveInput, current, snapshot) : current;
    const moved = JSON.stringify(next) !== JSON.stringify(current);
    if (moved) await canvas.setPerspective(ctx.docId, next);
    const symmetry = patch ? canvas.setSymmetry(patch) : canvas.getSymmetry();
    const state = describeRulers(next, symmetry, snapshot);
    return tool.finishWrite(`Rulers: ${JSON.stringify(state)}.`, [], state, moved);
  },
};

export const canvasSetupTools: McpTool[] = [canvasResize, canvasSetup, rulerSet];

export const canvasSetupGuide =
  'CANVAS SETUP: canvas_resize changes the size or crops, canvas_setup the paper, texture and grid, ruler_set the perspective and symmetry rulers. The rulers guide the artist\'s hand, not your strokes: build perspective from the vanishing points ruler_set returns (lines towards them), and pass mirror to draw_strokes to draw both halves of something symmetrical at once.';
