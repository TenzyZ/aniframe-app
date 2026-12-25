import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  Trash2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Download,
  GalleryHorizontal,
  Layers,
  Repeat2,
  ChartNoAxesGantt,
  ArrowLeft,
  ArrowRight,
  Minus,
  Plus,
  BoxSelect,
  X,
  ListPlus,
} from 'lucide-react';
import { AnimationTimeline as TimelineData, LayerItem, AnimationExportFormat } from '../types/editor';
import { uiStoreActions, useDocumentStore, useUiStore } from '../stores';
import {
  CelBlock,
  CompactTrackRow,
  CurrentFrameCell,
  FrameGrid,
  RulerCells,
  TrackName,
  createPlayheadStore,
  type CelBlockHandlers,
  type TrackNameHandlers,
} from './AnimationTrackRows';
import {
  AnimationCelInsertMode,
  AnimationCelSpan,
  BatchCelDurationResult,
  MAX_ANIMATION_FRAMES,
  adjustCelSpansDuration,
  getCelInsertAvailability,
  getCelSpans,
  getCelSpanAtFrame,
  getCelSpansInFrameRange,
  moveCelSpan,
  nudgeCelSpan,
  setCelSpanDuration,
  setCelSpansDuration,
  MAIN_TRACK_ID,
  MAX_ANIMATION_TRACKS,
  addAnimationTrack,
  deleteAnimationTrack,
  getActiveTrackId,
  listAnimationTracks,
  putTrackView,
  setActiveTrack,
  trackView,
  updateAnimationTrack,
  exportAnimationToGif,
  exportAnimationToApng,
  exportAnimationToVideo,
  exportAnimationToPngZip,
  saveAnimationBlob,
} from '../utils/animationEngine';
import { exportSize, gifTooLarge, planExport, recordingType, saveNativeMovie } from '../utils/animationExport';
import { notifyOccludersDirty } from './focus/focusHudUtils';
import { AnimationDrawingStrip } from './AnimationDrawingStrip';
import { PrecisionNumberInput } from './ui/PrecisionNumberInput';
import { SegmentedControl } from './ui/SegmentedControl';
import { isImeComposing, useI18n } from '../i18n';

interface TimelineDragPreview {
  mode: 'move' | 'resize' | 'batch-resize';
  layerId: string;
  activeStartFrame: number;
  previewTimeline: TimelineData;
  previewSelectedStarts?: number[];
  batchDelta?: number;
}

interface CelActionsMenuState {
  targetFrame: number;
  anchor: 'header' | 'context';
  left?: number;
}

export interface AnimationTimelineProps {
  timeline: TimelineData;
  onChangeTimeline: (timeline: TimelineData, historyLabel?: string) => void;
  layers: LayerItem[];
  dimensions: { width: number; height: number };
  onAddCel: (frameIndex: number) => void;
  onCelAction?: (mode: AnimationCelInsertMode, targetFrame: number) => void;
  onDeleteCel: (frameIndex: number) => void;
  onSelectCelLayer?: (layerId: string) => void;
  activeLayerId?: string;
  onClose?: () => void;
}

