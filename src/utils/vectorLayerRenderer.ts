import {
  CanvasDimensions,
  LayerItem,
  TextLayerData,
} from '../types/editor';
import { computeMangaTextLayout, renderMangaTextToCanvas } from './mangaTextEngine';
import { releaseTemporaryCanvas } from './tauriEnv';
import {
  clearNativeLayer,
  ingestNativeDirtyRect,
  requestNativeThumbnails,
} from './nativeEngineBridge';
import { useDocumentStore } from '../stores';

/**
 * Renders non-destructive TextLayerData onto a 2D canvas context.
 */
export function renderTextLayerData(
  ctx: CanvasRenderingContext2D,
  textData: TextLayerData
): void {
  if (!textData.text || !textData.text.trim()) return;
  renderMangaTextToCanvas(ctx, textData.text, textData.x, textData.y, {
    fontSize: textData.fontSize,
    fontFamily: textData.fontFamily,
    writingMode: textData.writingMode || 'horizontal-tb',
    bold: textData.bold,
    italic: textData.italic,
    underline: textData.underline,
    align: textData.align,
    color: textData.color,
    outline: textData.outline,
    outlineColor: textData.outlineColor,
    outlineWidth: textData.outlineWidth,
    lineHeightRatio: textData.lineSpacing,
    letterSpacing: textData.letterSpacing,
    opacity: textData.opacity,
    maxWidth: textData.maxWidth,
    anchorTopLeft: true,
  });
}

/**
 * Computes approximate hit-test bounding box for a non-destructive text layer in document coordinates.
 */
export function getTextLayerBounds(textData: TextLayerData): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const layout = computeMangaTextLayout(textData.text || ' ', {
    fontSize: textData.fontSize,
    fontFamily: textData.fontFamily,
    writingMode: textData.writingMode || 'horizontal-tb',
    bold: textData.bold,
    italic: textData.italic,
    underline: textData.underline,
    align: textData.align,
    lineHeightRatio: textData.lineSpacing,
    letterSpacing: textData.letterSpacing,
    maxWidth: textData.maxWidth,
    anchorTopLeft: true,
  });
  return {
    x: textData.x,
    y: textData.y,
    width: Math.max(24, Math.ceil(layout.width)),
    height: Math.max(24, Math.ceil(layout.height)),
  };
}

/**
 * Tests whether a canvas point hits a non-destructive text layer.
 */
export function hitTestTextLayer(
  textData: TextLayerData,
  pt: { x: number; y: number },
  padding = 12
): boolean {
  const b = getTextLayerBounds(textData);
  return (
    pt.x >= b.x - padding &&
    pt.x <= b.x + b.width + padding &&
    pt.y >= b.y - padding &&
    pt.y <= b.y + b.height + padding
  );
}

/**
 * Top-down hit test across all visible non-destructive text layers.
 */
export function hitTestEditableVectorLayer(
  layers: LayerItem[],
  pt: { x: number; y: number },
  isLayerVisible: (layer: LayerItem) => boolean,
  filterType?: 'text'
): LayerItem | null {
  for (const layer of layers) {
    if (!isLayerVisible(layer) || layer.locked) continue;
    if (filterType && layer.type !== filterType) continue;
    if (layer.type === 'text' && layer.textData && hitTestTextLayer(layer.textData, pt)) {
      return layer;
    }
  }
  return null;
}

