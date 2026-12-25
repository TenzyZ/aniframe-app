import { useEffect, useRef } from 'react';
import { LayerItem, VectorStroke } from '../../types/editor';
import { subscribeNativeVectorStrokes, type NativeVectorStrokesEvent } from '../../utils/nativeEngineBridge';
import { recoveryService } from '../../services/recoveryService';
import { documentStoreActions } from '../../stores';
import { LayerManagerContext } from './types';

export function applyNativeStrokes(
  layers: LayerItem[],
  changes: NativeVectorStrokesEvent['layers']
): LayerItem[] {
  const strokes = new Map(changes.map((c) => [c.layerId, c.strokes]));
  if (!layers.some((l) => strokes.has(l.id))) return layers;
  return layers.map((l) => (strokes.has(l.id) ? { ...l, vectorStrokes: strokes.get(l.id) } : l));
}

/** The vector layers whose stroke list is not the one seen last, remembering the new ones. */
export function changedStrokeLayers(
  seen: Map<string, VectorStroke[] | undefined>,
  docId: string,
  layers: LayerItem[]
): LayerItem[] {
  const remaining = new Set(seen.keys());
  const changed = layers.filter((l) => {
    if (l.type !== 'vector') return false;
    const key = `${docId}/${l.id}`;
    remaining.delete(key);
    const before = seen.get(key);
    if (before === l.vectorStrokes) return false;
    seen.set(key, l.vectorStrokes);
    // A layer seen first without strokes has nothing to protect.
    return Boolean(before?.length || l.vectorStrokes?.length);
  });
  // Do not retain stroke arrays after a layer is removed or the user leaves its tab.
  for (const key of remaining) seen.delete(key);
  return changed;
}

/**
 * Keeps React's copy of the strokes equal to the document's after any native change, and journals
 * each new list, since the recovery frames for layer changes leave strokes out.
 */
export function useVectorLayerSync(
  ctx: LayerManagerContext,
  layers: LayerItem[],
  layersSessionId: string | null,
  activeSessionId: string | null | undefined
) {
  const { activeSessionIdRef, layersRef, setLayers } = ctx;

  useEffect(
    () =>
      subscribeNativeVectorStrokes((event) => {
        if (event.docId !== activeSessionIdRef.current) return;
        const next = applyNativeStrokes(layersRef.current, event.layers);
        if (next === layersRef.current) return;
        layersRef.current = next;
        setLayers((current) => applyNativeStrokes(current, event.layers));
        documentStoreActions.markDocumentDirty(event.docId, true);
      }),
    [activeSessionIdRef, layersRef, setLayers]
  );

  const seen = useRef(new Map<string, VectorStroke[] | undefined>());
  useEffect(() => {
    if (!activeSessionId) {
      seen.current.clear();
      return;
    }
    if (layersSessionId !== activeSessionId) return;
    for (const layer of changedStrokeLayers(seen.current, activeSessionId, layers)) {
      recoveryService.logStrokeDelta(
        activeSessionId,
        undefined,
        { before: [], after: layer.vectorStrokes ?? [] },
        layer.id
      );
    }
  }, [layers, layersSessionId, activeSessionId]);
}
