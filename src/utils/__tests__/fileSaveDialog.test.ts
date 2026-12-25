import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockTauriInvoke = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockTauriInvoke(...args),
}));

import {
  getRememberedSaveDir,
  normalizePickerExtensions,
  rememberSaveDir,
  saveFileWithDialog,
} from '../fileSaveDialog';
import { exportBrushToInkbFile } from '../inkbBrushFormat';
import type { CspBrush } from '../../types/editor';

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

interface MockAnchorElement {
  href: string;
  download: string;
  style: Record<string, string>;
  click: ReturnType<typeof vi.fn>;
}

describe('fileSaveDialog', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  let prevWindow: unknown;
  let prevDocument: unknown;
  let prevLocalStorage: unknown;
  let prevCreateObjectURL: typeof URL.createObjectURL;
  let prevRevokeObjectURL: typeof URL.revokeObjectURL;

  let mockWindow: Record<string, unknown>;
  let createdAnchors: MockAnchorElement[];

  beforeEach(() => {
    vi.clearAllMocks();
    prevWindow = g.window;
    prevDocument = g.document;
    prevLocalStorage = g.localStorage;
    prevCreateObjectURL = URL.createObjectURL;
    prevRevokeObjectURL = URL.revokeObjectURL;

    const storage = createMemoryStorage();
    createdAnchors = [];
    mockWindow = {
      localStorage: storage,
    };

    g.window = mockWindow;
    g.localStorage = storage;
    g.document = {
      createElement: vi.fn((tag: string) => {
        const el: MockAnchorElement = {
          href: '',
          download: '',
          style: {},
          click: vi.fn(),
        };
        if (tag === 'a') {
          createdAnchors.push(el);
        }
        return el;
      }),
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn(),
      },
    };
  });

  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevLocalStorage === undefined) delete g.localStorage;
    else g.localStorage = prevLocalStorage;
    URL.createObjectURL = prevCreateObjectURL;
    URL.revokeObjectURL = prevRevokeObjectURL;
  });

  describe('normalizePickerExtensions', () => {
    it('normalizes single and multi-dot extensions cleanly', () => {
      expect(
        normalizePickerExtensions(['.inkb', 'INKTHEME', '.inkcolorset.json', '.json', '  ', ''])
      ).toEqual(['.inkb', '.inktheme', '.json']);
    });
  });

  describe('Tauri Desktop native OS Save As dialog', () => {
    beforeEach(() => {
      mockWindow.__TAURI_INTERNALS__ = {
        invoke: (...args: unknown[]) => mockTauriInvoke(...args),
      };
    });

    it('invokes native_save_file_with_dialog with headers and remembers last directory per category', async () => {
      mockTauriInvoke.mockResolvedValueOnce({
        saved: true,
        canceled: false,
        fileName: 'Ink_Pen.inkb',
        path: 'D:\\Art\\Brushes\\Ink_Pen.inkb',
        directory: 'D:\\Art\\Brushes',
      });

      const res1 = await saveFileWithDialog({
        data: new Uint8Array([1, 2, 3, 4]),
        suggestedName: 'Ink Pen.inkb',
        mimeType: 'application/octet-stream',
        description: 'Aniframe Brush',
        extensions: ['.inkb'],
        category: 'brush',
        title: 'Save Brush As',
      });

      expect(res1).toEqual({
        saved: true,
        canceled: false,
        fileName: 'Ink_Pen.inkb',
        path: 'D:\\Art\\Brushes\\Ink_Pen.inkb',
        directory: 'D:\\Art\\Brushes',
        method: 'native-dialog',
      });

      expect(mockTauriInvoke).toHaveBeenCalledTimes(1);
      const [cmd, payload, opts] = mockTauriInvoke.mock.calls[0];
      expect(cmd).toBe('native_save_file_with_dialog');
      expect(payload).toBeInstanceOf(Uint8Array);
      expect(Array.from(payload as Uint8Array)).toEqual([1, 2, 3, 4]);
      expect((opts as { headers: Record<string, string> }).headers['x-suggested-name']).toBe(
        encodeURIComponent('Ink Pen.inkb')
      );
      expect((opts as { headers: Record<string, string> }).headers['x-extensions']).toBe('inkb');
      expect((opts as { headers: Record<string, string> }).headers['x-dialog-title']).toBe(
        encodeURIComponent('Save Brush As')
      );
      expect((opts as { headers: Record<string, string> }).headers['x-initial-dir']).toBeUndefined();

      expect(getRememberedSaveDir('brush')).toBe('D:\\Art\\Brushes');
      expect(getRememberedSaveDir('theme')).toBeNull();

      // Second save in the same category passes remembered initial directory
      mockTauriInvoke.mockResolvedValueOnce({
        saved: true,
        canceled: false,
        fileName: 'Watercolor.inkb',
        path: 'D:\\Art\\Brushes\\Watercolor.inkb',
        directory: 'D:\\Art\\Brushes',
      });

      await saveFileWithDialog({
        data: 'brush-data',
        suggestedName: 'Watercolor.inkb',
        description: 'Aniframe Brush',
        extensions: ['.inkb'],
        category: 'brush',
      });

      const [, , opts2] = mockTauriInvoke.mock.calls[1];
      expect((opts2 as { headers: Record<string, string> }).headers['x-initial-dir']).toBe(
        encodeURIComponent('D:\\Art\\Brushes')
      );

      // Different category remembers its own folder independently
      rememberSaveDir('theme', 'D:\\Art\\Themes');
      mockTauriInvoke.mockResolvedValueOnce({
        saved: true,
        canceled: false,
        fileName: 'Dark.inktheme',
        path: 'D:\\Art\\Themes\\Dark.inktheme',
        directory: 'D:\\Art\\Themes',
      });
      await saveFileWithDialog({
        data: '{}',
        suggestedName: 'Dark.inktheme',
        description: 'Aniframe Theme',
        extensions: ['.inktheme'],
        category: 'theme',
      });
      const [, , opts3] = mockTauriInvoke.mock.calls[2];
      expect((opts3 as { headers: Record<string, string> }).headers['x-initial-dir']).toBe(
        encodeURIComponent('D:\\Art\\Themes')
      );
    });

    it('respects user cancel in native dialog without falling back to web picker or download', async () => {
      const mockPicker = vi.fn();
      mockWindow.showSaveFilePicker = mockPicker;

      mockTauriInvoke.mockResolvedValueOnce({
        saved: false,
        canceled: true,
      });

      const res = await saveFileWithDialog({
        data: '{"theme":true}',
        suggestedName: 'MyTheme.inktheme',
        description: 'Aniframe Theme',
        extensions: ['.inktheme'],
        category: 'theme',
      });

      expect(res.canceled).toBe(true);
      expect(res.saved).toBe(false);
      expect(res.method).toBe('native-dialog');
      expect(mockPicker).not.toHaveBeenCalled();
      expect(createdAnchors).toHaveLength(0);
    });
  });

  describe('Browser File System Access API (showSaveFilePicker)', () => {
    it('opens showSaveFilePicker with category id and writes payload', async () => {
      const write = vi.fn().mockResolvedValue(undefined);
      const close = vi.fn().mockResolvedValue(undefined);
      const mockPicker = vi.fn().mockResolvedValue({
        name: 'StudioLayout.inkworkspace',
        createWritable: vi.fn().mockResolvedValue({ write, close }),
      });
      mockWindow.showSaveFilePicker = mockPicker;

      const res = await saveFileWithDialog({
        data: '{"workspace":1}',
        suggestedName: 'StudioLayout.inkworkspace',
        mimeType: 'application/json;charset=utf-8',
        description: 'Aniframe Workspace',
        extensions: ['.inkworkspace', '.json'],
        category: 'workspace',
      });

      expect(res).toEqual({
        saved: true,
        canceled: false,
        fileName: 'StudioLayout.inkworkspace',
        method: 'web-picker',
      });
      expect(mockPicker).toHaveBeenCalledWith({
        suggestedName: 'StudioLayout.inkworkspace',
        id: 'aniframe-workspace',
        types: [
          {
            description: 'Aniframe Workspace',
            accept: { 'application/json': ['.inkworkspace', '.json'] },
          },
        ],
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('treats AbortError as a clean cancel without falling back to anchor download', async () => {
      const abortErr = new DOMException('The user aborted a request.', 'AbortError');
      const mockPicker = vi.fn().mockRejectedValue(abortErr);
      mockWindow.showSaveFilePicker = mockPicker;

      const res = await saveFileWithDialog({
        data: '{}',
        suggestedName: 'Palette.inkcolorset.json',
        mimeType: 'application/json',
        description: 'Aniframe Color Set',
        extensions: ['.inkcolorset.json'],
        category: 'color-set',
      });

      expect(res.canceled).toBe(true);
      expect(res.saved).toBe(false);
      expect(res.method).toBe('web-picker');
      expect(createdAnchors).toHaveLength(0);
    });

    it('retries showSaveFilePicker without restrictive types if custom extension throws TypeError', async () => {
      const write = vi.fn().mockResolvedValue(undefined);
      const close = vi.fn().mockResolvedValue(undefined);
      const mockPicker = vi
        .fn()
        .mockRejectedValueOnce(new TypeError('Invalid file extension'))
        .mockResolvedValueOnce({
          name: 'Custom.inkb',
          createWritable: vi.fn().mockResolvedValue({ write, close }),
        });
      mockWindow.showSaveFilePicker = mockPicker;

      const res = await saveFileWithDialog({
        data: new Uint8Array([9, 8, 7]),
        suggestedName: 'Custom.inkb',
        description: 'Aniframe Brush',
        extensions: ['.inkb'],
        category: 'brush',
      });

      expect(res.saved).toBe(true);
      expect(res.method).toBe('web-picker');
      expect(mockPicker).toHaveBeenCalledTimes(2);
      expect(mockPicker.mock.calls[1][0]).toEqual({
        suggestedName: 'Custom.inkb',
        id: 'aniframe-brush',
      });
    });
  });

  describe('Anchor download fallback', () => {
    it('triggers anchor download when neither Tauri nor showSaveFilePicker is available', async () => {
      URL.createObjectURL = vi.fn(() => 'blob:mock-url');
      URL.revokeObjectURL = vi.fn();

      const res = await saveFileWithDialog({
        data: 'hello',
        suggestedName: 'actions.json',
        mimeType: 'application/json',
        description: 'Auto Actions',
        extensions: ['.json'],
        category: 'auto-action',
      });

      expect(res).toEqual({
        saved: true,
        canceled: false,
        fileName: 'actions.json',
        method: 'download',
      });
      expect(createdAnchors).toHaveLength(1);
      expect(createdAnchors[0].download).toBe('actions.json');
      expect(createdAnchors[0].click).toHaveBeenCalledTimes(1);
    });

    it('does not download when fallbackToDownload is false', async () => {
      await expect(
        saveFileWithDialog({
          data: 'hello',
          suggestedName: 'doc.ink',
          description: 'Ink Project',
          extensions: ['.ink'],
          category: 'project',
          fallbackToDownload: false,
        })
      ).rejects.toThrow('Save dialog is not available');

      expect(createdAnchors).toHaveLength(0);
    });
  });

  describe('exportBrushToInkbFile integration', () => {
    it('routes .inkb export through native save dialog and handles cancel cleanly', async () => {
      mockWindow.__TAURI_INTERNALS__ = {
        invoke: (...args: unknown[]) => mockTauriInvoke(...args),
      };
      mockTauriInvoke.mockResolvedValueOnce({
        saved: false,
        canceled: true,
      });

      const brush: CspBrush = {
        id: 'test-ink-pen',
        name: 'Test Ink Pen',
        category: 'pen',
        badge: 'INKB',
        desc: 'Test',
        tipDataUrl:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
        tipWidth: 1,
        tipHeight: 1,
        size: 16,
        minSizeFactor: 0.1,
        opacity: 1,
        flow: 1,
        spacing: 0.05,
        hardness: 0.9,
        thickness: 1,
        angle: 0,
        usePressure: true,
        smoothing: true,
        stabilization: 10,
        importedAt: Date.now(),
      };

      const res = await exportBrushToInkbFile(brush);
      expect(res.exported).toBe(false);
      expect(mockTauriInvoke).toHaveBeenCalledTimes(1);
      expect(mockTauriInvoke.mock.calls[0][0]).toBe('native_save_file_with_dialog');
    });
  });
});
