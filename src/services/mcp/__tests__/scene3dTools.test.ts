import { describe, expect, it, vi } from 'vitest';
import { unzlibSync } from 'fflate';
import * as THREE from 'three';
import type { LayerItem } from '../../../types/editor';
import { createDefaultCamera, createDefaultLighting, createDefaultMaterial, createDefaultSceneItem } from '../../../utils/studio3DTypes';
import { DEFAULT_3D_LIGHTING } from '../../../utils/tool3DRules';
import { compositeOver, orbitFrom, orbitPosition } from '../../../utils/scene3dMath';
import { applyIKTarget, createProceduralMannequin, type HumanoidBones } from '../../../utils/mannequin3D';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import type { Scene3DAdapter, Scene3DState, Studio3DState } from '../tools/scene3d';

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal', ...extra }) as LayerItem;

function sceneState(overrides: Partial<Scene3DState> = {}): Scene3DState {
  return {
    open: true,
    view: {
      camera: { position: [0, 1, 3], target: [0, 1, 0], fov: 45 },
      model: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      pose: { joints: { hips: [0, 0, 0], leftUpperArm: [-90, 0, 0] }, hipHeight: 0.95, points: { head: [0, 1.7, 0] } },
    },
    model: { kind: 'primitive', name: 'Mannequin', primitive: null, mannequin: true },
    light: DEFAULT_3D_LIGHTING,
    look: { shading: 'shaded', roughness: 0.4, toonOutline: false, opacity: 0.5, grid: true },
    ...overrides,
  };
}

const studioState = (overrides: Partial<Studio3DState> = {}): Studio3DState => {
  const item = createDefaultSceneItem('egg', 'head-1');
  return {
    panelOpen: true,
    items: [item],
    selectedItemId: item.id,
    lighting: createDefaultLighting('studio-three-point'),
    material: createDefaultMaterial('plaster'),
    camera: createDefaultCamera('egg'),
    showGrid: false,
    customModels: [],
    savedLightingPresets: [],
    ...overrides,
  };
};

