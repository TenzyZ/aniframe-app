/**
 * Tracing guides shown over the canvas. A guide is view state, not a layer, so it is never
 * saved, flattened or exported.
 */
import type { Rgba } from '../utils/pixelPatch';
import { createStore } from './createStore';
import { useDocumentStore } from './useDocumentStore';

export interface TracingGuide {
  image: Rgba;
  /** Where the picture is shown, in document pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  visible: boolean;
  /** The picture came from the References panel, which the artist shares separately. */
  fromReferences?: boolean;
}

interface ReferenceOverlayState {
  /** By document ID, until that tab closes. */
  guides: Record<string, TracingGuide>;
  set(docId: string, guide: TracingGuide): void;
  clear(docId: string): void;
}

export const useReferenceOverlayStore = createStore<ReferenceOverlayState>(() => ({
  guides: {},
  set(docId, guide) {
    useReferenceOverlayStore.setState((s) => ({ guides: { ...s.guides, [docId]: guide } }));
  },
  clear(docId) {
    useReferenceOverlayStore.setState((s) => {
      const { [docId]: _removed, ...guides } = s.guides;
      return { guides };
    });
  },
}));

// A reopened file gets its old ID back, so a closed tab's guide must not wait for it.
useDocumentStore.subscribe(() => {
  const { guides, clear } = useReferenceOverlayStore.getState();
  const open = useDocumentStore.getState().documents;
  for (const docId of Object.keys(guides)) if (!open.some((d) => d.id === docId)) clear(docId);
});
