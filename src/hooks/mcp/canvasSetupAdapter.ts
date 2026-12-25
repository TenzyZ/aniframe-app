import type { CanvasSetupAdapter } from '../../services/mcp/tools/canvasSetup';
import { documentStoreActions, useDocumentStore } from '../../stores';
import { updateCanvasGrid } from '../../utils/canvasGrid';
import { nativePushHistoryMeta, setNativeBackgroundColor, setNativeCanvasTexture } from '../../utils/nativeEngineBridge';
import { readSymmetryRulerState, updateSymmetryRulerState } from '../../utils/symmetryRuler';
import type { AdapterKit } from './adapterKit';

export function createCanvasSetupAdapter(kit: AdapterKit): CanvasSetupAdapter {
  const { props, ensureActive, setLayers, requireResult, liveActiveLayerId } = kit;

  return {
    async resize(docId, options) {
      ensureActive(docId);
      const { dimensions, perspectiveRuler, straightRuler } = useDocumentStore.getState();
      try {
        requireResult((await props().handleResizeCanvas(options)) ?? null, 'The canvas could not be resized.');
      } catch (err) {
        // The handler updates the editor before the engine answers.
        documentStoreActions.setDimensions(dimensions, docId);
        documentStoreActions.setPerspectiveRuler(perspectiveRuler, { recordHistory: false });
        documentStoreActions.setStraightRuler(straightRuler, { recordHistory: false });
        throw err;
      }
      ensureActive(docId);
    },

    async setPaper(docId, layerId, color) {
      ensureActive(docId);
      const snap = requireResult(
        await setNativeBackgroundColor(docId, layerId, color, true),
        'The paper colour could not be changed.'
      );
      ensureActive(docId);
      const thumbnailUrl = snap.layers.find((l) => l.id === layerId)?.thumbnailUrl ?? '';
      setLayers(props().layersRef.current.map((l) => (l.id === layerId ? { ...l, backgroundColor: color, thumbnailUrl } : l)));
    },

    getTexture: () => useDocumentStore.getState().canvasTexture,

    async setTexture(docId, texture) {
      ensureActive(docId);
      requireResult(await setNativeCanvasTexture(docId, texture, true), 'The paper texture could not be changed.');
      documentStoreActions.setCanvasTexture(texture, docId);
    },

    setGrid: updateCanvasGrid,

    getPerspective: () => useDocumentStore.getState().perspectiveRuler,

    async setPerspective(docId, ruler) {
      ensureActive(docId);
      const before = useDocumentStore.getState().perspectiveRuler;
      // Recorded here, not by the store, so the step is in the history before the call returns.
      documentStoreActions.setPerspectiveRuler(ruler, { recordHistory: false });
      try {
        requireResult(
          await nativePushHistoryMeta({
            docId,
            actionType: 'ruler',
            label: `${!before ? 'Add' : !ruler ? 'Remove' : 'Edit'} Perspective Ruler`,
            layerId: liveActiveLayerId() || null,
            documentStateDelta: { beforePerspectiveRuler: before, afterPerspectiveRuler: ruler },
          }),
          'The ruler could not be added to the undo history.'
        );
      } catch (err) {
        documentStoreActions.setPerspectiveRuler(before, { recordHistory: false });
        throw err;
      }
    },

    getSymmetry: readSymmetryRulerState,
    setSymmetry: (patch) => updateSymmetryRulerState(patch),
  };
}