function setup(state = sceneState(), studio = studioState()) {
  let history = 3;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 4, height: 2, colorMode: 'color',
    layers: [layer('ink'), layer('box', { type: 'folder', locked: true }), layer('boxed', { parentId: 'box' })],
    activeLayerId: 'ink', timeline: null,
  };
  const scene3d = {
    state: vi.fn(() => state),
    open: vi.fn(async () => {}),
    close: vi.fn(),
    apply: vi.fn(async () => {}),
    // A view that covers the left pixel only.
    capture: vi.fn(async (_d: string, width: number, height: number) => {
      const rgba = new Uint8ClampedArray(width * height * 4);
      rgba.set([255, 0, 0, 255]);
      return rgba;
    }),
    toLayers: vi.fn(async () => {
      history += 4;
      return { layerIds: ['folder-1', 'line-1', 'tone-2', 'tone-1'] };
    }),
    studioState: vi.fn(() => studio),
    studioApply: vi.fn(async () => {}),
    studioCapture: vi.fn(async () => ({ width: 1, height: 1, rgba: new Uint8ClampedArray([1, 2, 3, 255]) })),
    studioToLayers: vi.fn(async () => {
      history += 1;
      return { layerIds: ['studio-1'] };
    }),
  } satisfies Scene3DAdapter;
  const undoTo = vi.fn(async (_docId: string, index: number) => {
    history = index;
  });
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${history}:e${history}`,
    getHistoryPosition: async (_docId: string, id: string) => Number(id.slice(1)),
    getBusyReason: async () => null,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    renderPreview: vi.fn(async () => ({ width: 2, height: 1, rgba: new Uint8ClampedArray([0, 0, 255, 255, 0, 0, 255, 255]), frame: null })),
    afterAgentEdit: vi.fn(),
    undoTo,
    groups: { scene3d },
  } as unknown as McpEditorAdapter;
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  // scene3d_set is a write: give it the current revision unless the test does.
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    dispatchMcpTool(ctx, name, name === 'scene3d_set' ? { expectedRevision: await revision(), ...args } : args, adapter);
  return { adapter, scene3d, call, revision, undoTo, snapshot };
}

const error = (res: Awaited<ReturnType<typeof dispatchMcpTool>>) => res.structuredContent?.error as string;

/** The pixels of the small PNG a preview answers with. */
function pixels(res: Awaited<ReturnType<typeof dispatchMcpTool>>) {
  const png = Uint8Array.from(atob((res.content[0] as { data: string }).data), (c) => c.charCodeAt(0));
  const view = new DataView(png.buffer);
  const raw = unzlibSync(png.subarray(41, 41 + view.getUint32(33)));
  return [...raw.subarray(1)];
}

describe('scene3d_state and scene3d_open', () => {
  it('reports the camera as an orbit and leaves out joints at rest', async () => {
    const { call } = setup();
    const res = await call('scene3d_state');
    expect(res.structuredContent).toMatchObject({
      camera: { yaw: 0, pitch: 0, distance: 3, fov: 45 },
      pose: { joints: { leftUpperArm: [-90, 0, 0] } },
    });
    expect((res.structuredContent as any).pose.joints.hips).toBeUndefined();
  });

  it('says when the view is closed', async () => {
    const { call } = setup(sceneState({ open: false, view: null }));
    expect((await call('scene3d_state')).structuredContent).toMatchObject({ open: false, ready: false });
  });

  it('opens with a model and closes', async () => {
    const { call, scene3d } = setup();
    await call('scene3d_open', { model: 'cube' });
    expect(scene3d.open).toHaveBeenCalledWith('doc-1', 'cube');
    await call('scene3d_open', { action: 'close' });
    expect(scene3d.close).toHaveBeenCalledWith('doc-1');
    expect(error(await call('scene3d_open', { action: 'close', model: 'cube' }))).toMatch(/only applies to open/);
  });
});

describe('scene3d_set', () => {
  it('passes the whole change to the view in one call', async () => {
    const { call, scene3d } = setup();
    const res = await call('scene3d_set', {
      camera: { yaw: 45, pitch: 10, fov: 30 },
      pose: { preset: 'action', joints: { head: [0, 20, 0] }, reach: { leftHand: [1, 1, 0] } },
      light: { key: { azimuth: 90, backlit: true }, ambient: 0.2 },
      look: { shading: 'toon' },
    });
    expect(res.isError).toBeUndefined();
    expect(scene3d.apply).toHaveBeenCalledTimes(1);
    expect(scene3d.apply).toHaveBeenCalledWith('doc-1', {
      camera: { yaw: 45, pitch: 10, fov: 30 },
      pose: { preset: 'action', joints: { head: [0, 20, 0] }, reach: { leftHand: [1, 1, 0] } },
      light: { key: { azimuth: 90, isBacklit: true }, ambientIntensity: 0.2 },
      look: { shading: 'toon' },
    });
  });

  it('refuses what cannot apply, without changing anything', async () => {
    const open = setup();
    const refusals: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /at least one of/],
      [{ pose: { joints: { tail: [0, 0, 0] } } }, /no joint "tail"/],
      [{ pose: { joints: { head: [0, 0] } } }, /x, y, z/],
      [{ camera: { preset: 'front', yaw: 3 } }, /not both/],
      [{ camera: { perspective: 1.2, fov: 40 } }, /fov and distance/],
      [{ look: { toonOutline: true } }, /no effect on the mannequin/],
      [{ camera: { pitch: 90 } }, /at most 89/],
    ];
    for (const [args, message] of refusals) expect(error(await open.call('scene3d_set', args))).toMatch(message);
    expect(open.scene3d.apply).not.toHaveBeenCalled();

    const cube = setup(sceneState({ view: { ...sceneState().view!, pose: null } }));
    expect(error(await cube.call('scene3d_set', { pose: { preset: 'action' } }))).toMatch(/need the mannequin/);
    const closed = setup(sceneState({ open: false, view: null }));
    expect(error(await closed.call('scene3d_set', { camera: { yaw: 1 } }))).toMatch(/Call scene3d_open/);
  });
});

describe('scene3d_preview', () => {
  it('shows the view on white paper at the document shape', async () => {
    const { call, scene3d } = setup();
    const res = await call('scene3d_preview', { maxSize: 64 });
    expect(scene3d.capture).toHaveBeenCalledWith('doc-1', 4, 2);
    expect(res.structuredContent).toEqual({ width: 4, height: 2 });
    expect(pixels(res).slice(0, 8)).toEqual([255, 0, 0, 255, 255, 255, 255, 255]);
  });

  it('lays the view over the drawing at its opacity', async () => {
    const { call } = setup();
    const res = await call('scene3d_preview', { overDrawing: true });
    expect(pixels(res)).toEqual([128, 0, 128, 255, 0, 0, 255, 255]);
  });

  it('can show the studio instead', async () => {
    const { call, scene3d } = setup();
    expect(pixels(await call('scene3d_preview', { source: 'studio' }))).toEqual([1, 2, 3, 255]);
    expect(scene3d.studioCapture).toHaveBeenCalledWith('doc-1', 512);
    expect(error(await call('scene3d_preview', { source: 'studio', overDrawing: true }))).toMatch(/reference view/);
  });
});

describe('scene3d_to_layer', () => {
  it('bakes line art with tones, and agent_undo takes all of it back', async () => {
    const { call, scene3d, revision, undoTo } = setup();
    const res = await call('scene3d_to_layer', {
      expectedRevision: await revision(), mode: 'line', tones: 2, lineWidth: 2,
    });
    expect(scene3d.toLayers).toHaveBeenCalledWith(
      'doc-1',
      { mode: 'line', settings: { lineWidth: 2, lineThreshold: 0.28, toneCount: 2, folderName: '' } },
      { aboveLayerId: null, keepOpen: false }
    );
    expect(res.structuredContent).toMatchObject({
      layerId: 'folder-1', newLayerId: 'folder-1', layerIds: ['folder-1', 'line-1', 'tone-2', 'tone-1'],
    });
    await call('agent_undo', { expectedRevision: await revision() });
    expect(undoTo).toHaveBeenCalledWith('doc-1', 3, expect.anything());
  });

  it('bakes a raster layer above a layer and can leave the view open', async () => {
    const { call, scene3d, revision } = setup();
    await call('scene3d_to_layer', { expectedRevision: await revision(), aboveLayerId: 'ink', keepOpen: true });
    expect(scene3d.toLayers).toHaveBeenCalledWith('doc-1', { mode: 'raster' }, { aboveLayerId: 'ink', keepOpen: true });
  });

  it('refuses options that do not apply, a locked folder and a stale revision', async () => {
    const { call, scene3d, revision } = setup();
    const at = await revision();
    expect(error(await call('scene3d_to_layer', { expectedRevision: at, tones: 1 }))).toMatch(/only apply to mode "line"/);
    expect(error(await call('scene3d_to_layer', { expectedRevision: at, aboveLayerId: 'boxed' }))).toMatch(/locked/);
    expect(error(await call('scene3d_to_layer', { expectedRevision: at, source: 'studio', keepOpen: true }))).toMatch(/studio render/);
    expect(error(await call('scene3d_to_layer', { expectedRevision: 'old' }))).toMatch(/changed since/);
    expect(scene3d.toLayers).not.toHaveBeenCalled();
  });

  it('inserts the studio render', async () => {
    const { call, scene3d, revision } = setup();
    const res = await call('scene3d_to_layer', { expectedRevision: await revision(), source: 'studio' });
    expect(scene3d.studioToLayers).toHaveBeenCalledWith('doc-1', null);
    expect(res.structuredContent).toMatchObject({ layerId: 'studio-1' });
  });
});

describe('studio3d tools', () => {
  it('reads the stage, lights and what can be chosen', async () => {
    const { call } = setup();
    const res = await call('studio3d_state');
    expect(res.structuredContent).toMatchObject({
      panelOpen: true,
      items: [{ id: 'head-1', model: 'egg' }],
      lightingPreset: 'studio-three-point',
    });
    expect((res.structuredContent as any).lightingPresets).toContain('chiaroscuro-bw');
  });

  it('sends one change to the studio', async () => {
    const { call, scene3d } = setup();
    await call('studio3d_set', {
      lightingPreset: 'high-key', item: { rotation: [0, 30, 0] }, material: { cel: true }, camera: { yaw: -30 },
    });
    expect(scene3d.studioApply).toHaveBeenCalledWith('doc-1', {
      lightingPreset: 'high-key',
      item: { rotation: [0, 30, 0] },
      material: { preset: undefined, patch: { celEnabled: true } },
      camera: { yaw: -30 },
    });
  });

  it('refuses unknown or locked things before changing any', async () => {
    const locked = studioState();
    locked.items = [{ ...locked.items[0], locked: true }];
    const { call, scene3d } = setup(sceneState(), locked);
    const refusals: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /something to change/],
      [{ addModel: 'dragon' }, /no studio model/],
      [{ item: { visible: false } }, /locked/],
      [{ lightingPreset: 'noon' }, /no lighting preset/],
      [{ light: { intensity: 2 } }, /id of a light/],
      [{ light: { id: 'nope', intensity: 2 } }, /no light "nope"/],
    ];
    for (const [args, message] of refusals) expect(error(await call('studio3d_set', args))).toMatch(message);
    expect(scene3d.studioApply).not.toHaveBeenCalled();
  });
});

describe('3D camera maths', () => {
  it('puts yaw 0 in front, yaw 90 on +X and positive pitch above', () => {
    const at = (yaw: number, pitch: number) => orbitPosition([0, 1, 0], { yaw, pitch, distance: 2 });
    expect(at(0, 0)).toEqual([0, 1, 2]);
    expect(at(90, 0)[0]).toBeCloseTo(2);
    expect(at(0, 30)[1]).toBeCloseTo(2);
    expect(orbitFrom(at(-120, -40), [0, 1, 0])).toEqual({ yaw: -120, pitch: -40, distance: 2 });
  });

  it('composites over opaque paper', () => {
    expect([...compositeOver(new Uint8Array([0, 0, 0, 255]), new Uint8Array([200, 100, 0, 128]))]).toEqual([100, 50, 0, 255]);
  });
});

describe('what scene3d_set tells agents about joints', () => {
  /** How far a bone moves when a joint turns by [x, y, z] degrees from rest. */
  function moved(joint: string, end: string, [x, y, z]: [number, number, number]) {
    const { group, bones } = createProceduralMannequin();
    const at = () => {
      group.updateMatrixWorld(true);
      return (bones as HumanoidBones)[end]!.getWorldPosition(new THREE.Vector3());
    };
    const rest = at();
    bones[joint]!.rotation.set(...([x, y, z].map(THREE.MathUtils.degToRad) as [number, number, number]));
    return at().sub(rest);
  }

  it('matches the mannequin', () => {
    expect(moved('leftUpperArm', 'leftHand', [-90, 0, 0]).z).toBeGreaterThan(0.4);
    expect(moved('leftUpperLeg', 'leftFoot', [-45, 0, 0]).z).toBeGreaterThan(0.4);
    expect(moved('leftLowerArm', 'leftHand', [-90, 0, 0]).z).toBeGreaterThan(0.2);
    expect(moved('leftLowerLeg', 'leftFoot', [90, 0, 0]).z).toBeLessThan(-0.3);
    expect(moved('neck', 'head', [30, 0, 0]).z).toBeGreaterThan(0);
    expect(moved('leftUpperArm', 'leftHand', [0, 0, 90]).x).toBeGreaterThan(0.4);
    expect(moved('rightUpperArm', 'rightHand', [0, 0, -90]).x).toBeLessThan(-0.4);
  });

  it('reaches a hand to a point', () => {
    const { group, bones } = createProceduralMannequin();
    group.updateMatrixWorld(true);
    const target = new THREE.Vector3(0.4, 1.35, 0.3);
    applyIKTarget(bones, 'leftHand', target, group);
    expect(bones.leftHand!.getWorldPosition(new THREE.Vector3()).distanceTo(target)).toBeLessThan(0.02);
  });
});

describe('scene3d_set and the artist\'s ruler', () => {
  it('is a write that agent_undo takes back when it moves the ruler', async () => {
    const s = setup();
    let ruler: object | null = null;
    let history = 3;
    s.adapter.getHistoryKey = async () => `${history}:e${history}`;
    s.adapter.undoTo = vi.fn(async (_d: string, to: number) => void (history = to));
    s.adapter.groups.canvasSetup = { getPerspective: () => ruler } as never;
    s.scene3d.apply.mockImplementation(async () => {
      ruler = { type: '2-point' };
      history++;
    });
    const res = await s.call('scene3d_set', { expectedRevision: await s.revision(), matchPerspectiveRuler: true });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent?.revision).toBeTruthy();
    expect((await s.call('agent_undo', { expectedRevision: await s.revision() })).isError).toBeFalsy();
    expect(history).toBe(3);
  });
});
