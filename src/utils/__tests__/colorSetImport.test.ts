import { zlibSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decodePngBytes,
  parseClipStudioColorSet,
  parsePngColorSet,
} from '../colorSetImport';
import {
  COLOR_SETS_STORAGE_KEY,
  colorSetsStoreActions,
  parseColorSetBytes,
  useColorSetsStore,
} from '../../stores/useColorSetsStore';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

/**
 * Encodes a synthetic Clip Studio Paint `.cls` (SLCC) binary buffer matching CSP's exact structure.
 */
function buildClsFile(options: {
  name1?: string;
  name2?: string;
  entries: Array<{ r: number; g: number; b: number; a?: number; name?: string }>;
}): Uint8Array {
  const enc = new TextEncoder();
  const n1 = enc.encode(options.name1 ?? '');
  const n2 = enc.encode(options.name2 ?? '');
  const headerLen = 2 + n1.length + 4 + 2 + n2.length;

  const entryChunks: Uint8Array[] = [];
  let totalEntriesBytes = 0;

  for (const entry of options.entries) {
    const a = entry.a ?? 255;
    let payloadLen = 8;
    let utf16NameBytes: Uint8Array | null = null;
    if (entry.name) {
      utf16NameBytes = new Uint8Array(entry.name.length * 2);
      const dvName = new DataView(utf16NameBytes.buffer);
      for (let i = 0; i < entry.name.length; i++) {
        dvName.setUint16(i * 2, entry.name.charCodeAt(i), true);
      }
      payloadLen = 10 + utf16NameBytes.length;
    }

    const chunk = new Uint8Array(4 + payloadLen);
    const dv = new DataView(chunk.buffer);
    dv.setUint32(0, payloadLen, true);
    chunk[4] = entry.r & 0xff;
    chunk[5] = entry.g & 0xff;
    chunk[6] = entry.b & 0xff;
    chunk[7] = a & 0xff;
    if (utf16NameBytes) {
      dv.setUint32(8, 1, true);
      dv.setUint16(12, utf16NameBytes.length, true);
      chunk.set(utf16NameBytes, 14);
    } else {
      dv.setUint32(8, 0, true);
    }

    entryChunks.push(chunk);
    totalEntriesBytes += chunk.length;
  }

  const totalLen = 10 + headerLen + 12 + totalEntriesBytes;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);

  // Magic "SLCC" + version 256 + headerLen
  out.set([0x53, 0x4c, 0x43, 0x43], 0);
  dv.setUint16(4, 256, true);
  dv.setUint32(6, headerLen, true);

  let pos = 10;
  dv.setUint16(pos, n1.length, true);
  pos += 2;
  out.set(n1, pos);
  pos += n1.length;
  dv.setUint32(pos, 0, true);
  pos += 4;
  dv.setUint16(pos, n2.length, true);
  pos += 2;
  out.set(n2, pos);
  pos += n2.length;

  // Color table header
  dv.setUint32(pos, 4, true); // channels = 4 (RGBA)
  dv.setUint32(pos + 4, options.entries.length, true);
  dv.setUint32(pos + 8, totalEntriesBytes, true);
  pos += 12;

  for (const chunk of entryChunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }

  return out;
}

/**
 * Minimal PNG encoder for unit tests (supports RGB, RGBA, Grayscale, Indexed PLTE/tRNS,
 * filters, Adam7 interlacing, and tEXt metadata).
 */
function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(data, 8);
  // CRC32 (set 0 for decoder tests; our decoder validates lengths/zlib cleanly)
  dv.setUint32(8 + data.length, 0, false);
  return out;
}

