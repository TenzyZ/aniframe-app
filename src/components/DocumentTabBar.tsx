import React, { useState } from 'react';
import { Clapperboard, File, Maximize2, Plus, Scan, X } from 'lucide-react';
import { DocumentTab } from '../types/editor';
import { ThemePreset } from '../types/settings';
import { isImeComposing, useI18n } from '../i18n';

export interface DocumentTabBarProps {
  documents: DocumentTab[];
  activeDocumentId: string | null;
  onSelectDocument: (id: string) => void;
  onCloseDocument: (id: string) => void;
  onNewDocument: () => void;
  onRenameDocument?: (id: string, newName: string) => void;
  onFit?: () => void;
  onFocusMode?: () => void;
  onStartAnimation?: () => void;
  themePreset?: ThemePreset;
}

export const DocumentTabBar: React.FC<DocumentTabBarProps> = React.memo(({
  documents,
  activeDocumentId,
  onSelectDocument,
  onCloseDocument,
  onNewDocument,
  onRenameDocument,
  onFit,
  onFocusMode,
  onStartAnimation,
  themePreset: _themePreset = 'modern',
}) => {
  const { t } = useI18n();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState<string>('');

  const handleStartRename = (e: React.SyntheticEvent, doc: DocumentTab) => {
    e.stopPropagation();
    setEditingId(doc.id);
    setEditingName(doc.name.replace(/\*+$/, '').trim() || t('Untitled'));
  };

  const handleFinishRename = (id: string) => {
    const cleaned = editingName.replace(/\*+$/, '').trim();
    if (cleaned && onRenameDocument) {
      onRenameDocument(id, cleaned);
    }
    setEditingId(null);
  };

  return (
    <div
      data-testid="document-tab-bar"
      data-chrome-bar="tabs"
      data-theme-preset="modern"
      className="@container/documents relative h-8 flex items-center px-1.5 gap-1 select-none z-20 shrink-0 bg-ui-header border-b border-ui-subtle"
    >
      <div className="flex items-center gap-1 h-full py-1 min-w-0 overflow-x-auto no-scrollbar">
        {documents.map((doc) => {
          const isActive = doc.id === activeDocumentId;
          const isDirty = Boolean(doc.isDirty);
          const displayName = doc.name.replace(/\*+$/, '').trim() || t('Untitled');

          return (
            <div
              key={doc.id}
              title={`${displayName}${isDirty ? ' *' : ''} (${doc.dimensions.width}×${doc.dimensions.height}px)`}
              className={`group relative h-full flex items-center shrink-0 gap-1 pr-1 rounded-ui-sm text-[11px] transition-colors ${
                isActive
                  ? 'bg-ui-control text-ui-primary font-medium border border-ui-default'
                  : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover border border-transparent'
              }`}
            >
              {editingId === doc.id ? (
                <input
                  type="text"
                  aria-label={t('Rename')}
                  value={editingName}
                  onChange={(e) => setEditingName(e.target.value)}
                  onBlur={() => handleFinishRename(doc.id)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') handleFinishRename(doc.id);
                    if (e.key === 'Escape') setEditingId(null);
                  }}
                  autoFocus
                  onClick={(e) => e.stopPropagation()}
                  className="bg-ui-input text-ui-primary text-[11px] px-1 py-0.5 rounded-ui-xs outline-none border border-ui-focus w-28"
                />
              ) : (
                <button
                  type="button"
                  className="flex items-center h-full pl-2 gap-1.5 cursor-pointer"
                  aria-pressed={isActive}
                  onClick={() => onSelectDocument(doc.id)}
                  onDoubleClick={(e) => handleStartRename(e, doc)}
                  onKeyDown={(e) => {
                    if (e.key === 'F2') handleStartRename(e, doc);
                  }}
                >
                  <File className={`w-3 h-3 shrink-0 ${isActive ? 'text-ui-accent' : 'text-ui-icon-muted'}`} />
                  <span className="truncate max-w-[160px]">{displayName}</span>
                  {isDirty && (
                    <span
                      data-testid={`dirty-indicator-${doc.id}`}
                      className="ml-0.5 text-ui-accent font-bold"
                      title={t('Unsaved changes')}
                    >
                      *
                    </span>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseDocument(doc.id);
                }}
                aria-label={t('Close {name}', { name: displayName })}
                title={t('Close file')}
                className={`p-0.5 rounded-ui-xs transition-colors cursor-pointer ${
                  isActive
                    ? 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
                    : 'text-transparent group-hover:text-ui-muted focus-visible:text-ui-primary hover:!text-ui-primary hover:bg-ui-control-hover'
                }`}
              >
                <X className="w-3 h-3" />
              </button>

            </div>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onNewDocument}
        aria-label={t('New Document')}
        title={t('Create New File (Ctrl+N)')}
        className="ml-1 p-1 rounded-ui-sm transition-colors flex items-center justify-center shrink-0 cursor-pointer text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover"
      >
        <Plus className="w-3.5 h-3.5" />
      </button>

      <div className="ml-auto shrink-0 flex items-center gap-1 text-[11px] text-ui-secondary">
        {onFit && (
          <button
            type="button"
            onClick={() => onFit()}
            title={t('Fit to Screen (Ctrl+0)')}
            aria-label={t('Fit to Screen')}
            className="h-6 flex items-center gap-1 px-1.5 rounded-ui-sm hover:bg-ui-control-hover hover:text-ui-primary cursor-pointer"
          >
            <Scan className="w-3.5 h-3.5" />
            <span className="hidden @[540px]/documents:inline">{t('Fit')}</span>
          </button>
        )}
        {onFocusMode && (
          <button
            type="button"
            onClick={onFocusMode}
            title={t('Enter Focus Mode (Tab)')}
            aria-label={t('Enter Focus Mode (Tab)')}
            className="h-6 flex items-center gap-1 px-1.5 rounded-ui-sm hover:bg-ui-control-hover hover:text-ui-primary cursor-pointer"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            <span className="hidden @[540px]/documents:inline">{t('Focus')}</span>
          </button>
        )}
        {onStartAnimation && (
          <button
            type="button"
            data-testid="document-start-animation"
            onClick={onStartAnimation}
            title={t('Enable Animation Timeline')}
            aria-label={t('Animate')}
            className="h-6 flex items-center gap-1.5 px-2 rounded-ui-sm bg-ui-accent-subtle text-ui-accent hover:bg-ui-control-active cursor-pointer"
          >
            <Clapperboard className="w-3.5 h-3.5" />
            <span className="hidden @[380px]/documents:inline">{t('Animate')}</span>
          </button>
        )}
      </div>
    </div>
  );
});

DocumentTabBar.displayName = 'DocumentTabBar';
