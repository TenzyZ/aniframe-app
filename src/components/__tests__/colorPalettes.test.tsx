import { Profiler, act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { zlibSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ColorSetsPanel } from '../ColorSetsPanel';
import { ColorHistoryPanel } from '../ColorHistoryPanel';
import { ColorPanel } from '../ColorPanel';
import { renderPanelIcon } from '../DockWorkspace';
import {
  COLOR_HISTORY_STORAGE_KEY,
  COLOR_SETS_STORAGE_KEY,
  MAX_COLOR_HISTORY,
  SWATCH_COLUMN_OPTIONS,
  colorSetsStoreActions,
  toolStoreActions,
  useColorSetsStore,
  useToolStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../../stores';
import { ALL_DOCK_PANEL_IDS, DOCK_PANEL_META } from '../../types/workspace';
import {
  WORKSPACE_STORAGE_KEY,
  findFloatingPanelLocation,
  findPanelLocation,
  listVisiblePanelIds,
  loadWorkspaceState,
} from '../../utils/workspacePresets';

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

class MiniText {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniComment {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniStyle {
  private map = new Map<string, string>();
  [key: string]: unknown;

  setProperty(k: string, v: string) {
    this.map.set(k, String(v));
    this[k] = String(v);
  }
  getPropertyValue(k: string): string {
    return this.map.get(k) ?? (typeof this[k] === 'string' ? (this[k] as string) : '');
  }
  removeProperty(k: string) {
    this.map.delete(k);
    delete this[k];
  }
}

class MiniEl extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style = new MiniStyle();
  className = '';
  disabled = false;
  type = '';
  checked = false;
  selected = false;
  defaultSelected = false;
  draggable = false;
  width = 160;
  height = 160;
  clientWidth = 224;
  clientHeight = 280;
  attrs = new Map<string, string>();
  private _value = '';

  constructor(
    tag: string,
    public ownerDocument: MiniDoc
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v);
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get options(): MiniEl[] {
    return this.findAll((el) => el.tagName === 'OPTION');
  }

  get textContent(): string {
    return this.childNodes
      .map((c) =>
        c instanceof MiniText ? c.nodeValue : c instanceof MiniEl ? c.textContent : ''
      )
      .join('');
  }

  set textContent(val: string) {
    this.childNodes = val ? [new MiniText(val, this.ownerDocument)] : [];
  }

  getContext(): null {
    return null;
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  select() {}
  click() {
    const props = getReactProps(this);
    props?.onClick?.({
      preventDefault: () => {},
      stopPropagation: () => {},
      altKey: false,
      button: 0,
      target: this,
      currentTarget: this,
    });
  }

  getBoundingClientRect() {
    return {
      left: 120,
      right: 344,
      top: 48,
      bottom: 74,
      width: 224,
      height: 26,
      x: 120,
      y: 48,
      toJSON: () => ({}),
    };
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const c of this.childNodes) {
      if (c === target) return true;
      if (c instanceof MiniEl && c.contains(target)) return true;
    }
    return false;
  }

  appendChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    node: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, node);
    else this.childNodes.push(node);
    return node;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string) {
    this.attrs.delete(k);
  }

  findByAttr(attr: string, value: string): MiniEl | null {
    if (this.getAttribute(attr) === value) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const found = c.findByAttr(attr, value);
        if (found) return found;
      }
    }
    return null;
  }

  findAll(predicate: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    if (predicate(this)) out.push(this);
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        out.push(...c.findAll(predicate));
      }
    }
    return out;
  }
}

interface MiniDoc {
  nodeType: number;
  nodeName: string;
  documentElement: MiniEl;
  body: MiniEl;
  activeElement: MiniEl;
  defaultView: Record<string, unknown>;
  createElement: (tag: string) => MiniEl;
  createElementNS: (_ns: string, tag: string) => MiniEl;
  createTextNode: (text: string) => MiniText;
  createComment: (text: string) => MiniComment;
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
  dispatchEvent: EventTarget['dispatchEvent'];
}

