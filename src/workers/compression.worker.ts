import { deflateSync, inflateSync, zlibSync, unzlibSync } from 'fflate';
import { lz4CompressBlock, lz4DecompressBlock } from '../utils/lz4';

export type CompressionOp =
  | 'deflate'
  | 'inflate'
  | 'zlib'
  | 'unzlib'
  | 'lz4-compress'
  | 'lz4-decompress'
  | 'lz4-compress-batch'
  | 'lz4-decompress-batch';

export interface Lz4BatchCompressResultItem {
  codec: number;
  data: Uint8Array;
}

export interface Lz4BatchDecompressRequestItem {
  codec: number;
  expectedLen: number;
  data: Uint8Array;
}

export interface CompressionRequest {
  id: number;
  op: CompressionOp;
  data?: Uint8Array;
  level?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  uncompressedLength?: number;
  maxOutputBytes?: number;
  lz4BatchInputs?: Uint8Array[];
  lz4DecompressItems?: Lz4BatchDecompressRequestItem[];
}

export interface CompressionResponse {
  id: number;
  ok: boolean;
  data?: Uint8Array;
  lz4BatchResults?: Lz4BatchCompressResultItem[];
  lz4DecompressResults?: Array<Uint8Array | null>;
  error?: string;
}

const DEFAULT_LZ4_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const TILE_CODEC_RAW = 1;
const TILE_CODEC_LZ4 = 2;

function toExactBuffer(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();
}

export function processCompressionRequest(request: CompressionRequest): {
  response: CompressionResponse;
  transfer: Transferable[];
} {
  const { id, op, data, level, uncompressedLength, maxOutputBytes } = request;
  try {
    if (op === 'lz4-compress-batch') {
      const inputs = request.lz4BatchInputs ?? [];
      const results: Lz4BatchCompressResultItem[] = new Array(inputs.length);
      const transfer: Transferable[] = [];
      const seenBuffers = new Set<ArrayBufferLike>();

      for (let i = 0; i < inputs.length; i++) {
        const raw = inputs[i];
        const comp = lz4CompressBlock(raw);
        const useLz4 = comp.byteLength <= raw.byteLength;
        let payload = toExactBuffer(useLz4 ? comp : raw);
        if (seenBuffers.has(payload.buffer)) {
          payload = payload.slice();
        }
        seenBuffers.add(payload.buffer);
        transfer.push(payload.buffer as ArrayBuffer);
        results[i] = {
          codec: useLz4 ? TILE_CODEC_LZ4 : TILE_CODEC_RAW,
          data: payload,
        };
      }

      return {
        response: { id, ok: true, lz4BatchResults: results },
        transfer,
      };
    }

    if (op === 'lz4-decompress-batch') {
      const items = request.lz4DecompressItems ?? [];
      const ceiling = maxOutputBytes ?? DEFAULT_LZ4_MAX_OUTPUT_BYTES;
      const results: Array<Uint8Array | null> = new Array(items.length).fill(null);
      const transfer: Transferable[] = [];
      const seenBuffers = new Set<ArrayBufferLike>();

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        let decoded: Uint8Array | null = null;
        if (item.codec === TILE_CODEC_RAW) {
          if (
            Number.isInteger(item.expectedLen) &&
            item.expectedLen >= 0 &&
            item.expectedLen <= ceiling &&
            item.data.byteLength === item.expectedLen
          ) {
            decoded = toExactBuffer(item.data);
          }
        } else if (item.codec === TILE_CODEC_LZ4) {
          decoded = lz4DecompressBlock(item.data, item.expectedLen, ceiling);
          if (decoded) {
            decoded = toExactBuffer(decoded);
          }
        }

        if (decoded) {
          if (seenBuffers.has(decoded.buffer)) {
            decoded = decoded.slice();
          }
          seenBuffers.add(decoded.buffer);
          transfer.push(decoded.buffer as ArrayBuffer);
          results[i] = decoded;
        }
      }

      return {
        response: { id, ok: true, lz4DecompressResults: results },
        transfer,
      };
    }

    if (!data) {
      return {
        response: { id, ok: false, error: `Missing payload for compression op "${op}"` },
        transfer: [],
      };
    }

    let result: Uint8Array;
    if (op === 'lz4-compress') {
      result = lz4CompressBlock(data);
    } else if (op === 'lz4-decompress') {
      const expected = uncompressedLength ?? -1;
      const decoded = lz4DecompressBlock(data, expected, maxOutputBytes ?? DEFAULT_LZ4_MAX_OUTPUT_BYTES);
      if (!decoded) {
        return {
          response: { id, ok: false, error: 'Invalid or corrupt LZ4 block' },
          transfer: [],
        };
      }
      result = decoded;
    } else if (op === 'deflate') {
      result = deflateSync(data, { level: level ?? 1 });
    } else if (op === 'zlib') {
      result = zlibSync(data, { level: level ?? 1 });
    } else if (op === 'inflate') {
      result = inflateSync(data);
    } else {
      result = unzlibSync(data);
    }

    if (maxOutputBytes !== undefined && result.byteLength > maxOutputBytes) {
      return {
        response: {
          id,
          ok: false,
          error: `Decompressed payload exceeds safety ceiling (${maxOutputBytes} bytes)`,
        },
        transfer: [],
      };
    }

    const exact = toExactBuffer(result);
    return {
      response: { id, ok: true, data: exact },
      transfer: [exact.buffer as ArrayBuffer],
    };
  } catch (err) {
    return {
      response: {
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      transfer: [],
    };
  }
}

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<CompressionRequest>) => void) | null;
  postMessage(message: CompressionResponse, transfer?: Transferable[]): void;
}

if (typeof self !== 'undefined' && typeof (self as unknown as WorkerScopeLike).postMessage === 'function') {
  const scope = self as unknown as WorkerScopeLike;
  scope.onmessage = (event: MessageEvent<CompressionRequest>) => {
    const { response, transfer } = processCompressionRequest(event.data);
    if (transfer.length > 0) {
      scope.postMessage(response, transfer);
    } else {
      scope.postMessage(response);
    }
  };
}