/** Where a text layer's pixels can be, clipped to the canvas: the whole canvas without text data. */
export function textRasterRect(textData: TextLayerData | undefined, dimensions: CanvasDimensions) {
  let minX = 0;
  let minY = 0;
  let maxX = dimensions.width;
  let maxY = dimensions.height;

  if (textData) {
    const b = getTextLayerBounds(textData);
    const pad = Math.ceil(Math.max(32, (textData.outlineWidth ?? 0) * 4 + textData.fontSize));
    minX = Math.max(0, Math.floor(b.x - pad));
    minY = Math.max(0, Math.floor(b.y - pad));
    maxX = Math.min(dimensions.width, Math.ceil(b.x + b.width + pad));
    maxY = Math.min(dimensions.height, Math.ceil(b.y + b.height + pad));
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Renders the words inside `rect` in <= 1024x1024 bounded chunks, so WebView2 never allocates a
 * full-document canvas. Null when no 2D canvas is available.
 */
export function renderTextChunks(
  textData: TextLayerData | undefined,
  rect: { x: number; y: number; width: number; height: number }
): Array<{ x: number; y: number; w: number; h: number; bytes: Uint8Array }> | null {
  const CHUNK = 1024;
  const chunks: Array<{ x: number; y: number; w: number; h: number; bytes: Uint8Array }> = [];
  const scratch = document.createElement('canvas');
  scratch.width = Math.min(CHUNK, rect.width);
  scratch.height = Math.min(CHUNK, rect.height);
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    releaseTemporaryCanvas(scratch);
    return null;
  }

  const maxX = rect.x + rect.width;
  const maxY = rect.y + rect.height;
  for (let cy = rect.y; cy < maxY; cy += CHUNK) {
    const ch = Math.min(CHUNK, maxY - cy);
    for (let cx = rect.x; cx < maxX; cx += CHUNK) {
      const cw = Math.min(CHUNK, maxX - cx);
      if (scratch.width !== cw) scratch.width = cw;
      if (scratch.height !== ch) scratch.height = ch;
      ctx.clearRect(0, 0, cw, ch);
      ctx.save();
      ctx.translate(-cx, -cy);
      if (textData) {
        renderTextLayerData(ctx, textData);
      }
      ctx.restore();
      const imgData = ctx.getImageData(0, 0, cw, ch);
      const copy = new Uint8Array(imgData.data.byteLength);
      copy.set(imgData.data);
      chunks.push({ x: cx, y: cy, w: cw, h: ch, bytes: copy });
    }
  }
  releaseTemporaryCanvas(scratch);
  return chunks;
}

/**
 * A text layer's pixels for one recorded layer commit, which clears the layer first, so the old
 * words go and one Undo brings them back. Null when the words cannot be drawn.
 */
export function textReplacements(layerId: string, textData: TextLayerData, dimensions: CanvasDimensions) {
  const rect = textRasterRect(textData, dimensions);
  if (rect.width <= 0 || rect.height <= 0) {
    return [{ layerId, x: 0, y: 0, width: 0, height: 0, bytes: new Uint8Array(0) }];
  }
  return renderTextChunks(textData, rect)?.map(({ x, y, w, h, bytes }) => ({ layerId, x, y, width: w, height: h, bytes })) ?? null;
}

/**
 * Re-renders a non-destructive text layer from its vector definition into
 * Rust `ink-engine` tiles via a tight bounding-box scratch canvas (capped to bounded tile chunks;
 * zero full-document backing canvas).
 */
export function syncVectorObjectLayerToGrid(
  layer: LayerItem,
  dimensions: CanvasDimensions,
  explicitDocId?: string | null,
  recordHistory: boolean = true
): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  if (layer.type !== 'text') return Promise.resolve();
  if (dimensions.width <= 0 || dimensions.height <= 0) return Promise.resolve();

  const { x: minX, y: minY, width: rw, height: rh } = textRasterRect(layer.textData, dimensions);
  const nativeDocId = explicitDocId ?? useDocumentStore.getState().activeDocumentId;
  if (!nativeDocId) return Promise.resolve();

  if (rw <= 0 || rh <= 0) {
    return clearNativeLayer(nativeDocId, layer.id, false).then(() => undefined);
  }

  const chunks = renderTextChunks(layer.textData, { x: minX, y: minY, width: rw, height: rh });
  if (!chunks) return Promise.resolve();

  return (async () => {
    await clearNativeLayer(nativeDocId, layer.id, false);
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      await ingestNativeDirtyRect({
        docId: nativeDocId,
        layerId: layer.id,
        x: c.x,
        y: c.y,
        width: c.w,
        height: c.h,
        bytes: c.bytes,
        recordHistory: recordHistory && i === chunks.length - 1,
        actionType: layer.type,
        label: 'Edit Text Layer',
      });
    }
    await requestNativeThumbnails(nativeDocId, [layer.id]);
  })();
}
