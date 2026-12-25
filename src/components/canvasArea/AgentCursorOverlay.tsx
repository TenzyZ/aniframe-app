import { useLayoutEffect, useRef } from 'react';
import { MousePointer2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import { mcpSession, useMcpSessionStore } from '../../services/mcp/mcpSession';
import { useDocumentStore } from '../../stores/useDocumentStore';
import { canvasToScreen } from '../../utils/canvasUtils';
import { createCursorPlayback } from './agentCursorPlayback';
import type { CanvasArtboardOverlaysProps } from './CanvasArtboardOverlays';

export const actions: Record<string, string> = {
  layer_style: 'Layer Styles', layer_mask: 'Edit Layer Mask', layer_tone: 'Screentone', adjustment_layer: 'Update Adjustment',
  layer_color: 'Color', layer_rasterize: 'Rasterize Layer', layer_merge: 'Merge Folder', text_update: 'Text',
  liquify_stroke: 'Liquify', layer_warp: 'Transform', comic_panels: 'Create Frame Folder', fill_enclosed: 'Fill',
  aniframe_guide: 'Guide', canvas_new: 'New canvas', canvas_state: 'Canvas',
  canvas_preview: 'Preview', draw_strokes: 'Drawing', draw_shape: 'Shape', fill_area: 'Fill',
  layer_create: 'New layer', layer_select: 'Select layer', layer_update: 'Update layer',
  layer_transform: 'Transform', frame_select: 'Select frame', cel_create: 'Add cel',
  cel_duplicate: 'Duplicate cel', cel_hold: 'Hold cel', cel_move: 'Move cel',
  timeline_set_fps: 'Frame rate', timeline_set_length: 'Length', onion_skin_set: 'Onion skin',
  color_state: 'Colors', color_set: 'Color', color_pick: 'Pick color', palette_create: 'New palette',
  brush_list: 'Brushes', draw_path: 'Path', fill_polygon: 'Fill', gradient_fill: 'Gradient',
  retouch_stroke: 'Retouch', region_edit: 'Edit area', layer_adjust: 'Adjust color',
  layer_duplicate: 'Duplicate layer', layer_move: 'Move layer', layer_merge_down: 'Merge Down',
  layer_clear: 'Clear layer', layer_delete: 'Delete layer', cel_delete: 'Delete cel', agent_undo: 'Undo',
  text_add: 'Text', batch_edit: 'Drawing',
  storyboard_create: 'Storyboard', animation_preview: 'Preview', canvas_resize: 'Resize canvas',
  canvas_setup: 'Canvas setup', ruler_set: 'Rulers',
  scene3d_state: '3D view', scene3d_open: '3D view', scene3d_set: 'Pose 3D', scene3d_preview: 'Preview',
  scene3d_to_layer: '3D to layer', studio3d_state: '3D Studio', studio3d_set: '3D Studio',
  document_list: 'Documents', document_open: 'Open document', document_save: 'Save a copy',
  image_import: 'Import picture', image_export: 'Export picture', animation_export: 'Export animation',
  checkpoint_create: 'Make restore point', checkpoint_list: 'Restore points', checkpoint_restore: 'Open restore point',
  raster_read: 'Read pixels', raster_write: 'Replace pixels', cel_import: 'Import into cel',
  ink_extract: 'Extract line art', full_preview: 'Preview',
  guide_set: 'Tracing guide', guide_clear: 'Remove tracing guide',
  reference_list: 'References', reference_view: 'References', reference_color: 'Pick color',
  reference_place: 'Place reference',
  export_status: 'Export status',
  track_create: 'Add track', track_update: 'Update track', track_delete: 'Delete track',
  vector_draw: 'Draw vector strokes', vector_list: 'Read vector strokes', vector_edit: 'Edit vector strokes',
  svg_import: 'Import SVG', line_trace: 'Trace into lines', layer_copy_region: 'Copy area',
};

export function viewportCursor(x: number, y: number, width: number, height: number) {
  return {
    x: Math.max(5, Math.min(width - 20, x)),
    y: Math.max(5, Math.min(height - 20, y)),
    leftLabel: x > width / 2,
    aboveLabel: y > height - 42,
  };
}

export function AgentCursorOverlay({
  canvasProps: { navigation, animationTimeline, dimensions },
  livePan, liveZoom, liveRotation, liveFlipX, liveFlipY,
}: Omit<CanvasArtboardOverlaysProps, 'artboardRef'>) {
  const { t } = useI18n();
  const docId = useDocumentStore(s => s.activeDocumentId);
  const session = useMcpSessionStore(s => s.status === 'on' && s.docId === docId ? s.sessionId : null);
  const action = useMcpSessionStore(s => s.cursorAction ?? s.activity[0]?.tool);
  const pointer = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const active = animationTimeline?.isPlaying ? null : session;
  const camera = useRef({ pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY });
  const reposition = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    camera.current = navigation?.getCameraState() ??
      { pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY };
    reposition.current?.();
  }, [navigation, livePan, liveZoom, liveRotation, liveFlipX, liveFlipY]);

  useLayoutEffect(() => {
    const node = pointer.current;
    const badge = label.current;
    const viewport = node?.parentElement;
    if (!active || !node || !badge || !viewport) return;
    let point: { x: number; y: number } | undefined;
    let width = viewport.clientWidth;
    let height = viewport.clientHeight;
    const place = () => {
      const { pan, zoom, rotation, flipX, flipY } = camera.current;
      const pos = point ? canvasToScreen(point.x, point.y, pan, zoom, rotation, dimensions, flipX, flipY)
        : { x: 24, y: 24 };
      const p = viewportCursor(pos.x, pos.y, width, height);
      node.style.transform = `translate3d(${p.x}px, ${p.y}px, 0)`;
      badge.style.transform = `translate(${p.leftLabel ? 'calc(-100% - 6px)' : '15px'}, ${p.aboveLabel ? '-22px' : '13px'})`;
    };
    reposition.current = place;
    place();
    const unsubscribeCamera = navigation?.subscribeCamera(next => { camera.current = next; place(); });
    const resize = new ResizeObserver(() => {
      width = viewport.clientWidth;
      height = viewport.clientHeight;
      place();
    });
    resize.observe(viewport);
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const player = createCursorPlayback(next => {
      if (next) point = next;
      place();
    }, () => motion.matches || document.hidden);
    const unsubscribe = mcpSession.subscribeCursor(player.push);
    return () => {
      reposition.current = null;
      unsubscribe();
      unsubscribeCamera?.();
      resize.disconnect();
      player.clear();
    };
  }, [active, navigation, dimensions.width, dimensions.height]);

  if (!active) return null;
  return (
    <div ref={pointer} aria-hidden="true" data-testid="agent-cursor"
      className="absolute top-0 left-0 z-40 pointer-events-none select-none">
      <MousePointer2 size={22} fill="#1677FF" stroke="white" strokeWidth={1.5}
        className="-translate-x-1 -translate-y-1 drop-shadow-sm" />
      <span ref={label} className="absolute top-0 left-0 whitespace-nowrap rounded-ui-sm bg-[#135cc4] px-1.5 py-0.5 text-[10px] text-white shadow-sm">
        {t('Agent')}{action && actions[action] ? ` · ${t(actions[action])}` : ''}
        {animationTimeline && ` · ${animationTimeline.currentFrame + 1}`}
      </span>
    </div>
  );
}
