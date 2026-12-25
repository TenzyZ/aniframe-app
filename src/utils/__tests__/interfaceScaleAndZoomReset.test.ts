import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_INTERFACE_SCALE,
  MAX_INTERFACE_SCALE,
  MIN_INTERFACE_SCALE,
  applyInterfaceScale,
  clampInterfaceScale,
  getActiveNativeWebviewZoom,
  resetInterfaceScaleState,
} from '../interfaceScale';
import {
  DEFAULT_APP_SETTINGS,
  loadAppSettings,
  saveAppSettings,
} from '../../types/settings';
import {
  adjustTabletSamplesForWebviewZoom,
  NativeTabletSample,
} from '../nativeTabletInput';
import {
  DEFAULT_COMMANDS,
  ShortcutManager,
  findShortcutConflicts,
  matchesKeyboardEvent,
} from '../shortcutManager';
import { COMMAND_CATALOG } from '../../types/workspace';
import { executeWorkspaceCommand, isCommandDisabled, WorkspaceCommandHandlers } from '../../components/CommandBar';

describe('Interface Size (60%–200%) settings & application', () => {
  const prevDocument = (globalThis as any).document;
  const prevLocalStorage = (globalThis as any).localStorage;

  beforeEach(() => {
    resetInterfaceScaleState();
    const storage: Record<string, string> = {};
    (globalThis as any).localStorage = {
      getItem: (k: string) => storage[k] ?? null,
      setItem: (k: string, v: string) => {
        storage[k] = String(v);
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
      clear: () => {
        Object.keys(storage).forEach((k) => delete storage[k]);
      },
    };
  });

  afterEach(() => {
    resetInterfaceScaleState();
    (globalThis as any).document = prevDocument;
    (globalThis as any).localStorage = prevLocalStorage;
  });

  it('clamps interface scale cleanly to [60, 200] with 100 default', () => {
    expect(MIN_INTERFACE_SCALE).toBe(60);
    expect(MAX_INTERFACE_SCALE).toBe(200);
    expect(DEFAULT_INTERFACE_SCALE).toBe(100);

    expect(clampInterfaceScale(60)).toBe(60);
    expect(clampInterfaceScale(200)).toBe(200);
    expect(clampInterfaceScale(125)).toBe(125);
    expect(clampInterfaceScale(124.6)).toBe(125);
    expect(clampInterfaceScale(25)).toBe(60);
    expect(clampInterfaceScale(350)).toBe(200);
    expect(clampInterfaceScale(NaN)).toBe(100);
    expect(clampInterfaceScale('150')).toBe(100);
    expect(clampInterfaceScale(undefined)).toBe(100);
  });

  it('persists and sanitizes interfaceScale in AppSettings', () => {
    expect(loadAppSettings().interfaceScale).toBe(100);

    saveAppSettings({ ...DEFAULT_APP_SETTINGS, interfaceScale: 135 });
    expect(loadAppSettings().interfaceScale).toBe(135);

    localStorage.setItem('aniframe_app_settings', JSON.stringify({ interfaceScale: 40 }));
    expect(loadAppSettings().interfaceScale).toBe(60);

    localStorage.setItem('aniframe_app_settings', JSON.stringify({ interfaceScale: 260 }));
    expect(loadAppSettings().interfaceScale).toBe(200);

    localStorage.setItem('aniframe_app_settings', JSON.stringify({ interfaceScale: 'invalid' }));
    expect(loadAppSettings().interfaceScale).toBe(100);
  });

  it('applies CSS zoom and custom properties on documentElement in web mode', async () => {
    const attrs = new Map<string, string>();
    const props = new Map<string, string>();
    const styleObj: Record<string, any> = {
      zoom: '',
      setProperty: (k: string, v: string) => props.set(k, v),
    };
    (globalThis as any).document = {
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        style: styleObj,
      },
    };

    expect(await applyInterfaceScale(150)).toBe(150);
    expect(attrs.get('data-ui-scale')).toBe('150');
    expect(props.get('--ui-scale')).toBe('1.5');
    expect(styleObj.zoom).toBe('1.5');
    expect(getActiveNativeWebviewZoom()).toBe(1);

    expect(await applyInterfaceScale(60)).toBe(60);
    expect(attrs.get('data-ui-scale')).toBe('60');
    expect(props.get('--ui-scale')).toBe('0.6');
    expect(styleObj.zoom).toBe('0.6');

    // Clamps out-of-range inputs
    expect(await applyInterfaceScale(999)).toBe(200);
    expect(styleObj.zoom).toBe('2');

    // Clears CSS zoom at default 100%
    expect(await applyInterfaceScale(100)).toBe(100);
    expect(attrs.get('data-ui-scale')).toBe('100');
    expect(props.get('--ui-scale')).toBe('1');
    expect(styleObj.zoom).toBe('');
  });

  it('converts native tablet coordinates inversely by active WebView zoom factor', () => {
    const mkSample = (x: number, y: number): NativeTabletSample => ({
      clientX: x,
      clientY: y,
      pressure: 0.75,
      tiltX: 0,
      tiltY: 0,
      twist: 0,
      timestamp: 100,
      buttons: 1,
      phase: 2,
      backend: 1,
    });

    const at150 = adjustTabletSamplesForWebviewZoom([mkSample(600, 300)], 1.5);
    expect(at150[0].clientX).toBeCloseTo(400, 5);
    expect(at150[0].clientY).toBeCloseTo(200, 5);

    const at60 = adjustTabletSamplesForWebviewZoom([mkSample(600, 300)], 0.6);
    expect(at60[0].clientX).toBeCloseTo(1000, 5);
    expect(at60[0].clientY).toBeCloseTo(500, 5);

    const at100 = adjustTabletSamplesForWebviewZoom([mkSample(600, 300)], 1.0);
    expect(at100[0].clientX).toBe(600);
    expect(at100[0].clientY).toBe(300);
  });
});

