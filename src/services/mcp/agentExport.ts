/**
 * The agent's running animation export: the artist sees it and can cancel it, and agent edits wait
 * until it is over.
 */
import { createStore } from '../../stores/createStore';

export interface RunningAgentExport {
  done: number;
  total: number;
  /** Resolves once the export has stopped and cleaned up. */
  cancel: () => Promise<void>;
}

export const useAgentExportStore = createStore<{ running: RunningAgentExport | null }>(() => ({ running: null }));

export function getAgentExportBusy(): string | null {
  return useAgentExportStore.getState().running
    ? 'An animation export is running. Call export_status and wait until it is done.'
    : null;
}
