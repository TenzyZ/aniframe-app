/**
 * Off-Main-Thread Pooled Compression Worker Client
 *
 * Moves heavy fflate deflate/zlib/inflate/unzlib operations (WAL checkpoints,
 * stroke deltas, undo cache offload) onto a reusable Web Worker with zero-copy
 * ArrayBuffer transfer so the UI thread never stalls on large canvases.
 */

import { deflateSync, inflateSync, zlibSync, unzlibSync } from 'fflate';
import { lz4CompressBlock, lz4DecompressBlock } from './lz4';
import {
  flateCompressNative,
  flateDecompressNative,
  isNativeRustAvailable,
} from './nativeBackend';
import type {
  CompressionRequest,
  CompressionResponse,
  Lz4BatchCompressResultItem,
  Lz4BatchDecompressRequestItem,
} from '../workers/compression.worker';

export type CompressionLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export interface AsyncCompressionOptions {
  level?: CompressionLevel;
  /** When true and input owns an exact ArrayBuffer, transfers ownership to avoid copying. */
  transfer?: boolean;
  /** Optional safety ceiling for decompression output size. */
  maxOutputBytes?: number;
}

interface PendingJob {
  resolve: (response: CompressionResponse) => void;
  reject: (err: Error) => void;
}

let sharedWorker: Worker | null = null;
let workerDisabled = false;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

let yieldChannel: MessageChannel | null = null;
const yieldQueue: Array<() => void> = [];

/**
 * Yields control back to the event loop as a low-latency macrotask so pending
 * pointer/tap/paint events execute promptly without Windows 15.6ms setTimeout stalls.
 */
export function yieldToMain(): Promise<void> {
  if (typeof window !== 'undefined' && typeof MessageChannel !== 'undefined') {
    if (!yieldChannel) {
      yieldChannel = new MessageChannel();
      yieldChannel.port1.onmessage = () => {
        const next = yieldQueue.shift();
        if (next) next();
      };
    }
    return new Promise((resolve) => {
      yieldQueue.push(resolve);
      yieldChannel!.port2.postMessage(null);
    });
  }
  const g = globalThis as unknown as { setImmediate?: (cb: () => void) => void };
  if (typeof g.setImmediate === 'function') {
    return new Promise((resolve) => {
      g.setImmediate!(resolve);
    });
  }
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function rejectAllPending(reason: Error): void {
  const entries = Array.from(pendingJobs.values());
  pendingJobs.clear();
  for (const job of entries) {
    job.reject(reason);
  }
}

export function canUseCompressionWorker(): boolean {
  if (workerDisabled) return false;
  if (typeof Worker === 'undefined' || typeof window === 'undefined') return false;
  return true;
}

function getOrCreateWorker(): Worker | null {
  if (!canUseCompressionWorker()) return null;
  if (sharedWorker) return sharedWorker;

  try {
    const worker = new Worker(
      new URL('../workers/compression.worker.ts', import.meta.url),
      { type: 'module' }
    );

    worker.onmessage = (event: MessageEvent<CompressionResponse>) => {
      const msg = event.data;
      const pending = pendingJobs.get(msg.id);
      if (!pending) return;
      pendingJobs.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg);
      } else {
        pending.reject(new Error(msg.error || 'Compression worker failed'));
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      const err = new Error(event.message || 'Compression worker crashed');
      if (sharedWorker === worker) {
        sharedWorker = null;
      }
      worker.terminate();
      workerDisabled = true;
      rejectAllPending(err);
    };

    sharedWorker = worker;
    return worker;
  } catch {
    workerDisabled = true;
    return null;
  }
}

function runFallbackSync(
  op: 'deflate' | 'inflate' | 'zlib' | 'unzlib',
  data: Uint8Array,
  options?: AsyncCompressionOptions
): Uint8Array {
  let result: Uint8Array;
  if (op === 'deflate') {
    result = deflateSync(data, { level: options?.level ?? 1 });
  } else if (op === 'zlib') {
    result = zlibSync(data, { level: options?.level ?? 1 });
  } else if (op === 'inflate') {
    result = inflateSync(data);
  } else {
    result = unzlibSync(data);
  }
  if (options?.maxOutputBytes !== undefined && result.byteLength > options.maxOutputBytes) {
    throw new Error(`Decompressed payload exceeds safety ceiling (${options.maxOutputBytes} bytes)`);
  }
  return result;
}

function runLz4CompressBatchSync(inputs: Uint8Array[]): Lz4BatchCompressResultItem[] {
  const out: Lz4BatchCompressResultItem[] = new Array(inputs.length);
  for (let i = 0; i < inputs.length; i++) {
    const raw = inputs[i];
    const comp = lz4CompressBlock(raw);
    const useLz4 = comp.byteLength <= raw.byteLength;
    out[i] = {
      codec: useLz4 ? 2 : 1,
      data: useLz4 ? comp : raw,
    };
  }
  return out;
}