describe('Reset Zoom to 100% command (canvas zoom level, distinct from interface size)', () => {
  it('registers view.zoomActualSize in DEFAULT_COMMANDS with Ctrl+1 and no conflicts', () => {
    const cmd = DEFAULT_COMMANDS.find((c) => c.id === 'view.zoomActualSize');
    expect(cmd).toBeDefined();
    expect(cmd!.label).toBe('Reset Zoom to 100%');
    expect(cmd!.category).toBe('Canvas View');
    expect(cmd!.defaultShortcut).toBe('Ctrl+1');

    expect(findShortcutConflicts('view.zoomActualSize', 'Ctrl+1', {})).toHaveLength(0);

    // Matches both top-row Digit1 and Numpad1
    expect(matchesKeyboardEvent({ key: '1', code: 'Digit1', ctrlKey: true }, 'Ctrl+1')).toBe(true);
    expect(matchesKeyboardEvent({ key: '1', code: 'Numpad1', ctrlKey: true }, 'Ctrl+1')).toBe(true);
    expect(matchesKeyboardEvent({ key: '0', code: 'Digit0', ctrlKey: true }, 'Ctrl+1')).toBe(false);

    // Dispatches independently of view.resetZoom (Ctrl+0)
    const mgr = new ShortcutManager(DEFAULT_COMMANDS);
    const onFit = vi.fn();
    const on100 = vi.fn();
    mgr.registerHandler('view.resetZoom', onFit);
    mgr.registerHandler('view.zoomActualSize', on100);

    const match100 = mgr.matchEvent({ key: '1', code: 'Digit1', ctrlKey: true });
    expect(match100?.id).toBe('view.zoomActualSize');
    mgr.executeCommand(match100!.id);
    expect(on100).toHaveBeenCalledTimes(1);
    expect(onFit).not.toHaveBeenCalled();
  });

  it('exposes zoom-100 in COMMAND_CATALOG and dispatches onResetZoomTo100', () => {
    const entry = COMMAND_CATALOG.find((c) => c.id === 'zoom-100');
    expect(entry).toBeDefined();
    expect(entry!.label).toBe('Reset Zoom to 100%');
    expect(entry!.shortLabel).toBe('100%');
    expect(entry!.shortcut).toBe('Ctrl+1');

    const onResetZoom = vi.fn();
    const onResetZoomTo100 = vi.fn();
    const handlers: WorkspaceCommandHandlers = {
      canUndo: false,
      canRedo: false,
      onUndo: vi.fn(),
      onRedo: vi.fn(),
      onResetZoom,
      onResetZoomTo100,
      hasOpenDocument: true,
    };

    expect(isCommandDisabled('zoom-100', handlers)).toBe(false);
    expect(isCommandDisabled('zoom-100', { ...handlers, hasOpenDocument: false })).toBe(true);

    executeWorkspaceCommand('zoom-100', handlers);
    expect(onResetZoomTo100).toHaveBeenCalledTimes(1);
    expect(onResetZoom).not.toHaveBeenCalled();
  });
});
