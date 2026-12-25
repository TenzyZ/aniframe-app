/**
 * The 3D reference on the canvas (mannequin and primitives) and the light studies of the
 * 3D studio panel. Setting up a scene leaves the document alone; only `scene3d_to_layer` writes.
 */
import type { LayerItem } from '../../../types/editor';
import type { Scene3DBakeRequest, Scene3DChange, Scene3DView } from '../../../stores/use3DStore';
import type { Primitive3DType } from '../../../utils/primitives3D';
import { compositeOver, fitWithin, orbitFrom, type Vec3 } from '../../../utils/scene3dMath';
import {
  BUILTIN_STUDIO_3D_MODELS,
  STUDIO_3D_CAMERA_PRESETS,
  STUDIO_3D_LIGHTING_PRESETS,
  STUDIO_3D_MATERIAL_PRESETS,
  type Studio3DCameraState,
  type Studio3DLight,
  type Studio3DLightingState,
  type Studio3DLightType,
  type Studio3DMaterialPresetId,
  type Studio3DMaterialState,
  type Studio3DProjection,
  type Studio3DSceneItem,
} from '../../../utils/studio3DTypes';
import type { Scene3DLightingSettings, Shading3DMode } from '../../../utils/tool3DRules';
import { MCP_LIMITS, hexColor, layerId, objectSchema, revision, unitInterval, type JsonSchema } from '../mcpSchema';
import { ToolError, findLayer, isLockedWithAncestors, textResult, type McpTool, type McpToolContext } from '../mcpToolKit';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';

export type Scene3DModel = 'mannequin' | Primitive3DType;

export interface Scene3DState {
  open: boolean;
  /** Null while the view is closed or still starting. */
  view: Scene3DView | null;
  model: { kind: 'none' | 'imported' | 'primitive'; name: string | null; primitive: Primitive3DType | null; mannequin: boolean };
  light: Scene3DLightingSettings;
  look: { shading: Shading3DMode; roughness: number; toonOutline: boolean; opacity: number; grid: boolean };
}

export interface Studio3DState {
  panelOpen: boolean;
  items: Studio3DSceneItem[];
  selectedItemId: string | null;
  lighting: Studio3DLightingState;
  material: Studio3DMaterialState;
  camera: Studio3DCameraState;
  showGrid: boolean;
  /** Models the artist uploaded to the studio, next to the built-in shapes. */
  customModels: Array<{ id: string; name: string }>;
  savedLightingPresets: Array<{ id: string; name: string }>;
}

interface Studio3DChange {
  openPanel?: boolean;
  addModel?: string;
  /** Without an id, the selected model. */
  item?: {
    id?: string;
    model?: string;
    remove?: boolean;
    visible?: boolean;
    position?: Vec3;
    rotation?: Vec3;
    scale?: Vec3;
  };
  lightingPreset?: string;
  /** `add` makes a light, otherwise `id` names one. */
  light?: { id?: string; add?: Studio3DLightType; remove?: boolean; patch: Partial<Studio3DLight> };
  ambient?: number;
  blackAndWhite?: boolean;
  material?: { preset?: Studio3DMaterialPresetId; patch: Partial<Studio3DMaterialState> };
  camera?: {
    preset?: string;
    yaw?: number;
    pitch?: number;
    distance?: number;
    target?: Vec3;
    fov?: number;
    projection?: Studio3DProjection;
    zoom?: number;
  };
  grid?: boolean;
}

export interface Scene3DAdapter {
  state(): Scene3DState;
  /** Opens the view, loads `model` (the mannequin if nothing is loaded) and waits until it is ready. */
  open(docId: string, model?: Scene3DModel): Promise<void>;
  close(docId: string): void;
  apply(docId: string, change: Scene3DChange): Promise<void>;
  /** The view as straight-alpha RGBA at this size, without grid or gizmos. */
  capture(docId: string, width: number, height: number): Promise<Uint8ClampedArray>;
  toLayers(
    docId: string,
    bake: Scene3DBakeRequest,
    place: { aboveLayerId: string | null; keepOpen: boolean }
  ): Promise<{ layerIds: string[] }>;
  studioState(): Studio3DState;
  studioApply(docId: string, change: Studio3DChange): Promise<void>;
  studioCapture(docId: string, maxSize: number): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }>;
  studioToLayers(docId: string, aboveLayerId: string | null): Promise<{ layerIds: string[] }>;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    scene3d: Scene3DAdapter;
  }
}

