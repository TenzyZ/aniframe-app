import type { AnimationExportFormat, AnimationTimeline } from '../types/editor';
import { getShownCelIds, getTimelineCelIds } from './animationEngine';
import { getRememberedSaveDir, rememberSaveDir } from './fileSaveDialog';
import type { NativeFlattenedImage } from './nativeEngineBridge';

type Size = { width: number; height: number };
export type MovieFormat = 'webm' | 'mp4';

export function exportSize(source: Size, longEdge: number, video: boolean): Size {
  const longest = Math.max(source.width, source.height);
  const scale = (longEdge || (video ? Math.min(3840, longest) : longest)) / longest;
  // 4:2:0 requires even dimensions, including for portrait and square clips.
  const unit = video ? 2 : 1;
  const fit = (n: number) => unit * Math.max(1, Math.round(n * scale / unit));
  return { width: fit(source.width), height: fit(source.height) };
}

export function planExport(
  timeline: AnimationTimeline,
  source: Size,
  format: AnimationExportFormat,
  longEdge: number,
  requestedFps: number
) {
  const video = format === 'mp4' || format === 'webm';
  const size = exportSize(source, longEdge, video);
  const fps = Math.min(format === 'gif' ? 50 : 60, requestedFps || timeline.fps);
  const count = Math.ceil(timeline.totalFrames * fps / timeline.fps);
  return { video, size, fps, count, duration: count / fps };
}

/** The GIF encoder holds every frame at once. */
export function gifTooLarge({ size, count }: { size: Size; count: number }): boolean {
  return size.width * size.height * count > 512 * 1024 * 1024;
}

/** The movie `export_animation_video` and `agent_export_video` encode. */
export function videoRequest(timeline: AnimationTimeline, format: MovieFormat, size: Size, fps: number) {
  return {
    format, ...size, fps, sourceFps: timeline.fps,
    cels: Array.from({ length: timeline.totalFrames }, (_, i) => getShownCelIds(timeline, i)),
    drawings: getTimelineCelIds(timeline),
  };
}

/** Sample exposures by time, not by changing the speed of the source timeline. */
export function sourceFrames(timeline: AnimationTimeline, fps: number): number[] {
  const totalFrames = Math.ceil(timeline.totalFrames * fps / timeline.fps);
  return Array.from({ length: totalFrames }, (_, frame) => Math.floor(frame * timeline.fps / fps));
}

export async function saveNativeMovie(
  docId: string,
  timeline: AnimationTimeline,
  format: MovieFormat,
  size: Size,
  fps: number,
  title: string,
  onProgress: (current: number, total: number) => void
): Promise<boolean> {
  const { Channel, invoke } = await import('@tauri-apps/api/core');
  const progress = new Channel<number>();
  progress.onmessage = (frame) => onProgress(frame, timeline.totalFrames);
  const directory = await invoke<string | null>('export_animation_video', {
    docId, title, initialDir: getRememberedSaveDir('animation'), progress,
    video: videoRequest(timeline, format, size, fps),
  });
  if (directory === null) return false;
  if (directory) rememberSaveDir('animation', directory);
  return true;
}

export function recordingType(format: MovieFormat): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  const types = format === 'webm'
    ? ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
    : ['video/mp4;codecs=avc1.42002A', 'video/mp4'];
  return types.find(type => MediaRecorder.isTypeSupported(type));
}

/** Native maxDim only downsizes. Scale explicitly for larger output and even video sizes. */
export function paintExportFrame(ctx: CanvasRenderingContext2D, flat: NativeFlattenedImage) {
  const pixels = new ImageData(flat.rgba, flat.width, flat.height);
  const { width, height } = ctx.canvas;
  if (flat.width === width && flat.height === height) {
    ctx.putImageData(pixels, 0, 0);
    return;
  }
  const source = document.createElement('canvas');
  source.width = flat.width;
  source.height = flat.height;
  try {
    const src = source.getContext('2d');
    if (!src) throw new Error('Cannot scale the rendered frame.');
    src.putImageData(pixels, 0, 0);
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
  } finally {
    source.width = source.height = 0;
  }
}
