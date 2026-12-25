/**
 * Layer pixels for agents. Reads and writes go straight to the named layer in the native
 * document, so a cel can be edited while another is on screen.
 */
import type { PictureFit, RasterAdapter } from '../../services/mcp/tools/raster';
import { flattenNativeDocument, ingestNativeDirtyRect, readNativeLayerBoundsRgba } from '../../utils/nativeEngineBridge';
import { bytesToBase64 } from '../../services/mcp/pngEncode';
import { decodePng, fitSize, type Rgba } from '../../utils/pixelPatch';
import type { AdapterKit } from './adapterKit';

/** A picture is never scaled beyond this, whatever the canvas and `fit` ask for. */
const MAX_PICTURE_SIDE = 16384;

const scaled = (fit: PictureFit, from: { width: number; height: number }, canvas: { width: number; height: number }) => {
  const { width, height } = fitSize(fit, from, canvas);
  if (Math.max(width, height) > MAX_PICTURE_SIDE) throw new Error(`The picture would be ${width}x${height}, which is too large.`);
  return { width, height };
};

const isSvg = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, 64)).trimStart().startsWith('<');

/** `createImageBitmap` cannot read vector art; an image element can. */
async function vectorImage(bytes: Uint8Array): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = `data:image/svg+xml;base64,${bytesToBase64(bytes)}`;
  await image.decode();
  return image;
}

export function createRasterAdapter(kit: AdapterKit): RasterAdapter {
  const { ensureActive, requireResult } = kit;
  return {
    async readLayer(docId, layerId) {
      ensureActive(docId);
      const pixels = await readNativeLayerBoundsRgba(layerId, docId);
      ensureActive(docId);
      return pixels;
    },

    async writeRect(docId, layerId, { x, y, width, height }, rgba, label) {
      ensureActive(docId);
      requireResult(
        await ingestNativeDirtyRect({
          docId, layerId, x, y, width, height,
          bytes: new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength),
          recordHistory: true, label,
        }),
        'The pixels could not be written.'
      );
    },

    async decodePicture(bytes, fit, canvas): Promise<Rgba> {
      // Unscaled PNGs are read here: a 2D canvas would change colours under low alpha.
      if (fit === 'original' && bytes[0] === 0x89 && bytes[1] === 0x50) {
        try {
          return decodePng(bytes);
        } catch {
          // 16-bit and interlaced files go through the browser below.
        }
      }
      const source = await (isSvg(bytes)
        ? vectorImage(bytes)
        : createImageBitmap(new Blob([bytes as BlobPart]), { premultiplyAlpha: 'none' })
      ).catch(() => {
        throw new Error('That picture could not be decoded.');
      });
      try {
        const size = 'naturalWidth' in source ? { width: source.naturalWidth, height: source.naturalHeight } : source;
        const { width, height } = scaled(fit, size, canvas);
        const surface = new OffscreenCanvas(width, height);
        const context = surface.getContext('2d');
        if (!context) throw new Error('Could not scale the picture.');
        context.imageSmoothingQuality = 'high';
        context.drawImage(source, 0, 0, width, height);
        return { width, height, rgba: context.getImageData(0, 0, width, height).data };
      } finally {
        if ('close' in source) source.close();
      }
    },

    async render(docId, { maxSize, crop, visibility }) {
      ensureActive(docId);
      const image = requireResult(
        await flattenNativeDocument(docId, {
          maxDim: maxSize,
          fillWhiteBackground: false,
          celVisibilityOverrides: visibility,
          ...(crop ? { region: crop } : {}),
        }),
        'The canvas could not be read. The GPU canvas may not be ready.'
      );
      ensureActive(docId);
      return { width: image.width, height: image.height, rgba: new Uint8ClampedArray(image.rgba) };
    },
  };
}
