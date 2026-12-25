import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAnimationTimeline, exportAnimationToApng, exportAnimationToGif, exportAnimationToPngZip } from '../animationEngine';
import { exportSize, gifTooLarge, planExport, recordingType, saveNativeMovie, sourceFrames, videoRequest } from '../animationExport';
import { exportNativeDocumentImage, flattenNativeDocument } from '../nativeEngineBridge';
import type { AnimationTimeline } from '../../types/editor';

vi.mock('../nativeEngineBridge', () => ({
  exportNativeDocumentImage: vi.fn(), flattenNativeDocument: vi.fn(),
}));
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class {} }));

const clip = { ...createDefaultAnimationTimeline(), fps: 12, totalFrames: 24 };
const source = { width: 1280, height: 720 };

describe('animation output', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it.each([30, 60])('converts 720p12 to 1080p at %i FPS, preserving the two seconds and final pose', fps => {
    expect(planExport(clip, source, 'mp4', 1920, fps)).toMatchObject({
      size: { width: 1920, height: 1080 }, duration: 2, count: 2 * fps,
    });
    const frames = sourceFrames(clip, fps);
    expect(frames[fps]).toBe(12);
    expect(frames[frames.length - 1]).toBe(23);
    expect(new Set(frames).size).toBe(24);
  });

  it('preserves vertical framing and rounds odd dimensions only for video', () => {
    expect(exportSize({ width: 720, height: 1280 }, 1920, true)).toEqual({ width: 1080, height: 1920 });
    const odd = { width: 513, height: 759 };
    expect(exportSize(odd, 0, false)).toEqual(odd);
    expect(exportSize(odd, 0, true)).toEqual({ width: 514, height: 760 });
  });

  it('sends original holds and blanks to Save As, reports progress and treats cancel as unsaved', async () => {
    const progress = vi.fn();
    invoke.mockImplementationOnce(async (_cmd, request) => {
      request.progress.onmessage(2);
      return null;
    });
    const saved = await saveNativeMovie(
      'art', { ...clip, totalFrames: 4, cels: { 0: 'a', 1: 'a', 3: 'b' } },
      'mp4', { width: 1920, height: 1080 }, 60, 'Save Animation As', progress
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('export_animation_video', expect.objectContaining({
      docId: 'art',
      video: {
        format: 'mp4', width: 1920, height: 1080, fps: 60, sourceFps: 12,
        cels: [['a'], ['a'], [], ['b']], drawings: ['a', 'b'],
      },
    }));
    expect(progress).toHaveBeenCalledWith(2, 4);
    expect(saved).toBe(false);
  });

  // A held face, a mouth that changes at frame 2, and a hidden track.
  const twoTracks: AnimationTimeline = {
    ...clip, totalFrames: 4, cels: { 0: 'face', 1: 'face', 2: 'face', 3: 'face' },
    tracks: [
      { id: 'mouth', name: 'Mouth', cels: { 0: 'a', 1: 'a', 2: 'o' } },
      { id: 'guide', name: 'Guide', cels: { 0: 'g' }, hidden: true },
    ],
  };

  it('sends one list per frame with the drawing of every visible track', () => {
    expect(videoRequest(twoTracks, 'mp4', { width: 640, height: 480 }, 12)).toMatchObject({
      cels: [['face', 'a'], ['face', 'a'], ['face', 'o'], ['face']],
      drawings: ['face', 'a', 'o', 'g'],
    });
  });

  it('renders every visible track in each still of a PNG sequence and an APNG', async () => {
    vi.mocked(exportNativeDocumentImage).mockResolvedValue(new Uint8Array([1]));
    const shown = () => vi.mocked(exportNativeDocumentImage).mock.calls.map(([call]) =>
      Object.entries(call.options!.celVisibilityOverrides!).filter(([, on]) => on).map(([id]) => id));
    const expected = [['face', 'a'], ['face', 'a'], ['face', 'o'], ['face']];
    await exportAnimationToPngZip(twoTracks, [], source, undefined, 'doc');
    expect(shown()).toEqual(expected);
    vi.mocked(exportNativeDocumentImage).mockClear();
    await exportAnimationToApng(twoTracks, [], source, undefined, 'doc');
    expect(shown()).toEqual(expected);
  });

  it('renders every visible track in each GIF frame', async () => {
    const size = { width: 2, height: 2 };
    vi.mocked(flattenNativeDocument).mockClear();
    vi.mocked(flattenNativeDocument).mockResolvedValue({ ...size, rgba: new Uint8ClampedArray(16) });
    await exportAnimationToGif(twoTracks, [], size, undefined, 'doc');
    expect(vi.mocked(flattenNativeDocument).mock.calls.map(([, options]) => options!.celVisibilityOverrides))
      .toEqual(expect.arrayContaining([{ face: true, a: false, o: true, g: false }]));
    expect(flattenNativeDocument).toHaveBeenCalledTimes(4);
  });

  it('does not rename WebM data to MP4 on systems without H.264', () => {
    vi.stubGlobal('MediaRecorder', { isTypeSupported: (s: string) => s.startsWith('video/webm') });
    expect(recordingType('mp4')).toBeUndefined();
    expect(recordingType('webm')).toMatch(/^video\/webm/);
  });

  it('keeps skipped cels out of empty frames when downsampling', async () => {
    vi.mocked(exportNativeDocumentImage).mockResolvedValue(new Uint8Array([1]));
    await exportAnimationToPngZip({ ...clip, totalFrames: 4, cels: { 0: 'a', 1: 'b' } }, [], source, undefined, 'doc', 6);
    expect(exportNativeDocumentImage).toHaveBeenCalledTimes(2);
    expect(exportNativeDocumentImage).toHaveBeenLastCalledWith(expect.objectContaining({
      docId: 'doc', options: { celVisibilityOverrides: { a: false, b: false } },
    }));
  });

  it('encodes full HD GIF dimensions and distributes rounding over the clip', async () => {
    const size = { width: 1920, height: 1080 };
    vi.mocked(flattenNativeDocument).mockResolvedValue({ ...size, rgba: new Uint8ClampedArray(1920 * 1080 * 4) });
    const gif = await exportAnimationToGif({ ...clip, totalFrames: 3, fps: 30 }, [], size, undefined, 'doc');
    const bytes = new Uint8Array(await gif.arrayBuffer());
    const view = new DataView(bytes.buffer);
    expect(view.getUint16(6, true)).toBe(1920);
    expect(view.getUint16(8, true)).toBe(1080);
    const delays = [];
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9) delays.push(view.getUint16(i + 4, true));
    }
    expect(delays).toEqual([3, 4, 3]);
  });
  it('keeps the GIF limit for 20 seconds at 24 fps: full HD is too large, 1280 px and video are not', () => {
    const long = { ...clip, fps: 24, totalFrames: 480 };
    const hd = { width: 1920, height: 1080 };
    expect(gifTooLarge(planExport(long, hd, 'gif', 0, 0))).toBe(true);
    expect(gifTooLarge(planExport(long, hd, 'gif', 1280, 0))).toBe(false);
    expect(planExport(long, hd, 'mp4', 0, 0)).toMatchObject({ count: 480, duration: 20 });
  });
});