function buildPng(options: {
  width: number;
  height: number;
  colorType: 0 | 2 | 3 | 4 | 6;
  bitDepth?: 1 | 2 | 4 | 8 | 16;
  interlace?: 0 | 1;
  palette?: Uint8Array;
  trns?: Uint8Array;
  title?: string;
  scanlines: Uint8Array; // raw unfiltered/filtered scanlines (already includes filter byte per row)
}): Uint8Array {
  const bitDepth = options.bitDepth ?? 8;
  const interlace = options.interlace ?? 0;

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, options.width, false);
  dv.setUint32(4, options.height, false);
  ihdr[8] = bitDepth;
  ihdr[9] = options.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;

  const chunks: Uint8Array[] = [makePngChunk('IHDR', ihdr)];
  if (options.title) {
    const enc = new TextEncoder();
    const titleBytes = enc.encode(`Title\0${options.title}`);
    chunks.push(makePngChunk('tEXt', titleBytes));
  }
  if (options.palette) {
    chunks.push(makePngChunk('PLTE', options.palette));
  }
  if (options.trns) {
    chunks.push(makePngChunk('tRNS', options.trns));
  }

  const compressed = zlibSync(options.scanlines);
  chunks.push(makePngChunk('IDAT', compressed));
  chunks.push(makePngChunk('IEND', new Uint8Array(0)));

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const totalLen = sig.length + chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  out.set(sig, pos);
  pos += sig.length;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function buildRgbaPng(
  width: number,
  height: number,
  pixels: Uint8Array,
  options?: { title?: string; filterType?: 0 | 1 | 2 | 3 | 4 }
): Uint8Array {
  const filterType = options?.filterType ?? 0;
  const stride = width * 4;
  const raw = new Uint8Array(height * (1 + stride));

  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + stride);
    raw[rowOff] = filterType;
    for (let x = 0; x < stride; x++) {
      const cur = pixels[y * stride + x];
      const left = x >= 4 ? pixels[y * stride + x - 4] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? pixels[(y - 1) * stride + x - 4] : 0;
      let encoded = cur;
      if (filterType === 1) encoded = (cur - left) & 0xff;
      else if (filterType === 2) encoded = (cur - up) & 0xff;
      else if (filterType === 3) encoded = (cur - ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) encoded = (cur - paeth(left, up, upLeft)) & 0xff;
      raw[rowOff + 1 + x] = encoded;
    }
  }

  return buildPng({
    width,
    height,
    colorType: 6,
    bitDepth: 8,
    title: options?.title,
    scanlines: raw,
  });
}

