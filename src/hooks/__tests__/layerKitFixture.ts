import { vi } from 'vitest';
import type { LayerItem } from '../../types/editor';
import type { AdapterKit } from '../mcp/adapterKit';

/** An adapter kit around a plain layer list. */
export function fakeKit(layers: LayerItem[]) {
  const layersRef = { current: layers };
  const jumpToHistoryIndex = vi.fn(async () => {});
  const setActiveLayerId = vi.fn();
  let next = 0;
  const kit = {
    props: () => ({ layersRef, jumpToHistoryIndex, setActiveLayerId }),
    layerById: (id: string) => layersRef.current.find((l) => l.id === id),
    ensureActive: vi.fn(),
    activate: vi.fn(async () => {}),
    withRegion: vi.fn(async (_d: string, _l: string, _r: unknown, edit: () => Promise<unknown>) => edit()),
    setLayers: (value: LayerItem[]) => {
      layersRef.current = value;
    },
    requireResult: <T>(value: T | null, message: string) => {
      if (!value) throw new Error(message);
      return value;
    },
    newAgentLayerId: () => `new-${++next}`,
    liveActiveLayerId: () => layersRef.current[0]?.id ?? '',
    nextFrame: vi.fn(async () => {}),
  } as unknown as AdapterKit;
  return { kit, layersRef, jumpToHistoryIndex, setActiveLayerId };
}
