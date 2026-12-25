/**
 * Open tabs, pictures in and files out for agents. Opening goes through the app's own open and
 * tab handlers, rendering through the export code the menus use, and every byte written through
 * `agent_files.rs`, which only makes new files in Documents/Aniframe.
 */
import { Channel, invoke } from '@tauri-apps/api/core';
import { getFolderDescendantIds } from '../layerManager/layerTreeOps';
import { useDocumentStore, useUiStore } from '../../stores';
import { useAgentExportStore } from '../../services/mcp/agentExport';
import { isFinalizingAppClose } from '../../utils/appCloseFlow';
import {
  exportNativeDocumentImage,
  fromNativeLayerNodeMeta,
  importNativeImageLayer,
  readNativeLayerBoundsRgba,
  readNativeLayerMaskRgba,
  syncNativeDocumentMeta,
} from '../../utils/nativeEngineBridge';
import {
  buildCelVisibilityOverrides,
  exportAnimationToGif,
  getDrawingStartFrames,
  persistedAnimationTimeline,
  pngFrame,
} from '../../utils/animationEngine';
import { gifTooLarge, planExport, sourceFrames, videoRequest } from '../../utils/animationExport';
import { loadRecentDocuments, type RecentDocument } from '../../utils/recentDocumentsManager';
import {
  createZeroCopyPathDescriptorFile,
  findOpenDocumentBySourcePath,
  isNativeZeroCopyOpenFormat,
  isRealNativeDiskPath,
  readTauriPathAsFile,
} from '../../utils/osFileOpen';
import { extractFilenameFromPath, getExtensionLower } from '../../utils/fileDropImport';
import { serializeDocument } from '../../utils/saveManager/fileActions';
import { sanitizeDocumentStem } from '../../utils/saveManager/fileNameUtils';
import { artworkTimeTracker } from '../../utils/artworkTimeTracker';
import { globalTimelapseManager } from '../../utils/timelapseEngine';
import { ToolError, isBackgroundLayer } from '../../services/mcp/mcpToolKit';
import { restorePointName } from '../../services/mcp/tools/checkpoints';
import type { AnimationExportRequest, ExportStatus, FilesAdapter, ImageExportRequest } from '../../services/mcp/tools/files';
import { encodeRgbaPng } from '../../services/mcp/pngEncode';
import type { AnimationTimeline, LayerItem } from '../../types/editor';
import type { AdapterKit } from './adapterKit';

const MAX_RECENT = 25;
const MAX_PROJECTS = 50;
/** An imported picture is never scaled beyond this, whatever the canvas and `fit` ask for. */
const MAX_PICTURE_SIDE = 16384;
const COULD_NOT_OPEN = 'That document could not be opened. It may have been moved, deleted or damaged.';

interface Written {
  path: string;
  bytes: number;
}

const canOpen = (doc: RecentDocument) =>
  isRealNativeDiskPath(doc.path) && (isNativeZeroCopyOpenFormat(doc.path) || getExtensionLower(doc.path) === '.sora');

/** A file name `agent_files.rs` accepts, from a document name. */
const fileStem = (raw: string) =>
  Array.from(sanitizeDocumentStem(raw, 'Untitled')).slice(0, 80).join('').replace(/[. ]+$/, '') || 'Untitled';

/** Calls a command of `agent_files.rs`, whose refusals are worded for the agent. */
function agentFiles<T>(...call: Parameters<typeof invoke>): Promise<T> {
  return invoke<T>(...call).catch((err) => {
    throw new ToolError(String(err));
  });
}

const listProjects = () =>
  agentFiles<Array<{ name: string; size: number; modified: number }>>('agent_list_projects');

function writeFile(name: string, ext: string, bytes: Uint8Array, folder?: string): Promise<Written> {
  return agentFiles<Written>('agent_write_file', bytes, {
    headers: {
      'x-name': encodeURIComponent(name),
      'x-ext': ext,
      ...(folder ? { 'x-folder': encodeURIComponent(folder) } : {}),
    },
  });
}

