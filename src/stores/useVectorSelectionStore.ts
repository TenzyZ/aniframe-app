import { createStore } from './createStore';

interface VectorSelection {
  /** The one stroke the artist picked with the pen's edit mode. */
  selected: { layerId: string; strokeId: string } | null;
}

export const useVectorSelectionStore = createStore<VectorSelection>(() => ({ selected: null }));

export function selectVectorStroke(layerId: string, strokeId: string | null): void {
  useVectorSelectionStore.setState({ selected: strokeId ? { layerId, strokeId } : null });
}
