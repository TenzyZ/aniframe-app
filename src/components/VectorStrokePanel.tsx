import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';
import { LayerItem } from '../types/editor';
import { interactiveToolBridge, useToolStore } from '../stores';
import { useVectorSelectionStore, selectVectorStroke } from '../stores/useVectorSelectionStore';
import { deleteStroke, recolorStroke, setStrokeWidth } from '../hooks/drawing/useVectorDrawing';

/** Delete, recolour or change the width of the one stroke picked with the pen's edit mode. */
export function VectorStrokePanel({ layer }: { layer: LayerItem }) {
  const { t } = useI18n();
  const selected = useVectorSelectionStore((s) => s.selected);
  const color = useToolStore((s) => s.primaryColor);
  const [draft, setDraft] = useState<string | null>(null);
  const stroke =
    selected?.layerId === layer.id
      ? layer.vectorStrokes?.find((s) => s.id === selected.strokeId)
      : undefined;

  if (!stroke) {
    return (
      <p className="shrink-0 px-2 py-1 text-[10px] text-ui-muted border-b border-ui-subtle">
        {t('To change one stroke, use the Pen tool in Edit mode and click it.')}
      </p>
    );
  }

  // The open path editor holds its own copy of the stroke and would write the old one back.
  const change = (run: () => void) => {
    interactiveToolBridge.cancelPenPath?.();
    run();
  };
  const commitWidth = () => {
    const width = Number(draft);
    setDraft(null);
    if (draft !== null && width > 0 && width <= 4096 && width !== stroke.baseWidth) {
      change(() => setStrokeWidth(layer.id, stroke, width));
    }
  };

  return (
    <div
      data-testid="vector-stroke-panel"
      className="shrink-0 flex items-center gap-1.5 px-2 py-1 text-[10px] text-ui-primary border-b border-ui-subtle"
    >
      <span className="truncate flex-1" title={stroke.id}>
        {stroke.name || t('Selected stroke')}
      </span>
      <button
        type="button"
        className="px-1.5 py-0.5 rounded-ui-xs border border-ui-subtle hover:bg-ui-control-hover flex items-center gap-1"
        onClick={() => change(() => recolorStroke(layer.id, stroke, color))}
      >
        <span className="w-2.5 h-2.5 rounded-full border border-ui-subtle" style={{ background: color }} />
        {t('Recolour')}
      </button>
      <label className="flex items-center gap-1">
        {t('Width')}
        <input
          type="number"
          min={0.5}
          max={4096}
          step={0.5}
          className="w-14 bg-transparent border border-ui-subtle rounded-ui-xs px-1"
          value={draft ?? String(Math.round(stroke.baseWidth * 100) / 100)}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitWidth}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') commitWidth();
          }}
        />
      </label>
      <button
        type="button"
        aria-label={t('Delete Stroke')}
        title={t('Delete Stroke')}
        className="p-1 rounded-ui-xs hover:bg-ui-control-hover"
        onClick={() =>
          change(() => {
            deleteStroke(layer.id, stroke);
            selectVectorStroke(layer.id, null);
          })
        }
      >
        <Trash2 className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