async function toPng(bitmap: ImageBitmap, width: number, height: number): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not scale the picture.');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Could not scale the picture.');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/**
 * One layer's own pixels, with its mask and opacity. The compositor cannot show a clipped layer
 * without its base, which "this layer alone" leaves out.
 */
async function ownPixels(docId: string, layer: LayerItem, layers: LayerItem[], request: ImageExportRequest) {
  const { width, height } = useDocumentStore.getState().dimensions;
  const area = request.crop ?? { x: 0, y: 0, width, height };
  const painted = await readNativeLayerBoundsRgba(layer.id, docId);
  const mask = layer.hasMask && layer.maskEnabled !== false ? await readNativeLayerMaskRgba(layer.id, docId) : null;
  let opacity = 1;
  for (let l: LayerItem | undefined = layer; l; l = layers.find((parent) => parent.id === l!.parentId)) opacity *= l.opacity;

  const rgba = new Uint8ClampedArray(area.width * area.height * 4);
  if (painted) {
    const toY = Math.min(area.y + area.height, painted.y + painted.height);
    const toX = Math.min(area.x + area.width, painted.x + painted.width);
    for (let y = Math.max(area.y, painted.y); y < toY; y++) {
      for (let x = Math.max(area.x, painted.x); x < toX; x++) {
        const from = ((y - painted.y) * painted.width + x - painted.x) * 4;
        const to = ((y - area.y) * area.width + x - area.x) * 4;
        rgba.set(painted.rgba.subarray(from, from + 3), to);
        rgba[to + 3] = painted.rgba[from + 3] * opacity * (mask ? mask.rgba[(y * mask.width + x) * 4] / 255 : 1);
      }
    }
  }
  if (request.format === 'png' && request.scale === 1) return encodeRgbaPng(area.width, area.height, rgba);

  const full = new OffscreenCanvas(area.width, area.height);
  const out = new OffscreenCanvas(
    Math.max(1, Math.round(area.width * request.scale)),
    Math.max(1, Math.round(area.height * request.scale))
  );
  const from = full.getContext('2d');
  const to = out.getContext('2d');
  if (!from || !to) throw new ToolError('The picture could not be rendered.');
  from.putImageData(new ImageData(rgba, area.width, area.height), 0, 0);
  if (request.format === 'jpeg') {
    to.fillStyle = '#ffffff';
    to.fillRect(0, 0, out.width, out.height);
  }
  to.imageSmoothingQuality = 'high';
  to.drawImage(full, 0, 0, out.width, out.height);
  const blob = await out.convertToBlob({ type: `image/${request.format}`, quality: 0.92 });
  return new Uint8Array(await blob.arrayBuffer());
}

/** What an export fixes at its start. */
interface ExportJob {
  /** The frozen copy to render. */
  id: string;
  timeline: AnimationTimeline;
  name: string;
  folder: { name: string; path: string } | null;
  layerIds: Set<string>;
  hidden: string[];
  canvas: { width: number; height: number };
  stopIfCancelled: () => void;
}