export const AnimationTimeline: React.FC<AnimationTimelineProps> = ({
  timeline: fullTimeline,
  onChangeTimeline: commitTimeline,
  layers,
  dimensions,
  onAddCel,
  onCelAction,
  onDeleteCel,
  onSelectCelLayer,
  activeLayerId,
  onClose,
}) => {
  const { t } = useI18n();
  const activeTrackId = getActiveTrackId(fullTimeline);
  // The full editor below shows and edits one track; `onChangeTimeline` puts it back among the others.
  const timeline = useMemo(() => trackView(fullTimeline, activeTrackId), [fullTimeline, activeTrackId]);
  const fullTimelineRef = useRef(fullTimeline);
  fullTimelineRef.current = fullTimeline;
  const commitTimelineRef = useRef(commitTimeline);
  commitTimelineRef.current = commitTimeline;
  const onChangeTimeline = useCallback((next: TimelineData) => {
    const full = fullTimelineRef.current;
    commitTimelineRef.current(putTrackView(full, getActiveTrackId(full), next));
  }, []);
  const [renaming, setRenaming] = useState<{ trackId: string; draft: string } | null>(null);
  const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
  const [view, setView] = useState<'timing' | 'drawings'>('timing');
  const [compact, setCompact] = useState(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [showOnionSettings, setShowOnionSettings] = useState<boolean>(false);
  const [celActionsMenu, setCelActionsMenu] = useState<CelActionsMenuState | null>(null);
  const [showExportModal, setShowExportModal] = useState<boolean>(false);
  const [exportFormat, setExportFormat] = useState<AnimationExportFormat>('mp4');
  const [exportEdge, setExportEdge] = useState(0);
  const [exportFps, setExportFps] = useState(0);
  const [hasFfmpeg, setHasFfmpeg] = useState<boolean | null>(null);
  const [exportError, setExportError] = useState('');
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportProgress, setExportProgress] = useState<string>('');
  const [dragPreview, setDragPreview] = useState<TimelineDragPreview | null>(null);
  const [durationDraft, setDurationDraft] = useState<string>('');
  const [selectedCelStarts, setSelectedCelStarts] = useState<number[]>([]);
  const [isDragSelectMode, setIsDragSelectMode] = useState<boolean>(false);
  const [selectionMarquee, setSelectionMarquee] = useState<{
    startFrame: number;
    endFrame: number;
  } | null>(null);
  const [batchDurationDraft, setBatchDurationDraft] = useState<string>('');

  const timelineRootRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const exportDialogRef = useRef<HTMLDialogElement>(null);
  const celActionsTriggerRef = useRef<HTMLButtonElement>(null);
  const onionTriggerRef = useRef<HTMLButtonElement>(null);
  const onionSettingsRef = useRef<HTMLDivElement | null>(null);
  const celActionsWrapRef = useRef<HTMLDivElement | null>(null);
  const celActionsMenuRef = useRef<HTMLDivElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const selectionAnchorStartRef = useRef<number | null>(null);
  const timelineRef = useRef<TimelineData>(timeline);
  timelineRef.current = timeline;
  const onChangeTimelineRef = useRef(onChangeTimeline);
  onChangeTimelineRef.current = onChangeTimeline;
  const selectedCelStartsRef = useRef<number[]>(selectedCelStarts);
  selectedCelStartsRef.current = selectedCelStarts;

  const validLayerIds = useMemo(() => new Set(layers.map((l) => l.id)), [layers]);
  const validLayerIdsRef = useRef<ReadonlySet<string>>(validLayerIds);
  validLayerIdsRef.current = validLayerIds;
  const layersById = useMemo(() => new Map(layers.map((l) => [l.id, l])), [layers]);

  const displayTimeline = dragPreview ? dragPreview.previewTimeline : timeline;
  const celSpans = useMemo(
    () => getCelSpans(displayTimeline, validLayerIds),
    [displayTimeline.cels, displayTimeline.totalFrames, validLayerIds]
  );
  const [playhead] = useState(() => createPlayheadStore(timeline.currentFrame));
  React.useLayoutEffect(() => {
    playhead.set(displayTimeline.currentFrame);
  }, [playhead, displayTimeline.currentFrame]);
  const activeSpan = celSpans.find(
    (s) => displayTimeline.currentFrame >= s.startFrame &&
      displayTimeline.currentFrame < s.startFrame + s.duration
  );

  const effectiveSelectedStarts = useMemo(() => {
    if (dragPreview?.previewSelectedStarts) {
      return dragPreview.previewSelectedStarts;
    }
    if (selectionMarquee) {
      return getCelSpansInFrameRange(
        displayTimeline,
        selectionMarquee.startFrame,
        selectionMarquee.endFrame,
        validLayerIds
      ).map((s) => s.startFrame);
    }
    const validStarts = new Set(celSpans.map((s) => s.startFrame));
    return selectedCelStarts.filter((start) => validStarts.has(start));
  }, [dragPreview?.previewSelectedStarts, selectionMarquee, displayTimeline, validLayerIds, celSpans, selectedCelStarts]);

  const selectedStartSet = useMemo(() => new Set(effectiveSelectedStarts), [effectiveSelectedStarts]);
  const selectedSpans = useMemo(
    () => celSpans.filter((s) => selectedStartSet.has(s.startFrame)),
    [celSpans, selectedStartSet]
  );
  const isMultiSelected = selectedSpans.length > 1;

  const menuAvailability = useMemo(
    () =>
      celActionsMenu
        ? getCelInsertAvailability(timeline, celActionsMenu.targetFrame, validLayerIds)
        : null,
    [celActionsMenu, timeline, validLayerIds]
  );

  useEffect(() => {
    setDurationDraft(activeSpan ? String(activeSpan.duration) : '');
  }, [activeSpan?.startFrame, activeSpan?.duration, activeSpan?.layerId]);

  useEffect(() => {
    if (!compact && !dragPreview) {
      playheadRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }, [timeline.currentFrame, compact, view, dragPreview]);

  useEffect(() => {
    const dialog = exportDialogRef.current;
    if (!dialog || !showExportModal) return;
    dialog.showModal();
    useUiStore.setState({ isAnimationExportModalOpen: true });
    let closed = false;
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<boolean>('timelapse_check_ffmpeg'))
      .catch(() => false)
      .then(available => {
        if (!closed) setHasFfmpeg(available);
      });
    return () => {
      closed = true;
      useUiStore.setState({ isAnimationExportModalOpen: false });
      dialog.close();
    };
  }, [showExportModal]);

  useEffect(() => {
    if (selectedSpans.length > 1) {
      const firstDur = selectedSpans[0].duration;
      const allSame = selectedSpans.every((s) => s.duration === firstDur);
      setBatchDurationDraft(allSame ? String(firstDur) : '');
    } else {
      setBatchDurationDraft('');
    }
  }, [selectedSpans]);

  useEffect(() => {
    notifyOccludersDirty();
  }, [showOnionSettings, Boolean(celActionsMenu), celActionsMenu?.anchor, celActionsMenu?.left]);

  // Close cel actions popover/context menu on outside click or Escape
  useEffect(() => {
    if (!celActionsMenu) return;
    celActionsMenuRef.current?.querySelector?.<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const handleOutside = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const inHeaderWrap = Boolean(
        celActionsWrapRef.current && target && celActionsWrapRef.current.contains(target)
      );
      const inContextMenu = Boolean(
        celActionsMenuRef.current && target && celActionsMenuRef.current.contains(target)
      );
      if (!inHeaderWrap && !inContextMenu) {
        setCelActionsMenu(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setCelActionsMenu(null);
        celActionsTriggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [celActionsMenu]);

  // Close onion skin settings popover on outside click or Escape
  useEffect(() => {
    if (!showOnionSettings) return;
    const handleOutside = (e: PointerEvent) => {
      if (onionSettingsRef.current && !onionSettingsRef.current.contains(e.target as Node)) {
        setShowOnionSettings(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setShowOnionSettings(false);
        onionTriggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [showOnionSettings]);

  // Playback belongs to this document's dock. Never publish a timeline from cleanup:
  // the user may already have disabled animation or switched documents.
  useEffect(() => {
    const curr = timelineRef.current;
    if (Boolean(curr.isPlaying) !== isPlaying) {
      onChangeTimelineRef.current({
        ...curr,
        isPlaying,
      });
    }
  }, [isPlaying]);

  // Playback timer loop
  React.useLayoutEffect(() => {
    if (!isPlaying) return;

    const intervalMs = Math.max(10, Math.round(1000 / Math.max(1, timeline.fps)));
    const timer = window.setInterval(() => {
      const curr = timelineRef.current;
      const reachedEnd = !curr.loop && curr.currentFrame + 1 >= curr.totalFrames;
      const nextFrame =
        curr.currentFrame + 1 >= curr.totalFrames
          ? curr.loop
            ? 0
            : curr.totalFrames - 1
          : curr.currentFrame + 1;

      onChangeTimelineRef.current({
        ...curr,
        currentFrame: nextFrame,
        isPlaying: !reachedEnd,
      });

      if (reachedEnd) {
        setIsPlaying(false);
      }
    }, intervalMs);

    return () => window.clearInterval(timer);
  }, [isPlaying, timeline.fps]);

  // Follow playhead moves only. A thumbnail, agent edit or tab switch must leave the
  // artist's layer alone. A track click already selects the clicked cel itself.
  const lastPosition = useRef({ activeDocumentId, activeTrackId, frame: timeline.currentFrame });
  useEffect(() => {
    const previous = lastPosition.current;
    const frame = timeline.currentFrame;
    if (previous.activeDocumentId === activeDocumentId && previous.activeTrackId === activeTrackId && previous.frame === frame) return;
    lastPosition.current = { activeDocumentId, activeTrackId, frame };
    if (previous.activeDocumentId !== activeDocumentId || previous.activeTrackId !== activeTrackId) return;
    const celId = timeline.cels[frame];
    if (celId && celId !== activeLayerId && validLayerIds.has(celId)) onSelectCelLayer?.(celId);
  }, [activeDocumentId, activeTrackId, activeLayerId, timeline.currentFrame, timeline.cels, validLayerIds, onSelectCelLayer]);

  const scrubCleanupRef = useRef<(() => void) | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      scrubCleanupRef.current?.();
      scrubCleanupRef.current = null;
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const clientXToFrame = useCallback((clientX: number, totalFramesOverride?: number): number => {
    if (!scrubberRef.current) return 0;
    const rect = scrubberRef.current.getBoundingClientRect();
    const totalFrames = Math.max(1, totalFramesOverride ?? timelineRef.current.totalFrames);
    if (rect.width <= 0) return 0;
    const clampedX = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const ratio = clampedX / rect.width;
    return Math.max(0, Math.min(totalFrames - 1, Math.floor(ratio * totalFrames)));
  }, []);

  // Handle Scrub Click/Drag
  const handleScrub = useCallback(
    (clientX: number) => {
      if (!scrubberRef.current) return;
      const rect = scrubberRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const curr = timelineRef.current;
      const newFrame = clientXToFrame(clientX, curr.totalFrames);

      onChangeTimelineRef.current({
        ...curr,
        currentFrame: newFrame,
      });
    },
    [clientXToFrame]
  );

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setIsPlaying(false);
    setCelActionsMenu(null);
    scrubCleanupRef.current?.();
    handleScrub(e.clientX);

    const onPointerMove = (ev: PointerEvent) => handleScrub(ev.clientX);
    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (scrubCleanupRef.current === cleanup) {
        scrubCleanupRef.current = null;
      }
    };

    scrubCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  // Drag-select marquee across the cel track (works from empty track slots, Shift+Drag, or Select mode)
  const startMarqueeSelection = useCallback(
    (
      startClientX: number,
      anchorFrame: number,
      options: {
        onSimpleClick: () => void;
        additive?: boolean;
      }
    ) => {
      scrubCleanupRef.current?.();
      dragCleanupRef.current?.();

      const startX = startClientX;
      const baseSelection = options.additive ? [...selectedCelStartsRef.current] : [];
      let hasDragged = false;
      let cancelled = false;
      let latestEndFrame = anchorFrame;

      const cleanup = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (!hasDragged) {
          if (Math.abs(ev.clientX - startX) < 4) return;
          hasDragged = true;
          setIsPlaying(false);
        }
        const currFrame = clientXToFrame(ev.clientX, timelineRef.current.totalFrames);
        latestEndFrame = currFrame;
        setSelectionMarquee({ startFrame: anchorFrame, endFrame: currFrame });
      };

      const onCancel = () => {
        cancelled = true;
        cleanup();
        setSelectionMarquee(null);
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          onCancel();
        }
      };

      const onPointerUp = () => {
        cleanup();
        setSelectionMarquee(null);
        if (cancelled) return;
        if (!hasDragged) {
          options.onSimpleClick();
          return;
        }
        const hitSpans = getCelSpansInFrameRange(
          timelineRef.current,
          anchorFrame,
          latestEndFrame,
          validLayerIdsRef.current
        );
        const merged = Array.from(
          new Set([...baseSelection, ...hitSpans.map((s) => s.startFrame)])
        ).sort((a, b) => a - b);
        setSelectedCelStarts(merged);
        if (merged.length > 0) {
          selectionAnchorStartRef.current = merged[0];
        }
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKeyDown, true);
    },
    [clientXToFrame]
  );

  // Clicking empty track space scrubs playhead; dragging across empty space marquee-selects cels
  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);

    const downFrame = clientXToFrame(e.clientX, timelineRef.current.totalFrames);
    startMarqueeSelection(e.clientX, downFrame, {
      additive: e.ctrlKey || e.metaKey,
      onSimpleClick: () => {
        setSelectedCelStarts([]);
        onChangeTimelineRef.current({
          ...timelineRef.current,
          currentFrame: downFrame,
        });
      },
    });
  };

  // Drag a cel block body horizontally to rearrange drawings, or Shift/Select-mode drag to marquee-select
  const handleCelBodyPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    span: AnimationCelSpan
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);

    const startTl = timelineRef.current;
    const downFrame = clientXToFrame(e.clientX, startTl.totalFrames);

    // Ctrl/Cmd + Click: toggle this cel in multi-cel selection
    if (e.ctrlKey || e.metaKey) {
      const currentSpans = getCelSpans(startTl, validLayerIdsRef.current);
      const validSet = new Set(currentSpans.map((s) => s.startFrame));
      const existing = selectedCelStartsRef.current.filter((st) => validSet.has(st));
      const curActiveSpan = getCelSpanAtFrame(startTl, startTl.currentFrame, validLayerIdsRef.current);
      const seed =
        existing.length > 0
          ? existing
          : curActiveSpan && curActiveSpan.startFrame !== span.startFrame
            ? [curActiveSpan.startFrame]
            : [];
      const nextSet = new Set(seed);
      if (nextSet.has(span.startFrame)) {
        nextSet.delete(span.startFrame);
      } else {
        nextSet.add(span.startFrame);
      }
      const sorted = Array.from(nextSet).sort((a, b) => a - b);
      setSelectedCelStarts(sorted);
      selectionAnchorStartRef.current = span.startFrame;
      return;
    }

    // Shift + Drag/Click OR Drag-Select Mode: marquee drag-select across cels (or range select on click)
    if (e.shiftKey || isDragSelectMode) {
      const isShift = Boolean(e.shiftKey);
      startMarqueeSelection(e.clientX, downFrame, {
        onSimpleClick: () => {
          if (isShift) {
            const curSpans = getCelSpans(timelineRef.current, validLayerIdsRef.current);
            const curActive = getCelSpanAtFrame(
              timelineRef.current,
              timelineRef.current.currentFrame,
              validLayerIdsRef.current
            );
            const anchorStart =
              selectionAnchorStartRef.current ?? curActive?.startFrame ?? span.startFrame;
            const lo = Math.min(anchorStart, span.startFrame);
            const hi = Math.max(anchorStart, span.startFrame);
            const rangeStarts = curSpans
              .filter((s) => s.startFrame >= lo && s.startFrame <= hi)
              .map((s) => s.startFrame);
            setSelectedCelStarts(rangeStarts);
          } else {
            setSelectedCelStarts([span.startFrame]);
            selectionAnchorStartRef.current = span.startFrame;
            onChangeTimelineRef.current({
              ...timelineRef.current,
              currentFrame: downFrame,
            });
          }
        },
      });
      return;
    }

    scrubCleanupRef.current?.();
    dragCleanupRef.current?.();

    const startX = e.clientX;
    const grabOffset = Math.max(0, Math.min(span.duration - 1, downFrame - span.startFrame));

    let hasDragged = false;
    let cancelled = false;
    let latestPreview: TimelineData | null = null;

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!hasDragged) {
        if (Math.abs(ev.clientX - startX) < 4) return;
        hasDragged = true;
        setIsPlaying(false);
        setSelectedCelStarts([]);
      }
      if (!scrubberRef.current) return;
      const rect = scrubberRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;

      const activeTotal = (latestPreview ?? startTl).totalFrames;
      const rawFrame = Math.floor(((ev.clientX - rect.left) / rect.width) * activeTotal);
      const maxStart = Math.max(0, startTl.totalFrames - span.duration);
      const desiredStart = Math.max(0, Math.min(maxStart, rawFrame - grabOffset));

      const nextPreview = moveCelSpan(
        startTl,
        span.startFrame,
        desiredStart,
        validLayerIdsRef.current
      );
      latestPreview = nextPreview;
      setDragPreview({
        mode: 'move',
        layerId: span.layerId,
        activeStartFrame: nextPreview === startTl ? span.startFrame : nextPreview.currentFrame,
        previewTimeline: nextPreview,
      });
    };

    const onCancel = () => {
      cancelled = true;
      cleanup();
      setDragPreview(null);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onCancel();
      }
    };

    const onPointerUp = () => {
      cleanup();
      setDragPreview(null);
      if (cancelled) return;
      if (!hasDragged) {
        setSelectedCelStarts([]);
        selectionAnchorStartRef.current = span.startFrame;
        onChangeTimelineRef.current({
          ...timelineRef.current,
          currentFrame: downFrame,
        });
        return;
      }
      if (latestPreview && latestPreview !== startTl) {
        onChangeTimelineRef.current(latestPreview);
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  // Drag the right edge of a cel block to adjust its frame count (or all selected cels together!)
  const handleCelResizePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    span: AnimationCelSpan
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);

    scrubCleanupRef.current?.();
    dragCleanupRef.current?.();
    setIsPlaying(false);

    const startTl = timelineRef.current;
    const validStarts = new Set(
      getCelSpans(startTl, validLayerIdsRef.current).map((s) => s.startFrame)
    );
    const activeBatchStarts = selectedCelStartsRef.current.filter((st) => validStarts.has(st));
    const isBatchResize =
      activeBatchStarts.length > 1 && activeBatchStarts.includes(span.startFrame);

    let cancelled = false;
    let latestPreview: TimelineData | null = null;
    let latestBatchResult: BatchCelDurationResult | null = null;

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!scrubberRef.current) return;
      const rect = scrubberRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;

      const activeTotal = (latestPreview ?? startTl).totalFrames;
      const rawEndFrame = Math.round(((ev.clientX - rect.left) / rect.width) * activeTotal);
      const clampedEnd = Math.max(span.startFrame + 1, Math.min(MAX_ANIMATION_FRAMES, rawEndFrame));
      const desiredDuration = Math.max(1, clampedEnd - span.startFrame);

      if (isBatchResize) {
        const delta = desiredDuration - span.duration;
        const batchRes = adjustCelSpansDuration(
          startTl,
          activeBatchStarts,
          delta,
          validLayerIdsRef.current
        );
        latestBatchResult = batchRes;
        latestPreview = batchRes.timeline;
        setDragPreview({
          mode: 'batch-resize',
          layerId: span.layerId,
          activeStartFrame: span.startFrame,
          previewTimeline: batchRes.timeline,
          previewSelectedStarts: batchRes.selectedStartFrames,
          batchDelta: delta,
        });
        return;
      }

      const nextPreview = setCelSpanDuration(
        startTl,
        span.startFrame,
        desiredDuration,
        validLayerIdsRef.current
      );
      latestPreview = nextPreview;
      setDragPreview({
        mode: 'resize',
        layerId: span.layerId,
        activeStartFrame: span.startFrame,
        previewTimeline: nextPreview,
      });
    };

    const onCancel = () => {
      cancelled = true;
      cleanup();
      setDragPreview(null);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onCancel();
      }
    };

    const onPointerUp = () => {
      cleanup();
      setDragPreview(null);
      if (cancelled) return;
      if (isBatchResize && latestBatchResult && latestBatchResult.timeline !== startTl) {
        setSelectedCelStarts(latestBatchResult.selectedStartFrames);
        onChangeTimelineRef.current(latestBatchResult.timeline);
        return;
      }
      if (latestPreview && latestPreview !== startTl) {
        onChangeTimelineRef.current(latestPreview);
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  const handleCelContextMenu = (
    e: React.MouseEvent,
    span: AnimationCelSpan
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setIsPlaying(false);
    setShowOnionSettings(false);
    const rootRect = timelineRootRef.current?.getBoundingClientRect();
    const menuWidth = 224;
    let left = 12;
    if (rootRect) {
      const relX = e.clientX - rootRect.left;
      left = Math.max(8, Math.min(Math.max(8, rootRect.width - menuWidth - 8), Math.round(relX)));
    }
    setCelActionsMenu({
      targetFrame: activeSpan?.startFrame === span.startFrame ? timeline.currentFrame : span.startFrame,
      anchor: 'context',
      left,
    });
  };

  const handleTriggerCelAction = useCallback(
    (mode: AnimationCelInsertMode) => {
      if (!celActionsMenu) return;
      const targetFrame = celActionsMenu.targetFrame;
      setIsPlaying(false);
      setSelectedCelStarts([]);
      setCelActionsMenu(null);
      onCelAction?.(mode, targetFrame);
      celActionsTriggerRef.current?.focus();
    },
    [celActionsMenu, onCelAction]
  );

  const handleAdjustSelectedCelsDuration = useCallback((delta: number) => {
    const curr = timelineRef.current;
    const starts = selectedCelStartsRef.current;
    if (starts.length === 0) return;
    setIsPlaying(false);
    const res = adjustCelSpansDuration(curr, starts, delta, validLayerIdsRef.current);
    setSelectedCelStarts(res.selectedStartFrames);
    if (res.timeline !== curr) {
      onChangeTimelineRef.current(res.timeline);
    }
  }, []);

  const handleSetSelectedCelsDuration = useCallback((targetDuration: number) => {
    const curr = timelineRef.current;
    const starts = selectedCelStartsRef.current;
    if (starts.length === 0) return;
    setIsPlaying(false);
    const res = setCelSpansDuration(curr, starts, targetDuration, validLayerIdsRef.current);
    setSelectedCelStarts(res.selectedStartFrames);
    if (res.timeline !== curr) {
      onChangeTimelineRef.current(res.timeline);
    }
  }, []);

  const handleChangeActiveCelDuration = useCallback(
    (nextDuration: number) => {
      const curr = timelineRef.current;
      const span = getCelSpanAtFrame(curr, curr.currentFrame, validLayerIdsRef.current);
      if (!span) return;
      setIsPlaying(false);
      const next = setCelSpanDuration(curr, span.startFrame, nextDuration, validLayerIdsRef.current);
      if (next !== curr) {
        onChangeTimelineRef.current(next);
      }
    },
    []
  );

  const handleNudgeActiveCel = useCallback((direction: -1 | 1) => {
    const curr = timelineRef.current;
    setIsPlaying(false);
    const next = nudgeCelSpan(curr, curr.currentFrame, direction, validLayerIdsRef.current);
    if (next !== curr) {
      onChangeTimelineRef.current(next);
    }
  }, []);

  // Keyboard navigation shortcuts (Alt+Space anywhere, or Space when timeline has focus, avoiding canvas Space-pan collision)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e)) return;
      const target = e.target as HTMLElement | null;
      if (
        timelineRootRef.current?.closest?.('[hidden], [inert]') ||
        celActionsMenu || showOnionSettings ||
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable ||
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }

      if (e.code === 'Space') {
        if (e.repeat || e.ctrlKey || e.metaKey) return;
        const isTimelineFocused = Boolean(
          timelineRootRef.current && document.activeElement && timelineRootRef.current.contains(document.activeElement)
        );
        const altSpaceModifierBound =
          useUiStore.getState().appSettings.modifierKeys.altSpace !== 'none';
        if ((e.altKey && !altSpaceModifierBound) || isTimelineFocused) {
          e.preventDefault();
          setIsPlaying((p) => !p);
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Shift + Left/Right: Rearrange active drawing earlier/later on the timeline
      if (e.shiftKey) {
        if (e.code === 'ArrowLeft') {
          e.preventDefault();
          handleNudgeActiveCel(-1);
        } else if (e.code === 'ArrowRight') {
          e.preventDefault();
          handleNudgeActiveCel(1);
        }
        return;
      }

      if (e.key === 'Escape' && selectedCelStartsRef.current.length > 0 && !celActionsMenu) {
        e.preventDefault();
        setSelectedCelStarts([]);
        return;
      }

      if (e.code === 'Home' || e.code === 'End') {
        e.preventDefault();
        onChangeTimeline({
          ...timeline,
          currentFrame: e.code === 'Home' ? 0 : timeline.totalFrames - 1,
        });
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        onChangeTimeline({
          ...timeline,
          currentFrame: Math.max(0, timeline.currentFrame - 1),
        });
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        onChangeTimeline({
          ...timeline,
          currentFrame: Math.min(timeline.totalFrames - 1, timeline.currentFrame + 1),
        });
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [timeline, onChangeTimeline, handleNudgeActiveCel, celActionsMenu, showOnionSettings]);

  const output = planExport(fullTimeline, dimensions, exportFormat, exportEdge, exportFps);
  const needsEncoder = hasFfmpeg === false && (exportFormat === 'mp4' || exportFormat === 'webm')
    && !recordingType(exportFormat);
  const oversizedGif = exportFormat === 'gif' && gifTooLarge(output);

  const handleExport = async () => {
    setExportError('');
    setIsExporting(true);
    setExportProgress(t('Encoding frames...'));

    try {
      const onProgress = (current: number, total: number) => {
        setExportProgress(t('Rendering {current}/{total}...', { current, total }));
      };

      const { size, fps } = output;
      if ((exportFormat === 'mp4' || exportFormat === 'webm') && hasFfmpeg) {
        if (!activeDocumentId) throw new Error('Missing document');
        const saved = await saveNativeMovie(
          activeDocumentId, fullTimeline, exportFormat, size, fps, t('Save Animation As'), onProgress
        );
        if (saved) setShowExportModal(false);
        return;
      }

      const resize = exportEdge ? size : undefined;
      let blob: Blob;
      let filename = `animation_${Date.now()}_${fps}fps`;

      if (exportFormat === 'gif') {
        blob = await exportAnimationToGif(fullTimeline, layers, size, onProgress, activeDocumentId, fps);
        filename += '.gif';
      } else if (exportFormat === 'apng') {
        blob = await exportAnimationToApng(fullTimeline, layers, size, onProgress, activeDocumentId, fps, resize);
        filename += '.png';
      } else if (exportFormat === 'webm' || exportFormat === 'mp4') {
        blob = await exportAnimationToVideo(fullTimeline, layers, size, onProgress, activeDocumentId, exportFormat, fps);
        filename += exportFormat === 'mp4' ? '.mp4' : '.webm';
      } else {
        blob = await exportAnimationToPngZip(fullTimeline, layers, size, onProgress, activeDocumentId, fps, resize);
        filename += '.zip';
      }

      const saveRes = await saveAnimationBlob(blob, filename);
      if (saveRes.canceled) {
        return;
      }
      setShowExportModal(false);
    } catch (err) {
      setExportError(output.video
        ? t('Video export failed. Check the destination and FFmpeg codecs, or try another format.')
        : t('Export failed. Check the destination or try a smaller output size.'));
      console.error('[Animation Export Failed]:', err);
    } finally {
      setIsExporting(false);
      setExportProgress('');
    }
  };

  const tracks = listAnimationTracks(displayTimeline === timeline ? fullTimeline : putTrackView(fullTimeline, activeTrackId, displayTimeline));
  const hasTracks = tracks.length > 1;
  const rows = [...tracks].reverse();
  const trackLabel = (name: string | undefined) => name || t('Track {n}', { n: 1 });

  const activateTrack = (trackId: string, frame?: number) => {
    const full = fullTimelineRef.current;
    const at = frame ?? full.currentFrame;
    setSelectedCelStarts([]);
    setCelActionsMenu(null);
    commitTimelineRef.current({ ...setActiveTrack(full, trackId), currentFrame: at });
    const celId = trackView(full, trackId).cels[at];
    if (celId && validLayerIdsRef.current.has(celId)) onSelectCelLayer?.(celId);
  };

  const addTrack = () => {
    const full = fullTimelineRef.current;
    const added = addAnimationTrack(full, t('Track {n}', { n: listAnimationTracks(full).length + 1 }));
    if (!added) {
      uiStoreActions.showToast(t('A timeline holds up to {max} tracks', { max: MAX_ANIMATION_TRACKS }));
      return;
    }
    setIsPlaying(false);
    setSelectedCelStarts([]);
    commitTimelineRef.current(setActiveTrack(added.timeline, added.trackId), t('Add Track'));
  };

  const removeTrack = async (trackId: string) => {
    const track = listAnimationTracks(fullTimelineRef.current).find((item) => item.id === trackId);
    if (!track || trackId === MAIN_TRACK_ID) return;
    setIsPlaying(false);
    const askedIn = useDocumentStore.getState().activeDocumentId;
    const drawings = new Set(Object.values(track.cels).filter((id) => validLayerIdsRef.current.has(id))).size;
    if (drawings > 0 && !(await uiStoreActions.confirmDialog({
      variant: 'danger',
      title: t('Delete Track'),
      message: t('Delete "{name}" and its drawings ({count})?', { name: trackLabel(track.name), count: drawings }),
      confirmLabel: t('Delete'),
      cancelLabel: t('Cancel'),
    }))) return;
    // Track IDs repeat between documents, so an answer for one must not delete in another.
    if (useDocumentStore.getState().activeDocumentId !== askedIn) return;
    const removed = deleteAnimationTrack(fullTimelineRef.current, trackId);
    if (!removed) return;
    setSelectedCelStarts([]);
    commitTimelineRef.current(removed.timeline, t('Delete Track'));
  };

  const rowHandlersRef = useRef<CelBlockHandlers & TrackNameHandlers & {
    onRowPointerDown(event: React.PointerEvent<HTMLDivElement>, trackId: string): void;
    onChooseDrawing(frame: number): void;
    onAddDrawing(): void;
  }>(null!);
  rowHandlersRef.current = {
    onChooseDrawing: (frame) => {
      setIsPlaying(false);
      setSelectedCelStarts([]);
      onChangeTimeline({ ...timelineRef.current, currentFrame: frame, isPlaying: false });
    },
    onAddDrawing: () => onAddCel(timelineRef.current.currentFrame),
    onBodyPointerDown: handleCelBodyPointerDown,
    onContextMenu: handleCelContextMenu,
    onResizePointerDown: handleCelResizePointerDown,
    onRowPointerDown: (event, trackId) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      activateTrack(trackId, clientXToFrame(event.clientX));
    },
    onActivate: activateTrack,
    onStartRename: (trackId, name) => setRenaming({ trackId, draft: name }),
    onRenameDraft: (draft) => setRenaming((current) => current && { ...current, draft }),
    onFinishRename: (commit) => {
      setRenaming(null);
      const name = renaming?.draft.trim();
      if (!commit || !renaming || !name) return;
      const full = fullTimelineRef.current;
      const track = listAnimationTracks(full).find((item) => item.id === renaming.trackId);
      if (track && name !== trackLabel(track.name)) {
        commitTimelineRef.current(updateAnimationTrack(full, track.id, { name }), t('Rename Track'));
      }
    },
    onToggleHidden: (trackId) => {
      const full = fullTimelineRef.current;
      const track = listAnimationTracks(full).find((item) => item.id === trackId);
      if (!track) return;
      commitTimelineRef.current(
        updateAnimationTrack(full, trackId, { hidden: !track.hidden }),
        track.hidden ? t('Show Track') : t('Hide Track')
      );
    },
    onDelete: (trackId) => void removeTrack(trackId),
  };
  const [rowHandlers] = useState(() => {
    const call = <K extends keyof typeof rowHandlersRef.current>(key: K) =>
      ((...args: unknown[]) => (rowHandlersRef.current[key] as (...a: unknown[]) => void)(...args)) as
        (typeof rowHandlersRef.current)[K];
    return {
      onChooseDrawing: call('onChooseDrawing'),
      onAddDrawing: call('onAddDrawing'),
      onBodyPointerDown: call('onBodyPointerDown'),
      onContextMenu: call('onContextMenu'),
      onResizePointerDown: call('onResizePointerDown'),
      onRowPointerDown: call('onRowPointerDown'),
      onActivate: call('onActivate'),
      onStartRename: call('onStartRename'),
      onRenameDraft: call('onRenameDraft'),
      onFinishRename: call('onFinishRename'),
      onToggleHidden: call('onToggleHidden'),
      onDelete: call('onDelete'),
    };
  });
  const celHandlers: CelBlockHandlers = rowHandlers;

  const addTrackButton = (
    <button
      type="button"
      data-testid="animation-add-track"
      onClick={addTrack}
      aria-label={t('Add Track')}
      title={t('Add Track')}
      className="p-1 rounded-ui-sm bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
    >
      <ListPlus className="w-3.5 h-3.5" />
    </button>
  );

  const currentCelId = displayTimeline.cels[displayTimeline.currentFrame];
  const currentCelLayer = currentCelId ? layersById.get(currentCelId) : null;
  const draggedSpan = dragPreview
    ? celSpans.find(
        (s) =>
          s.layerId === dragPreview.layerId && s.startFrame === dragPreview.activeStartFrame
      ) ?? null
    : null;

  const canDecreaseSelectedCels = selectedSpans.some((s) => s.duration > 1);

  const renderCelActionsMenuItems = () => {
    if (!menuAvailability) return null;
    const menuRowCls =
      'w-full px-3 py-1.5 text-left text-[11px] font-medium transition-colors text-ui-primary hover:bg-ui-control-hover disabled:text-ui-muted disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed cursor-pointer';
    return (
      <>
        <button
          type="button"
          data-testid="animation-cel-action-add-after"
          disabled={!menuAvailability.canAddAfter}
          onClick={() => handleTriggerCelAction('add-after')}
          className={menuRowCls}
        >
          {t('Add after')}
        </button>
        <button
          type="button"
          data-testid="animation-cel-action-add-split-halfway"
          disabled={!menuAvailability.canSplitHalfway}
          onClick={() => handleTriggerCelAction('add-split-halfway')}
          className={menuRowCls}
        >
          {t('Add split halfway')}
        </button>
        <button
          type="button"
          data-testid="animation-cel-action-add-split-current"
          disabled={!menuAvailability.canSplitAtCurrentFrame}
          onClick={() => handleTriggerCelAction('add-split-current')}
          className={menuRowCls}
        >
          {t('Add split at current frame')}
        </button>
        <div className="my-0.5 border-t border-ui-subtle" />
        <button
          type="button"
          data-testid="animation-cel-action-duplicate-after"
          disabled={!menuAvailability.canDuplicateAfter}
          onClick={() => handleTriggerCelAction('duplicate-after')}
          className={menuRowCls}
        >
          {t('Duplicate after')}
        </button>
        <button
          type="button"
          data-testid="animation-cel-action-duplicate-split-halfway"
          disabled={!menuAvailability.canDuplicateSplitHalfway}
          onClick={() => handleTriggerCelAction('duplicate-split-halfway')}
          className={menuRowCls}
        >
          {t('Duplicate split halfway')}
        </button>
        <button
          type="button"
          data-testid="animation-cel-action-duplicate-split-current"
          disabled={!menuAvailability.canDuplicateSplitAtCurrentFrame}
          onClick={() => handleTriggerCelAction('duplicate-split-current')}
          className={menuRowCls}
        >
          {t('Duplicate split at current frame')}
        </button>
      </>
    );
  };

  return (
    <div
      ref={timelineRootRef}
      data-testid="animation-timeline"
      role="region"
      aria-label={t('Animation timeline')}
      tabIndex={-1}
      onKeyDown={(e) => {
        // A popover owns keyboard navigation, not the canvas Tab and Space shortcuts.
        if ((celActionsMenu || showOnionSettings) && (e.key === 'Tab' || e.code === 'Space')) {
          e.stopPropagation();
        }
      }}
      className="@container/timeline relative min-w-0 bg-ui-panel border-t border-ui-default flex flex-col select-none text-xs text-ui-primary"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-0.5 gap-y-1 px-1 py-1.5 @[600px]/timeline:gap-x-1 @[600px]/timeline:px-1.5 border-b border-ui-subtle bg-ui-header whitespace-nowrap">
        <SegmentedControl
          aria-label={t('Timeline view')}
          selectionRole="button"
          size="sm"
          accentActive
          value={view}
          onChange={(next) => {
            setView(next);
            setCompact(false);
            setIsDragSelectMode(false);
            setSelectedCelStarts([]);
          }}
          className="timeline-views shrink-0"
          options={[
            {
              value: 'timing', label: t('Timing'), title: t('Timing'),
              icon: <ChartNoAxesGantt className="w-3.5 h-3.5" />,
              'aria-label': t('Timing'), 'data-testid': 'animation-view-timing',
            },
            {
              value: 'drawings', label: t('Drawings'), title: t('Drawings'),
              icon: <GalleryHorizontal className="w-3.5 h-3.5" />,
              'aria-label': t('Drawings'), 'data-testid': 'animation-view-drawings',
            },
          ]}
        />

        {/* Playback Transport */}
        <div className="flex flex-wrap items-center @[600px]/timeline:gap-0.5">
          <button
            type="button"
            onClick={() => onChangeTimeline({ ...timeline, currentFrame: 0 })}
            className="p-1 hover:bg-ui-control-hover rounded-ui-xs text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer"
            title={t('First Frame (Home)')}
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() =>
              onChangeTimeline({
                ...timeline,
                currentFrame: Math.max(0, timeline.currentFrame - 1),
              })
            }
            className="p-1 hover:bg-ui-control-hover rounded-ui-xs text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer"
            title={t('Previous Frame (Left Arrow)')}
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setIsPlaying(!isPlaying)}
            aria-label={isPlaying ? t('Pause') : t('Play')}
            className={`h-6 px-1 @[600px]/timeline:px-2 rounded-ui-sm font-medium flex items-center gap-1 transition-colors cursor-pointer ${
              isPlaying
                ? 'bg-ui-control-active text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-accent text-ui-accent-contrast hover:opacity-90'
            }`}
            title={t('Play / Pause (Alt+Space)')}
          >
            {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span className="hidden @[880px]/timeline:inline text-[11px]">{isPlaying ? t('Pause') : t('Play')}</span>
          </button>
          <button
            type="button"
            onClick={() =>
              onChangeTimeline({
                ...timeline,
                currentFrame: Math.min(timeline.totalFrames - 1, timeline.currentFrame + 1),
              })
            }
            className="p-1 hover:bg-ui-control-hover rounded-ui-xs text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer"
            title={t('Next Frame (Right Arrow)')}
          >
            <ChevronRight className="w-4 h-4" />
          </button>

          {/* Loop Toggle */}
          <button
            type="button"
            onClick={() => onChangeTimeline({ ...timeline, loop: !timeline.loop })}
            aria-label={t('Loop Playback')}
            aria-pressed={timeline.loop}
            className={`p-1 mr-1 rounded-ui-sm transition-colors cursor-pointer ${
              timeline.loop
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={t('Loop Playback')}
          >
            <Repeat2 className="w-4 h-4" />
          </button>

          <div className="flex items-center gap-1 text-[11px] tabular-nums font-ui-mono">
            <output aria-label={t('Current frame')} aria-live="off" className="text-ui-accent">
              {String(displayTimeline.currentFrame + 1).padStart(3, '0')}
            </output>
            <span aria-hidden="true" className="text-ui-muted">/</span>
            <PrecisionNumberInput
              aria-label={t('Total frames')}
              title={t('Total frames')}
              value={timeline.totalFrames}
              min={2}
              max={MAX_ANIMATION_FRAMES}
              size="xs"
              className="w-12"
              onChange={(totalFrames) => onChangeTimeline({
                ...timeline,
                totalFrames,
                currentFrame: Math.min(timeline.currentFrame, totalFrames - 1),
              })}
            />
            <select
              aria-label={t('Frame rate')}
              value={timeline.fps}
              onChange={(e) =>
                onChangeTimeline({
                  ...timeline,
                  fps: parseInt(e.target.value, 10),
                })
              }
              className="h-5 rounded-ui-sm bg-ui-input text-ui-primary text-[11px] cursor-pointer"
            >
              {[6, 8, 12, 16, 24, 30, 60].map((rate) => (
                <option key={rate} value={rate} className="bg-ui-elevated text-ui-primary">
                  {rate} fps
                </option>
              ))}
            </select>
          </div>

        </div>

        {/* Cel & Onion Skin Tools */}
        <div className="flex flex-wrap items-center @[600px]/timeline:gap-1 ml-auto">
          {/* Add Cel at Playhead + Split/Duplicate Cel Actions Split Button */}
          <div ref={celActionsWrapRef} className="@[660px]/timeline:relative flex items-center">
            <button
              type="button"
              data-testid="animation-add-cel-btn"
              aria-label={t('Add Cel at Playhead')}
              onClick={() => {
                setIsPlaying(false);
                setCelActionsMenu(null);
                setSelectedCelStarts([]);
                onAddCel(timeline.currentFrame);
              }}
              className="h-6 px-1.5 bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-primary rounded-l-ui-sm text-[11px] font-medium transition-colors cursor-pointer"
              title={t('Add Cel at Playhead (Alt+C)')}
            >
              <Plus className="w-3.5 h-3.5 @[680px]/timeline:hidden" />
              <span className="hidden @[680px]/timeline:inline">{t('+ Add Cel')}</span>
            </button>
            <button
              type="button"
              data-testid="animation-cel-actions-btn"
              ref={celActionsTriggerRef}
              disabled={!onCelAction || !activeSpan}
              onClick={() => {
                setIsPlaying(false);
                setShowOnionSettings(false);
                setCelActionsMenu((prev) =>
                  prev?.anchor === 'header'
                    ? null
                    : { targetFrame: timeline.currentFrame, anchor: 'header' }
                );
              }}
              aria-expanded={celActionsMenu?.anchor === 'header'}
              aria-label={t('Split / Duplicate Cel')}
              className={`h-6 px-1 rounded-r-ui-sm border border-l-0 border-ui-subtle transition-colors cursor-pointer disabled:cursor-default disabled:opacity-40 flex items-center justify-center ${
                celActionsMenu?.anchor === 'header'
                  ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent-border'
                  : 'bg-ui-control text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={t('Split / Duplicate Cel')}
            >
              <ChevronDown
                className={`w-3 h-3 transition-transform ${
                  celActionsMenu?.anchor === 'header' ? 'rotate-180' : ''
                }`}
              />
            </button>

            {celActionsMenu?.anchor === 'header' && (
              <div
                ref={celActionsMenuRef}
                data-testid="animation-cel-actions-menu"
                data-native-occluder="true"
                role="group"
                aria-label={t('Split / Duplicate Cel')}
                className="absolute bottom-full mb-1 right-0 w-60 max-w-[98cqw] max-h-[40vh] overflow-auto whitespace-normal bg-ui-elevated border border-ui-default rounded-ui-md py-1 shadow-ui-popover z-50 flex flex-col"
              >
                {renderCelActionsMenuItems()}
              </div>
            )}
          </div>

          {!hasTracks && addTrackButton}

          {/* Drag-Select Cels Mode Toggle */}
          <button
            type="button"
            data-testid="animation-drag-select-toggle"
            hidden={view === 'drawings' || compact}
            aria-label={t('Select')}
            aria-pressed={isDragSelectMode}
            onClick={() => setIsDragSelectMode((v) => !v)}
            className={`p-1 rounded-ui-sm text-[11px] flex items-center gap-1 transition-colors cursor-pointer ${
              isDragSelectMode
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={t('Drag-Select Cels (or Shift+Drag across cels to batch-adjust frames)')}
          >
            <BoxSelect className="w-3.5 h-3.5" />
            <span className="hidden @[1040px]/timeline:inline">{t('Select')}</span>
          </button>

          {/* Delete Cel Button */}
          {currentCelId && (
            <button
              type="button"
              onClick={() => onDeleteCel(timeline.currentFrame)}
              className="p-1 hover:bg-ui-danger/15 text-ui-icon-muted hover:text-ui-danger rounded-ui-xs transition-colors cursor-pointer"
              title={t('Delete Cel from Current Frame')}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}

          {/* Onion Skin Direct Toggle + Quick Settings Popover */}
          <div ref={onionSettingsRef} className="@[580px]/timeline:relative flex items-center">
            <button
              type="button"
              data-testid="animation-onion-skin-toggle"
              aria-label={t('Onion Skin')}
              onClick={() =>
                onChangeTimeline({
                  ...timeline,
                  onionSkin: {
                    ...timeline.onionSkin,
                    enabled: !timeline.onionSkin.enabled,
                  },
                })
              }
              aria-pressed={timeline.onionSkin.enabled}
              className={`flex items-center gap-1 px-1.5 h-6 rounded-l-ui-sm text-[11px] transition-colors cursor-pointer ${
                timeline.onionSkin.enabled
                  ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                  : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={
                timeline.onionSkin.enabled
                  ? t('Disable Onion Skinning')
                  : t('Enable Onion Skinning')
              }
            >
              <Layers className="w-3.5 h-3.5" />
              <span className="hidden @[800px]/timeline:inline">{t('Onion Skin')}</span>
            </button>
            <button
              type="button"
              data-testid="animation-onion-skin-settings-btn"
              ref={onionTriggerRef}
              onClick={() => setShowOnionSettings((v) => !v)}
              aria-expanded={showOnionSettings}
              aria-label={t('Configure Colored Onion Skinning')}
              className={`px-1 h-6 rounded-r-ui-sm border-l-0 text-[11px] transition-colors cursor-pointer flex items-center justify-center ${
                timeline.onionSkin.enabled
                  ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border hover:bg-ui-accent/20'
                  : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={t('Configure Colored Onion Skinning')}
            >
              <ChevronDown
                className={`w-3 h-3 transition-transform ${showOnionSettings ? 'rotate-180' : ''}`}
              />
            </button>

            {showOnionSettings && (
              <div
                data-testid="animation-onion-skin-popover"
                data-native-occluder="true"
                className="absolute bottom-full mb-1 right-0 bg-ui-elevated border border-ui-default rounded-ui-md p-3 shadow-ui-popover z-50 flex flex-col space-y-2.5 w-64 max-w-[98cqw] max-h-[44vh] overflow-auto whitespace-normal"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-ui-primary text-xs">{t('Onion Skin')}</span>
                  <label className="flex items-center space-x-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={timeline.onionSkin.enabled}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            enabled: e.target.checked,
                          },
                        })
                      }
                    />
                    <span className="text-[10px] text-ui-muted">{t('Enabled')}</span>
                  </label>
                </div>

                {/* Prior Frames Settings */}
                <div className="flex items-center justify-between text-[11px] text-ui-secondary">
                  <span className="tabular-nums">
                    {t('Prior Frames ({count})', { count: timeline.onionSkin.prevFrames })}
                  </span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="color"
                      aria-label={t('Previous frame tint')}
                      value={timeline.onionSkin.prevTint}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            prevTint: e.target.value,
                          },
                        })
                      }
                      className="w-5 h-5 rounded-ui-xs cursor-pointer border-0 bg-transparent"
                    />
                    <input
                      type="range"
                      aria-label={t('Prior Frames ({count})', { count: timeline.onionSkin.prevFrames })}
                      min="0"
                      max="5"
                      value={timeline.onionSkin.prevFrames}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            prevFrames: parseInt(e.target.value, 10),
                          },
                        })
                      }
                      className="w-16"
                    />
                  </div>
                </div>

                {/* Next Frames Settings */}
                <div className="flex items-center justify-between text-[11px] text-ui-secondary">
                  <span className="tabular-nums">
                    {t('Next Frames ({count})', { count: timeline.onionSkin.nextFrames })}
                  </span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="color"
                      aria-label={t('Next frame tint')}
                      value={timeline.onionSkin.nextTint}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            nextTint: e.target.value,
                          },
                        })
                      }
                      className="w-5 h-5 rounded-ui-xs cursor-pointer border-0 bg-transparent"
                    />
                    <input
                      type="range"
                      aria-label={t('Next Frames ({count})', { count: timeline.onionSkin.nextFrames })}
                      min="0"
                      max="5"
                      value={timeline.onionSkin.nextFrames}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            nextFrames: parseInt(e.target.value, 10),
                          },
                        })
                      }
                      className="w-16"
                    />
                  </div>
                </div>

                {/* Base Opacity */}
                <div className="flex items-center justify-between text-[11px] text-ui-secondary">
                  <span>{t('Opacity')}</span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="range"
                      aria-label={t('Opacity')}
                      min="0.1"
                      max="0.8"
                      step="0.05"
                      value={timeline.onionSkin.opacity}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            opacity: parseFloat(e.target.value),
                          },
                        })
                      }
                      className="w-24"
                    />
                    <span className="font-ui-mono tabular-nums text-[10px] w-7 text-right text-ui-muted">
                      {Math.round(timeline.onionSkin.opacity * 100)}%
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setIsPlaying(false);
              setHasFfmpeg(null);
              setExportError('');
              setShowExportModal(true);
            }}
            data-testid="animation-export-open"
            aria-label={t('Export Animation')}
            className="flex h-6 items-center gap-1 px-1.5 hover:bg-ui-control-hover text-ui-primary rounded-ui-sm text-[11px] font-medium transition-colors cursor-pointer"
            title={t('Export Animation')}
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden @[880px]/timeline:inline">{t('Export')}</span>
          </button>

          <button
            type="button"
            data-testid="animation-toggle-compact"
            title={compact ? t('Expand timeline') : t('Collapse timeline')}
            aria-label={compact ? t('Expand timeline') : t('Collapse timeline')}
            aria-expanded={!compact}
            onClick={() => {
              setCelActionsMenu(null);
              setShowOnionSettings(false);
              setCompact(!compact);
            }}
            className="p-1 rounded-ui-xs text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
          >
            {compact ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          {/* Close Timeline */}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="p-1 text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover rounded-ui-xs transition-colors cursor-pointer"
              title={t('Close Timeline Dock')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Both views keep a frame-accurate ruler and share the same exposure controls. */}
      {!compact && (
      <div className="px-2 py-1.5 flex flex-col gap-1 bg-ui-void">
        <div className={hasTracks ? 'flex min-w-0 max-h-[30vh] overflow-y-auto' : undefined}>
        {hasTracks && (
          <div data-testid="animation-track-list" className="shrink-0 h-max w-36 @[600px]/timeline:w-44 flex flex-col rounded-ui-xs border border-ui-subtle bg-ui-header">
            <div className="h-5 flex items-center justify-end px-1">{addTrackButton}</div>
            {rows.map((track) => (
              <TrackName
                key={track.id}
                trackId={track.id}
                name={trackLabel(track.name)}
                draft={renaming?.trackId === track.id ? renaming.draft : null}
                active={track.id === activeTrackId}
                tall={track.id === activeTrackId && view === 'timing'}
                hidden={track.hidden}
                canDelete={track.id !== MAIN_TRACK_ID}
                handlers={rowHandlers}
              />
            ))}
          </div>
        )}
        <div className="flex-1 min-w-0 h-max overflow-x-auto overscroll-contain rounded-ui-xs border border-ui-subtle bg-ui-input">
          <div
            ref={scrubberRef}
            style={{
              minWidth: `${displayTimeline.totalFrames * 30}px`,
              width: '100%',
            }}
            className="relative overflow-hidden flex flex-col"
          >
            {/* Top Frame Tick Ruler (always scrubs playhead) */}
            <div
              data-testid="animation-frame-ruler"
              role="slider"
              aria-label={t('Current frame')}
              tabIndex={0}
              aria-valuemin={1}
              aria-valuemax={displayTimeline.totalFrames}
              aria-valuenow={displayTimeline.currentFrame + 1}
              onPointerDown={handleRulerPointerDown}
              className="relative h-5 touch-none border-b border-ui-subtle bg-ui-header flex items-center shrink-0 cursor-pointer"
            >
              <RulerCells totalFrames={displayTimeline.totalFrames} fps={displayTimeline.fps} />
            </div>

            {/* One row per track, the top one first. The active one is the full editor. */}
            {rows.map((track) => (track.id === activeTrackId && view === 'timing') || (!hasTracks) ? (
            <div
              key={track.id}
              data-testid="animation-cel-track"
              hidden={view !== 'timing'}
              onPointerDown={handleTrackPointerDown}
              className={`relative h-14 flex items-center shrink-0 touch-none ${
                isDragSelectMode ? 'cursor-crosshair' : 'cursor-pointer'
              }`}
            >
              <FrameGrid totalFrames={displayTimeline.totalFrames} />
              <CurrentFrameCell playhead={playhead} totalFrames={displayTimeline.totalFrames} />

              {/* Contiguous Cel Span Blocks (draggable to rearrange, right-edge resizable, Shift/Select-mode drag-selectable, right-click to split/duplicate) */}
              {celSpans.map((span) => {
                const isSelectedSpan = selectedStartSet.has(span.startFrame);
                return (
                  <CelBlock
                    key={`${span.layerId}-${span.startFrame}`}
                    span={span}
                    layer={layersById.get(span.layerId)}
                    totalFrames={displayTimeline.totalFrames}
                    playhead={playhead}
                    isSelected={isSelectedSpan}
                    isBeingDragged={
                      dragPreview !== null &&
                      ((dragPreview.mode === 'batch-resize' && isSelectedSpan) ||
                        (dragPreview.layerId === span.layerId && span.startFrame === dragPreview.activeStartFrame))
                    }
                    isDragSelectMode={isDragSelectMode}
                    batchSize={isMultiSelected && isSelectedSpan ? selectedSpans.length : 0}
                    handlers={celHandlers}
                  />
                );
              })}

              {/* Live Marquee Drag-Selection Band */}
              {selectionMarquee && (() => {
                const lo = Math.min(selectionMarquee.startFrame, selectionMarquee.endFrame);
                const hi = Math.max(selectionMarquee.startFrame, selectionMarquee.endFrame);
                return (
                  <div
                    data-testid="animation-cel-marquee"
                    className="absolute top-0.5 bottom-0.5 z-20 pointer-events-none rounded-ui-xs border border-ui-accent bg-ui-accent/20"
                    style={{
                      left: `${(lo / displayTimeline.totalFrames) * 100}%`,
                      width: `${((hi - lo + 1) / displayTimeline.totalFrames) * 100}%`,
                    }}
                  />
                );
              })()}
            </div>
            ) : (
              <CompactTrackRow
                key={track.id}
                trackId={track.id}
                cels={track.cels}
                totalFrames={displayTimeline.totalFrames}
                validLayerIds={validLayerIds}
                layersById={layersById}
                playhead={playhead}
                hidden={track.hidden}
                onPointerDown={rowHandlers.onRowPointerDown}
              />
            ))}

            {/* Scrub Playhead Line */}
            <div
              ref={playheadRef}
              className="absolute top-0 bottom-0 pointer-events-none z-30 flex flex-col items-center"
              style={{
                left: `${((displayTimeline.currentFrame + 0.5) / displayTimeline.totalFrames) * 100}%`,
                transform: 'translateX(-50%)',
              }}
            >
              <div className="h-5 min-w-[26px] px-1 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[11px] font-bold leading-5 text-center tabular-nums">
                {displayTimeline.currentFrame + 1}
              </div>
              <div className="w-px flex-1 bg-ui-accent" />
            </div>
          </div>
        </div>
        </div>

        {view === 'drawings' && (
          <AnimationDrawingStrip
            spans={celSpans}
            layersById={layersById}
            activeStart={activeSpan?.startFrame}
            onChoose={rowHandlers.onChooseDrawing}
            onContextMenu={rowHandlers.onContextMenu}
            onAdd={rowHandlers.onAddDrawing}
          />
        )}

        {/* Right-click Cel Context Menu (Split / Duplicate) */}
        {celActionsMenu?.anchor === 'context' && (
          <div
            ref={celActionsMenuRef}
            data-testid="animation-cel-actions-menu"
            data-native-occluder="true"
            role="group"
            aria-label={t('Split / Duplicate Cel')}
            style={{ left: `${celActionsMenu.left ?? 12}px` }}
            className="absolute bottom-[94px] w-56 max-w-[96cqw] max-h-[45vh] overflow-auto bg-ui-elevated border border-ui-default rounded-ui-md py-1 shadow-ui-popover z-50 flex flex-col"
          >
            {renderCelActionsMenuItems()}
          </div>
        )}

        {/* Cel Info, Frame Count & Rearrangement Bar (switches to Batch Frame Control when multiple cels are selected) */}
        <div className="flex items-center justify-between gap-2 text-[11px] text-ui-secondary px-1 h-6">
          <div className="flex items-center gap-2 min-w-0 overflow-x-auto whitespace-nowrap">
            {isMultiSelected ? (
              <>
                <span
                  data-testid="animation-multi-cel-badge"
                  className="px-1.5 py-0.5 rounded-ui-xs bg-ui-accent-subtle text-ui-accent border border-ui-accent-border font-medium font-ui-mono tabular-nums"
                >
                  {t('{count} cels selected', { count: selectedSpans.length })}
                </span>

                {/* Batch Simultaneous Frame Count Control */}
                <div
                  data-testid="animation-batch-duration-control"
                  className="flex items-center gap-0.5 bg-ui-input border border-ui-accent-border rounded-ui-sm px-1 py-0.5"
                >
                  <span className="text-[10px] text-ui-muted px-1">{t('Frames')}</span>
                  <button
                    type="button"
                    data-testid="animation-batch-duration-dec"
                    disabled={!canDecreaseSelectedCels}
                    onClick={() => handleAdjustSelectedCelsDuration(-1)}
                    className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                    title={t('Remove 1 frame from all selected cels')}
                  >
                    <Minus className="w-2.5 h-2.5" />
                  </button>
                  <input
                    type="number"
                    data-testid="animation-batch-duration-input"
                    aria-label={t('Selected Cels Frame Count')}
                    placeholder="—"
                    min={1}
                    max={MAX_ANIMATION_FRAMES}
                    value={batchDurationDraft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setBatchDurationDraft(raw);
                      const parsed = parseInt(raw, 10);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        handleSetSelectedCelsDuration(parsed);
                      }
                    }}
                    onBlur={() => {
                      const parsed = parseInt(batchDurationDraft, 10);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        handleSetSelectedCelsDuration(parsed);
                      }
                    }}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (isImeComposing(e)) return;
                      if (e.key === 'Enter') {
                        const parsed = parseInt(batchDurationDraft, 10);
                        if (Number.isFinite(parsed) && parsed >= 1) {
                          handleSetSelectedCelsDuration(parsed);
                        }
                        (e.currentTarget as HTMLInputElement).blur();
                      }
                    }}
                    className="w-8 bg-transparent font-ui-mono tabular-nums text-[10px] text-ui-primary text-center outline-none"
                  />
                  <span className="text-[9px] font-ui-mono text-ui-muted pr-0.5">f</span>
                  <button
                    type="button"
                    data-testid="animation-batch-duration-inc"
                    onClick={() => handleAdjustSelectedCelsDuration(1)}
                    className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                    title={t('Add 1 frame to all selected cels')}
                  >
                    <Plus className="w-2.5 h-2.5" />
                  </button>
                </div>

                <button
                  type="button"
                  data-testid="animation-clear-selection-btn"
                  onClick={() => setSelectedCelStarts([])}
                  className="px-1.5 py-0.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer"
                  title={t('Clear Cel Selection (Esc)')}
                >
                  {t('Clear')}
                </button>
              </>
            ) : (
              <>
                <span className="min-w-0 truncate" title={currentCelLayer?.name}>
                  <span className="hidden @[700px]/timeline:inline">{t('Active Cel:')}{' '}</span>
                  {currentCelLayer ? (
                    <span className="text-ui-accent font-medium">
                      {currentCelLayer.name}
                    </span>
                  ) : (
                    <span className="text-ui-muted italic">
                      {t('None (Drawing creates new frame cel)')}
                    </span>
                  )}
                </span>

                {activeSpan && (
                  <>
                    <span className="text-[10px] font-ui-mono tabular-nums text-ui-secondary">
                      {activeSpan.duration > 1
                        ? `F${activeSpan.startFrame + 1}–F${activeSpan.startFrame + activeSpan.duration}`
                        : `F${activeSpan.startFrame + 1}`}
                    </span>

                    {/* Per-Cel Frame Count Control */}
                    <div
                      data-testid="animation-cel-duration-control"
                      className="flex items-center gap-0.5 bg-ui-input border border-ui-subtle rounded-ui-sm px-1 py-0.5"
                    >
                      <span className="text-[10px] text-ui-muted px-1">{t('Frames')}</span>
                      <button
                        type="button"
                        data-testid="animation-cel-duration-dec"
                        disabled={activeSpan.duration <= 1}
                        onClick={() => handleChangeActiveCelDuration(activeSpan.duration - 1)}
                        className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={t('Decrease cel frame count (-1 frame)')}
                      >
                        <Minus className="w-2.5 h-2.5" />
                      </button>
                      <input
                        type="number"
                        data-testid="animation-cel-duration-input"
                        aria-label={t('Cel Frame Count')}
                        min={1}
                        max={MAX_ANIMATION_FRAMES}
                        value={durationDraft}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setDurationDraft(raw);
                          const parsed = parseInt(raw, 10);
                          if (Number.isFinite(parsed) && parsed >= 1) {
                            handleChangeActiveCelDuration(parsed);
                          }
                        }}
                        onBlur={() => {
                          const parsed = parseInt(durationDraft, 10);
                          if (Number.isFinite(parsed) && parsed >= 1) {
                            handleChangeActiveCelDuration(parsed);
                          } else {
                            setDurationDraft(String(activeSpan.duration));
                          }
                        }}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (isImeComposing(e)) return;
                          if (e.key === 'Enter') {
                            const parsed = parseInt(durationDraft, 10);
                            if (Number.isFinite(parsed) && parsed >= 1) {
                              handleChangeActiveCelDuration(parsed);
                            } else {
                              setDurationDraft(String(activeSpan.duration));
                            }
                            (e.currentTarget as HTMLInputElement).blur();
                          }
                        }}
                        className="w-8 bg-transparent font-ui-mono tabular-nums text-[10px] text-ui-primary text-center outline-none"
                      />
                      <span className="text-[9px] font-ui-mono text-ui-muted pr-0.5">f</span>
                      <button
                        type="button"
                        data-testid="animation-cel-duration-inc"
                        disabled={activeSpan.startFrame + activeSpan.duration >= MAX_ANIMATION_FRAMES}
                        onClick={() => handleChangeActiveCelDuration(activeSpan.duration + 1)}
                        className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={t('Increase cel frame count (+1 frame)')}
                      >
                        <Plus className="w-2.5 h-2.5" />
                      </button>
                    </div>

                    {/* Rearrange Cel Earlier / Later Controls */}
                    <div
                      data-testid="animation-cel-move-control"
                      className="flex items-center gap-0.5 bg-ui-input border border-ui-subtle rounded-ui-sm px-1 py-0.5"
                    >
                      <span className="text-[10px] text-ui-muted px-1">{t('Reorder')}</span>
                      <button
                        type="button"
                        data-testid="animation-cel-move-left"
                        disabled={activeSpan.startFrame <= 0}
                        onClick={() => handleNudgeActiveCel(-1)}
                        className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={t('Move Drawing Earlier (Shift+←)')}
                      >
                        <ArrowLeft className="w-2.5 h-2.5" />
                      </button>
                      <button
                        type="button"
                        data-testid="animation-cel-move-right"
                        disabled={
                          activeSpan.startFrame + activeSpan.duration >= displayTimeline.totalFrames
                        }
                        onClick={() => handleNudgeActiveCel(1)}
                        className="w-4 h-4 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={t('Move Drawing Later (Shift+→)')}
                      >
                        <ArrowRight className="w-2.5 h-2.5" />
                      </button>
                    </div>
                  </>
                )}
              </>
            )}
          </div>

          <div className="hidden @[650px]/timeline:flex min-w-0 items-center gap-2 text-ui-muted truncate">
            {dragPreview?.mode === 'batch-resize' ? (
              <span className="text-ui-accent font-ui-mono tabular-nums font-medium">
                {t('Adjusting {count} cels ({delta}f) · Esc to cancel', {
                  count: effectiveSelectedStarts.length,
                  delta:
                    (dragPreview.batchDelta ?? 0) >= 0
                      ? `+${dragPreview.batchDelta ?? 0}`
                      : String(dragPreview.batchDelta ?? 0),
                })}
              </span>
            ) : dragPreview && draggedSpan ? (
              <span className="text-ui-accent font-ui-mono tabular-nums font-medium">
                {dragPreview.mode === 'move'
                  ? t('Moving to {range} ({count}f) · Esc to cancel', {
                      range:
                        draggedSpan.duration > 1
                          ? `F${draggedSpan.startFrame + 1}–F${draggedSpan.startFrame + draggedSpan.duration}`
                          : `F${draggedSpan.startFrame + 1}`,
                      count: draggedSpan.duration,
                    })
                  : t('Duration: {count}f · Esc to cancel', { count: draggedSpan.duration })}
              </span>
            ) : isMultiSelected ? (
              <span>
                {t('Click +/- or drag any selected edge to adjust frames together · Esc to clear')}
              </span>
            ) : (
              <>
                <span className="font-ui-mono tabular-nums text-ui-secondary">
                  {celSpans.length === 1 ? t('1 cel') : t('{count} cels', { count: celSpans.length })}
                </span>
                <span className="hidden @[840px]/timeline:inline truncate">
                  {view === 'timing'
                    ? t('Drag cels to reorder · Drag edge for frame count')
                    : t('Select a drawing to edit its timing')}
                </span>
              </>
            )}
          </div>
        </div>
      </div>
      )}

      {showExportModal && (
        <dialog
          ref={exportDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={t('Export Animation')}
          data-native-occluder="true"
          className="m-auto bg-ui-elevated text-ui-primary rounded-ui-lg shadow-ui-popover backdrop:bg-ui-overlay"
          onKeyDown={(e) => e.stopPropagation()}
          onCancel={(e) => {
            if (isExporting) e.preventDefault();
            else setShowExportModal(false);
          }}
        >
          <div className="border border-ui-default rounded-ui-lg p-4 w-96 max-w-[90vw] max-h-[90vh] overflow-y-auto flex flex-col space-y-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-ui-primary">{t('Export Animation')}</span>
              <button
                type="button"
                disabled={isExporting}
                onClick={() => setShowExportModal(false)}
                aria-label={t('Close')}
                className="p-1 text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover rounded-ui-xs transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex flex-col space-y-1.5">
              <label className="text-[11px] text-ui-muted">{t('Format')}</label>
              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                {(
                  [
                    ['mp4', 'MP4 Video'],
                    ['webm', 'WebM Video'],
                    ['gif', 'Animated GIF'],
                    ['apng', 'Animated PNG'],
                    ['png-zip', 'PNG Sequence (.zip)'],
                  ] as Array<[AnimationExportFormat, string]>
                ).map(([fmt, label]) => (
                  <button
                    key={fmt}
                    data-testid={`animation-export-${fmt}`}
                    type="button"
                    disabled={isExporting}
                    aria-pressed={exportFormat === fmt}
                    onClick={() => {
                      setExportError('');
                      setExportFormat(fmt);
                      if (fmt === 'gif' && exportFps > 50) setExportFps(0);
                    }}
                    className={`py-1.5 px-2.5 rounded-ui-sm text-left border transition-colors cursor-pointer ${
                      exportFormat === fmt
                        ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-accent font-medium'
                        : 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                    }`}
                  >
                    {t(label)}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-[3fr_2fr] gap-2 text-[11px] text-ui-muted">
              <label>
                {t('Export Resolution')}
                <select
                  data-testid="animation-export-size"
                  disabled={isExporting}
                  value={exportEdge}
                  onChange={e => { setExportEdge(Number(e.target.value)); setExportError(''); }}
                  className="block mt-1 w-full h-8 px-1 rounded-ui-sm text-ui-primary bg-ui-input border border-ui-subtle"
                >
                  {[0, 1280, 1920, 2560, 3840].map(edge => {
                    const size = exportSize(dimensions, edge, output.video);
                    const height = Math.min(size.width, size.height);
                    return (
                      <option key={edge} value={edge}>
                        {size.width} × {size.height}{edge ? ` (${height}p)` : ` (${t('Auto')})`}
                      </option>
                    );
                  })}
                </select>
              </label>
              <label>
                {t('Frame rate')}
                <select
                  data-testid="animation-export-fps"
                  disabled={isExporting}
                  value={exportFps}
                  onChange={e => { setExportFps(Number(e.target.value)); setExportError(''); }}
                  className="block mt-1 w-full h-8 px-1 rounded-ui-sm text-ui-primary bg-ui-input border border-ui-subtle"
                >
                  <option value={0}>{Math.min(timeline.fps, exportFormat === 'gif' ? 50 : 60)} FPS ({t('Auto')})</option>
                  {[12, 24, 25, 30, 48, 50, 60].filter(rate => exportFormat !== 'gif' || rate <= 50).map(rate => (
                    <option key={rate} value={rate}>{rate} FPS</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="text-[11px] text-ui-secondary space-y-1.5 bg-ui-input p-2.5 rounded-ui-sm border border-ui-subtle">
              <div data-testid="animation-export-summary" className="tabular-nums text-ui-primary font-medium">
                {t('{width}×{height} · {fps} FPS · {count} frames', { ...output.size, fps: output.fps, count: output.count })}
                {' · '}{output.duration.toFixed(2)}s
              </div>
              {output.fps !== timeline.fps && <p>{t('Frames repeat or skip to keep the original timing. No new poses are drawn.')}</p>}
              {exportEdge > Math.max(dimensions.width, dimensions.height) && <p>{t('Upscaling enlarges existing pixels without adding detail.')}</p>}
              {exportFormat === 'gif' && <p>{t('GIF timing is approximate. Use video for 60 FPS.')}</p>}
              {output.video && hasFfmpeg === false && !needsEncoder &&
                <p>{t('Real-time recording. Install FFmpeg for exact frame timing.')}</p>}
            </div>
            {(needsEncoder || oversizedGif || exportError) && (
              <p role="alert" className="text-[11px] text-ui-warning">
                {needsEncoder ? t('Install FFmpeg or choose a supported format.')
                  : oversizedGif ? t('This GIF is too large. Choose video or reduce the output size.') : exportError}
              </p>
            )}

            <button
              type="button"
              data-testid="animation-export-save"
              onClick={handleExport}
              disabled={isExporting || needsEncoder || oversizedGif || (output.video && hasFfmpeg === null)}
              className="w-full py-1.5 bg-ui-accent text-ui-accent-contrast hover:opacity-90 font-medium rounded-ui-sm text-xs transition-opacity disabled:opacity-50 cursor-pointer"
            >
              {isExporting ? exportProgress || t('Exporting...') : output.video ? t('Export Video') : t('Start Export')}
            </button>
          </div>
        </dialog>
      )}
    </div>
  );
};