export const scene3dGuide =
  '3D: scene3d_open puts a posable mannequin or a primitive over the canvas and scene3d_set poses it, frames the camera and lights it in one step. Match a storyboard shot with camera yaw, pitch, distance and fov, and matchPerspectiveRuler for backgrounds. The replies show the 3D view; scene3d_preview is for a closer look (overDrawing compares it with the art). scene3d_to_layer bakes a reference or line art to draw over on your own layers. studio3d_set lights simple shapes and uploaded models for light-and-shade reference.';

const MODELS = ['mannequin', 'cube', 'sphere', 'capsule', 'cylinder', 'pyramid'] as const;
const POSES = ['standing', 'action', 'sitting', 'fists', 'relaxed_palm'] as const;
const CAMERA_PRESETS = ['front', 'threeQuarter', 'side', 'back', 'top', 'lowAngle'] as const;
const JOINTS = [
  'hips', 'spine', 'chest', 'neck', 'head',
  'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand',
  'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
  'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
];

const number = (minimum: number, maximum: number, description?: string): JsonSchema => ({
  type: 'number', minimum, maximum, ...(description ? { description } : {}),
});
const bool = (description?: string): JsonSchema => ({ type: 'boolean', ...(description ? { description } : {}) });
const choice = (values: readonly string[], description?: string): JsonSchema => ({
  type: 'string', enum: values, ...(description ? { description } : {}),
});
const text: JsonSchema = { type: 'string', minLength: 1, maxLength: 200 };
const vec3 = (minimum: number, maximum: number, description?: string): JsonSchema => ({
  type: 'array', minItems: 3, maxItems: 3, items: number(minimum, maximum), ...(description ? { description } : {}),
});
const position = vec3(-20, 20);
const scale = vec3(0.05, 10, 'Multipliers [x, y, z]; 1 is 100%.');
const ORBIT =
  'yaw 0, pitch 0 looks from +Z towards -Z at the front of the model. Positive yaw moves the camera to +X (screen right in that view): 90 shows the mannequin\'s left side, -90 its right, 180 its back. Positive pitch looks down from above, negative up from below.';

const lightFields = {
  enabled: bool(),
  azimuth: number(-180, 360, 'Degrees around the model: 0 front (+Z), 90 from +X.'),
  elevation: number(-85, 85),
  intensity: number(0, 3),
  color: hexColor,
};

function requireView(tool: McpToolContext) {
  const state = tool.adapter.groups.scene3d.state();
  if (!state.open || !state.view) throw new ToolError('The 3D view is closed. Call scene3d_open first.');
  return { state, view: state.view };
}

function describeScene(state: Scene3DState) {
  if (!state.open || !state.view) return { open: state.open, ready: false, models: MODELS };
  const { camera, model, pose } = state.view;
  return {
    open: true,
    ready: true,
    model: state.model,
    transform: model,
    camera: { ...orbitFrom(camera.position, camera.target), ...camera },
    light: state.light,
    look: state.look,
    // Joints at zero are left out.
    pose: pose && { ...pose, joints: Object.fromEntries(Object.entries(pose.joints).filter(([, v]) => v.some(Boolean))) },
    models: MODELS,
    ...(pose ? { jointNames: JOINTS, posePresets: POSES } : {}),
  };
}

const sceneResult = (tool: McpToolContext) => {
  const scene = describeScene(tool.adapter.groups.scene3d.state());
  return textResult(JSON.stringify(scene), scene);
};

