/**
 * Editor access for the 3D tools: the same view, stores and native layer commands the
 * artist's buttons use.
 */
import type { LayerItem } from '../../types/editor';
import type { Scene3DAdapter, Scene3DModel } from '../../services/mcp/tools/scene3d';
import { syncNativeLayers } from '../../utils/nativeEngineBridge';
import { toolStoreActions, uiStoreActions, useDocumentStore, useUiStore, workspaceStoreActions } from '../../stores';
import { scene3DBridge, use3DStore } from '../../stores/use3DStore';
import { studio3DBridge, studio3DStoreActions, useStudio3DStore } from '../../stores/useStudio3DStore';
import { fitWithin, orbitFrom, orbitPosition } from '../../utils/scene3dMath';
import { buildStudio3DRenderLayer, studio3DSnapshotSize } from '../../utils/studio3DLayer';
import { getBuiltinStudio3DModel } from '../../utils/studio3DTypes';
import type { AdapterKit } from './adapterKit';

/** Waits of about 16 ms: enough for the view to start, well inside the call's 30 s. */
const READY_TRIES = 600;

export function createScene3DAdapter(kit: AdapterKit): Scene3DAdapter {
  const { props, ensureActive, setLayers, requireResult, nextFrame } = kit;

  const waitFor = async (ready: () => boolean, message: string) => {
    for (let i = 0; i < READY_TRIES; i++) {
      if (ready()) return;
      await nextFrame();
    }
    throw new Error(message);
  };

  /** Lets the view apply store changes to its renderer before a picture is taken. */
  const settle = async () => {
    await nextFrame();
    await nextFrame();
  };

  const bridge = <K extends keyof typeof scene3DBridge>(key: K): NonNullable<(typeof scene3DBridge)[K]> => {
    const fn = scene3DBridge[key];
    if (!fn) throw new Error('The 3D view is closed.');
    if (use3DStore.getState().isBaking) throw new Error('The artist is rendering the 3D view. Try again in a moment.');
    return fn;
  };

  /** Adds rendered layers to the document, awaiting each native step so they count as this edit. */
  const insertLayers = async (
    docId: string,
    layers: LayerItem[],
    canvases: HTMLCanvasElement[],
    aboveLayerId: string | null
  ): Promise<{ layerIds: string[] }> => {
    try {
      ensureActive(docId);
      const before = props().layersRef.current;
      const above = aboveLayerId ? before.findIndex((l) => l.id === aboveLayerId) : -1;
      if (aboveLayerId && above < 0) throw new Error(`Layer "${aboveLayerId}" does not exist.`);
      const at = Math.max(0, above);
      const parentId = before[above]?.parentId ?? null;
      const added = layers.map((l) => ({ ...l, parentId: l.parentId ?? parentId }));
      const replacements = added.flatMap((layer, i) => {
        if (layer.type === 'folder') return [];
        const { width, height } = canvases[i];
        const pixels = requireResult(canvases[i].getContext('2d'), 'The 3D render could not be read.')
          .getImageData(0, 0, width, height).data;
        return [{ layerId: layer.id, x: 0, y: 0, width, height, bytes: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength) }];
      });
      const next = [...before];
      next.splice(at, 0, ...added);
      // Layers and pixels in one step, so Redo brings the pixels back too.
      requireResult(
        await syncNativeLayers(docId, next.map((l) => (added.includes(l) ? { ...l, thumbnailUrl: '' } : l)), added[0].id, {
          recordHistory: true, historyLabel: `Add ${added[0].name}`, replacements,
        }),
        'The 3D layers could not be added.'
      );
      ensureActive(docId);
      setLayers(next);
      await props().setActiveLayerId(added[0].id);
      return { layerIds: added.map((l) => l.id) };
    } finally {
      for (const canvas of canvases) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  };

  const loadedModel = (): Scene3DModel | 'imported' | null => {
    const s = use3DStore.getState();
    if (s.modelKind === 'none') return null;
    if (s.modelKind === 'imported') return 'imported';
    return s.activePrimitiveType ?? 'mannequin';
  };

  const studioSnapshot = async (size: { width: number; height: number }, transparentBackground: boolean) => {
    await waitFor(() => Boolean(studio3DBridge.isReady?.()), 'The 3D studio models did not finish loading.');
    await settle();
    return requireResult(
      studio3DBridge.capture?.({ ...size, transparentBackground }) ?? null,
      'The 3D studio could not be captured.'
    );
  };

  const requireStudioPanel = () => {
    if (!studio3DBridge.capture) {
      throw new Error('The 3D studio panel is not shown. Call studio3d_set with openPanel true first.');
    }
  };

  return {
    state() {
      const s = use3DStore.getState();
      const open = useUiStore.getState().is3DLayerOpen;
      return {
        open,
        view: open ? (scene3DBridge.readScene?.() ?? null) : null,
        model: {
          kind: s.modelKind,
          name: s.loadedModelName,
          primitive: s.activePrimitiveType,
          mannequin: loadedModel() === 'mannequin',
        },
        light: s.lighting,
        look: {
          shading: s.shadingMode,
          roughness: s.materialRoughness,
          toonOutline: s.toonOutline,
          opacity: s.opacity,
          grid: s.showGrid,
        },
      };
    },

    async open(docId, model) {
      ensureActive(docId);
      const wasOpen = useUiStore.getState().is3DLayerOpen;
      if (!wasOpen) {
        // As the menu does it, so closing gives the artist's tool back.
        toolStoreActions.selectTool('3d');
        uiStoreActions.set3DLayerOpen(true);
      }
      try {
        await waitFor(
          () => Boolean(scene3DBridge.readScene?.()),
          'The 3D view did not start. The canvas may not be on screen, or 3D graphics are unavailable.'
        );
        ensureActive(docId);
      } catch (err) {
        if (!wasOpen) toolStoreActions.close3DLayer();
        throw err;
      }
      const current = loadedModel();
      const wanted = model ?? (current === null ? 'mannequin' : null);
      if (!wanted || wanted === current) return;
      if (wanted === 'mannequin') bridge('createMannequin')();
      else bridge('createPrimitive')(wanted);
    },

    close(docId) {
      ensureActive(docId);
      if (useUiStore.getState().is3DLayerOpen) toolStoreActions.close3DLayer();
    },

    async apply(docId, change) {
      ensureActive(docId);
      if (change.matchPerspectiveRuler && useDocumentStore.getState().perspectiveRuler?.locked) {
        throw new Error(
          'The artist has locked the perspective ruler. Nothing was changed. Leave out matchPerspectiveRuler, or ask them to unlock it.'
        );
      }
      bridge('applyScene')(change);
      await settle();
    },

    async capture(docId, width, height) {
      await settle();
      ensureActive(docId);
      return requireResult(bridge('captureView')(width, height), 'The 3D view could not be rendered.');
    },

    async toLayers(docId, request, { aboveLayerId, keepOpen }) {
      await settle();
      ensureActive(docId);
      const { layers, canvases } = await bridge('bakeLayers')(request);
      const result = await insertLayers(docId, layers, canvases, aboveLayerId);
      if (!keepOpen) toolStoreActions.close3DLayer();
      return result;
    },

    studioState() {
      const s = useStudio3DStore.getState();
      return {
        panelOpen: Boolean(studio3DBridge.capture),
        items: s.items,
        selectedItemId: s.selectedItemId,
        lighting: s.lighting,
        material: s.material,
        camera: s.camera,
        showGrid: s.showGrid,
        customModels: s.customModels.map(({ id, name }) => ({ id, name })),
        savedLightingPresets: s.savedLightingPresets.map(({ id, name }) => ({ id, name })),
      };
    },

    async studioApply(docId, change) {
      ensureActive(docId);
      if (change.openPanel) {
        workspaceStoreActions.focusOrOpenPanel('studio-3d');
        await waitFor(() => Boolean(studio3DBridge.capture), 'The 3D studio panel did not open.');
      }
      const actions = studio3DStoreActions;
      const source = (id: string) => (getBuiltinStudio3DModel(id) ? 'builtin' : 'custom');
      actions.asOneHistoryStep(() => {
        const { lightingPreset, addModel, item, light, ambient, blackAndWhite, material, camera, grid } = change;
        if (lightingPreset) actions.applyLightingPreset(lightingPreset);
        if (addModel) actions.addModelToScene(source(addModel), addModel);
        if (item) {
          const id = item.id ?? useStudio3DStore.getState().selectedItemId!;
          actions.selectItem(id);
          if (item.remove) actions.removeItem(id);
          if (item.model) actions.switchActiveModel(source(item.model), item.model);
          const now = useStudio3DStore.getState().items.find((i) => i.id === id);
          if (now && item.visible !== undefined && now.visible !== item.visible) actions.toggleItemVisible(id);
          if (item.position || item.rotation || item.scale) {
            actions.updateItemTransform(id, {
              ...(item.position ? { position: item.position } : {}),
              ...(item.rotation ? { rotation: item.rotation } : {}),
              ...(item.scale ? { scale: item.scale } : {}),
            });
          }
        }
        if (light) {
          const id = light.add ? actions.addLight(light.add)?.id : light.id;
          if (id && light.remove) actions.removeLight(id);
          else if (id) actions.updateLight(id, light.patch);
        }
        if (ambient !== undefined) actions.updateGrading({ ambientIntensity: ambient });
        if (blackAndWhite !== undefined) actions.updateGrading({ bwMode: blackAndWhite });
        if (material?.preset) actions.applyMaterialPreset(material.preset);
        if (material && Object.keys(material.patch).length > 0) actions.updateMaterial(material.patch);
        if (camera) {
          const { preset, yaw, pitch, distance, target, fov, projection, zoom } = camera;
          if (preset) actions.applyCameraPreset(preset);
          if ([yaw, pitch, distance, target, fov, projection, zoom].some((v) => v !== undefined)) {
            const current = useStudio3DStore.getState().camera;
            const orbit = orbitFrom(current.position, current.target);
            const center = target ?? current.target;
            actions.setCamera(
              {
                target: center,
                position: orbitPosition(center, {
                  yaw: yaw ?? orbit.yaw,
                  pitch: pitch ?? orbit.pitch,
                  distance: distance ?? orbit.distance,
                }),
                ...(fov === undefined ? {} : { fov }),
                ...(projection ? { projection } : {}),
                ...(zoom === undefined ? {} : { orthoZoom: zoom }),
              },
              true
            );
          }
        }
        if (grid !== undefined) actions.setShowGrid(grid);
      });
      await settle();
    },

    async studioCapture(docId, maxSize) {
      ensureActive(docId);
      requireStudioPanel();
      const full = studio3DSnapshotSize(useDocumentStore.getState().dimensions);
      const snap = await studioSnapshot(fitWithin(full.width, full.height, maxSize), false);
      const { width, height } = snap;
      const rgba = requireResult(snap.getContext('2d'), 'The 3D studio could not be captured.')
        .getImageData(0, 0, width, height).data;
      snap.width = 0;
      snap.height = 0;
      return { width, height, rgba };
    },

    async studioToLayers(docId, aboveLayerId) {
      ensureActive(docId);
      requireStudioPanel();
      const { dimensions } = useDocumentStore.getState();
      const snap = await studioSnapshot(studio3DSnapshotSize(dimensions), true);
      const s = useStudio3DStore.getState();
      const name = s.items.find((i) => i.id === s.selectedItemId)?.name;
      const render = buildStudio3DRenderLayer(snap, dimensions, name);
      snap.width = 0;
      snap.height = 0;
      const { layer, canvas } = requireResult(render, 'The 3D studio render could not be made.');
      return insertLayers(docId, [layer], [canvas], aboveLayerId);
    },
  };
}