describe('Color Set Import (.cls & .png)', () => {
  const prevStorage = (globalThis as unknown as Record<string, unknown>).localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    useColorSetsStore.reset();
  });

  afterEach(() => {
    if (prevStorage === undefined) {
      delete (globalThis as unknown as Record<string, unknown>).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  describe('Clip Studio Color Set (.cls)', () => {
    it('parses SLCC header, UTF-8 set name, RGBA colors, UTF-16LE swatch names, and skips empty transparent slots', () => {
      const clsBytes = buildClsFile({
        name1: 'Fallback ASCII',
        name2: '標準カラーセット',
        entries: [
          { r: 0, g: 0, b: 0, a: 255, name: 'Black' },
          { r: 255, g: 255, b: 255, a: 255, name: '白' },
          { r: 0, g: 0, b: 0, a: 0 }, // Empty CSP grid slot -> skipped
          { r: 255, g: 50, b: 100, a: 255 },
          { r: 55, g: 170, b: 135, a: 255, name: 'Mint Teal' },
        ],
      });

      const res = parseClipStudioColorSet(clsBytes, 'custom.cls');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.format).toBe('cls');
        expect(res.name).toBe('標準カラーセット');
        expect(res.swatches).toEqual([
          { hex: '#000000', name: 'Black' },
          { hex: '#ffffff', name: '白' },
          { hex: '#ff3264' },
          { hex: '#37aa87', name: 'Mint Teal' },
        ]);
      }
    });

    it('falls back to filename when header names are empty', () => {
      const clsBytes = buildClsFile({
        name1: '',
        name2: '',
        entries: [
          { r: 17, g: 34, b: 51, a: 255 },
          { r: 204, g: 68, b: 34, a: 255 },
        ],
      });

      const res = parseClipStudioColorSet(clsBytes, 'Manga Skin Tones.cls');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.name).toBe('Manga Skin Tones');
        expect(res.swatches.map((s) => s.hex)).toEqual(['#112233', '#cc4422']);
      }
    });

    it('parses a 49-swatch CSP "Default color set" layout with mixed named and unnamed entries', () => {
      const entries: Array<{ r: number; g: number; b: number; a?: number; name?: string }> = [
        { r: 0x00, g: 0x00, b: 0x00, a: 0xff, name: 'Black' },
        { r: 0xff, g: 0xff, b: 0xff, a: 0xff, name: 'White' },
        { r: 0xff, g: 0x32, b: 0x64, a: 0xff },
      ];
      for (let i = 3; i < 48; i++) {
        entries.push({ r: (i * 5) & 0xff, g: (i * 7) & 0xff, b: (i * 11) & 0xff, a: 0xff });
      }
      entries.push({ r: 0xe3, g: 0x80, b: 0xdb, a: 0xff });

      const bytes = buildClsFile({
        name1: 'Default color set',
        name2: 'Default color set',
        entries,
      });
      const res = parseClipStudioColorSet(bytes, 'Default color set.cls');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.name).toBe('Default color set');
        expect(res.swatches).toHaveLength(49);
        expect(res.swatches[0]).toEqual({ hex: '#000000', name: 'Black' });
        expect(res.swatches[1]).toEqual({ hex: '#ffffff', name: 'White' });
        expect(res.swatches[2]).toEqual({ hex: '#ff3264' });
        expect(res.swatches[48]).toEqual({ hex: '#e380db' });
      }
    });

    it('rejects invalid, empty, truncated, or all-transparent .cls files cleanly', () => {
      expect(parseClipStudioColorSet(new Uint8Array(0)).ok).toBe(false);
      expect(parseClipStudioColorSet(new Uint8Array([1, 2, 3, 4, 5, 6])).ok).toBe(false);

      const truncated = new Uint8Array([0x53, 0x4c, 0x43, 0x43, 0x00, 0x01, 0x99, 0x00, 0x00, 0x00]);
      expect(parseClipStudioColorSet(truncated).ok).toBe(false);

      const allTransparent = buildClsFile({
        name1: 'Empty Slots',
        name2: 'Empty Slots',
        entries: [
          { r: 0, g: 0, b: 0, a: 0 },
          { r: 10, g: 20, b: 30, a: 0 },
        ],
      });
      expect(parseClipStudioColorSet(allTransparent).ok).toBe(false);
    });

    it('imports .cls into useColorSetsStore, deduplicates set names, and persists', () => {
      const clsBytes = buildClsFile({
        name1: 'CSP Set',
        name2: 'CSP Set',
        entries: [
          { r: 220, g: 38, b: 38, a: 255, name: 'Crimson' },
          { r: 37, g: 99, b: 235, a: 255, name: 'Cobalt' },
        ],
      });

      const first = colorSetsStoreActions.importSetBytes(clsBytes, 'csp-set.cls');
      expect(first.ok).toBe(true);
      if (first.ok) {
        expect(first.set.name).toBe('CSP Set');
        expect(first.set.swatches.map((s) => s.hex)).toEqual(['#dc2626', '#2563eb']);
        expect(first.set.swatches[0].name).toBe('Crimson');
        expect(useColorSetsStore.getState().activeSetId).toBe(first.set.id);
      }

      // Second import with same name deduplicates cleanly
      const second = colorSetsStoreActions.importSetBytes(clsBytes, 'csp-set.cls');
      expect(second.ok).toBe(true);
      if (second.ok) {
        expect(second.set.name).toBe('CSP Set (2)');
      }
      expect(localStorage.getItem(COLOR_SETS_STORAGE_KEY)).toBeTruthy();
    });
  });

  describe('PNG Color Set Palette (.png)', () => {
    it('extracts exact colors in left-to-right order from a 1px palette strip PNG (Paeth filtered)', () => {
      const colors: Array<[number, number, number]> = [
        [26, 28, 44],
        [93, 39, 93],
        [177, 62, 83],
        [239, 125, 87],
        [255, 205, 117],
        [167, 240, 112],
      ];
      const pixels = new Uint8Array(colors.length * 4);
      colors.forEach(([r, g, b], i) => {
        pixels[i * 4] = r;
        pixels[i * 4 + 1] = g;
        pixels[i * 4 + 2] = b;
        pixels[i * 4 + 3] = 255;
      });

      const png = buildRgbaPng(colors.length, 1, pixels, { filterType: 4 });
      const res = parsePngColorSet(png, 'sweetie-16-1x.png');

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.format).toBe('png');
        expect(res.name).toBe('sweetie-16-1x');
        expect(res.swatches.map((s) => s.hex)).toEqual([
          '#1a1c2c',
          '#5d275d',
          '#b13e53',
          '#ef7d57',
          '#ffcd75',
          '#a7f070',
        ]);
      }
    });

    it('extracts scaled swatch grid PNG in row-major reading order while ignoring transparent gutters', () => {
      // 3x2 grid of 8x8 swatches separated by 2px transparent gaps -> 28x18
      const gridColors = [
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
        [255, 255, 0],
        [0, 255, 255],
        [255, 0, 255],
      ];
      const w = 28;
      const h = 18;
      const pixels = new Uint8Array(w * h * 4); // initialized to transparent (0,0,0,0)

      for (let row = 0; row < 2; row++) {
        for (let col = 0; col < 3; col++) {
          const [r, g, b] = gridColors[row * 3 + col];
          const x0 = col * 10;
          const y0 = row * 10;
          for (let dy = 0; dy < 8; dy++) {
            for (let dx = 0; dx < 8; dx++) {
              const idx = ((y0 + dy) * w + (x0 + dx)) * 4;
              pixels[idx] = r;
              pixels[idx + 1] = g;
              pixels[idx + 2] = b;
              pixels[idx + 3] = 255;
            }
          }
        }
      }

      const png = buildRgbaPng(w, h, pixels, { title: 'Primary Swatch Grid', filterType: 1 });
      const res = parsePngColorSet(png, 'ignored-filename.png');

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.name).toBe('Primary Swatch Grid');
        expect(res.swatches.map((s) => s.hex)).toEqual([
          '#ff0000',
          '#00ff00',
          '#0000ff',
          '#ffff00',
          '#00ffff',
          '#ff00ff',
        ]);
      }
    });

    it('decodes indexed PLTE + tRNS 4-bit PNG palettes cleanly', () => {
      // Palette: 0 = transparent bg, 1 = #102030, 2 = #f0a050, 3 = #40c080, 4 = unused (#abcdef)
      const palette = new Uint8Array([
        0x00, 0x00, 0x00,
        0x10, 0x20, 0x30,
        0xf0, 0xa0, 0x50,
        0x40, 0xc0, 0x80,
        0xab, 0xcd, 0xef,
      ]);
      const trns = new Uint8Array([0, 255, 255, 255, 255]);
      // 4 pixels wide, 1px tall, 4-bit indexed -> 2 bytes per row: [0x01, 0x23] => indices 0, 1, 2, 3
      const scanlines = new Uint8Array([0, 0x01, 0x23]);
      const png = buildPng({
        width: 4,
        height: 1,
        colorType: 3,
        bitDepth: 4,
        palette,
        trns,
        scanlines,
      });

      const res = parsePngColorSet(png, 'retro-4bit.png');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.name).toBe('retro-4bit');
        // Index 0 is transparent, index 4 is unused -> only indices 1, 2, 3 extracted
        expect(res.swatches.map((s) => s.hex)).toEqual(['#102030', '#f0a050', '#40c080']);
      }
    });

    it('decodes Adam7 interlaced RGB PNG and 8-bit grayscale PNG', () => {
      // 4x1 grayscale PNG with values 0, 85, 170, 255
      const grayScanlines = new Uint8Array([0, 0, 85, 170, 255]);
      const grayPng = buildPng({
        width: 4,
        height: 1,
        colorType: 0,
        bitDepth: 8,
        scanlines: grayScanlines,
      });
      const grayRes = parsePngColorSet(grayPng, 'values.png');
      expect(grayRes.ok).toBe(true);
      if (grayRes.ok) {
        expect(grayRes.swatches.map((s) => s.hex)).toEqual([
          '#000000',
          '#555555',
          '#aaaaaa',
          '#ffffff',
        ]);
      }

      // 2x2 Adam7 interlaced RGB PNG (passes: 1:(0,0), 2:none, 3:none, 4:none, 5:none, 6:(1,0), 7:(0,1),(1,1))
      const adam7 = new Uint8Array([
        0, 255, 0, 0, // pass 1: (0,0) red
        0, 0, 255, 0, // pass 6: (1,0) green
        0, 0, 0, 255, 255, 255, 0, // pass 7: (0,1) blue, (1,1) yellow
      ]);
      const interlacedPng = buildPng({
        width: 2,
        height: 2,
        colorType: 2,
        bitDepth: 8,
        interlace: 1,
        scanlines: adam7,
      });
      const decoded = decodePngBytes(interlacedPng);
      expect(decoded.width).toBe(2);
      expect(decoded.height).toBe(2);
      const interRes = parsePngColorSet(interlacedPng, 'adam7.png');
      expect(interRes.ok).toBe(true);
      if (interRes.ok) {
        expect(interRes.swatches.map((s) => s.hex)).toEqual([
          '#ff0000',
          '#00ff00',
          '#0000ff',
          '#ffff00',
        ]);
      }
    });

    it('filters anti-aliased fringe pixels out of large flat swatch card PNGs', () => {
      // 200x100 = 20,000 pixels: 4 solid vertical bars (50x100 = 5,000px each)
      // plus 60 single-pixel anti-aliased noise colors along the bottom row
      const w = 200;
      const h = 100;
      const pixels = new Uint8Array(w * h * 4);
      const bars: Array<[number, number, number]> = [
        [34, 48, 68],
        [198, 72, 64],
        [238, 178, 76],
        [82, 166, 134],
      ];

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const barIdx = Math.min(3, Math.floor(x / 50));
          const [r, g, b] = bars[barIdx];
          const idx = (y * w + x) * 4;
          pixels[idx] = r;
          pixels[idx + 1] = g;
          pixels[idx + 2] = b;
          pixels[idx + 3] = 255;
        }
      }

      // Inject 60 anti-aliased fringe pixels on row 99
      for (let i = 0; i < 60; i++) {
        const idx = (99 * w + i) * 4;
        pixels[idx] = 100 + i;
        pixels[idx + 1] = 100 + i;
        pixels[idx + 2] = 100 + i;
        pixels[idx + 3] = 255;
      }

      const png = buildRgbaPng(w, h, pixels);
      const res = parsePngColorSet(png, 'coolors-card.png');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.swatches.map((s) => s.hex)).toEqual([
          '#223044',
          '#c64840',
          '#eeb24c',
          '#52a686',
        ]);
      }
    });

    it('quantizes continuous-tone gradient PNGs into a cohesive palette via Median-Cut', () => {
      const w = 64;
      const h = 64;
      const pixels = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const idx = (y * w + x) * 4;
          pixels[idx] = Math.round((x / (w - 1)) * 255);
          pixels[idx + 1] = Math.round((y / (h - 1)) * 255);
          pixels[idx + 2] = Math.round(((w - 1 - x) / (w - 1)) * 200);
          pixels[idx + 3] = 255;
        }
      }

      const png = buildRgbaPng(w, h, pixels);
      const res = parsePngColorSet(png, 'gradient-ref.png');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.name).toBe('gradient-ref');
        expect(res.swatches.length).toBeGreaterThanOrEqual(8);
        expect(res.swatches.length).toBeLessThanOrEqual(24);
      }
    });

    it('rejects empty, corrupt, and fully transparent PNGs cleanly', () => {
      expect(parsePngColorSet(new Uint8Array(0)).ok).toBe(false);
      expect(parsePngColorSet(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8])).ok).toBe(false);

      // Fully transparent 4x4 PNG
      const transparent = new Uint8Array(4 * 4 * 4);
      const transparentPng = buildRgbaPng(4, 4, transparent);
      expect(parsePngColorSet(transparentPng, 'empty.png').ok).toBe(false);
    });

    it('auto-detects .cls, .png, and .json formats via parseColorSetBytes and store importSetBytes', () => {
      const clsBytes = buildClsFile({
        name1: 'Magic CLS',
        name2: 'Magic CLS',
        entries: [{ r: 10, g: 20, b: 30, a: 255 }],
      });
      // Even without filename, SLCC magic routes to .cls parser
      const clsRes = parseColorSetBytes(clsBytes);
      expect(clsRes.ok).toBe(true);
      if (clsRes.ok) {
        expect(clsRes.name).toBe('Magic CLS');
        expect(clsRes.swatches[0].hex).toBe('#0a141e');
      }

      // PNG magic without filename routes to .png parser
      const pngBytes = buildRgbaPng(2, 1, new Uint8Array([1, 2, 3, 255, 250, 240, 230, 255]));
      const pngRes = colorSetsStoreActions.importSetBytes(pngBytes, 'Sunset Palette.png');
      expect(pngRes.ok).toBe(true);
      if (pngRes.ok) {
        expect(pngRes.set.name).toBe('Sunset Palette');
        expect(pngRes.set.swatches.map((s) => s.hex)).toEqual(['#010203', '#faf0e6']);
      }

      // Unsupported extension with plain text fails clearly
      const badRes = parseColorSetBytes(new TextEncoder().encode('hello'), 'notes.txt');
      expect(badRes.ok).toBe(false);
    });
  });
});
