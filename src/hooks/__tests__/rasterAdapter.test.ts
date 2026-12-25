import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRasterAdapter } from '../mcp/rasterAdapter';
import type { AdapterKit } from '../mcp/adapterKit';
import { encodeRgbaPng } from '../../services/mcp/pngEncode';

const bridge = vi.hoisted(() => ({
  ingestNativeDirtyRect: vi.fn(async (): Promise<unknown> => ({})),
  readNativeLayerBoundsRgba: vi.fn(async () => null),
  flattenNativeDocument: vi.fn(async (): Promise<unknown> => ({ width: 1, height: 1, rgba: new Uint8Array(4) })),
}));
vi.mock('../../utils/nativeEngineBridge', () => bridge);

const kit = {
  ensureActive: vi.fn(),
  requireResult: <T>(result: T | null, message: string) => {
    if (!result) throw new Error(message);
    return result;
  },
} as unknown as AdapterKit;

describe('raster adapter', () => {
  const adapter = createRasterAdapter(kit);
  beforeEach(() => vi.clearAllMocks());

  it('writes a rectangle as one undoable step', async () => {
    const rgba = new Uint8ClampedArray([1, 2, 3, 4]);
    await adapter.writeRect('doc', 'ink', { x: 5, y: 6, width: 1, height: 1 }, rgba, 'Agent: patch');
    expect(bridge.ingestNativeDirtyRect).toHaveBeenCalledExactlyOnceWith({
      docId: 'doc', layerId: 'ink', x: 5, y: 6, width: 1, height: 1, bytes: new Uint8Array(rgba.buffer),
      recordHistory: true, label: 'Agent: patch',
    });
    expect(kit.ensureActive).toHaveBeenCalledWith('doc');
  });

  it('reports a failed write', async () => {
    bridge.ingestNativeDirtyRect.mockResolvedValueOnce(null);
    await expect(adapter.writeRect('doc', 'ink', { x: 0, y: 0, width: 1, height: 1 }, new Uint8ClampedArray(4), 'x')).rejects.toThrow(/written/);
  });

  it('keeps an unscaled PNG exact', async () => {
    const rgba = new Uint8ClampedArray([200, 100, 50, 3]);
    const image = await adapter.decodePicture(encodeRgbaPng(1, 1, rgba), 'original', { width: 10, height: 10 });
    expect(Array.from(image.rgba)).toEqual(Array.from(rgba));
  });

  it('decodes vector art, which a browser only draws through an image element', async () => {
    vi.stubGlobal('Image', class { src = ''; naturalWidth = 3; naturalHeight = 2; decode = async () => {}; });
    vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('unsupported'); }));
    vi.stubGlobal('OffscreenCanvas', class {
      getContext = () => ({
        drawImage: vi.fn(),
        getImageData: (_x: number, _y: number, width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      });
    });
    const svg = new TextEncoder().encode('\n<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>');
    await expect(adapter.decodePicture(svg, 'original', { width: 10, height: 10 })).resolves.toMatchObject({ width: 3, height: 2 });
    vi.unstubAllGlobals();
  });

  it('renders with transparency, the crop and the given visibility', async () => {
    await adapter.render('doc', { maxSize: 100, crop: { x: 1, y: 2, width: 3, height: 4 }, visibility: { a: false } });
    expect(bridge.flattenNativeDocument).toHaveBeenCalledWith('doc', {
      maxDim: 100, fillWhiteBackground: false, celVisibilityOverrides: { a: false }, region: { x: 1, y: 2, width: 3, height: 4 },
    });
  });
});
