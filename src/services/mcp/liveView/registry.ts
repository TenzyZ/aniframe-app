/**
 * Which view each action tool answers with. A test walks the catalog and fails, naming the
 * tool, when an action tool is missing here, so a new tool cannot be added blind.
 */
import {
  colorView,
  documentView,
  exportView,
  frameSelectView,
  guideView,
  layerSelectView,
  scene3dView,
  studio3dView,
} from './app';
import { frameOfStep, pixelView, stepsOf } from './pixels';
import { timelineBatchView, timelineView, undoView } from './timeline';
import type { LiveViewer } from './types';

export type ViewEntry = LiveViewer | { textOnly: string };

const each = (view: ViewEntry, ...tools: string[]): Record<string, ViewEntry> =>
  Object.fromEntries(tools.map((tool) => [tool, view]));

/** Views of things that are not in the drawing, where a comparison of drawings would show nothing. */
const BESIDE_DRAWING: ReadonlyArray<ViewEntry> = [colorView, scene3dView, studio3dView];

/** One view for the whole batch, chosen by what its steps change. */
const batchView: LiveViewer = (call) => {
  const steps = stepsOf(call);
  if (steps.some((step) => LIVE_VIEWS[step.tool] === timelineView)) {
    const { before } = call;
    const frames = steps.flatMap((step) => {
      const { frame, toFrame, layerId } = step.arguments;
      // A cel a step paints on counts too, though the step names no frame.
      const painted = before && typeof layerId === 'string' && !layerId.startsWith('$') ? frameOfStep(before, step) : null;
      return [frame, toFrame, painted].filter((at): at is number => typeof at === 'number');
    });
    return timelineBatchView(call, [...new Set(frames)]);
  }
  const last = steps[steps.length - 1];
  const view = LIVE_VIEWS[last.tool];
  return typeof view === 'function' && steps.every((step) => BESIDE_DRAWING.includes(LIVE_VIEWS[step.tool]))
    ? view({ ...call, tool: last.tool, args: last.arguments })
    : pixelView(call);
};

export const LIVE_VIEWS: Readonly<Record<string, ViewEntry>> = {
  ...each(
    pixelView,
    'draw_strokes', 'draw_path', 'draw_shape', 'fill_area', 'fill_enclosed', 'fill_polygon', 'gradient_fill',
    'retouch_stroke', 'liquify_stroke', 'region_edit', 'layer_adjust', 'layer_create', 'layer_update',
    'layer_duplicate', 'layer_move', 'layer_merge_down', 'layer_merge', 'layer_clear', 'layer_delete',
    'layer_transform', 'layer_warp', 'layer_style', 'layer_mask', 'layer_tone', 'layer_color', 'layer_rasterize',
    'layer_copy_region', 'adjustment_layer', 'comic_panels', 'text_add', 'text_update', 'vector_draw',
    'vector_edit', 'svg_import', 'line_trace', 'image_import', 'cel_import', 'raster_write', 'ink_extract',
    'scene3d_to_layer', 'canvas_resize', 'canvas_setup', 'ruler_set', 'storyboard_create'
  ),
  batch_edit: batchView,
  agent_undo: undoView,
  reference_place: (call) => (call.args.as === 'guide' ? guideView(call) : pixelView(call)),
  ...each(
    timelineView,
    'cel_create', 'cel_duplicate', 'cel_hold', 'cel_move', 'cel_delete', 'timeline_set_length', 'timeline_set_fps',
    'track_create', 'track_update', 'track_delete', 'onion_skin_set'
  ),
  ...each(colorView, 'color_set', 'color_pick', 'palette_create'),
  ...each(scene3dView, 'scene3d_open', 'scene3d_set'),
  ...each(documentView, 'document_open', 'checkpoint_restore', 'canvas_new'),
  ...each(exportView, 'image_export', 'animation_export', 'export_status'),
  ...each(guideView, 'guide_set', 'guide_clear'),
  frame_select: frameSelectView,
  layer_select: layerSelectView,
  studio3d_set: studio3dView,
  checkpoint_create: { textOnly: 'A checkpoint is a saved copy; nothing on the canvas changes.' },
  document_save: { textOnly: 'Saving writes a file; nothing on the canvas changes.' },
};
