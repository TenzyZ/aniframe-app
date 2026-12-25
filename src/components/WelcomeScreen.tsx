import React, { useEffect, useMemo, useState } from 'react';
import {
  Bug,
  Film,
  FolderOpen,
  Globe,
  Pencil,
  Search,
  Star,
  X,
} from 'lucide-react';
import inky from '../../design/brand/inky.svg';
import { uiStoreActions, useUiStore } from '../stores';
import { isImeComposing, useI18n } from '../i18n';
import type { ResolvedLanguage } from '../i18n';
import type { CanvasColorMode, NewCanvasOptions } from '../types/editor';
import type { ChromeStyle, DensityPreset } from '../types/appearance';
import { ThemePreset } from '../types/settings';
import {
  RecentDocument,
  formatFileSize,
  loadRecentDocuments,
  permanentlyDeleteDocument,
  removeRecentDocument,
  toggleStarDocument,
} from '../utils/recentDocumentsManager';
import { DeleteDocumentModal } from './DeleteDocumentModal';
import { UpdateBar } from './UpdateBar';
import { COMMUNITY_LINKS } from './SocialIcons';
import { GITHUB_ISSUES_URL, openExternalUrl } from '../utils/externalLinks';

export interface WelcomeQuickPreset {
  id: string;
  label: string;
  width: number;
  height: number;
  dpi: number;
  colorMode: CanvasColorMode;
  defaultFrequency?: number;
  /** Opens with the animation timeline ready. */
  startAnimation?: boolean;
}

export const WELCOME_QUICK_PRESETS: readonly WelcomeQuickPreset[] = [
  { id: 'video-hd', label: 'Full HD video', width: 1920, height: 1080, dpi: 72, colorMode: 'color', startAnimation: true },
  { id: 'video-vertical', label: 'Vertical video', width: 1080, height: 1920, dpi: 72, colorMode: 'color', startAnimation: true },
  { id: 'video-square', label: 'Square video', width: 1080, height: 1080, dpi: 72, colorMode: 'color', startAnimation: true },
  { id: 'illustration-4k', label: 'Illustration 4K', width: 3840, height: 2160, dpi: 300, colorMode: 'color' },
  {
    id: 'manga-b4-600',
    label: 'Manga B4',
    width: 6071,
    height: 8598,
    dpi: 600,
    colorMode: 'monochrome',
    defaultFrequency: 60,
  },
  { id: 'webtoon-strip', label: 'Webtoon', width: 800, height: 1280, dpi: 150, colorMode: 'color' },
] as const;

/** Order the language toggle cycles through (English → Spanish → Japanese → …). */
const LANGUAGE_CYCLE: readonly ResolvedLanguage[] = ['en', 'es', 'ja'];

/** Short badge shown on the toggle for each UI language. */
const LANGUAGE_SHORT_LABELS: Record<ResolvedLanguage, string> = {
  en: 'EN',
  es: 'ES',
  ja: '日本語',
};

/** Native name of each UI language. */
const LANGUAGE_NATIVE_LABELS: Record<ResolvedLanguage, string> = {
  en: 'English',
  es: 'Español',
  ja: '日本語',
};

interface WelcomeScreenProps {
  userName: string;
  onNewDocument: () => void;
  onCreateQuickCanvas?: (options: NewCanvasOptions) => void;
  onOpenFile: () => void;
  onSelectRecentDocument?: (doc: RecentDocument) => void;
  showToast: (msg: string) => void;
  themePreset?: ThemePreset;
  hasActiveCollabSession?: boolean;
}

function formatExtensionTag(doc: RecentDocument): string {
  const raw =
    doc.fileType ||
    (doc.title.includes('.') ? doc.title.slice(doc.title.lastIndexOf('.')) : '');
  const clean = raw.replace(/^\./, '').trim().toUpperCase();
  return clean || 'INK';
}

const DENSITY_LAYOUT: Record<
  DensityPreset,
  {
    containerPad: string;
    sectionGap: string;
  }