function runLz4DecompressBatchSync(
  items: Lz4BatchDecompressRequestItem[],
  maxOutputBytes: number = 4 * 1024 * 1024
): Array<Uint8Array | null> {
  const out: Array<Uint8Array | null> = new Array(items.length).fill(null);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.codec === 1) {
      if (
        Number.isInteger(it.expectedLen) &&
        it.expectedLen >= 0 &&
        it.expectedLen <= maxOutputBytes &&
        it.data.byteLength === it.expectedLen
      ) {
        const copy = new Uint8Array(it.expectedLen);
        copy.set(it.data);
        out[i] = copy;
      }
    } else if (it.codec === 2) {
      out[i] = lz4DecompressBlock(it.data, it.expectedLen, maxOutputBytes);
    }
  }
  return out;
}

function prepareTransferPayload(
  data: Uint8Array,
  transfer: boolean | undefined,
  seenBuffers: Set<ArrayBufferLike>
): Uint8Array {
  const isExactArrayBuffer =
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength;

  if (transfer && isExactArrayBuffer && !seenBuffers.has(data.buffer)) {
    seenBuffers.add(data.buffer);
    return data;
  }
  const cloned = data.slice();
  seenBuffers.add(cloned.buffer);
  return cloned;
}

function dispatchToWorker(
  op: 'deflate' | 'inflate' | 'zlib' | 'unzlib',
  data: Uint8Array,
  options?: AsyncCompressionOptions
): Promise<Uint8Array> {
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.resolve().then(() => runFallbackSync(op, data, options));
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const id = nextJobId++;
    pendingJobs.set(id, {
      resolve: (resp) => {
        if (resp.data) resolve(resp.data);
        else reject(new Error('Compression worker returned empty data'));
      },
      reject,
    });

    const seenBuffers = new Set<ArrayBufferLike>();
    const payload = prepareTransferPayload(data, options?.transfer, seenBuffers);
    const transferables: Transferable[] = [payload.buffer as ArrayBuffer];

    const request: CompressionRequest = {
      id,
      op,
      data: payload,
      level: options?.level,
      maxOutputBytes: options?.maxOutputBytes,
    };

    try {
      worker.postMessage(request, transferables);
    } catch {
      pendingJobs.delete(id);
      if (sharedWorker === worker) {
        sharedWorker = null;
      }
      try {
        worker.terminate();
      } catch {
        // Ignore terminate errors
      }
      workerDisabled = true;
      try {
        resolve(runFallbackSync(op, data, options));
      } catch (fallbackErr) {
        reject(fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr)));
      }
    }
  });
}

export function lz4CompressAsync(
  data: Uint8Array,
  options?: { transfer?: boolean }
): Promise<Uint8Array> {
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.resolve().then(() => lz4CompressBlock(data));
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const id = nextJobId++;
    pendingJobs.set(id, {
      resolve: (resp) => {
        if (resp.data) resolve(resp.data);
        else reject(new Error('Compression worker returned empty LZ4 payload'));
      },
      reject,
    });

    const seenBuffers = new Set<ArrayBufferLike>();
    const payload = prepareTransferPayload(data, options?.transfer, seenBuffers);
    const request: CompressionRequest = {
      id,
      op: 'lz4-compress',
      data: payload,
    };

    try {
      worker.postMessage(request, [payload.buffer as ArrayBuffer]);
    } catch {
      pendingJobs.delete(id);
      if (sharedWorker === worker) sharedWorker = null;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      workerDisabled = true;
      try {
        resolve(lz4CompressBlock(data));
      } catch (fallbackErr) {
        reject(fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr)));
      }
    }
  });
}

export function lz4DecompressAsync(
  data: Uint8Array,
  uncompressedLength: number,
  options?: { transfer?: boolean; maxOutputBytes?: number }
): Promise<Uint8Array | null> {
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.resolve().then(() =>
      lz4DecompressBlock(data, uncompressedLength, options?.maxOutputBytes)
    );
  }

  return new Promise<Uint8Array | null>((resolve) => {
    const id = nextJobId++;
    pendingJobs.set(id, {
      resolve: (resp) => resolve(resp.data ?? null),
      reject: () => resolve(null),
    });

    const seenBuffers = new Set<ArrayBufferLike>();
    const payload = prepareTransferPayload(data, options?.transfer, seenBuffers);
    const request: CompressionRequest = {
      id,
      op: 'lz4-decompress',
      data: payload,
      uncompressedLength,
      maxOutputBytes: options?.maxOutputBytes,
    };

    try {
      worker.postMessage(request, [payload.buffer as ArrayBuffer]);
    } catch {
      pendingJobs.delete(id);
      if (sharedWorker === worker) sharedWorker = null;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      workerDisabled = true;
      resolve(lz4DecompressBlock(data, uncompressedLength, options?.maxOutputBytes));
    }
  });
}

