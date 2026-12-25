// The frame strips of the animation timeline. A playhead step must not draw them again, however long
// the animation: each block asks the playhead whether it is under it, so only the block the playhead
// leaves and the one it enters are redrawn.
import React, { memo, useMemo, useSyncExternalStore } from 'react';
import { Eye, EyeOff, Pencil, Trash2 } from 'lucide-react';
import { isImeComposing, useI18n } from '../i18n';
import type { LayerItem } from '../types/editor';
import { getCelSpans, type AnimationCelSpan } from '../utils/animationEngine';

export interface PlayheadStore {
  get(): number;
  set(frame: number): void;
  subscribe(listener: () => void): () => void;
}

export function createPlayheadStore(initial: number): PlayheadStore {
  let frame = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => frame,
    set: (next) => {
      if (next === frame) return;
      frame = next;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function useUnderPlayhead(playhead: PlayheadStore, start: number, duration: number): boolean {
  return useSyncExternalStore(playhead.subscribe, () => playhead.get() >= start && playhead.get() < start + duration);
}

// Lines and dots as a background: at 480 frames, one element a frame would be most of the page.
const cellBackground = (totalFrames: number) => ({
  backgroundImage:
    'radial-gradient(circle at center, var(--ui-text-disabled) 2px, transparent 2.5px), '
    + 'linear-gradient(to right, transparent calc(100% - 1px), var(--ui-border-subtle) 0)',
  backgroundSize: `${100 / totalFrames}% 100%`,
});

const holdTicks = (duration: number) => ({
  backgroundImage: 'linear-gradient(to right, transparent calc(100% - 1px), currentColor 0)',
  backgroundSize: `${100 / duration}% 100%`,
});

const placed = (start: number, duration: number, totalFrames: number) => ({
  left: `${(start / totalFrames) * 100}%`,
  width: `${(duration / totalFrames) * 100}%`,
});

export const FrameGrid = memo(function FrameGrid({ totalFrames }: { totalFrames: number }) {
  return <div aria-hidden="true" className="absolute inset-0" style={cellBackground(totalFrames)} />;
});

export function CurrentFrameCell({ playhead, totalFrames }: { playhead: PlayheadStore; totalFrames: number }) {
  const frame = useSyncExternalStore(playhead.subscribe, playhead.get);
  return (
    <div
      aria-hidden="true"
      className="absolute top-0 bottom-0 bg-ui-accent-subtle/60 pointer-events-none"
      style={placed(frame, 1, totalFrames)}
    />
  );
}

export const RulerCells = memo(function RulerCells({ totalFrames, fps }: { totalFrames: number; fps: number }) {
  return (
    <>
      {Array.from({ length: totalFrames }).map((_, f) => (
        <div
          key={f}
          style={{ width: `${100 / totalFrames}%` }}
          className={`h-full border-r border-ui-subtle flex items-center justify-center text-[11px] tabular-nums select-none ${
            f % fps === 0 ? 'bg-ui-control text-ui-primary font-medium' : 'text-ui-muted'
          }`}
        >
          {f + 1}
        </div>
      ))}
    </>
  );
});

export interface CelBlockHandlers {
  onBodyPointerDown(event: React.PointerEvent<HTMLDivElement>, span: AnimationCelSpan): void;
  onContextMenu(event: React.MouseEvent, span: AnimationCelSpan): void;
  onResizePointerDown(event: React.PointerEvent<HTMLDivElement>, span: AnimationCelSpan): void;
}

interface CelBlockProps {
  span: AnimationCelSpan;
  layer: LayerItem | undefined;
  totalFrames: number;
  playhead: PlayheadStore;
  isSelected: boolean;
  isBeingDragged: boolean;
  isDragSelectMode: boolean;
  /** How many cels are selected together with this one; 0 when its edge resizes it alone. */
  batchSize: number;
  handlers: CelBlockHandlers;
}

/** A drawing on the active track: drag to rearrange, drag its right edge to hold it longer. */
export const CelBlock = memo(function CelBlock({
  span, layer, totalFrames, playhead, isSelected, isBeingDragged, isDragSelectMode, batchSize, handlers,
}: CelBlockProps) {
  const { t } = useI18n();
  const isCurrent = useUnderPlayhead(playhead, span.startFrame, span.duration);
  const layerName = layer?.name || t('Cel {index}', { index: span.celIndex });
  const startNum = span.startFrame + 1;
  const endNum = span.startFrame + span.duration;
  const frameRangeLabel = span.duration > 1 ? `F${startNum}–F${endNum}` : `F${startNum}`;
  const tooltip =
    span.duration > 1
      ? t('{name} · {range} ({count} frames) — Drag to rearrange, drag right edge to adjust frame count', {
          name: layerName,
          range: frameRangeLabel,
          count: span.duration,
        })
      : t('{name} · {range} (1 frame) — Drag to rearrange, drag right edge to adjust frame count', {
          name: layerName,
          range: frameRangeLabel,
        });
  const thumbnail = layer?.thumbnailUrl;

  return (
    <div
      data-testid={`animation-cel-span-${span.startFrame}`}
      data-cel-layer-id={span.layerId}
      data-cel-start-frame={span.startFrame}
      data-cel-duration={span.duration}
      data-cel-selected={isSelected ? 'true' : 'false'}
      style={placed(span.startFrame, span.duration, totalFrames)}
      onPointerDown={(e) => handlers.onBodyPointerDown(e, span)}
      onContextMenu={(e) => handlers.onContextMenu(e, span)}
      title={tooltip}
      className={`group absolute top-1 bottom-1 px-0.5 z-10 select-none ${
        isDragSelectMode ? 'cursor-crosshair' : isBeingDragged ? 'z-20 cursor-grabbing' : 'cursor-grab'
      }`}
    >
      <div
        className={`relative w-full h-full rounded-ui-xs flex items-center justify-between overflow-hidden p-[3px] pr-2 transition-colors border-2 ${
          isCurrent
            ? 'bg-ui-accent-subtle text-ui-primary border-ui-accent font-bold'
            : 'bg-ui-control text-ui-primary border-ui-default font-medium hover:bg-ui-control-hover'
        } ${isSelected ? 'ring-2 ring-ui-accent ring-offset-1 ring-offset-ui-input' : ''} ${
          isBeingDragged ? 'ring-2 ring-ui-accent-border brightness-110' : ''
        }`}
      >
        {/* Subtle internal frame-boundary ticks for multi-frame held cels */}
        {span.duration > 1 && (
          <div
            className="absolute inset-x-0 bottom-0 h-1.5 pointer-events-none opacity-40"
            style={holdTicks(span.duration)}
          />
        )}

        {/* Drawing Label + Per-Cel Frame Count Badge */}
        {thumbnail && (
          <img
            src={thumbnail}
            alt=""
            draggable={false}
            data-testid={`animation-cel-thumb-${span.startFrame}`}
            className={`relative z-[1] h-full min-w-0 object-contain bg-white rounded-[1px] pointer-events-none ${
              span.duration >= 2 ? 'max-w-[58px] shrink' : 'flex-1'
            }`}
          />
        )}
        {span.duration >= 2 ? (
          <>
            <div className="flex-1 flex items-center gap-0.5 min-w-0 relative z-[1] px-1.5">
              <span className="text-[12px] truncate leading-none">{layerName}</span>
            </div>
            <span
              data-testid={`animation-cel-frame-count-${span.startFrame}`}
              className="relative z-[1] shrink-0 mr-1 tabular-nums text-[11px] leading-none"
            >
              {span.duration}f
            </span>
          </>
        ) : (
          <span
            data-testid={`animation-cel-frame-count-${span.startFrame}`}
            className={`z-[1] tabular-nums text-[11px] leading-none ${
              thumbnail ? 'absolute bottom-[3px] right-2 px-0.5 py-px bg-ui-panel text-ui-primary' : 'relative flex-1 text-center'
            }`}
          >
            {span.duration}f
          </span>
        )}

        {/* Right-edge Resize Handle for adjusting this cel's frame count (or all selected cels together) */}
        <div
          data-testid={`animation-cel-resize-handle-${span.startFrame}`}
          onPointerDown={(e) => handlers.onResizePointerDown(e, span)}
          title={
            batchSize > 1
              ? t('Drag edge to adjust frame count of all {count} selected cels', { count: batchSize })
              : t('Drag edge to adjust frame count')
          }
          className="absolute top-0 bottom-0 right-0 w-2 z-[2] cursor-ew-resize flex items-center justify-center hover:bg-black/20"
        >
          <div className="w-[2px] h-3.5 rounded-full transition-opacity bg-current opacity-30 group-hover:opacity-80" />
        </div>
      </div>
    </div>
  );
});

function CompactBlock({ span, layer, totalFrames, playhead }: {
  span: AnimationCelSpan; layer: LayerItem | undefined; totalFrames: number; playhead: PlayheadStore;
}) {
  const { t } = useI18n();
  const isCurrent = useUnderPlayhead(playhead, span.startFrame, span.duration);
  const layerName = layer?.name || t('Cel {index}', { index: span.celIndex });
  return (
    <div
      data-testid={`animation-track-cel-${span.startFrame}`}
      data-cel-layer-id={span.layerId}
      data-cel-duration={span.duration}
      title={layerName}
      style={placed(span.startFrame, span.duration, totalFrames)}
      className="absolute top-0.5 bottom-0.5 px-0.5"
    >
      <div
        className={`relative h-full overflow-hidden rounded-ui-xs border px-1 text-[10px] leading-4 truncate ${
          isCurrent
            ? 'bg-ui-accent-subtle border-ui-accent text-ui-primary'
            : 'bg-ui-control border-ui-default text-ui-secondary'
        }`}
      >
        {span.duration > 1 && (
          <div className="absolute inset-x-0 bottom-0 h-1 opacity-40" style={holdTicks(span.duration)} />
        )}
        {layerName}
      </div>
    </div>
  );
}

const MemoCompactBlock = memo(CompactBlock);

/** A track the artist is not working in: its drawings and holds. Clicking it works there. */
export const CompactTrackRow = memo(function CompactTrackRow({
  trackId, cels, totalFrames, validLayerIds, layersById, playhead, hidden, onPointerDown,
}: {
  trackId: string;
  cels: Record<number, string>;
  totalFrames: number;
  validLayerIds: ReadonlySet<string>;
  layersById: ReadonlyMap<string, LayerItem>;
  playhead: PlayheadStore;
  hidden: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLDivElement>, trackId: string) => void;
}) {
  const spans = useMemo(
    () => getCelSpans({ cels, totalFrames } as Parameters<typeof getCelSpans>[0], validLayerIds),
    [cels, totalFrames, validLayerIds]
  );
  return (
    <div
      data-testid={`animation-track-row-${trackId}`}
      onPointerDown={(e) => onPointerDown(e, trackId)}
      className={`relative h-7 shrink-0 border-t border-ui-subtle cursor-pointer ${hidden ? 'opacity-40' : ''}`}
    >
      <FrameGrid totalFrames={totalFrames} />
      <CurrentFrameCell playhead={playhead} totalFrames={totalFrames} />
      {spans.map((span) => (
        <MemoCompactBlock
          key={`${span.layerId}-${span.startFrame}`}
          span={span}
          layer={layersById.get(span.layerId)}
          totalFrames={totalFrames}
          playhead={playhead}
        />
      ))}
    </div>
  );
});

export interface TrackNameHandlers {
  onActivate(trackId: string): void;
  onStartRename(trackId: string, name: string): void;
  onRenameDraft(name: string): void;
  onFinishRename(commit: boolean): void;
  onToggleHidden(trackId: string): void;
  onDelete(trackId: string): void;
}

/** The name of a track beside its row, with rename, hide and delete. */
export const TrackName = memo(function TrackName({
  trackId, name, draft, active, tall, hidden, canDelete, handlers,
}: {
  trackId: string;
  name: string;
  /** The text being typed while this track is renamed, otherwise null. */
  draft: string | null;
  active: boolean;
  tall: boolean;
  hidden: boolean;
  canDelete: boolean;
  handlers: TrackNameHandlers;
}) {
  const { t } = useI18n();
  const button = 'p-0.5 shrink-0 rounded-ui-xs text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer disabled:opacity-30 disabled:cursor-default';
  return (
    <div
      className={`flex items-center gap-0.5 px-1 shrink-0 border-t border-ui-subtle ${tall ? 'h-14' : 'h-7'} ${
        active ? 'bg-ui-accent-subtle' : ''
      }`}
    >
      {draft !== null ? (
        <input
          data-testid="animation-track-input"
          aria-label={t('Track name')}
          autoFocus
          maxLength={64}
          value={draft}
          onChange={(e) => handlers.onRenameDraft(e.target.value)}
          onBlur={() => handlers.onFinishRename(true)}
          onKeyDown={(e) => {
            if (isImeComposing(e.nativeEvent) || (e.key !== 'Enter' && e.key !== 'Escape')) return;
            e.preventDefault();
            e.stopPropagation();
            handlers.onFinishRename(e.key === 'Enter');
          }}
          className="min-w-0 flex-1 h-5 px-1 rounded-ui-xs bg-ui-input text-ui-primary text-[11px] border border-ui-accent-border"
        />
      ) : (
        <button
          type="button"
          data-testid={`animation-track-name-${trackId}`}
          aria-pressed={active}
          title={name}
          onClick={() => handlers.onActivate(trackId)}
          onDoubleClick={() => handlers.onStartRename(trackId, name)}
          className={`min-w-0 flex-1 truncate text-left text-[11px] cursor-pointer ${
            active ? 'font-medium text-ui-accent' : 'text-ui-secondary hover:text-ui-primary'
          }`}
        >
          {name}
        </button>
      )}
      <button
        type="button"
        data-testid={`animation-track-rename-${trackId}`}
        aria-label={t('Rename track {name}', { name })}
        title={t('Rename track {name}', { name })}
        onClick={() => handlers.onStartRename(trackId, name)}
        className={button}
      >
        <Pencil className="w-3 h-3" />
      </button>
      <button
        type="button"
        data-testid={`animation-track-hide-${trackId}`}
        aria-label={hidden ? t('Show track {name}', { name }) : t('Hide track {name}', { name })}
        title={hidden ? t('Show track {name}', { name }) : t('Hide track {name}', { name })}
        aria-pressed={hidden}
        onClick={() => handlers.onToggleHidden(trackId)}
        className={button}
      >
        {hidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
      </button>
      <button
        type="button"
        data-testid={`animation-track-delete-${trackId}`}
        aria-label={t('Delete track {name}', { name })}
        title={canDelete ? t('Delete track {name}', { name }) : t('The first track cannot be deleted')}
        disabled={!canDelete}
        onClick={() => handlers.onDelete(trackId)}
        className={button}
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </div>
  );
});