> = {
  compact: {
    containerPad: 'px-8 py-7',
    sectionGap: 'space-y-7',
  },
  balanced: {
    containerPad: 'px-11 py-9',
    sectionGap: 'space-y-9',
  },
  comfortable: {
    containerPad: 'px-14 py-12',
    sectionGap: 'space-y-11',
  },
};

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({
  onNewDocument,
  onCreateQuickCanvas,
  onOpenFile,
  onSelectRecentDocument,
  showToast,
  hasActiveCollabSession = false,
}) => {
  const { lang, t, td } = useI18n();
  const appearance = useUiStore((s) => s.appSettings.appearance);
  const density: DensityPreset = appearance.density ?? 'balanced';
  const chromeStyle: ChromeStyle = appearance.chromeStyle ?? 'hairline';
  const layout = DENSITY_LAYOUT[density] ?? DENSITY_LAYOUT.balanced;

  const [documents, setDocuments] = useState<RecentDocument[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [deleteTargetDoc, setDeleteTargetDoc] = useState<RecentDocument | null>(null);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState<boolean>(false);

  useEffect(() => {
    let isMounted = true;
    loadRecentDocuments().then((docs) => {
      if (isMounted) setDocuments(docs);
    });
    return () => {
      isMounted = false;
    };
  }, []);

  const handleQuickStartPreset = (preset: WelcomeQuickPreset) => {
    if (!onCreateQuickCanvas) {
      onNewDocument();
      return;
    }
    onCreateQuickCanvas({
      name: td(preset.label),
      width: preset.width,
      height: preset.height,
      dpi: preset.dpi,
      aspectRatioPreset: preset.id,
      aspectRatioX: preset.width,
      aspectRatioY: preset.height,
      lockAspectRatio: false,
      backgroundColor: '#ffffff',
      colorMode: preset.colorMode,
      defaultFrequency: preset.defaultFrequency ?? 60,
      startAnimation: preset.startAnimation ?? false,
    });
  };

  const handleToggleStar = async (doc: RecentDocument, e: React.MouseEvent) => {
    e.stopPropagation();
    const newStarred = await toggleStarDocument(doc.id);
    setDocuments((prev) =>
      prev.map((d) => (d.id === doc.id ? { ...d, isStarred: newStarred } : d))
    );
    showToast(
      newStarred
        ? t('Pinned "{title}"', { title: doc.title })
        : t('Unpinned "{title}"', { title: doc.title })
    );
  };

  const handleOpenDelete = (doc: RecentDocument, e: React.MouseEvent) => {
    e.stopPropagation();
    setDeleteTargetDoc(doc);
    setIsDeleteModalOpen(true);
  };

  const handleHideFromApp = async (doc: RecentDocument) => {
    setIsDeleteModalOpen(false);
    await removeRecentDocument(doc.id);
    setDocuments((prev) => prev.filter((d) => d.id !== doc.id));
    setDeleteTargetDoc(null);
    showToast(t('Removed "{title}"', { title: doc.title }));
  };

  const handlePermanentDelete = async (doc: RecentDocument) => {
    setIsDeleteModalOpen(false);
    const result = await permanentlyDeleteDocument(doc);
    setDocuments((prev) => prev.filter((d) => d.id !== doc.id));
    setDeleteTargetDoc(null);
    showToast(
      result.success ? t('Deleted "{title}"', { title: doc.title }) : t('Removed from list')
    );
  };

  const cleanQuery = searchQuery.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      documents.filter((doc) => {
        if (!cleanQuery) return true;
        return (
          doc.title.toLowerCase().includes(cleanQuery) ||
          doc.path.toLowerCase().includes(cleanQuery)
        );
      }),
    [cleanQuery, documents]
  );

  const starredDocs = useMemo(() => filtered.filter((d) => d.isStarred), [filtered]);

  const radius = chromeStyle === 'islands' ? 'rounded-ui-md' : 'rounded-ui-sm';
  const startButton =
    'flex items-center gap-3 rounded-ui-md px-4 py-2.5 text-sm font-bold cursor-pointer transition-colors @max-[420px]:px-2 @max-[420px]:gap-1.5 @max-[420px]:text-[13px]';
  const focusRing =
    'focus:outline-none focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:ring-offset-1 focus-visible:ring-offset-ui-canvas-matte';
  const nextLanguage = LANGUAGE_CYCLE[(LANGUAGE_CYCLE.indexOf(lang) + 1) % LANGUAGE_CYCLE.length];
  const languageHint = `${LANGUAGE_NATIVE_LABELS[lang]} → ${LANGUAGE_NATIVE_LABELS[nextLanguage]}`;

  const renderDocs = (docs: RecentDocument[], prefix: string) => (
    <div className="grid grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-x-[18px] gap-y-[22px]">
      {docs.map((doc) => (
        <DocCard
          key={`${prefix}-${doc.id}`}
          doc={doc}
          onSelect={() => (onSelectRecentDocument ? onSelectRecentDocument(doc) : onOpenFile())}
          onToggleStar={(e) => handleToggleStar(doc, e)}
          onDelete={(e) => handleOpenDelete(doc, e)}
        />
      ))}
    </div>
  );

  const unpinnedDocs = filtered.filter((d) => !d.isStarred);

  return (
    <div
      data-testid="welcome-home"
      data-density={density}
      data-chrome-style={chromeStyle}
      className="flex-1 flex h-full min-h-0 bg-ui-canvas-matte text-ui-primary select-none max-md:flex-col max-md:overflow-y-auto"
    >
      <main className={`@container min-w-0 md:flex-1 md:overflow-y-auto max-md:shrink-0 ${layout.containerPad} ${layout.sectionGap} max-md:px-4 max-md:py-5`}>
        <UpdateBar hasActiveCollabSession={hasActiveCollabSession} />

        <section className="welcome-start relative isolate flex items-center overflow-hidden rounded-ui-lg bg-ui-header">
          <div className="flex flex-col gap-2 w-fit max-w-[49%]">
            <h1 className="flex items-center gap-[0.25em] mb-[0.35em] text-[clamp(21px,5.8cqw,40px)] font-bold tracking-tight leading-tight">
              <img src="/app-icon.png" className="size-[1.45em]" draggable={false} alt="" />
              Aniframe
            </h1>
            <button
              type="button"
              data-testid="welcome-new-canvas-btn"
              onClick={onNewDocument}
              className={`${startButton} bg-ui-accent text-ui-accent-contrast hover:bg-ui-accent-hover ${focusRing}`}
            >
              <Pencil className="size-[18px] shrink-0" />
              {t('New drawing')}
            </button>
            <button
              type="button"
              data-testid="welcome-new-animation-btn"
              onClick={() => handleQuickStartPreset(WELCOME_QUICK_PRESETS[0])}
              className={`${startButton} bg-ui-control hover:bg-ui-control-hover ${focusRing}`}
            >
              <Film className="size-[18px] shrink-0" />
              {t('New animation')}
            </button>
          </div>
          <img src={inky} alt="Inky" draggable={false} className="absolute right-0 w-1/2 h-[96%] object-contain pointer-events-none" />
        </section>

        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="mr-auto text-xl font-bold">{t('Your animations')}</h2>
            <button
              type="button"
              data-testid="welcome-open-file-btn"
              onClick={onOpenFile}
              className={`h-[38px] inline-flex items-center gap-2 px-4 text-sm font-medium bg-ui-panel hover:bg-ui-control-hover transition-colors cursor-pointer ${radius} ${focusRing}`}
            >
              <FolderOpen className="size-4" />
              {t('Open File')}
            </button>
            <div className="relative flex-1 min-w-[140px] @min-[540px]:max-w-60">
              <Search className="w-4 h-4 text-ui-icon-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Escape' && searchQuery) setSearchQuery('');
                }}
                placeholder={t('Search projects...')}
                aria-label={t('Search recent documents')}
                className={`w-full h-[38px] pl-9 pr-8 text-[13px] bg-ui-input border border-transparent focus:border-ui-focus text-ui-primary placeholder:text-ui-muted transition-colors ${radius}`}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={t('Clear search')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ui-muted hover:text-ui-primary cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>

        {starredDocs.length > 0 && (
          <section aria-label={t('Pinned Projects')}>
            <h2 className="mb-3 text-[15px] font-bold">{t('Pinned')}</h2>
            {renderDocs(starredDocs, 'starred')}
          </section>
        )}

        {filtered.length === 0 ? (
          <div
            data-testid="welcome-empty-state"
            className={`bg-ui-panel p-6 ${radius}`}
          >
            <p className="text-[15px] font-bold">
              {cleanQuery
                ? t('No projects matching "{query}"', { query: searchQuery.trim() })
                : t('Nothing here yet')}
            </p>
            <p className="mt-1.5 text-[13px] leading-relaxed text-ui-secondary">
              {cleanQuery
                ? t('Try a different filename or clear the search filter.')
                : t('Start a new animation, or open an .ink, .psd, .clip or image file. Your recent files appear here.')}
            </p>
            {cleanQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className={`mt-4 h-8 px-3.5 text-[13px] bg-ui-control hover:bg-ui-control-hover transition-colors cursor-pointer ${radius} ${focusRing}`}
              >
                {t('Clear Filter')}
              </button>
            )}
          </div>
        ) : (
          unpinnedDocs.length > 0 && (
            <section aria-label={t('Recent Projects')}>
              {starredDocs.length > 0 && (
                <h2 className="mb-3 text-[15px] font-bold">{t('Recent Projects')}</h2>
              )}
              {renderDocs(unpinnedDocs, 'recent')}
            </section>
          )
        )}
      </main>

      <aside className="md:w-[264px] lg:w-[300px] shrink-0 md:overflow-y-auto bg-ui-panel px-6 py-9 flex flex-col">
        <section aria-label={t('Start at a size')}>
          <h2 className="mb-2 text-[15px] font-bold">{t('Start at a size')}</h2>
          <div data-testid="welcome-quick-start-strip" className="-mx-2.5">
            {WELCOME_QUICK_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                data-testid={`welcome-preset-${preset.id}`}
                onClick={() => handleQuickStartPreset(preset)}
                className={`w-full flex items-baseline justify-between gap-3 px-2.5 py-[7px] text-left text-[13px] hover:bg-ui-control-hover transition-colors cursor-pointer ${radius} ${focusRing}`}
              >
                <span className="truncate">{td(preset.label)}</span>
                <span className="shrink-0 tabular-nums text-ui-muted">
                  {preset.width} × {preset.height}
                </span>
              </button>
            ))}
            <button
              type="button"
              data-testid="welcome-preset-custom"
              onClick={onNewDocument}
              className={`w-full px-2.5 py-[7px] text-left text-[13px] hover:bg-ui-control-hover transition-colors cursor-pointer ${radius} ${focusRing}`}
            >
              {t('Custom...')}
            </button>
          </div>
        </section>

        <footer
          data-testid="welcome-community-footer"
          data-chrome-style={chromeStyle}
          className="mt-auto pt-8 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-ui-secondary"
        >
          <button
            type="button"
            data-testid="welcome-language-toggle"
            onClick={() => {
              uiStoreActions.setLanguage(nextLanguage);
              showToast(
                t('Language changed to {lang}', { lang: LANGUAGE_NATIVE_LABELS[nextLanguage] }, nextLanguage)
              );
            }}
            title={languageHint}
            aria-label={languageHint}
            className={`inline-flex items-center gap-1.5 hover:text-ui-primary transition-colors cursor-pointer ${focusRing}`}
          >
            <Globe className="w-3.5 h-3.5 text-ui-icon-muted" />
            <span>{LANGUAGE_SHORT_LABELS[nextLanguage]}</span>
          </button>
          {COMMUNITY_LINKS.map((link) => (
            <a
              key={link.id}
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid={`welcome-footer-${link.id}`}
              onClick={(e) => {
                e.preventDefault();
                void openExternalUrl(link.url);
              }}
              title={td(link.title)}
              className={`inline-flex items-center gap-1.5 hover:text-ui-primary transition-colors ${focusRing}`}
            >
              {link.renderIcon('w-3.5 h-3.5 shrink-0 text-ui-icon-muted')}
              <span>{td(link.label)}</span>
            </a>
          ))}
          <a
            href={GITHUB_ISSUES_URL}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="welcome-footer-issues"
            onClick={(e) => {
              e.preventDefault();
              void openExternalUrl(GITHUB_ISSUES_URL);
            }}
            title={t('Report a bug or request a feature on GitHub')}
            className={`inline-flex items-center gap-1.5 hover:text-ui-primary transition-colors ${focusRing}`}
          >
            <Bug className="w-3.5 h-3.5 shrink-0 text-ui-icon-muted" />
            <span>{t('Report a Bug')}</span>
          </a>
        </footer>
      </aside>

      <DeleteDocumentModal
        isOpen={isDeleteModalOpen}
        document={deleteTargetDoc}
        onClose={() => {
          setIsDeleteModalOpen(false);
          setDeleteTargetDoc(null);
        }}
        onHideFromApp={handleHideFromApp}
        onPermanentlyDelete={handlePermanentDelete}
      />
    </div>
  );
};

