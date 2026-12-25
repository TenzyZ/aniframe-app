import { traceLines, type TraceOptions, type TraceResult } from './lineTrace';

/** Below the 30 s after which an agent is told that its call failed: nothing may be drawn later than that. */
const TIME_LIMIT_MS = 20_000;

/** `traceLines` in a worker: a large page takes seconds, which would freeze the window. */
export function traceLinesAsync(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: TraceOptions
): Promise<TraceResult> {
  if (typeof Worker === 'undefined') return Promise.resolve(traceLines(rgba, width, height, options));
  const worker = new Worker(new URL('../workers/lineTrace.worker.ts', import.meta.url), { type: 'module' });
  let limit: ReturnType<typeof setTimeout>;
  return new Promise<TraceResult>((resolve, reject) => {
    limit = setTimeout(
      () => reject(new Error('Tracing took too long. Nothing was changed. Trace a crop, or clean the ink first (ink_extract despeckle).')),
      TIME_LIMIT_MS
    );
    worker.onmessage = (event: MessageEvent<TraceResult>) => resolve(event.data);
    worker.onerror = (event) => reject(new Error(event.message || 'Could not trace the ink.'));
    worker.postMessage({ rgba, width, height, options });
  }).finally(() => {
    clearTimeout(limit);
    worker.terminate();
  });
}