function parseSceneChange(tool: McpToolContext): Scene3DChange {
  const { state, view } = requireView(tool);
  // The revision is the dispatcher's business, not part of the change.
  const { expectedRevision: _checked, ...args } = tool.args as {
    reset?: NonNullable<Scene3DChange['reset']>;
    model?: Scene3DChange['model'];
    camera?: Scene3DChange['camera'];
    pose?: Omit<NonNullable<Scene3DChange['pose']>, 'joints'> & { joints?: Record<string, unknown> };
    light?: {
      key?: Partial<Scene3DLightingSettings['keyLight']> & { backlit?: boolean };
      rim?: Partial<Scene3DLightingSettings['rimLight']>;
      ambient?: number;
      ambientColor?: string;
      shadow?: boolean;
      shadowOpacity?: number;
    };
    look?: Scene3DChange['look'];
    matchPerspectiveRuler?: boolean;
    expectedRevision?: string;
  };
  if (Object.keys(args).length === 0) {
    throw new ToolError('Give at least one of reset, model, camera, pose, light, look or matchPerspectiveRuler.');
  }
  if ((args.model || args.reset?.includes('model')) && !view.model) {
    throw new ToolError('No model is loaded. Call scene3d_open with a model.');
  }
  if ((args.pose || args.reset?.includes('pose')) && !view.pose) {
    throw new ToolError('Poses need the mannequin. Call scene3d_open with model "mannequin".');
  }
  for (const [name, value] of Object.entries(args.pose?.joints ?? {})) {
    if (!JOINTS.includes(name)) throw new ToolError(`There is no joint "${name}". Joints are: ${JOINTS.join(', ')}.`);
    if (!Array.isArray(value) || value.length !== 3 || !value.every((n) => Number.isFinite(n) && Math.abs(n) <= 180)) {
      throw new ToolError(`Joint "${name}" needs [x, y, z] degrees, each -180..180.`);
    }
  }
  const camera = args.camera;
  if (camera?.preset && (camera.yaw !== undefined || camera.pitch !== undefined)) {
    throw new ToolError('Give a camera preset, or yaw and pitch, not both.');
  }
  if (camera?.perspective !== undefined && (camera.fov !== undefined || camera.distance !== undefined)) {
    throw new ToolError('perspective sets the field of view and distance itself. Leave out fov and distance.');
  }
  const shading = args.look?.shading ?? state.look.shading;
  if (args.look?.toonOutline && (state.model.mannequin || shading === 'wireframe')) {
    throw new ToolError('toonOutline has no effect on the mannequin or in wireframe. scene3d_to_layer mode "line" draws outlines.');
  }

  const { key, ambient, ...light } = args.light ?? {};
  const { backlit, ...keyLight } = key ?? {};
  return {
    ...args,
    pose: args.pose as Scene3DChange['pose'],
    light: args.light && {
      ...light,
      ...(key ? { key: { ...keyLight, ...(backlit === undefined ? {} : { isBacklit: backlit }) } } : {}),
      ...(ambient === undefined ? {} : { ambientIntensity: ambient }),
    },
  };
}

function describeStudio(state: Studio3DState) {
  const { camera, lighting } = state;
  return {
    panelOpen: state.panelOpen,
    selectedItemId: state.selectedItemId,
    items: state.items.map((i) => ({
      id: i.id,
      name: i.name,
      model: i.sourceId,
      visible: i.visible,
      locked: i.locked,
      position: i.transform.position,
      rotation: i.transform.rotation,
      scale: i.transform.scale,
    })),
    lightingPreset: lighting.activePresetId,
    lights: lighting.lights.map((l) => ({
      id: l.id, name: l.name, type: l.type, enabled: l.enabled, color: l.color, intensity: l.intensity,
      azimuth: l.azimuth, elevation: l.elevation, distance: l.distance,
      ...(l.type === 'spot' ? { coneAngle: l.coneAngle } : {}),
    })),
    ambient: lighting.grading.ambientIntensity,
    blackAndWhite: lighting.grading.bwMode,
    material: {
      preset: state.material.preset, color: state.material.color, roughness: state.material.roughness,
      metalness: state.material.metalness, cel: state.material.celEnabled, celSteps: state.material.celSteps,
      outline: state.material.outlineEnabled, outlineWidth: state.material.outlineWidth,
    },
    camera: {
      ...orbitFrom(camera.position, camera.target), position: camera.position, target: camera.target,
      fov: camera.fov, projection: camera.projection, zoom: camera.orthoZoom,
    },
    grid: state.showGrid,
    models: [...BUILTIN_STUDIO_3D_MODELS.map(({ id, name }) => ({ id, name })), ...state.customModels],
    lightingPresets: [...STUDIO_3D_LIGHTING_PRESETS.map((p) => p.id), ...state.savedLightingPresets.map((p) => p.id)],
  };
}

