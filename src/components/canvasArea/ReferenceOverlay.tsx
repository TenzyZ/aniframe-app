import { useLayoutEffect, useRef } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useDocumentStore } from '../../stores/useDocumentStore';
import { useReferenceOverlayStore } from '../../stores/useReferenceOverlayStore';
import { canvasToScreen } from '../../utils/canvasUtils';
import type { CanvasArtboardOverlaysProps } from './CanvasArtboardOverlays';

/** The tracing guide, drawn over the canvas. It never takes pointer input, so drawing goes through. */
export function ReferenceOverlay({
  canvasProps: { navigation, dimensions },
  livePan, liveZoom, liveRotation, liveFlipX, liveFlipY,
}: Omit<CanvasArtboardOverlaysProps, 'artboardRef'>) {
  const { t } = useI18n();
  const docId = useDocumentStore((s) => s.activeDocumentId);
  const guide = useReferenceOverlayStore((s) => (docId ? s.guides[docId] : undefined));
  const picture = useRef<HTMLCanvasElement>(null);
  const image = guide?.visible ? guide.image : undefined;

  useLayoutEffect(() => {
    const node = picture.current;
    if (!node || !image) return;
    node.width = image.width;
    node.height = image.height;
    node.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(image.rgba), image.width, image.height), 0, 0);
  }, [image]);

  useLayoutEffect(() => {
    const node = picture.current;
    if (!node || !guide?.visible) return;
    const place = (camera: { pan: { x: number; y: number }; zoom: number; rotation: number; flipX?: boolean; flipY?: boolean }) => {
      const at = (x: number, y: number) =>
        canvasToScreen(x, y, camera.pan, camera.zoom, camera.rotation, dimensions, camera.flipX, camera.flipY);
      const origin = at(guide.x, guide.y);
      const right = at(guide.x + guide.width / guide.image.width, guide.y);
      const down = at(guide.x, guide.y + guide.height / guide.image.height);
      node.style.transform = `matrix(${right.x - origin.x}, ${right.y - origin.y}, ${down.x - origin.x}, ${down.y - origin.y}, ${origin.x}, ${origin.y})`;
    };
    place(navigation?.getCameraState() ?? { pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY });
    return navigation?.subscribeCamera(place);
  }, [guide, navigation, dimensions, livePan, liveZoom, liveRotation, liveFlipX, liveFlipY]);

  if (!docId || !guide) return null;
  const store = useReferenceOverlayStore.getState();
  const button = 'flex items-center gap-1 rounded-ui-sm bg-black/70 px-2 py-1 text-[11px] text-white cursor-pointer';
  return (
    <>
      {guide.visible && (
        <canvas ref={picture} aria-hidden="true" data-testid="tracing-guide"
          className="absolute top-0 left-0 z-30 origin-top-left pointer-events-none select-none"
          style={{ opacity: guide.opacity }} />
      )}
      <div data-native-occluder="true" onPointerDown={(e) => e.stopPropagation()}
        className="absolute bottom-3 left-3 z-40 flex gap-1">
        <button type="button" className={button} onClick={() => store.set(docId, { ...guide, visible: !guide.visible })}>
          {guide.visible ? <EyeOff size={12} /> : <Eye size={12} />}
          {guide.visible ? t('Hide tracing guide') : t('Show tracing guide')}
        </button>
        <button type="button" className={button} onClick={() => store.clear(docId)}>
          <X size={12} />
          {t('Remove tracing guide')}
        </button>
      </div>
    </>
  );
}
