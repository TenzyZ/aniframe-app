import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OPEN_FILES_EVENT,
  findOpenDocumentBySourcePath,
  listenForOpenFiles,
  normalizePathForComparison,
  takePendingOpenFiles,
} from '../osFileOpen';
import { DocumentTab } from '../../types/editor';

const mockInvoke = vi.fn();
const mockListen = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => mockListen(...args),
}));

function makeTab(id: string, name: string, sourcePath?: string, savedPath?: string): DocumentTab {
  return {
    id,
    name,
    dimensions: { width: 1920, height: 1080, dpi: 300 },
    colorMode: 'color',
    layers: [],
    activeLayerId: 'layer-1',
    sourcePath,
    savedFileInfo: savedPath
      ? { name, path: savedPath, extension: '.ink' }
      : undefined,
  };
}

describe('OS file-open & single-instance path handling', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const savedWindow = g.window;

  beforeEach(() => {
    mockInvoke.mockReset();
    mockListen.mockReset();
  });

  afterEach(() => {
    if (savedWindow === undefined) {
      delete g.window;
    } else {
      g.window = savedWindow;
    }
  });

  it('normalizes Windows verbatim prefixes, slashes, and drive casing consistently', () => {
    expect(normalizePathForComparison('\\\\?\\C:\\Users\\Artist\\Chapter 1.ink')).toBe(
      'c:/users/artist/chapter 1.ink'
    );
    expect(normalizePathForComparison('C:/Users/Artist/Chapter 1.ink')).toBe(
      'c:/users/artist/chapter 1.ink'
    );
    expect(normalizePathForComparison('\\\\?\\UNC\\Server\\Share\\Art.ink')).toBe(
      '//server/share/art.ink'
    );
    expect(normalizePathForComparison('/Users/artist/Art.ink')).toBe('/Users/artist/Art.ink');
    expect(normalizePathForComparison('')).toBe('');
  });

  it('matches already-open document tabs by sourcePath or savedFileInfo.path to prevent duplicate tabs', () => {
    const docs: DocumentTab[] = [
      makeTab('doc-1', 'Cover.ink', 'C:\\Projects\\Manga\\Cover.ink'),
      makeTab('doc-2', 'Page 2.ink', undefined, '\\\\?\\C:\\Projects\\Manga\\Page 2.ink'),
    ];

    expect(findOpenDocumentBySourcePath(docs, 'c:/projects/manga/cover.ink')?.id).toBe('doc-1');
    expect(findOpenDocumentBySourcePath(docs, '\\\\?\\C:\\Projects\\Manga\\Cover.ink')?.id).toBe(
      'doc-1'
    );
    expect(findOpenDocumentBySourcePath(docs, 'C:\\Projects\\Manga\\PAGE 2.INK')?.id).toBe('doc-2');
    expect(findOpenDocumentBySourcePath(docs, 'C:\\Projects\\Manga\\Page 3.ink')).toBeUndefined();
  });

  it('returns empty array and no-op unlisten outside Tauri desktop environment', async () => {
    g.window = {};
    expect(await takePendingOpenFiles()).toEqual([]);
    const unlisten = await listenForOpenFiles(() => {});
    expect(typeof unlisten).toBe('function');
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockListen).not.toHaveBeenCalled();
  });

  it('drains cold-launch pending .ink files and forwards warm single-instance events in Tauri', async () => {
    g.window = { __TAURI_INTERNALS__: {} };

    mockInvoke.mockResolvedValueOnce(['C:\\Art\\LaunchDoc.ink', '', 'C:\\Art\\Second.ink']);
    const pending = await takePendingOpenFiles();
    expect(mockInvoke).toHaveBeenCalledWith('take_pending_open_files');
    expect(pending).toEqual(['C:\\Art\\LaunchDoc.ink', 'C:\\Art\\Second.ink']);

    let capturedHandler: ((event: { payload: string[] }) => void) | null = null;
    const mockUnlisten = vi.fn();
    mockListen.mockImplementationOnce(
      async (eventName: string, cb: (event: { payload: string[] }) => void) => {
        expect(eventName).toBe(OPEN_FILES_EVENT);
        capturedHandler = cb;
        return mockUnlisten;
      }
    );

    const received: string[][] = [];
    const unlisten = await listenForOpenFiles((paths) => {
      received.push(paths);
    });

    expect(capturedHandler).not.toBeNull();
    capturedHandler!({ payload: ['C:\\Art\\WarmOpened.ink'] });
    capturedHandler!({ payload: [] });
    capturedHandler!({ payload: ['C:\\Art\\WarmOpened2.ink', '   '] });

    expect(received).toEqual([['C:\\Art\\WarmOpened.ink'], ['C:\\Art\\WarmOpened2.ink']]);
    unlisten();
    expect(mockUnlisten).toHaveBeenCalledTimes(1);
  });
});
