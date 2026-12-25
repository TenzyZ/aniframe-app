/**
 * The tracing guide as an agent may see it, drawn into a rendered picture. `full_preview` and the
 * view after guide_set and guide_clear share it.
 */
import { useReferenceOverlayStore, type TracingGuide } from '../../../stores/useReferenceOverlayStore';
import { compositeOver, type Rect, type Rgba } from '../../../utils/pixelPatch';

/** The guide of a document, or why an agent is not shown one. */
export function guideToShow(docId: string, references?: boolean): { guide: TracingGuide } | { why: 'none' | 'hidden' | 'private' } {
  const guide = useReferenceOverlayStore.getState().guides[docId];
  if (!guide) return { why: 'none' };
  if (!guide.visible) return { why: 'hidden' };
  // A guide made from a reference is one of the artist's pictures, sent only while they share them.
  if (guide.fromReferences && !references) return { why: 'private' };
  return { guide };
}

/** Draws the guide into a rendered picture of `area`, as the artist sees it over the canvas. */
export function withGuide(image: Rgba, area: Rect, guide: TracingGuide): Rgba {
  const sampled = new Uint8ClampedArray(image.rgba.length);
  const { image: source } = guide;
  for (let y = 0; y < image.height; y++) {
    const v = Math.floor(((area.y + ((y + 0.5) * area.height) / image.height - guide.y) / guide.height) * source.height);
    if (v < 0 || v >= source.height) continue;
    for (let x = 0; x < image.width; x++) {
      const u = Math.floor(((area.x + ((x + 0.5) * area.width) / image.width - guide.x) / guide.width) * source.width);
      if (u < 0 || u >= source.width) continue;
      const from = (v * source.width + u) * 4;
      sampled.set(source.rgba.subarray(from, from + 4), (y * image.width + x) * 4);
    }
  }
  return { ...image, rgba: compositeOver(new Uint8ClampedArray(image.rgba), sampled, guide.opacity) };
}
