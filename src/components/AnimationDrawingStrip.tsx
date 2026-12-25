import React, { memo, useEffect, useRef } from 'react';
import { Plus } from 'lucide-react';
import { useI18n } from '../i18n';
import type { LayerItem } from '../types/editor';
import type { AnimationCelSpan } from '../utils/animationEngine';

interface AnimationDrawingStripProps {
  spans: AnimationCelSpan[];
  layersById: ReadonlyMap<string, LayerItem>;
  activeStart?: number;
  onChoose: (frame: number) => void;
  onAdd: () => void;
  onContextMenu: (event: React.MouseEvent, span: AnimationCelSpan) => void;
}

// One sheet per exposure, not per frame or per layer. Reused drawings can have different timing.
// Memoised: a playhead step within one drawing leaves the strip as it is.
export const AnimationDrawingStrip = memo(function AnimationDrawingStrip({
  spans, layersById, activeStart, onChoose, onAdd, onContextMenu,
}: AnimationDrawingStripProps) {
  const { t } = useI18n();
  const current = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    current.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeStart]);

  return (
    <div
      role="group"
      aria-label={t('Drawings')}
      className="flex min-w-0 items-stretch gap-1 overflow-x-auto overscroll-contain"
    >
      {spans.map((span, index) => {
        const { layerId, startFrame, duration } = span;
        const layer = layersById.get(layerId);
        const name = layer?.name || t('Cel {index}', { index: span.celIndex });
        const selected = activeStart === startFrame;
        const range = duration === 1
          ? `F${startFrame + 1}`
          : `F${startFrame + 1} - F${startFrame + duration}`;
        return (
          <button
            key={startFrame}
            ref={selected ? current : undefined}
            type="button"
            data-testid={`animation-drawing-${startFrame}`}
            aria-pressed={selected}
            title={`${name} (${range})`}
            tabIndex={selected || (activeStart === undefined && index === 0) ? 0 : -1}
            onClick={() => onChoose(startFrame)}
            onContextMenu={(e) => onContextMenu(e, span)}
            onKeyDown={(e) => {
              if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
              let nextIndex: number;
              switch (e.key) {
                case 'ArrowLeft': nextIndex = Math.max(0, index - 1); break;
                case 'ArrowRight': nextIndex = Math.min(spans.length - 1, index + 1); break;
                case 'Home': nextIndex = 0; break;
                case 'End': nextIndex = spans.length - 1; break;
                default: return;
              }
              e.preventDefault();
              e.stopPropagation();
              onChoose(spans[nextIndex].startFrame);
              const next = e.currentTarget.parentElement?.children[nextIndex];
              if (next instanceof HTMLElement) next.focus();
            }}
            className={`flex w-36 h-14 shrink-0 items-center gap-2 px-1.5 text-left cursor-pointer rounded-ui-sm border ${
              selected
                ? 'bg-ui-accent-subtle border-ui-accent text-ui-accent'
                : 'bg-ui-panel border-ui-subtle text-ui-primary hover:bg-ui-control-hover'
            }`}
          >
            <span className="ui-layer-thumb-checker flex items-center justify-center w-14 h-10 shrink-0 rounded-ui-xs overflow-hidden">
              {layer?.thumbnailUrl ? (
                <img src={layer.thumbnailUrl} alt="" draggable={false} className="object-contain w-full h-full" />
              ) : (
                <span className="font-ui-mono text-ui-secondary tabular-nums" aria-hidden="true">
                  {String(span.celIndex).padStart(2, '0')}
                </span>
              )}
            </span>
            <span className="min-w-0">
              <span className="block text-[11px] font-medium truncate">{name}</span>
              <span className="block text-[10px] font-ui-mono tabular-nums">{range}</span>
            </span>
          </button>
        );
      })}
      {!spans.length && (
        <button
          type="button"
          onClick={onAdd}
          className="flex h-14 w-full items-center justify-center gap-1.5 rounded-ui-sm border border-dashed border-ui-strong text-ui-secondary hover:bg-ui-control-hover cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          {t('Add the first drawing')}
        </button>
      )}
    </div>
  );
});
