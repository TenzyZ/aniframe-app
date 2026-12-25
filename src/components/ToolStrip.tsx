import React, { useRef } from 'react';
import {
  Paintbrush,
  Eraser,
  PanelLeftClose,
  PanelLeftOpen,
  ArrowLeftRight,
  BoxSelect,
  Lasso,
  PaintBucket,
  Type,
  Frame,
  Scaling,
  Pipette,
  Wand2,
  PenTool,
  MousePointer2,
  Shapes,
  Ruler,
  Blend,
  Droplets,
  Feather,
  Box,
  Sparkles,
} from 'lucide-react';
import { ToolType } from '../types/editor';
import { FINGER_ASSIGNABLE_TOOLS } from '../types/touch';
import { LiquifyIcon } from './LiquifyIcon';
import {
  useToolStore,
  toolStoreActions,
  useUiStore,
  uiStoreActions,
  workspaceStoreActions,
  useDocumentStore,
  documentStoreActions,
  selectHasOpenDocument,
} from '../stores';
import { useI18n } from '../i18n';
import { SHOW_DECORATION_TOOL } from '../utils/decorationBrushes';

export interface ToolStripProps {
  onTransformSelection?: () => void;
  onToggleTransparentColor?: () => void;
  fluid?: boolean;
}

export const ToolStrip: React.FC<ToolStripProps> = React.memo(
  ({ onTransformSelection, onToggleTransparentColor, fluid = false }) => {
    const { t, tc } = useI18n();
    const currentTool = useToolStore((s) => s.tool);
    const primaryColor = useToolStore((s) => s.primaryColor);
    const secondaryColor = useToolStore((s) => s.secondaryColor);
    const isTransparentColor = useToolStore((s) => s.isTransparentColor);
    const isHidden = useUiStore((s) => s.isLeftPanelHidden);
    const touchGestures = useUiStore((s) => s.appSettings.touchGestures);
    const hasOpenDocument = useDocumentStore(selectHasOpenDocument);
    const straightRulerEnabled = useDocumentStore((s) => Boolean(s.straightRuler?.enabled));
    const lastPointerTypeRef = useRef<string>('mouse');
    const isDualFingerToolMode =
      touchGestures.useToolsWithFinger && touchGestures.singleSwipe === 'different-tool';

    const handleToggleTransparent = () => {
      if (onToggleTransparentColor) {
        onToggleTransparentColor();
      } else {
        const next = toolStoreActions.toggleTransparentColor();
        uiStoreActions.showToast(
          next ? t('Transparent ink mode active') : t('Color ink mode active')
        );
      }
    };

    const toolItems: Array<{
      id: ToolType;
      label: string;
      icon: React.ReactNode;
      group?: string;
      hidden?: boolean;
      onClick?: () => void;
    }> = [
      {
        id: 'brush',
        group: tc('toolGroup', 'Paint'),
        label: t('Brush (B)'),
        icon: <Paintbrush className="w-3.5 h-3.5" />,
        onClick: () => {
          toolStoreActions.selectTool('brush');
          if (isHidden) uiStoreActions.toggleLeftPanelHidden();
        },
      },
      {
        id: 'decoration',
        label: t('Decoration'),
        icon: <Sparkles className="w-3.5 h-3.5" />,
        hidden: !SHOW_DECORATION_TOOL,
        onClick: () => {
          toolStoreActions.selectTool('decoration');
          if (isHidden) uiStoreActions.toggleLeftPanelHidden();
        },
      },
      { id: 'eraser', label: t('Eraser (E)'), icon: <Eraser className="w-3.5 h-3.5" /> },
      { id: 'fill', label: t('Fill (G)'), icon: <PaintBucket className="w-3.5 h-3.5" /> },
      { id: 'pipette', label: t('Eyedropper (I)'), icon: <Pipette className="w-3.5 h-3.5" /> },
      {
        id: 'liquify',
        label: t('Liquify (J)'),
        icon: <LiquifyIcon className="w-3.5 h-3.5" />,
      },
      {
        id: 'retouch',
        label: t('Retouch: Smudge / Blur / Dodge / Burn / Clone (S)'),
        icon: <Droplets className="w-3.5 h-3.5" />,
      },
      {
        id: 'transform',
        group: t('Select'),
        label: t('Transform (Ctrl+T)'),
        icon: <Scaling className="w-3.5 h-3.5" />,
        onClick: () => {
          onTransformSelection?.();
        },
      },
      { id: 'object', label: t('Object'), icon: <MousePointer2 className="w-3.5 h-3.5" /> },
      { id: 'select-rect', label: t('Marquee (M)'), icon: <BoxSelect className="w-3.5 h-3.5" /> },
      { id: 'select-lasso', label: t('Lasso (L)'), icon: <Lasso className="w-3.5 h-3.5" /> },
      { id: 'select-wand', label: t('Magic Wand (W)'), icon: <Wand2 className="w-3.5 h-3.5" /> },
      {
        id: 'select-pen',
        label: t('Selection Pen'),
        icon: <PenTool className="w-3.5 h-3.5" />,
      },
      { id: 'shape', group: t('Create'), label: t('Shapes (U)'), icon: <Shapes className="w-3.5 h-3.5" /> },
      { id: 'pen', label: t('Bézier Pen (P)'), icon: <Feather className="w-3.5 h-3.5" /> },
      { id: 'text', label: t('Text (T)'), icon: <Type className="w-3.5 h-3.5" /> },
      { id: 'gradient', label: t('Gradient: Linear / Radial / Mesh (Shift+G)'), icon: <Blend className="w-3.5 h-3.5" /> },
      { id: 'frame', label: t('Frame Border (F)'), icon: <Frame className="w-3.5 h-3.5" /> },
      {
        id: '3d',
        label: t('3D Object & Camera Tool (K)'),
        icon: <Box className="w-3.5 h-3.5" />,
        onClick: () => {
          toolStoreActions.selectTool('3d');
          if (isHidden) uiStoreActions.toggleLeftPanelHidden();
        },
      },
    ];

    return (
      <aside
        aria-label={t('Tools')}
        className={
          fluid
            ? 'tool-strip w-full h-full bg-ui-panel flex flex-col items-center py-1.5 overflow-y-auto no-scrollbar'
            : 'tool-strip w-[44px] bg-ui-panel border-r border-ui-subtle flex flex-col items-center py-1.5 z-20 shrink-0 overflow-y-auto no-scrollbar'
        }
      >
        <div className="grid grid-cols-[repeat(auto-fit,minmax(32px,1fr))] justify-items-center gap-0.5 w-full px-1">
          {toolItems
            .filter((item) => !item.hidden)
            .map((item) => {
            const isActive = currentTool === item.id;
            const isFingerAssigned =
              isDualFingerToolMode && touchGestures.fingerTool === item.id;
            return (
              <React.Fragment key={item.id}>
                {item.group && (
                  <div className="tool-group-heading col-span-full w-full text-center text-[10px] font-medium text-ui-secondary not-first:mt-1.5 not-first:border-t border-ui-subtle @[74px]/tools:py-1">
                    <span className="hidden @[74px]/tools:inline">{item.group}</span>
                  </div>
                )}
                <button
                  type="button"
                  data-testid={`toolstrip-${item.id}-btn`}
                  aria-label={item.label}
                  aria-pressed={isActive}
                  data-finger-tool={isFingerAssigned ? 'true' : undefined}
                  onPointerDown={(e) => {
                    lastPointerTypeRef.current = e.pointerType || 'mouse';
                  }}
                  onClick={() => {
                    const ptrType = lastPointerTypeRef.current;
                    lastPointerTypeRef.current = 'mouse';
                    if (
                      isDualFingerToolMode &&
                      ptrType === 'touch' &&
                      FINGER_ASSIGNABLE_TOOLS.includes(item.id)
                    ) {
                      uiStoreActions.updateTouchGestures({ fingerTool: item.id });
                      uiStoreActions.showToast(
                        t('Finger tool: {tool}', { tool: item.label.replace(/\s*\([^)]*\)$/, '') })
                      );
                      return;
                    }
                    if (item.onClick) item.onClick();
                    else toolStoreActions.selectTool(item.id);
                  }}
                  title={
                    isFingerAssigned
                      ? `${item.label} — ${t('Finger tool')}`
                      : item.label
                  }
                  className={`tool-strip-item relative w-8 h-7 @[74px]/tools:h-8 @[74px]/tools:[&>svg]:size-4 rounded-ui-sm flex items-center justify-center transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-ui-accent text-ui-accent-contrast'
                      : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover'
                  }`}
                >
                  {item.icon}
                  {isFingerAssigned && (
                    <span
                      data-testid={`toolstrip-finger-badge-${item.id}`}
                      className="absolute right-0.5 bottom-0.5 w-1.5 h-1.5 rounded-full bg-ui-accent ring-1 ring-ui-panel"
                    />
                  )}
                </button>
              </React.Fragment>
            );
          })}
          <div className="col-span-full w-full border-t border-ui-subtle my-1" />
          <button
            type="button"
            disabled={!hasOpenDocument}
            onClick={() => {
              if (!hasOpenDocument) return;
              const next = documentStoreActions.toggleStraightRuler();
              uiStoreActions.showToast(next.enabled ? t('Straight Ruler: ON') : t('Straight Ruler: OFF'));
            }}
            title={t('Straight Ruler (R)')}
            aria-pressed={straightRulerEnabled}
            data-testid="toolstrip-straight-ruler-btn"
            className={`col-span-full h-7 px-2 rounded-ui-sm flex items-center justify-center gap-1 transition-colors ${
              !hasOpenDocument
                ? 'text-ui-disabled opacity-40 cursor-not-allowed'
                : straightRulerEnabled
                ? 'bg-ui-control-active text-ui-accent cursor-pointer'
                : 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer'
            }`}
          >
            <Ruler className="w-3.5 h-3.5" />
            <span className="hidden @[74px]/tools:inline text-[10px]">{t('Ruler')}</span>
          </button>
        </div>

        {/* Bottom Color Swatches & Collapse Toggle */}
        <div className="mt-auto grid grid-cols-1 @[74px]/tools:grid-cols-2 justify-items-center items-center gap-y-1 pt-1 pb-1">
          <div className="relative col-span-full w-6 h-6 @[74px]/tools:w-11 @[74px]/tools:h-10">
            <button
              type="button"
              onClick={() => toolStoreActions.swapColors()}
              title={t('Secondary: {color} (X to swap, D to reset)', { color: secondaryColor })}
              className="absolute bottom-0 right-0 size-4 @[74px]/tools:size-7 rounded-ui-sm cursor-pointer ring-1 ring-ui-strong"
              style={{ backgroundColor: secondaryColor }}
            />
            <button
              type="button"
              onClick={() => {
                if (isTransparentColor) handleToggleTransparent();
                else toolStoreActions.swapColors();
              }}
              title={t('Primary: {color}', { color: primaryColor })}
              className={`absolute top-0 left-0 size-4 @[74px]/tools:size-7 rounded-ui-sm cursor-pointer z-10 ${
                !isTransparentColor
                  ? 'ring-[1.5px] ring-ui-accent'
                  : 'opacity-70 ring-1 ring-ui-strong'
              }`}
              style={{ backgroundColor: primaryColor }}
            />
          </div>

          <button
            type="button"
            onClick={handleToggleTransparent}
            title={t('Transparent Ink (C)')}
            aria-pressed={isTransparentColor}
            className={`col-span-full w-6 h-2.5 @[74px]/tools:w-11 @[74px]/tools:h-4 rounded-ui-xs cursor-pointer transition-colors ${
              isTransparentColor
                ? 'ring-[1.5px] ring-ui-accent'
                : 'ring-1 ring-ui-default opacity-75 hover:opacity-100'
            }`}
            style={{
              backgroundImage: 'repeating-conic-gradient(#777 0% 25%, #ccc 0% 50%)',
              backgroundSize: '4px 4px',
            }}
          />

          <button
            type="button"
            onClick={() => toolStoreActions.swapColors()}
            title={t('Swap Colors (X)')}
            className="w-7 h-6 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
          >
            <ArrowLeftRight className="w-3 h-3" />
          </button>

          <button
            type="button"
            onClick={() =>
              fluid
                ? workspaceStoreActions.togglePalettesHidden()
                : uiStoreActions.toggleLeftPanelHidden()
            }
            title={fluid ? t('Hide/Show Palettes (Tab)') : isHidden ? t('Show Panel (Shift+Tab)') : t('Hide Panel (Shift+Tab)')}
            className="w-7 h-7 rounded-ui-sm flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer"
          >
            {isHidden ? (
              <PanelLeftOpen className="w-3.5 h-3.5" />
            ) : (
              <PanelLeftClose className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </aside>
    );
  }
);

ToolStrip.displayName = 'ToolStrip';