export function lz4CompressBatchAsync(
  inputs: Uint8Array[],
  options?: { transfer?: boolean }
): Promise<Lz4BatchCompressResultItem[]> {
  if (inputs.length === 0) return Promise.resolve([]);
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.resolve().then(() => runLz4CompressBatchSync(inputs));
  }

  return new Promise<Lz4BatchCompressResultItem[]>((resolve, reject) => {
    const id = nextJobId++;
    pendingJobs.set(id, {
      resolve: (resp) => {
        if (resp.lz4BatchResults) resolve(resp.lz4BatchResults);
        else reject(new Error('Compression worker returned empty LZ4 batch results'));
      },
      reject,
    });

    const seenBuffers = new Set<ArrayBufferLike>();
    const payloads: Uint8Array[] = new Array(inputs.length);
    const transferables: Transferable[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const p = prepareTransferPayload(inputs[i], options?.transfer, seenBuffers);
      payloads[i] = p;
      transferables.push(p.buffer as ArrayBuffer);
    }

    const request: CompressionRequest = {
      id,
      op: 'lz4-compress-batch',
      lz4BatchInputs: payloads,
    };

    try {
      worker.postMessage(request, transferables);
    } catch {
      pendingJobs.delete(id);
      if (sharedWorker === worker) sharedWorker = null;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      workerDisabled = true;
      try {
        resolve(runLz4CompressBatchSync(inputs));
      } catch (fallbackErr) {
        reject(fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr)));
      }
    }
  });
}

export function lz4DecompressBatchAsync(
  items: Lz4BatchDecompressRequestItem[],
  options?: { transfer?: boolean; maxOutputBytes?: number }
): Promise<Array<Uint8Array | null>> {
  if (items.length === 0) return Promise.resolve([]);
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.resolve().then(() => runLz4DecompressBatchSync(items, options?.maxOutputBytes));
  }

  return new Promise<Array<Uint8Array | null>>((resolve, reject) => {
    const id = nextJobId++;
    pendingJobs.set(id, {
      resolve: (resp) => {
        if (resp.lz4DecompressResults) resolve(resp.lz4DecompressResults);
        else reject(new Error('Compression worker returned empty LZ4 decompress batch results'));
      },
      reject,
    });

    const seenBuffers = new Set<ArrayBufferLike>();
    const prepared: Lz4BatchDecompressRequestItem[] = new Array(items.length);
    const transferables: Transferable[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const p = prepareTransferPayload(it.data, options?.transfer, seenBuffers);
      prepared[i] = {
        codec: it.codec,
        expectedLen: it.expectedLen,
        data: p,
      };
      transferables.push(p.buffer as ArrayBuffer);
    }

    const request: CompressionRequest = {
      id,
      op: 'lz4-decompress-batch',
      lz4DecompressItems: prepared,
      maxOutputBytes: options?.maxOutputBytes,
    };

    try {
      worker.postMessage(request, transferables);
    } catch {
      pendingJobs.delete(id);
      if (sharedWorker === worker) sharedWorker = null;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      workerDisabled = true;
      try {
        resolve(runLz4DecompressBatchSync(items, options?.maxOutputBytes));
      } catch (fallbackErr) {
        reject(fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr)));
      }
    }
  });
}

export function deflateAsync(
  data: Uint8Array,
  options?: AsyncCompressionOptions
): Promise<Uint8Array> {
  if (isNativeRustAvailable()) {
    return flateCompressNative('deflate', data, options?.level ?? 1);
  }
  return dispatchToWorker('deflate', data, options);
}

export function inflateAsync(
  data: Uint8Array,
  options?: AsyncCompressionOptions
): Promise<Uint8Array> {
  if (isNativeRustAvailable()) {
    return flateDecompressNative('inflate', data, options?.maxOutputBytes);
  }
  return dispatchToWorker('inflate', data, options);
}

export function zlibAsync(
  data: Uint8Array,
  options?: AsyncCompressionOptions
): Promise<Uint8Array> {
  if (isNativeRustAvailable()) {
    return flateCompressNative('zlib', data, options?.level ?? 1);
  }
  return dispatchToWorker('zlib', data, options);
}

export function unzlibAsync(
  data: Uint8Array,
  options?: AsyncCompressionOptions
): Promise<Uint8Array> {
  if (isNativeRustAvailable()) {
    return flateDecompressNative('unzlib', data, options?.maxOutputBytes);
  }
  return dispatchToWorker('unzlib', data, options);
}

export function disposeCompressionWorker(): void {
  if (sharedWorker) {
    sharedWorker.terminate();
    sharedWorker = null;
  }
  rejectAllPending(new Error('Compression worker disposed'));
  workerDisabled = false;
}