export function createFilesAdapter(kit: AdapterKit): FilesAdapter {
  const { props, ensureActive, setLayers, requireResult, currentTimeline, newAgentLayerId, waitForFreshHandlers, nextFrame } = kit;
  let exporting: { status: ExportStatus; finished: Promise<void> } | null = null;

  const activeName = (docId: string) =>
    useDocumentStore.getState().documents.find((d) => d.id === docId)?.name ?? 'Untitled';

  const backgroundIds = () => props().layersRef.current.filter(isBackgroundLayer).map((l) => l.id);

  /** Waits until the editor shows the tab, so the next call can work in it. */
  const waitForTab = async (docId: string) => {
    const shown = () => useDocumentStore.getState().activeDocumentId === docId && props().layersSessionId === docId;
    for (let i = 0; i < 300 && !shown(); i++) await nextFrame();
    if (!shown()) throw new ToolError(COULD_NOT_OPEN);
    await waitForFreshHandlers();
  };

  const selectTab = async (docId: string) => {
    await props().handleSelectDocument(docId);
    await waitForTab(docId);
    return docId;
  };

  /** Opens a file in a new tab through the app. */
  const openFile = async (
    docId: string,
    sourcePath: string,
    load: () => Promise<File>,
    beforeOpen: () => Promise<void>,
    recent?: RecentDocument
  ) => {
    const failed = (err: unknown): never => {
      // The reason can name other places on the disk, so the agent is not told it.
      console.warn('[MCP] Could not open a document:', err);
      throw new ToolError(COULD_NOT_OPEN);
    };
    const file = await load().catch(failed);
    await beforeOpen();
    await props()
      .handleProcessFile(file, {
        sourcePath,
        docId,
        isStarred: recent?.isStarred,
        fileSizeHint: recent?.size,
        rethrowOnError: true,
      })
      .catch(failed);
    await waitForTab(docId);
    return docId;
  };

  const openPath = async (path: string, docId: string, beforeOpen: () => Promise<void>, recent?: RecentDocument) => {
    const restorePoint = restorePointName(extractFilenameFromPath(path));
    if (restorePoint !== null) {
      // A copy with no file of its own, so no later save lands on the restore point.
      const copy = async () => new File([await readTauriPathAsFile(path)], `${restorePoint}.ink`);
      return openFile(`doc-agent-${crypto.randomUUID()}`, '', copy, beforeOpen);
    }
    const open = findOpenDocumentBySourcePath(useDocumentStore.getState().documents, path);
    if (open) return selectTab(open.id);
    const load = async () =>
      isNativeZeroCopyOpenFormat(path)
        ? createZeroCopyPathDescriptorFile(path, recent?.title)
        : readTauriPathAsFile(path);
    return openFile(docId, path, load, beforeOpen, recent);
  };

  /**
   * Runs after `startExport` answers, and reports through `status`. It renders `job.id`, the copy of
   * the document taken at the start, so nothing done meanwhile reaches the pictures.
   */
  const runExport = async (request: AnimationExportRequest, status: ExportStatus, job: ExportJob) => {
    const { id, timeline, name, folder } = job;
    const size = { width: status.width, height: status.height };
    const fps = status.fps!;
    const progress = (done: number) => {
      status.done = done;
      const shown = useAgentExportStore.getState().running;
      if (shown) useAgentExportStore.setState({ running: { ...shown, done } });
    };

    if (request.format === 'mp4' || request.format === 'webm') {
      const channel = new Channel<number>();
      channel.onmessage = progress;
      return agentFiles<Written>('agent_export_video', {
        docId: id,
        name,
        progress: channel,
        video: videoRequest(timeline, request.format, size, fps),
      });
    }
    if (request.format === 'gif') {
      const blob = await exportAnimationToGif(timeline, [], size, progress, id, fps);
      job.stopIfCancelled();
      return writeFile(name, 'gif', new Uint8Array(await blob.arrayBuffer()));
    }

    const frames = request.perDrawing
      ? getDrawingStartFrames(timeline, job.layerIds)
      : sourceFrames(timeline, fps);
    const resize = size.width === job.canvas.width && size.height === job.canvas.height ? undefined : size;
    let bytes = 0;
    for (let i = 0; i < frames.length; i++) {
      const png = await pngFrame(timeline, frames[i], id, resize, job.hidden);
      job.stopIfCancelled();
      bytes += (await writeFile(`frame_${String(i + 1).padStart(4, '0')}`, 'png', png, folder!.name)).bytes;
      progress(i + 1);
    }
    return { path: folder!.path, bytes };
  };

  return {
    async listDocuments() {
      const { documents, activeDocumentId, dimensions } = useDocumentStore.getState();
      const tabs = documents.map((doc) => {
        const active = doc.id === activeDocumentId;
        const size = active ? dimensions : doc.dimensions;
        return {
          id: doc.id,
          name: doc.name,
          width: size.width,
          height: size.height,
          mode: (active ? currentTimeline() : doc.animation) ? ('animation' as const) : ('drawing' as const),
          unsaved: Boolean(doc.isDirty),
          active,
        };
      });
      const recent = (await loadRecentDocuments())
        .filter(
          (doc) =>
            canOpen(doc) && !documents.some((d) => d.id === doc.id) && !findOpenDocumentBySourcePath(documents, doc.path)
        )
        .slice(0, MAX_RECENT)
        .map((doc) => ({ id: doc.id, name: doc.title, lastOpened: new Date(doc.lastOpened).toISOString() }));
      const folder = (await listProjects())
        .filter((p) => restorePointName(p.name) === null)
        .slice(0, MAX_PROJECTS)
        .map((p) => ({ file: p.name, bytes: p.size, modified: new Date(p.modified).toISOString() }));
      return { tabs, recent, folder };
    },

    async listRestorePoints() {
      return (await listProjects()).flatMap((p) => {
        const name = restorePointName(p.name);
        return name === null ? [] : [{ name, file: p.name, saved: new Date(p.modified).toISOString() }];
      });
    },

    async openDocument(target, beforeOpen = async () => {}) {
      // A movie is rendered from the active tab.
      if (exporting?.status.status === 'running') {
        throw new ToolError('An export is running. Call export_status and switch when it is done.');
      }
      if ('file' in target) {
        const path = await agentFiles<string>('agent_project_path', { name: target.file });
        return openPath(path, `doc-agent-${crypto.randomUUID()}`, beforeOpen);
      }
      if (useDocumentStore.getState().documents.some((d) => d.id === target.id)) return selectTab(target.id);
      const recent = (await loadRecentDocuments()).find((d) => d.id === target.id && canOpen(d));
      if (!recent) throw new ToolError('No open tab or recent document has that id. Call document_list.');
      return openPath(recent.path, recent.id, beforeOpen, recent);
    },

    async saveCopy(docId, format, name) {
      ensureActive(docId);
      const state = useDocumentStore.getState();
      const stem = fileStem(name ?? activeName(docId));
      artworkTimeTracker.flush(docId);
      const workTimeMs = artworkTimeTracker.getWorkTimeMs(docId);
      if (format === 'ink') {
        // The same metadata the artist's Save sends first. The tab's name stays.
        await syncNativeDocumentMeta(docId, {
          name: sanitizeDocumentStem(activeName(docId), 'Untitled'),
          perspectiveRuler: state.perspectiveRuler,
          straightRuler: state.straightRuler,
          animationTimeline: persistedAnimationTimeline(currentTimeline()),
          timelapse: globalTimelapseManager.getRecoveryMetadata(docId),
          workTimeMs,
        });
        return agentFiles<Written>('agent_save_ink', { docId, name: stem });
      }
      const psd = await serializeDocument(
        {
          name: stem,
          dimensions: state.dimensions,
          colorMode: state.colorMode,
          layers: props().layersRef.current,
          getEffectiveOpacity: (layer) => layer.opacity,
          isLayerEffectivelyVisible: (layer) => layer.visible,
          tabId: docId,
          workTimeMs,
        },
        '.psd'
      );
      return writeFile(stem, 'psd', psd.rawBytes!);
    },

    async readImage(path) {
      return new Uint8Array(await agentFiles<ArrayBuffer>('agent_read_image', { path }));
    },

    async importImage(docId, request) {
      ensureActive(docId);
      const canvas = useDocumentStore.getState().dimensions;
      const bitmap = await createImageBitmap(new Blob([request.bytes as BlobPart])).catch(() => {
        throw new ToolError('That picture could not be decoded.');
      });
      let { bytes } = request;
      let width: number;
      let height: number;
      try {
        const scales = [canvas.width / bitmap.width, canvas.height / bitmap.height];
        const scale = request.fit === 'contain' ? Math.min(...scales) : request.fit === 'cover' ? Math.max(...scales) : 1;
        width = Math.max(1, Math.round(bitmap.width * scale));
        height = Math.max(1, Math.round(bitmap.height * scale));
        if (Math.max(width, height) > MAX_PICTURE_SIDE) {
          throw new ToolError(`The picture would be ${width}x${height}. Use fit contain, or a smaller picture.`);
        }
        // An unscaled PNG goes in as it is. Anything else is redrawn, which also turns a
        // camera's JPEG upright, so the size used here is the size the engine gets.
        const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
        if (!isPng || width !== bitmap.width || height !== bitmap.height) bytes = await toPng(bitmap, width, height);
      } finally {
        bitmap.close();
      }
      const x = Math.round(request.x ?? (canvas.width - width) / 2);
      const y = Math.round(request.y ?? (canvas.height - height) / 2);

      await request.beforeCommit?.();
      ensureActive(docId);
      let insertIndex = 0;
      let parentId: string | null = null;
      if (request.belowLayerId) {
        const layers = props().layersRef.current;
        const subtree = new Set([request.belowLayerId, ...getFolderDescendantIds(layers, request.belowLayerId)]);
        insertIndex = layers.reduce((after, l, i) => (subtree.has(l.id) ? i + 1 : after), 0);
        parentId = kit.layerById(request.belowLayerId)?.parentId ?? null;
      }
      const layerId = newAgentLayerId();
      const snap = await importNativeImageLayer({
        docId,
        layerId,
        name: request.name,
        bytes,
        offsetX: x,
        offsetY: y,
        insertIndex,
        parentId,
        opacity: request.opacity,
        recordHistory: true,
      });
      const added = requireResult(snap?.layers.find((l) => l.id === layerId) ?? null, 'The picture could not be imported.');
      ensureActive(docId);
      const next = [...props().layersRef.current];
      next.splice(insertIndex, 0, fromNativeLayerNodeMeta(added));
      setLayers(next);
      props().setActiveLayerId(layerId);
      return { layerId, x, y, width, height };
    },

    async exportImage(docId, request) {
      ensureActive(docId);
      const layers = props().layersRef.current;
      const timeline = currentTimeline();
      const overrides: Record<string, boolean> = timeline
        ? buildCelVisibilityOverrides(timeline, request.frame ?? timeline.currentFrame)
        : {};
      if (request.layerId) {
        const keep = new Set([request.layerId, ...getFolderDescendantIds(layers, request.layerId)]);
        for (let id = kit.layerById(request.layerId)?.parentId; id && !keep.has(id); id = kit.layerById(id)?.parentId) {
          keep.add(id);
        }
        for (const layer of layers) if (!keep.has(layer.id)) overrides[layer.id] = false;
      }
      if (request.transparent) for (const id of backgroundIds()) overrides[id] = false;
      const only = request.layerId ? kit.layerById(request.layerId) : undefined;
      const source = request.crop ?? useDocumentStore.getState().dimensions;
      // A layer that is not on screen at this frame stays blank, clipped or not.
      let onScreen = only !== undefined && overrides[only.id] !== false;
      for (let l = only; l && onScreen; l = l.parentId ? kit.layerById(l.parentId) : undefined) onScreen = l.visible;
      const bytes = only?.clipped && onScreen
        ? await ownPixels(docId, only, layers, request)
        : requireResult(
          await exportNativeDocumentImage({
            docId,
            format: request.format,
            options: {
              fillWhiteBackground: request.format === 'jpeg',
              celVisibilityOverrides: overrides,
              ...(request.crop ? { region: request.crop } : {}),
              ...(request.scale < 1
                ? { maxDim: Math.max(1, Math.round(Math.max(source.width, source.height) * request.scale)) }
                : {}),
            },
          }),
          'The picture could not be rendered.'
        );
      const bitmap = await createImageBitmap(new Blob([bytes as BlobPart]));
      const { width, height } = bitmap;
      bitmap.close();
      const ext = request.format === 'jpeg' ? 'jpg' : request.format;
      const written = await writeFile(fileStem(request.name ?? activeName(docId)), ext, bytes);
      return { ...written, width, height };
    },

    async startExport(docId, request) {
      if (exporting?.status.status === 'running') {
        throw new ToolError('An export is already running. Call export_status.');
      }
      ensureActive(docId);
      const timeline = currentTimeline()!;
      const video = request.format === 'mp4' || request.format === 'webm';
      if (video && !(await invoke<boolean>('timelapse_check_ffmpeg'))) {
        throw new ToolError('MP4 and WebM need FFmpeg, which is not installed. Export png_sequence or gif instead.');
      }
      ensureActive(docId);
      const output = planExport(
        timeline,
        useDocumentStore.getState().dimensions,
        request.format === 'png_sequence' ? 'png-zip' : request.format,
        request.size ?? 0,
        request.fps ?? 0
      );
      if (request.format === 'gif' && gifTooLarge(output)) {
        throw new ToolError('This GIF is too large. Give a smaller size or fps, or export a video.');
      }
      const total = video
        ? timeline.totalFrames
        : request.perDrawing
          ? getDrawingStartFrames(timeline, new Set(props().layersRef.current.map((l) => l.id))).length
          : output.count;
      const status: ExportStatus = {
        status: 'running',
        format: request.format,
        done: 0,
        total,
        ...output.size,
        ...(request.perDrawing ? {} : { fps: output.fps }),
      };
      const id = `export-${crypto.randomUUID()}`;
      const name = fileStem(request.name ?? activeName(docId));
      const layerIds = new Set(props().layersRef.current.map((l) => l.id));
      const canvas = useDocumentStore.getState().dimensions;
      const hidden = request.transparent ? backgroundIds() : [];
      // The document is frozen before the call answers.
      const folder = await agentFiles<{ name: string; path: string } | null>('agent_export_begin', {
        docId, exportId: id, folderName: request.format === 'png_sequence' ? name : null,
      });
      const end = (keep: boolean) =>
        agentFiles('agent_export_end', { exportId: id, keep }).catch((err) => console.warn('[MCP] Export cleanup failed:', err));

      let cancelled = false;
      const job: ExportJob = {
        id, timeline, name, folder, layerIds, hidden, canvas,
        stopIfCancelled: () => {
          if (cancelled) throw new Error('cancelled');
        },
      };
      // Closing the app cancels too, so it leaves nothing half written.
      const unwatchClose = useUiStore.subscribe(() => {
        if (isFinalizingAppClose()) void cancel();
      });
      const finished: Promise<void> = runExport(request, status, job)
        .then(
          async (result) => {
            await end(true);
            Object.assign(status, { status: 'done', done: total, path: result.path, bytes: result.bytes });
          },
          async (err) => {
            // Again, now that nothing can still be writing.
            await end(false);
            const error = cancelled
              ? 'The artist cancelled the export. Nothing was saved.'
              : err instanceof Error ? err.message : String(err);
            Object.assign(status, { status: 'failed', error });
          }
        )
        .finally(() => {
          unwatchClose();
          useAgentExportStore.setState({ running: null });
        });
      const cancel = () => {
        if (!cancelled) {
          cancelled = true;
          // Stops a movie being encoded, and removes what is written so far.
          void end(false);
        }
        return finished;
      };
      exporting = { status, finished };
      useAgentExportStore.setState({ running: { done: 0, total, cancel } });
    },

    async exportStatus(waitMs) {
      if (!exporting) return null;
      if (exporting.status.status === 'running') {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exporting.finished,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
          }),
        ]);
        clearTimeout(timer);
      }
      return { ...exporting.status };
    },
  };
}
