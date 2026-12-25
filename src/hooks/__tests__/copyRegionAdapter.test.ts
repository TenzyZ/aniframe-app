import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCopyRegionAdapter } from '../mcp/copyRegionAdapter';
import type { CopyRegionRequest } from '../../services/mcp/tools/copyRegion';
import { fakeKit } from './layerKitFixture';

const bridge = vi.hoisted(() => ({
  nativeLayerCopyRegion: vi.fn(async (): Promise<unknown> => ({ modified: true, dirtyRect: { x: 1, y: 2, width: 3, height: 4 } })),
}));
vi.mock('../../utils/nativeEngineBridge', () => bridge);

const request: CopyRegionRequest = {
  sourceId: 'art', targetId: 'ink', dx: -3, dy: 7, replace: true,
  region: { shape: 'layer_pixels', expand: 0, feather: 0, invert: false },
};

describe('copy region adapter', () => {
  beforeEach(() => vi.clearAllMocks());

  it('copies inside the region, read on the source, after the last check', async () => {
    const { kit } = fakeKit([]);
    const order: string[] = [];
    bridge.nativeLayerCopyRegion.mockImplementationOnce(async () => {
      order.push('write');
      return { modified: true, dirtyRect: { x: 1, y: 2, width: 3, height: 4 } };
    });
    const result = await createCopyRegionAdapter(kit).copyPixels('doc', request, async () => {
      order.push('check');
    });
    expect(result).toEqual({ modified: true, dirtyRect: { x: 1, y: 2, width: 3, height: 4 } });
    expect(order).toEqual(['check', 'write']);
    expect(kit.withRegion).toHaveBeenCalledWith('doc', 'art', request.region, expect.any(Function));
    expect(bridge.nativeLayerCopyRegion).toHaveBeenCalledExactlyOnceWith({
      docId: 'doc', sourceLayerId: 'art', targetLayerId: 'ink', dx: -3, dy: 7, replace: true, selectedOnly: true,
    });
  });

  it('copies the whole layer without looking at any selection', async () => {
    await createCopyRegionAdapter(fakeKit([]).kit).copyPixels('doc', { ...request, region: null }, async () => {});
    expect(bridge.nativeLayerCopyRegion).toHaveBeenCalledWith(expect.objectContaining({ selectedOnly: false }));
  });

  it('writes nothing when the last check refuses', async () => {
    const refused = createCopyRegionAdapter(fakeKit([]).kit).copyPixels('doc', request, async () => {
      throw new Error('Agent access was turned off.');
    });
    await expect(refused).rejects.toThrow(/turned off/);
    expect(bridge.nativeLayerCopyRegion).not.toHaveBeenCalled();
  });

  it('reports a copy the engine could not make', async () => {
    bridge.nativeLayerCopyRegion.mockResolvedValueOnce(null);
    await expect(createCopyRegionAdapter(fakeKit([]).kit).copyPixels('doc', request, async () => {})).rejects.toThrow(/could not be copied/);
  });
});