function getReactProps(el: MiniEl): Record<string, (...args: unknown[]) => unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps'));
  if (!key) return undefined;
  return (el as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>)[key];
}

function triggerClick(el: MiniEl | null, overrides: Record<string, unknown> = {}) {
  expect(el).not.toBeNull();
  const props = getReactProps(el!);
  expect(props?.onClick).toBeTypeOf('function');
  act(() => {
    props!.onClick({
      preventDefault: () => {},
      stopPropagation: () => {},
      altKey: false,
      button: 0,
      target: el,
      currentTarget: el,
      ...overrides,
    });
  });
}

function triggerContextMenu(el: MiniEl | null, clientX = 200, clientY = 120) {
  expect(el).not.toBeNull();
  const props = getReactProps(el!);
  expect(props?.onContextMenu).toBeTypeOf('function');
  act(() => {
    props!.onContextMenu({
      preventDefault: () => {},
      stopPropagation: () => {},
      clientX,
      clientY,
      target: el,
      currentTarget: el,
    });
  });
}

function triggerChange(el: MiniEl | null, value: string) {
  expect(el).not.toBeNull();
  const props = getReactProps(el!);
  expect(props?.onChange).toBeTypeOf('function');
  el!.value = value;
  act(() => {
    props!.onChange({
      target: { value },
      currentTarget: { value },
      preventDefault: () => {},
      stopPropagation: () => {},
    });
  });
}

