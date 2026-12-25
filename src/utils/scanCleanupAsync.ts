import { extractInk, type InkOptions } from './scanCleanup';

/** `extractInk` in a worker: a 24 megapixel scan takes over a second, which would freeze the window. */
export function extractInkAsync(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: InkOptions
): Promise<Uint8ClampedArray> {
  if (typeof Worker === 'undefined') return Promise.resolve(extractInk(rgba, width, height, options));
  const worker = new Worker(new URL('../workers/scanCleanup.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<Uint8ClampedArray>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<Uint8ClampedArray>) => resolve(event.data);
    worker.onerror = (event) => reject(new Error(event.message || 'Could not clean up the line art.'));
    worker.postMessage({ rgba, width, height, options });
  }).finally(() => worker.terminate());
}