function parseStudioChange(state: Studio3DState, args: Record<string, unknown>): Studio3DChange {
  const { light, material, ...rest } = args as Omit<Studio3DChange, 'light' | 'material'> & {
    light?: Partial<Studio3DLight> & { add?: Studio3DLightType; remove?: boolean };
    material?: Record<string, unknown> & { preset?: Studio3DMaterialPresetId; cel?: boolean; outline?: boolean };
  };
  if (Object.keys(args).length === 0) throw new ToolError('Give something to change, or openPanel true.');

  const scene = describeStudio(state);
  const requireModel = (id: string) => {
    if (!scene.models.some((m) => m.id === id)) {
      throw new ToolError(`There is no studio model "${id}". Models: ${scene.models.map((m) => m.id).join(', ')}.`);
    }
  };
  if (rest.addModel !== undefined) requireModel(rest.addModel);
  if (rest.item) {
    const { id, model, remove, ...edits } = rest.item;
    if (model !== undefined) requireModel(model);
    if (!remove && model === undefined && Object.keys(edits).length === 0) {
      throw new ToolError('item needs model, remove, visible, position, rotation or scale.');
    }
    if (remove && (model !== undefined || Object.keys(edits).length > 0)) {
      throw new ToolError('A removed model cannot be changed too.');
    }
    // Without an id, a model added by this call is the selected one.
    if (id !== undefined || rest.addModel === undefined) {
      const item = state.items.find((i) => i.id === (id ?? state.selectedItemId));
      if (!item) throw new ToolError(id ? `There is no model "${id}" on the stage.` : 'No model is selected. Give item.id.');
      if (item.locked) throw new ToolError(`"${item.name}" is locked by the artist.`);
    }
  }
  if (
    rest.lightingPreset !== undefined && !scene.lightingPresets.includes(rest.lightingPreset)
  ) {
    throw new ToolError(`There is no lighting preset "${rest.lightingPreset}". Presets: ${scene.lightingPresets.join(', ')}.`);
  }
  if (rest.camera?.preset && (rest.camera.yaw !== undefined || rest.camera.pitch !== undefined)) {
    throw new ToolError('Give a camera preset, or yaw and pitch, not both.');
  }

  let lightChange: Studio3DChange['light'];
  if (light) {
    const { id, add, remove, ...patch } = light;
    if (add) {
      if (id !== undefined || remove) throw new ToolError('add makes a new light: leave out id and remove.');
      if (!rest.lightingPreset && state.lighting.lights.length >= 8) {
        throw new ToolError('The stage has the most lights it can hold. Remove one first.');
      }
    } else {
      if (id === undefined) throw new ToolError('light needs the id of a light, or add.');
      if (rest.lightingPreset) throw new ToolError('A lighting preset replaces the lights. Change one in a second call.');
      if (!state.lighting.lights.some((l) => l.id === id)) throw new ToolError(`There is no light "${id}".`);
      if (remove && Object.keys(patch).length > 0) throw new ToolError('A removed light cannot be changed too.');
      if (!remove && Object.keys(patch).length === 0) throw new ToolError('Give what to change on that light.');
    }
    lightChange = { id, add, remove, patch };
  }

  let materialChange: Studio3DChange['material'];
  if (material) {
    const { preset, cel, outline, ...patch } = material;
    materialChange = {
      preset,
      patch: {
        ...patch,
        ...(cel === undefined ? {} : { celEnabled: cel }),
        ...(outline === undefined ? {} : { outlineEnabled: outline }),
      },
    };
  }
  return { ...rest, light: lightChange, material: materialChange };
}

/** Where `scene3d_to_layer` puts the new layers: above a layer, or on top of the stack. */
function placement(tool: McpToolContext): string | null {
  const above = tool.args.aboveLayerId as string | undefined;
  if (above === undefined) return null;
  const target = findLayer(tool.snapshot, above);
  const parent = target.parentId ? tool.snapshot.layers.find((l: LayerItem) => l.id === target.parentId) : undefined;
  if (parent && isLockedWithAncestors(tool.snapshot, parent)) throw new ToolError('That folder is locked by the artist.');
  return above;
}