interface DocCardProps {
  doc: RecentDocument;
  onSelect: () => void;
  onToggleStar: (e: React.MouseEvent) => void;
  onDelete: (e: React.MouseEvent) => void;
}

const DocCard: React.FC<DocCardProps> = ({ doc, onSelect, onToggleStar, onDelete }) => {
  const { t, formatRelativeTime } = useI18n();
  const extTag = formatExtensionTag(doc);
  const dateLabel = formatRelativeTime(doc.lastOpened);
  const hasDimensions =
    typeof doc.width === 'number' &&
    doc.width > 0 &&
    typeof doc.height === 'number' &&
    doc.height > 0;
  const pinLabel = doc.isStarred
    ? t('Unpin {title}', { title: doc.title })
    : t('Pin {title}', { title: doc.title });
  const removeLabel = t('Remove {title}', { title: doc.title });

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      className="group relative cursor-pointer rounded-ui-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:ring-offset-4 focus-visible:ring-offset-ui-canvas-matte"
      title={doc.path || doc.title}
    >
      <div className="relative aspect-video bg-ui-control-active group-hover:outline-2 outline-ui-accent overflow-hidden flex items-center justify-center rounded-ui-xs">
        {doc.coverUrl ? (
          <img
            src={doc.coverUrl}
            alt=""
            draggable={false}
            className="max-w-full max-h-full object-contain bg-white pointer-events-none"
          />
        ) : (
          <span className="text-[13px] text-ui-secondary">{extTag}</span>
        )}

        <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleStar}
            title={pinLabel}
            aria-label={pinLabel}
            aria-pressed={doc.isStarred}
            className={`w-6 h-6 rounded-ui-xs bg-ui-floating flex items-center justify-center cursor-pointer transition-opacity focus:opacity-100 ${
              doc.isStarred
                ? 'text-ui-accent opacity-100'
                : 'text-ui-secondary opacity-0 group-hover:opacity-100 hover:text-ui-accent'
            }`}
          >
            <Star className={`w-3.5 h-3.5 ${doc.isStarred ? 'fill-current' : ''}`} />
          </button>
          <button
            type="button"
            onClick={onDelete}
            title={removeLabel}
            aria-label={removeLabel}
            className="w-6 h-6 rounded-ui-xs bg-ui-floating text-ui-secondary hover:text-ui-danger flex items-center justify-center opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="mt-2 text-[13px] font-bold truncate">{doc.title}</div>
      <div className="flex items-center justify-between gap-2 text-[13px] tabular-nums text-ui-primary/80">
        <span className="truncate">
          {hasDimensions ? `${doc.width}×${doc.height}` : formatFileSize(doc.size)}
        </span>
        {dateLabel && <span className="shrink-0">{dateLabel}</span>}
      </div>
    </div>
  );
};
