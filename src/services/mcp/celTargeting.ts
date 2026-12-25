import type { AnimationTimeline } from '../../types/editor';
import { getShownCelIds, getTimelineCelIds, listAnimationTracks } from '../../utils/animationEngine';
import { requirePaintableLayer, ToolError, type McpEditorAdapter, type McpEditorSnapshot } from './mcpToolKit';

/** The frame a layer is painted and sampled at: its own cel's, or the current one. */
function frameOf(timeline: AnimationTimeline, layerId: string): number {
  for (const { cels } of listAnimationTracks(timeline)) {
    const exposure = Object.keys(cels).find((key) => cels[Number(key)] === layerId);
    if (exposure !== undefined) return Number(exposure);
  }
  return timeline.currentFrame;
}

/** The cels that are not part of the picture at that frame. */
export function hiddenCels(timeline: AnimationTimeline | null, layerId: string): string[] {
  if (!timeline) return [];
  const shown = getShownCelIds(timeline, frameOf(timeline, layerId));
  return getTimelineCelIds(timeline).filter((id) => !shown.includes(id));
}

/**
 * Resolve exposure for validation and frame-local sampling, never for editor selection.
 * Tone layers pass: they are shaped with fills and region edits.
 */
export function celTarget(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, layerId: string) {
  const timeline = snapshot.timeline;
  const frame = timeline ? frameOf(timeline, layerId) : null;
  const view = timeline && frame !== null && frame !== timeline.currentFrame
    ? { ...snapshot, timeline: { ...timeline, currentFrame: frame } }
    : snapshot;
  return { layer: requirePaintableLayer(adapter, view, layerId), frame };
}

/** `celTarget` for what paints like a brush, which tone layers do not take. */
export function paintTarget(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, layerId: string) {
  const target = celTarget(adapter, snapshot, layerId);
  if (target.layer.isToneLayer) throw new ToolError(`Layer "${target.layer.name}" is a tone layer and cannot be painted.`);
  return target;
}