export const scene3dTools: McpTool[] = [
  {
    name: 'scene3d_state',
    title: '3D view state',
    description:
      'Read the 3D reference view on the canvas: whether it is open, the model, its transform, the camera, lights, look, and the mannequin\'s joints and hand and foot positions.',
    schema: objectSchema({}),
    kind: 'read',
    run: async (tool) => sceneResult(tool),
  },
  {
    name: 'scene3d_open',
    title: 'Open or close 3D view',
    description:
      'Open a 3D reference over the canvas, to draw a pose, camera angle or perspective from, or close it. model loads the posable mannequin or a primitive and replaces what is loaded, including a model the artist imported. Closing discards the pose and camera.',
    schema: objectSchema({
      action: { ...choice(['open', 'close']), default: 'open' },
      model: choice(MODELS, 'Defaults to mannequin when nothing is loaded.'),
    }),
    kind: 'editor',
    batch: true,
    run: async (tool) => {
      const scene3d = tool.adapter.groups.scene3d;
      const model = tool.args.model as Scene3DModel | undefined;
      if (tool.args.action === 'close') {
        if (model) throw new ToolError('model only applies to open.');
        scene3d.close(tool.ctx.docId);
        return textResult('The 3D view is closed.', { open: false });
      }
      await scene3d.open(tool.ctx.docId, model);
      return sceneResult(tool);
    },
  },
  {
    name: 'scene3d_set',
    title: 'Pose and frame 3D view',
    description:
      'Pose the mannequin, frame the camera, light and style the open 3D view, all in one call and one step of its undo history. Use it to match a storyboard shot. Lengths are world units: the mannequin is 1.85 tall, facing +Z, feet at y 0, its left side at +X.',
    schema: objectSchema({
      expectedRevision: revision,
      reset: {
        type: 'array',
        maxItems: 4,
        items: choice(['camera', 'model', 'lighting', 'pose']),
        description: 'Back to defaults first, then the rest of the call applies.',
      },
      model: objectSchema({
        position,
        rotation: vec3(-360, 360, 'Degrees [x, y, z]. Positive y turns the front towards +X.'),
        scale,
        snapToGround: bool('Stand it on the floor.'),
      }),
      camera: {
        ...objectSchema({
          preset: choice(CAMERA_PRESETS),
          yaw: number(-180, 180),
          pitch: number(-89, 89),
          distance: number(0.45, 45, 'From target.'),
          target: vec3(-20, 20, 'Point looked at, in the middle of the picture.'),
          fov: number(15, 100, 'Vertical field of view in degrees. Default 45; low is flat and telephoto.'),
          perspective: number(0.3, 2.5, 'Dolly zoom: changes perspective strength, keeps the framing. 1 is default.'),
        }),
        description: ORBIT,
      },
      pose: objectSchema({
        preset: choice(POSES, 'Resets all joints first.'),
        hipHeight: number(0.1, 1.2, 'Default 0.95. Lower it to crouch.'),
        joints: {
          type: 'object',
          description:
            'Joint name to [x, y, z] degrees, e.g. {"leftUpperArm": [-90, 0, 0]}. Names are in scene3d_state. All zeros stands straight, arms down. Negative x swings an upper arm or thigh forward and bends an elbow; positive x bends a knee and bows spine or head. Positive z lifts the left arm sideways, negative the right.',
        },
        reach: {
          ...objectSchema({ leftHand: position, rightHand: position, leftFoot: position, rightFoot: position, head: position }),
          description: 'World points for hands and feet to reach with IK, and for the head to look at. Applied after joints.',
        },
      }),
      light: objectSchema({
        key: objectSchema({ ...lightFields, backlit: bool('Puts it behind the model.') }),
        rim: objectSchema(lightFields),
        ambient: number(0, 1.5),
        ambientColor: hexColor,
        shadow: bool('Ground shadow.'),
        shadowOpacity: number(0.05, 0.85),
      }),
      look: objectSchema({
        shading: choice(['shaded', 'smooth', 'toon', 'wireframe', 'silhouette']),
        roughness: number(0.1, 1),
        toonOutline: bool(),
        opacity: number(0.1, 1, 'Over the drawing, and of the raster layer it makes.'),
        grid: bool(),
      }),
      matchPerspectiveRuler: bool('Set the perspective ruler to this camera.'),
    }, ['expectedRevision']),
    // A write because the perspective ruler is part of the document and its undo history.
    kind: 'write',
    batch: true,
    run: async (tool) => {
      const { adapter, ctx } = tool;
      const change = parseSceneChange(tool);
      const before = await adapter.getHistoryKey(ctx.docId);
      await adapter.groups.scene3d.apply(ctx.docId, change);
      const moved = (await adapter.getHistoryKey(ctx.docId)) !== before;
      const scene = describeScene(adapter.groups.scene3d.state());
      return tool.finishWrite(JSON.stringify(scene), [], scene, moved);
    },
  },
  {
    name: 'scene3d_preview',
    title: 'Preview 3D view',
    description:
      'A picture of the 3D view at the document\'s shape, without grid or handles. For a closer look before scene3d_to_layer: actions already show the view. overDrawing lays it over the artwork to compare. source studio shows the 3D studio panel, which must be open.',
    schema: objectSchema({
      source: { ...choice(['reference', 'studio']), default: 'reference' },
      maxSize: {
        type: 'integer', minimum: MCP_LIMITS.minPreviewSize, maximum: MCP_LIMITS.maxPreviewSize,
        default: MCP_LIMITS.defaultPreviewSize,
      },
      overDrawing: bool('Reference only.'),
    }),
    kind: 'read',
    run: async (tool) => {
      const maxSize = (tool.args.maxSize as number | undefined) ?? MCP_LIMITS.defaultPreviewSize;
      const scene3d = tool.adapter.groups.scene3d;
      let image: { width: number; height: number; rgba: Uint8Array | Uint8ClampedArray };
      if (tool.args.source === 'studio') {
        if (tool.args.overDrawing) throw new ToolError('overDrawing only applies to the reference view.');
        image = await scene3d.studioCapture(tool.ctx.docId, maxSize);
      } else {
        const { state } = requireView(tool);
        if (state.model.kind === 'none') throw new ToolError('No model is loaded. Call scene3d_open with a model.');
        const under = tool.args.overDrawing ? await tool.adapter.renderPreview(tool.ctx.docId, maxSize) : null;
        if (tool.args.overDrawing && !under) throw new ToolError('The drawing could not be rendered.');
        const size = under ?? fitWithin(tool.snapshot.width, tool.snapshot.height, maxSize);
        const view = await scene3d.capture(tool.ctx.docId, size.width, size.height);
        const paper = under?.rgba ?? new Uint8ClampedArray(size.width * size.height * 4).fill(255);
        const rgba = compositeOver(paper, view, under ? state.look.opacity : 1);
        image = { width: size.width, height: size.height, rgba };
      }
      const png = encodeRgbaPng(image.width, image.height, image.rgba);
      return {
        content: [
          { type: 'image', data: bytesToBase64(png), mimeType: 'image/png' },
          { type: 'text', text: `3D preview ${image.width}x${image.height}.` },
        ],
        structuredContent: { width: image.width, height: image.height },
      };
    },
  },
  {
    name: 'scene3d_to_layer',
    title: '3D view to layer',
    description:
      'Turn the 3D view into new layers: mode raster for a picture to draw over, or line for line art with tone layers in a folder. source studio inserts the 3D studio panel\'s render (raster only; the panel must be open). The layers go on top, or above aboveLayerId, and are not cels.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        source: { ...choice(['reference', 'studio']), default: 'reference' },
        mode: { ...choice(['raster', 'line']), default: 'raster' },
        lineWidth: { type: 'integer', minimum: 1, maximum: 5, default: 1 },
        threshold: number(0.05, 0.8, 'line only: lower draws more detail lines. Default 0.28.'),
        tones: { type: 'integer', minimum: 0, maximum: 4, default: 2, description: 'line only: screentone shadow layers.' },
        keepOpen: bool('Leave the 3D view open. Default false.'),
        aboveLayerId: layerId,
      },
      ['expectedRevision']
    ),
    kind: 'write',
    run: async (tool) => {
      const { source, mode = 'raster', lineWidth, threshold, tones, keepOpen } = tool.args as {
        source?: 'reference' | 'studio'; mode?: 'raster' | 'line';
        lineWidth?: number; threshold?: number; tones?: number; keepOpen?: boolean;
      };
      if (mode === 'raster' && [lineWidth, threshold, tones].some((v) => v !== undefined)) {
        throw new ToolError('lineWidth, threshold and tones only apply to mode "line".');
      }
      const scene3d = tool.adapter.groups.scene3d;
      const aboveLayerId = placement(tool);
      let layerIds: string[];
      if (source === 'studio') {
        if (mode !== 'raster' || keepOpen !== undefined) throw new ToolError('The studio render takes no mode "line" or keepOpen.');
        ({ layerIds } = await scene3d.studioToLayers(tool.ctx.docId, aboveLayerId));
      } else {
        const { state } = requireView(tool);
        if (state.model.kind === 'none') throw new ToolError('No model is loaded. Call scene3d_open with a model.');
        ({ layerIds } = await scene3d.toLayers(
          tool.ctx.docId,
          mode === 'line'
            ? {
                mode,
                settings: { lineWidth: lineWidth ?? 1, lineThreshold: threshold ?? 0.28, toneCount: tones ?? 2, folderName: '' },
              }
            : { mode },
          { aboveLayerId, keepOpen: keepOpen ?? false }
        ));
      }
      const what = mode === 'line' ? `a folder of line art and ${layerIds.length - 2} tone layer(s)` : 'a raster layer';
      const cels = tool.snapshot.timeline ? ' It is not a cel, so it shows on every frame.' : '';
      return tool.finishWrite(`Added ${what}: ${layerIds[0]}.${cels}`, layerIds, {
        layerId: layerIds[0],
        newLayerId: layerIds[0],
        layerIds,
      });
    },
  },
  {
    name: 'studio3d_state',
    title: '3D studio state',
    description:
      'Read the 3D studio panel, used for light and shade reference: models on the stage, lights, lighting preset, material and camera, and what can be chosen.',
    schema: objectSchema({}),
    kind: 'read',
    run: async (tool) => {
      const studio = describeStudio(tool.adapter.groups.scene3d.studioState());
      return textResult(JSON.stringify(studio), studio);
    },
  },
  {
    name: 'studio3d_set',
    title: 'Set up 3D studio',
    description:
      'Set up a light study in the 3D studio panel: add or turn a model, pick a lighting preset or change one light, the material and the camera, as one undo step there. openPanel shows the panel, needed to preview it or send it to a layer.',
    schema: objectSchema({
      openPanel: bool(),
      addModel: { ...text, description: 'Model ID to add next to the others.' },
      item: objectSchema({
        id: { ...text, description: 'Defaults to the selected model.' },
        model: { ...text, description: 'Swap it for this model ID.' },
        remove: bool(),
        visible: bool(),
        position,
        rotation: vec3(-360, 360, 'Degrees [x, y, z].'),
        scale,
      }),
      lightingPreset: { ...text, description: `${STUDIO_3D_LIGHTING_PRESETS.map((p) => p.id).join(', ')}, or a saved one.` },
      light: objectSchema({
        id: text,
        add: choice(['directional', 'spot', 'point']),
        remove: bool(),
        enabled: bool(),
        color: hexColor,
        intensity: number(0, 25),
        azimuth: number(-180, 180, '0 front, 90 screen right.'),
        elevation: number(-85, 85),
        distance: number(0.8, 15),
        coneAngle: number(8, 82),
      }),
      ambient: number(0, 2),
      blackAndWhite: bool(),
      material: objectSchema({
        preset: choice(STUDIO_3D_MATERIAL_PRESETS.map((p) => p.id)),
        color: hexColor,
        roughness: number(0.04, 1),
        metalness: unitInterval,
        cel: bool('Stepped cel shading.'),
        celSteps: { type: 'integer', minimum: 2, maximum: 5 },
        outline: bool('Ink outline.'),
        outlineWidth: number(0.5, 3.5),
      }),
      camera: {
        ...objectSchema({
          preset: choice(STUDIO_3D_CAMERA_PRESETS.map((p) => p.id)),
          yaw: number(-180, 180),
          pitch: number(-89, 89),
          distance: number(0.5, 30),
          target: position,
          fov: number(15, 95),
          projection: choice(['perspective', 'orthographic']),
          zoom: number(0.25, 6, 'Orthographic zoom.'),
        }),
        description: 'yaw 0, pitch 0 looks at the front from +Z. Positive yaw moves the camera to screen right, positive pitch above.',
      },
      grid: bool(),
    }),
    kind: 'editor',
    batch: true,
    run: async (tool) => {
      const scene3d = tool.adapter.groups.scene3d;
      await scene3d.studioApply(tool.ctx.docId, parseStudioChange(scene3d.studioState(), tool.args));
      const studio = describeStudio(scene3d.studioState());
      return textResult(JSON.stringify(studio), studio);
    },
  },
];