function installMiniDom() {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved: Record<string, unknown> = {
    window: g.window,
    document: g.document,
    HTMLElement: g.HTMLElement,
    Node: g.Node,
    Element: g.Element,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const winTarget = new EventTarget();
  const docTarget = new EventTarget();

  const mockDoc = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as MiniEl,
    body: null as unknown as MiniEl,
    activeElement: null as unknown as MiniEl,
    defaultView: null as unknown as Record<string, unknown>,
    createElement: (tag: string) => new MiniEl(tag, mockDoc),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag, mockDoc),
    createTextNode: (text: string) => new MiniText(text, mockDoc),
    createComment: (text: string) => new MiniComment(text, mockDoc),
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
  } as MiniDoc;

  mockDoc.documentElement = new MiniEl('html', mockDoc);
  mockDoc.body = new MiniEl('body', mockDoc);
  mockDoc.documentElement.appendChild(mockDoc.body);
  mockDoc.activeElement = mockDoc.body;

  class MockIFrame extends MiniEl {}

  const mockWin: Record<string, unknown> = {
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    document: mockDoc,
    Node: MiniEl,
    Element: MiniEl,
    HTMLElement: MiniEl,
    SVGElement: MiniEl,
    HTMLIFrameElement: MockIFrame,
    Event,
    CustomEvent,
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  mockDoc.defaultView = mockWin;

  g.window = mockWin;
  g.document = mockDoc;
  g.HTMLElement = MiniEl;
  g.Node = MiniEl;
  g.Element = MiniEl;
  g.requestAnimationFrame = () => 1;
  g.cancelAnimationFrame = () => {};

  const container = new MiniEl('div', mockDoc);
  mockDoc.body.appendChild(container);

  return {
    container,
    doc: mockDoc,
    win: mockWin,
    cleanup: () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

describe('Color Palette Ecosystem Upgrade', () => {
  const prevStorage = (globalThis as unknown as Record<string, unknown>).localStorage;
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    useToolStore.reset();
    useColorSetsStore.reset();
    useWorkspaceStore.reset();
    dom = installMiniDom();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    dom.cleanup();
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

  it('ColorSetsPanel switches column width across 1..8, adds/removes swatches, creates/switches sets, and updates primary color', () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<ColorSetsPanel colorMode="color" containerWidth={224} />);
    });

    // Ships with 4 curated artist sets by default
    expect(useColorSetsStore.getState().sets.length).toBe(4);

    // Switch column width cleanly across 1..8
    const colSelect = dom.container.findByAttr('data-testid', 'color-sets-columns-select');
    for (const colCount of SWATCH_COLUMN_OPTIONS) {
      triggerChange(colSelect, String(colCount));
      const grid = dom.container.findByAttr('data-testid', 'color-sets-grid');
      expect(grid?.getAttribute('data-columns')).toBe(String(colCount));
      expect(grid?.style.gridTemplateColumns).toBe(`repeat(${colCount}, minmax(0, 1fr))`);
      expect(useColorSetsStore.getState().setsColumns).toBe(colCount);
    }

    // Persists column setting across store reload
    act(() => {
      colorSetsStoreActions.setSetsColumns(4);
      useColorSetsStore.reset();
    });
    expect(useColorSetsStore.getState().setsColumns).toBe(4);

    // Switch active set via dropdown selector
    const secondSet = useColorSetsStore.getState().sets[1];
    const setSelect = dom.container.findByAttr('data-testid', 'color-sets-selector');
    triggerChange(setSelect, secondSet.id);
    expect(useColorSetsStore.getState().activeSetId).toBe(secondSet.id);

    // Clicking a swatch updates primary color and highlights active swatch with dual contrast ring
    const firstSwatch = dom.container.findByAttr('data-testid', 'color-set-swatch-0');
    const expectedHex = firstSwatch?.getAttribute('data-hex');
    expect(expectedHex).toBeTruthy();
    triggerClick(firstSwatch);
    expect(useToolStore.getState().primaryColor.toLowerCase()).toBe(expectedHex!.toLowerCase());
    expect(dom.container.findByAttr('data-testid', 'color-set-swatch-0')?.getAttribute('data-active')).toBe('true');

    // Respects CanvasColorMode monochrome enforcement when clicking color swatches
    act(() => {
      root!.render(<ColorSetsPanel colorMode="monochrome" containerWidth={224} />);
    });
    const darkSwatchIdx = secondSet.swatches.findIndex((s) => s.hex === '#593126');
    expect(darkSwatchIdx).toBeGreaterThanOrEqual(0);
    triggerClick(dom.container.findByAttr('data-testid', `color-set-swatch-${darkSwatchIdx}`));
    expect(useToolStore.getState().primaryColor).toBe('#000000');

    // Create a brand new set via set actions menu + inline editor
    act(() => {
      root!.render(<ColorSetsPanel colorMode="color" containerWidth={224} />);
    });
    triggerClick(dom.container.findByAttr('data-testid', 'color-sets-menu-btn'));
    const newSetBtn = dom.doc.body.findByAttr('data-testid', 'color-sets-action-new');
    triggerClick(newSetBtn);
    const nameInput = dom.container.findByAttr('data-testid', 'color-sets-name-input');
    triggerChange(nameInput, 'Watercolor Wash');
    triggerClick(dom.container.findByAttr('data-testid', 'color-sets-name-confirm'));

    const created = useColorSetsStore.getState().sets.find((s) => s.name === 'Watercolor Wash');
    expect(created).toBeDefined();
    expect(useColorSetsStore.getState().activeSetId).toBe(created!.id);

    // Add current primary color (+) to the new set
    act(() => {
      toolStoreActions.setPrimaryColor('#c83e37', true, 'color');
    });
    triggerClick(dom.container.findByAttr('data-testid', 'color-sets-add-swatch'));
    act(() => {
      toolStoreActions.setPrimaryColor('#3b7ea1', true, 'color');
    });
    triggerClick(dom.container.findByAttr('data-testid', 'color-sets-add-swatch'));

    let activeSwatches = useColorSetsStore
      .getState()
      .sets.find((s) => s.id === created!.id)!.swatches;
    expect(activeSwatches.map((s) => s.hex)).toEqual(['#c83e37', '#3b7ea1']);

    // Reorder swatches cleanly
    act(() => {
      colorSetsStoreActions.reorderSwatch(created!.id, 0, 1);
    });
    activeSwatches = useColorSetsStore
      .getState()
      .sets.find((s) => s.id === created!.id)!.swatches;
    expect(activeSwatches.map((s) => s.hex)).toEqual(['#3b7ea1', '#c83e37']);

    // Remove swatch via context menu
    triggerContextMenu(dom.container.findByAttr('data-testid', 'color-set-swatch-0'));
    const ctxDelete = dom.doc.body.findByAttr('data-testid', 'swatch-ctx-delete');
    triggerClick(ctxDelete);

    activeSwatches = useColorSetsStore
      .getState()
      .sets.find((s) => s.id === created!.id)!.swatches;
    expect(activeSwatches.map((s) => s.hex)).toEqual(['#c83e37']);

    // Remove remaining swatch via Alt+Click
    triggerClick(dom.container.findByAttr('data-testid', 'color-set-swatch-0'), { altKey: true });
    activeSwatches = useColorSetsStore
      .getState()
      .sets.find((s) => s.id === created!.id)!.swatches;
    expect(activeSwatches).toHaveLength(0);

    // JSON export & import round-trip
    act(() => {
      colorSetsStoreActions.addSwatch('#112233', { setId: created!.id, name: 'Deep Ink' });
    });
    const exportedJson = colorSetsStoreActions.exportSetJson(created!.id);
    expect(exportedJson).toBeTruthy();
    let importRes!: ReturnType<typeof colorSetsStoreActions.importSetJson>;
    act(() => {
      importRes = colorSetsStoreActions.importSetJson(exportedJson!);
    });
    expect(importRes.ok).toBe(true);
    if (importRes.ok) {
      expect(importRes.set.swatches).toHaveLength(1);
      expect(importRes.set.swatches[0].hex).toBe('#112233');
    }
    expect(localStorage.getItem(COLOR_SETS_STORAGE_KEY)).toBeTruthy();
  });

  it('ColorHistoryPanel deduplicates newest-first history, persists across reload, switches columns 1..8 independently, and adds to active Color Set', () => {
    toolStoreActions.clearRecentColors();
    toolStoreActions.setPrimaryColor('#AA1122', true, 'color');
    toolStoreActions.setPrimaryColor('#22bb44', true, 'color');
    toolStoreActions.setPrimaryColor('#3366ff', true, 'color');
    // Re-committing an existing color moves it to index 0 without duplicating
    toolStoreActions.addRecentColor('#aa1122');

    expect(useToolStore.getState().recentColors).toEqual(['#aa1122', '#3366ff', '#22bb44']);

    // Verify persistence across store reload
    expect(localStorage.getItem(COLOR_HISTORY_STORAGE_KEY)).toBeTruthy();
    useToolStore.reset();
    expect(useToolStore.getState().recentColors).toEqual(['#aa1122', '#3366ff', '#22bb44']);

    // Cap enforcement at MAX_COLOR_HISTORY
    for (let i = 0; i < MAX_COLOR_HISTORY + 20; i++) {
      const hex = `#${i.toString(16).padStart(6, '0')}`;
      toolStoreActions.addRecentColor(hex);
    }
    expect(useToolStore.getState().recentColors.length).toBe(MAX_COLOR_HISTORY);

    // Reset to 3 clean entries for UI assertions
    toolStoreActions.clearRecentColors();
    toolStoreActions.addRecentColor('#111111');
    toolStoreActions.addRecentColor('#cc4422');
    toolStoreActions.addRecentColor('#2288cc');

    colorSetsStoreActions.setSetsColumns(5);

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<ColorHistoryPanel colorMode="color" containerWidth={224} />);
    });

    // Switch history columns across all 1..8 independently of Color Sets columns
    const histColSelect = dom.container.findByAttr('data-testid', 'color-history-columns-select');
    for (const colCount of SWATCH_COLUMN_OPTIONS) {
      triggerChange(histColSelect, String(colCount));
      const grid = dom.container.findByAttr('data-testid', 'color-history-grid');
      expect(grid?.getAttribute('data-columns')).toBe(String(colCount));
      expect(grid?.style.gridTemplateColumns).toBe(`repeat(${colCount}, minmax(0, 1fr))`);
      expect(useColorSetsStore.getState().historyColumns).toBe(colCount);
      // Color Sets column setting remains completely untouched
      expect(useColorSetsStore.getState().setsColumns).toBe(5);
    }

    // Left-click selects primary color
    const secondHistorySwatch = dom.container.findByAttr('data-testid', 'color-history-swatch-1');
    expect(secondHistorySwatch?.getAttribute('data-hex')).toBe('#cc4422');
    triggerClick(secondHistorySwatch);
    expect(useToolStore.getState().primaryColor.toLowerCase()).toBe('#cc4422');

    // Quick context action: Add to active Color Set
    const activeSetBefore = useColorSetsStore.getState().sets[0].swatches.length;
    triggerContextMenu(secondHistorySwatch);
    const addToSetItem = dom.doc.body.findByAttr('data-testid', 'history-ctx-add-to-set');
    triggerClick(addToSetItem);
    const activeSetAfter = useColorSetsStore.getState().sets[0].swatches;
    expect(activeSetAfter.length).toBe(activeSetBefore + 1);
    expect(activeSetAfter[activeSetAfter.length - 1].hex).toBe('#cc4422');

    // Clear History empties and persists empty state across reload
    triggerClick(dom.container.findByAttr('data-testid', 'color-history-clear-btn'));
    expect(useToolStore.getState().recentColors).toEqual([]);
    act(() => {
      useToolStore.reset();
    });
    expect(useToolStore.getState().recentColors).toEqual([]);
  });

  it('ColorPanel toggles inline sliders below Color Wheel and opens/selects from inline Color History dropdown next to hex input', () => {
    const onPrimaryColorChange = vi.fn();
    const onSecondaryColorChange = vi.fn();
    const onSwapColors = vi.fn();
    const history = ['#111111', '#c83e37', '#3b7ea1', '#5a9367', '#e6a93b', '#6e5a94', '#ffffff'];

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <ColorPanel
          primaryColor="#111111"
          secondaryColor="#ffffff"
          onPrimaryColorChange={onPrimaryColorChange}
          onSecondaryColorChange={onSecondaryColorChange}
          onSwapColors={onSwapColors}
          colorMode="color"
          recentColors={history}
          containerWidth={224}
          containerHeight={320}
        />
      );
    });

    // Inline sliders start hidden by default
    expect(dom.container.findByAttr('data-testid', 'color-panel-inline-sliders')).toBeNull();

    // Toggle inline sliders ON below the Color Wheel
    const toggleBtn = dom.container.findByAttr('data-testid', 'toggle-inline-sliders-btn');
    triggerClick(toggleBtn);
    expect(useColorSetsStore.getState().showInlineSlidersBelowWheel).toBe(true);
    expect(dom.container.findByAttr('data-testid', 'color-panel-inline-sliders')).not.toBeNull();
    expect(dom.container.findByAttr('data-testid', 'color-slider-compact')).not.toBeNull();

    // Verify inline sliders preference persists across store reload
    act(() => {
      useColorSetsStore.reset();
    });
    expect(useColorSetsStore.getState().showInlineSlidersBelowWheel).toBe(true);

    // Toggle inline sliders OFF
    triggerClick(dom.container.findByAttr('data-testid', 'toggle-inline-sliders-btn'));
    expect(useColorSetsStore.getState().showInlineSlidersBelowWheel).toBe(false);
    expect(dom.container.findByAttr('data-testid', 'color-panel-inline-sliders')).toBeNull();

    // Compact inline Color History strip renders right beside the hex input
    expect(dom.container.findByAttr('data-testid', 'color-panel-hex-input')).not.toBeNull();
    const inlineStrip = dom.container.findByAttr('data-testid', 'color-panel-inline-history');
    expect(inlineStrip).not.toBeNull();
    const inlineSwatch2 = dom.container.findByAttr('data-testid', 'color-panel-inline-swatch-2');
    expect(inlineSwatch2?.getAttribute('data-hex')).toBe('#3b7ea1');
    triggerClick(inlineSwatch2);
    expect(onPrimaryColorChange).toHaveBeenCalledWith('#3b7ea1', false);

    // Open the portaled Color History dropdown popover via chevron button
    expect(dom.doc.body.findByAttr('data-testid', 'color-panel-history-popover')).toBeNull();
    triggerClick(dom.container.findByAttr('data-testid', 'color-panel-history-dropdown-btn'));
    const popover = dom.doc.body.findByAttr('data-testid', 'color-panel-history-popover');
    expect(popover).not.toBeNull();

    // Clicking a swatch in the popover selects that color and closes the popover
    const popSwatch4 = dom.doc.body.findByAttr('data-testid', 'color-panel-popover-swatch-4');
    expect(popSwatch4?.getAttribute('data-hex')).toBe('#e6a93b');
    triggerClick(popSwatch4);
    expect(onPrimaryColorChange).toHaveBeenCalledWith('#e6a93b', false);
    expect(dom.doc.body.findByAttr('data-testid', 'color-panel-history-popover')).toBeNull();

    // Re-open popover and verify Escape closes it cleanly
    triggerClick(dom.container.findByAttr('data-testid', 'color-panel-history-dropdown-btn'));
    expect(dom.doc.body.findByAttr('data-testid', 'color-panel-history-popover')).not.toBeNull();
    act(() => {
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
    });
    expect(dom.doc.body.findByAttr('data-testid', 'color-panel-history-popover')).toBeNull();

    // Re-open popover and verify outside click closes it cleanly
    triggerClick(dom.container.findByAttr('data-testid', 'color-panel-history-dropdown-btn'));
    expect(dom.doc.body.findByAttr('data-testid', 'color-panel-history-popover')).not.toBeNull();
    act(() => {
      const outsideEvt = new Event('mousedown');
      Object.defineProperty(outsideEvt, 'target', { value: dom.doc.body });
      window.dispatchEvent(outsideEvt);
    });
    expect(dom.doc.body.findByAttr('data-testid', 'color-panel-history-popover')).toBeNull();
  });

  it('registers color-sets, color-history, and color-sliders cleanly in workspace store (toggle, dock, float, backward-compat)', () => {
    const newPanels = ['color-sets', 'color-history', 'color-sliders'] as const;

    for (const pid of newPanels) {
      expect(ALL_DOCK_PANEL_IDS).toContain(pid);
      expect(DOCK_PANEL_META[pid]).toBeDefined();
      expect(renderPanelIcon(pid)).toBeTruthy();

      // Starts docked in default preset; toggle OFF removes it
      expect(listVisiblePanelIds(useWorkspaceStore.getState().layout).has(pid)).toBe(true);
      workspaceStoreActions.togglePanelVisibility(pid);
      expect(listVisiblePanelIds(useWorkspaceStore.getState().layout).has(pid)).toBe(false);

      // Toggle ON docks it cleanly
      workspaceStoreActions.togglePanelVisibility(pid);
      expect(findPanelLocation(useWorkspaceStore.getState().layout, pid)).not.toBeNull();

      // Move to left dock
      workspaceStoreActions.movePanel(pid, { side: 'left' });
      expect(findPanelLocation(useWorkspaceStore.getState().layout, pid)?.side).toBe('left');

      // Detach to float freely & reattach
      workspaceStoreActions.detachPanel(pid, { x: 300, y: 120 });
      const floatLoc = findFloatingPanelLocation(useWorkspaceStore.getState().layout, pid);
      expect(floatLoc).not.toBeNull();
      workspaceStoreActions.dockFloatingPanel(floatLoc!.floatingId);
      expect(findFloatingPanelLocation(useWorkspaceStore.getState().layout, pid)).toBeNull();
      expect(findPanelLocation(useWorkspaceStore.getState().layout, pid)).not.toBeNull();
    }

    // Backward compatibility: an existing custom layout without the new panels is preserved intact
    const legacyWorkspace = {
      version: 1,
      activePreset: 'custom',
      layout: {
        leftDocks: [
          {
            id: 'col-l',
            width: 46,
            collapsed: false,
            groups: [{ id: 'g-tools', panelIds: ['tools'], activePanelId: 'tools', heightRatio: 1 }],
          },
        ],
        rightDocks: [
          {
            id: 'col-r',
            width: 224,
            collapsed: false,
            groups: [
              { id: 'g-color', panelIds: ['color'], activePanelId: 'color', heightRatio: 0.4 },
              { id: 'g-layers', panelIds: ['layers'], activePanelId: 'layers', heightRatio: 0.6 },
            ],
          },
        ],
      },
      savedCustomLayout: null,
      quickAccessItems: [],
      quickAccessViewMode: 'grid',
      commandBarIds: ['undo'],
      showStatusBar: true,
      showDocumentTabs: true,
      showCommandBar: true,
      migratedPanels: ['info'],
      migratedQuickBrushDefaults: true,
    };
    localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(legacyWorkspace));

    const loaded = loadWorkspaceState();
    const visibleLegacy = listVisiblePanelIds(loaded.layout);
    expect(visibleLegacy.has('color')).toBe(true);
    expect(visibleLegacy.has('layers')).toBe(true);
    // Must NOT forcibly inject new panels into saved custom layouts
    expect(visibleLegacy.has('color-sets')).toBe(false);
    expect(visibleLegacy.has('color-history')).toBe(false);
    expect(visibleLegacy.has('color-sliders')).toBe(false);

    // Yet existing users can toggle them ON cleanly at any time
    useWorkspaceStore.reset();
    workspaceStoreActions.togglePanelVisibility('color-sets');
    expect(findPanelLocation(useWorkspaceStore.getState().layout, 'color-sets')).not.toBeNull();
  });

  it('maintains zero-rerender isolation for ColorSetsPanel and ColorHistoryPanel on brush size changes', () => {
    let setsRenders = 0;
    let historyRenders = 0;

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <div>
          <Profiler
            id="ColorSetsPanel"
            onRender={() => {
              setsRenders += 1;
            }}
          >
            <ColorSetsPanel colorMode="color" containerWidth={224} />
          </Profiler>
          <Profiler
            id="ColorHistoryPanel"
            onRender={() => {
              historyRenders += 1;
            }}
          >
            <ColorHistoryPanel colorMode="color" containerWidth={224} />
          </Profiler>
        </div>
      );
    });

    expect(setsRenders).toBe(1);
    expect(historyRenders).toBe(1);

    act(() => {
      toolStoreActions.updateBrushSettings({ size: 24 });
      toolStoreActions.updateBrushSettings({ size: 72, opacity: 0.5 });
    });

    expect(setsRenders).toBe(1);
    expect(historyRenders).toBe(1);
  });

  it('ColorSetsPanel imports Clip Studio .cls and .png color set files via file picker and drag-and-drop', async () => {
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<ColorSetsPanel colorMode="color" containerWidth={224} />);
    });

    const fileInput = dom.container.findByAttr('data-testid', 'color-sets-import-input');
    expect(fileInput).not.toBeNull();
    const acceptAttr = fileInput!.getAttribute('accept') ?? '';
    expect(acceptAttr).toContain('.cls');
    expect(acceptAttr).toContain('.png');
    expect(acceptAttr).toContain('.json');

    // Construct a minimal valid Clip Studio .cls file ("Studio Ink" with 2 swatches)
    const nameBytes = new TextEncoder().encode('Studio Ink');
    const headerLen = 2 + nameBytes.length + 4 + 2 + nameBytes.length;
    const clsBytes = new Uint8Array(10 + headerLen + 12 + 24);
    const dv = new DataView(clsBytes.buffer);
    clsBytes.set([0x53, 0x4c, 0x43, 0x43], 0); // SLCC
    dv.setUint16(4, 256, true);
    dv.setUint32(6, headerLen, true);
    let p = 10;
    dv.setUint16(p, nameBytes.length, true);
    p += 2;
    clsBytes.set(nameBytes, p);
    p += nameBytes.length + 4;
    dv.setUint16(p, nameBytes.length, true);
    p += 2;
    clsBytes.set(nameBytes, p);
    p += nameBytes.length;
    dv.setUint32(p, 4, true);
    dv.setUint32(p + 4, 2, true);
    dv.setUint32(p + 8, 24, true);
    p += 12;
    // Swatch 1: #ff3264
    dv.setUint32(p, 8, true);
    clsBytes.set([0xff, 0x32, 0x64, 0xff], p + 4);
    p += 12;
    // Swatch 2: #37aa87
    dv.setUint32(p, 8, true);
    clsBytes.set([0x37, 0xaa, 0x87, 0xff], p + 4);

    const clsFile = new File([clsBytes], 'Studio Ink.cls', { type: 'application/octet-stream' });

    const inputProps = getReactProps(fileInput!);
    expect(inputProps?.onChange).toBeTypeOf('function');
    await act(async () => {
      await inputProps!.onChange({
        target: { files: [clsFile], value: 'Studio Ink.cls' },
        currentTarget: { files: [clsFile], value: 'Studio Ink.cls' },
      });
    });

    const importedClsSet = useColorSetsStore.getState().sets.find((s) => s.name === 'Studio Ink');
    expect(importedClsSet).toBeDefined();
    expect(importedClsSet!.swatches.map((s) => s.hex)).toEqual(['#ff3264', '#37aa87']);
    expect(useColorSetsStore.getState().activeSetId).toBe(importedClsSet!.id);

    // Construct a minimal 2x1 RGBA PNG palette ("Pastel Duo.png") and drop it onto ColorSetsPanel
    const makeChunk = (type: string, data: Uint8Array) => {
      const c = new Uint8Array(12 + data.length);
      const cdv = new DataView(c.buffer);
      cdv.setUint32(0, data.length, false);
      for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
      c.set(data, 8);
      return c;
    };
    const ihdr = new Uint8Array(13);
    const idv = new DataView(ihdr.buffer);
    idv.setUint32(0, 2, false);
    idv.setUint32(4, 1, false);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const scanline = new Uint8Array([0, 0xfe, 0xd7, 0xaa, 0xff, 0xbf, 0xdb, 0xfe, 0xff]);
    const chunks = [
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk('IHDR', ihdr),
      makeChunk('IDAT', zlibSync(scanline)),
      makeChunk('IEND', new Uint8Array(0)),
    ];
    const pngBytes = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
    let off = 0;
    for (const c of chunks) {
      pngBytes.set(c, off);
      off += c.length;
    }

    const pngFile = new File([pngBytes], 'Pastel Duo.png', { type: 'image/png' });
    const panelEl = dom.container.findByAttr('data-testid', 'color-sets-panel');
    const panelProps = getReactProps(panelEl!);
    expect(panelProps?.onDrop).toBeTypeOf('function');

    await act(async () => {
      panelProps!.onDrop({
        preventDefault: () => {},
        stopPropagation: () => {},
        dataTransfer: {
          types: ['Files'],
          files: [pngFile],
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const importedPngSet = useColorSetsStore.getState().sets.find((s) => s.name === 'Pastel Duo');
    expect(importedPngSet).toBeDefined();
    expect(importedPngSet!.swatches.map((s) => s.hex)).toEqual(['#fed7aa', '#bfdbfe']);
    expect(useColorSetsStore.getState().activeSetId).toBe(importedPngSet!.id);
  });
});
