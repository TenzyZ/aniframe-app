/**
 * Turns a 3D studio render into a canvas layer, for the panel's button and for agents.
 */
import type { CanvasDimensions, LayerItem } from '../types/editor';

export function studio3DSnapshotSize(dimensions: CanvasDimensions) {
  return {
    width: Math.min(1440, Math.max(512, dimensions.width)),
    height: Math.min(1440, Math.max(512, dimensions.height)),
  };
}

/** The render centred on a canvas of the document's size. The caller releases the canvas. */
export function buildStudio3DRenderLayer(
  snap: HTMLCanvasElement,
  dimensions: CanvasDimensions,
  modelName = 'Studio Render'
): { layer: LayerItem; canvas: HTMLCanvasElement } | null {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, dimensions.width);
  canvas.height = Math.max(1, dimensions.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const scale = Math.min(canvas.width / Math.max(1, snap.width), canvas.height / Math.max(1, snap.height));
  const drawW = Math.round(snap.width * scale);
  const drawH = Math.round(snap.height * scale);
  ctx.drawImage(snap, Math.round((canvas.width - drawW) * 0.5), Math.round((canvas.height - drawH) * 0.5), drawW, drawH);

  const thumb = document.createElement('canvas');
  thumb.width = 64;
  thumb.height = 64;
  thumb.getContext('2d')?.drawImage(snap, 0, 0, 64, 64);
  const layer: LayerItem = {
    id: `layer-3dstudio-${Date.now().toString(36)}`,
    name: `3D: ${modelName}`,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    collapsed: false,
    parentId: null,
    thumbnailUrl: thumb.toDataURL('image/png'),
  };
  thumb.width = 0;
  thumb.height = 0;
  return { layer, canvas };
}
