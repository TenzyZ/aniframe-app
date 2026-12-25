import React, { act, useState } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AnimationTimeline } from '../AnimationTimeline';
import { uiStoreActions, useUiStore, useDocumentStore } from '../../stores';
import { AnimationTimeline as TimelineData, LayerItem } from '../../types/editor';
import {
  AnimationCelInsertMode,
  createDefaultAnimationTimeline,
  getCelSpans,
  setCelSpanDuration,
  setFrameCel,
} from '../../utils/animationEngine';

class MiniNode {
  nodeType: number;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDoc;

  constructor(nodeType: number, ownerDocument: MiniDoc) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }

  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(text: string, ownerDocument: MiniDoc) {
    super(3, ownerDocument);
    this.data = String(text);
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v);
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v);
  }
}

class MiniEl extends MiniNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = '';
  disabled = false;
  checked = false;
  selected = false;
  rectWidth = 960;
  listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor(tagName: string, ownerDocument: MiniDoc) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get nodeName(): string {
    return this.tagName;
  }
  get className(): string {
    return this.attributes.get('class') || '';
  }
  set className(v: string) {
    this.attributes.set('class', v);
  }
  get id(): string {
    return this.attributes.get('id') || '';
  }
  set id(v: string) {
    this.attributes.set('id', v);
  }
  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof MiniText ? c.data : c instanceof MiniEl ? c.textContent : ''))
      .join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v !== '') this.appendChild(new MiniText(v, this.ownerDocument));
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = String(value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  showModal() { this.setAttribute('open', ''); }
  close() { this.removeAttribute('open'); }
  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      right: this.rectWidth,
      bottom: 62,
      width: this.rectWidth,
      height: 62,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }
  findByTestId(id: string): MiniEl | null {
    if (this.getAttribute('data-testid') === id) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const hit = c.findByTestId(id);
        if (hit) return hit;
      }
    }
    return null;
  }
  findAllByTestIdPrefix(prefix: string): MiniEl[] {
    const out: MiniEl[] = [];
    const tid = this.getAttribute('data-testid');
    if (tid && tid.startsWith(prefix)) out.push(this);
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) out.push(...c.findAllByTestIdPrefix(prefix));
    }
    return out;
  }
}

class MiniInputEl extends MiniEl {}
class MiniTextAreaEl extends MiniEl {}
class MiniSelectEl extends MiniEl {
  get options(): MiniEl[] {
    return this.childNodes.filter(
      (c): c is MiniEl => c instanceof MiniEl && c.tagName === 'OPTION'
    );
  }
}
class MiniIFrameEl extends MiniEl {}

class MiniDoc extends MiniNode {
  defaultView: MiniWin;
  body: MiniEl;
  documentElement: MiniEl;
  activeElement: MiniEl | null = null;
  hidden = false;

  constructor(win: MiniWin) {
    super(9, null as unknown as MiniDoc);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new MiniEl('html', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }

  createElement(tag: string): MiniEl {
    const lower = tag.toLowerCase();
    if (lower === 'input') return new MiniInputEl(tag, this);
    if (lower === 'textarea') return new MiniTextAreaEl(tag, this);
    if (lower === 'select') return new MiniSelectEl(tag, this);
    return new MiniEl(tag, this);
  }
  createElementNS(_ns: string, tag: string): MiniEl {
    return new MiniEl(tag, this);
  }
  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }
  querySelector(_sel: string): MiniEl | null {
    return null;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

class MiniWin {
  listeners = new Map<string, Set<(e: unknown) => void>>();
  document!: MiniDoc;
  HTMLIFrameElement = MiniIFrameEl;
  HTMLElement = MiniEl;
  Element = MiniEl;
  Node = MiniNode;

  addEventListener(type: string, fn: (e: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string } & Record<string, unknown>): void {
    for (const fn of Array.from(this.listeners.get(ev.type) ?? [])) {
      fn(ev);
    }
  }
  setInterval = globalThis.setInterval.bind(globalThis);
  clearInterval = globalThis.clearInterval.bind(globalThis);
}

function getReactProps(el: MiniEl | null): Record<string, unknown> {
  if (!el) return {};
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

function invokeReactProp(el: MiniEl | null, propName: string, ...args: unknown[]): unknown {
  const props = getReactProps(el);
  const fn = props[propName];
  if (typeof fn !== 'function') {
    throw new Error(`Expected React prop ${propName} on ${el?.tagName}`);
  }
  return (fn as (...a: unknown[]) => unknown)(...args);
}

function installMiniDom() {
  const g = globalThis as unknown as Record<string, unknown>;
  const prev = {
    document: g.document,
    window: g.window,
    HTMLElement: g.HTMLElement,
    HTMLInputElement: g.HTMLInputElement,
    HTMLTextAreaElement: g.HTMLTextAreaElement,
    HTMLSelectElement: g.HTMLSelectElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    Element: g.Element,
    Node: g.Node,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };

  const win = new MiniWin();
  const doc = new MiniDoc(win);
  win.document = doc;
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  g.document = doc;
  g.window = win;
  g.HTMLElement = MiniEl;
  g.HTMLInputElement = MiniInputEl;
  g.HTMLTextAreaElement = MiniTextAreaEl;
  g.HTMLSelectElement = MiniSelectEl;
  g.HTMLIFrameElement = MiniIFrameEl;
  g.Element = MiniEl;
  g.Node = MiniNode;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    container,
    window: win,
    document: doc,
    cleanup: () => {
      Object.assign(g, prev);
    },
  };
}

function makeLayer(id: string, name: string): LayerItem {
  return {
    id,
    name,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    collapsed: false,
    parentId: null,
  };
}

const countNodes = (node: unknown): number =>
  (node as { childNodes: unknown[] }).childNodes.reduce<number>((sum, child) => sum + 1 + countNodes(child), 0);

describe('AnimationTimeline UI — tracks', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installMiniDom();
  });

  afterEach(() => {
    if (root) act(() => { root!.unmount(); });
    root = null;
    vi.restoreAllMocks();
    dom.cleanup();
  });

  const layers = ['face', 'a', 'o'].map((id) => makeLayer(id, id));
  const twoTracks = (): TimelineData => ({
    ...createDefaultAnimationTimeline(layers), totalFrames: 12,
    cels: { 0: 'face', 1: 'face', 2: 'face', 3: 'face' },
    tracks: [{ id: 'track-2', name: 'Mouth', cels: { 0: 'a', 1: 'a', 4: 'o' } }],
  });

  const mount = (initial: TimelineData) => {
    let latest = initial;
    const changes: Array<[TimelineData, string | undefined]> = [];
    const selected: string[] = [];
    const Harness = () => {
      const [timeline, setTimeline] = useState(initial);
      latest = timeline;
      const select = React.useCallback((id: string) => { selected.push(id); }, []);
      return (
        <AnimationTimeline
          timeline={timeline}
          onChangeTimeline={(next, label) => { changes.push([next, label]); latest = next; setTimeline(next); }}
          layers={layers} dimensions={{ width: 800, height: 600 }}
          onAddCel={() => {}} onDeleteCel={() => {}} onSelectCelLayer={select}
        />
      );
    };
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
    });
    const find = (id: string) => dom.container.findByTestId(id);
    const click = (id: string) => act(async () => {
      invokeReactProp(find(id), 'onClick', { stopPropagation() {}, preventDefault() {} });
    });
    return { find, click, changes, selected, latest: () => latest };
  };

  it('leaves the artist’s selection alone on layer refreshes and timing changes at the same frame', () => {
    const select = vi.fn();
    const start = twoTracks();
    const view = (timeline: TimelineData) => (
      <AnimationTimeline timeline={timeline} onChangeTimeline={() => {}} layers={[...layers]}
        dimensions={{ width: 800, height: 600 }} onAddCel={() => {}} onDeleteCel={() => {}}
        onSelectCelLayer={select} />
    );
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(view(start));
    });
    select.mockClear();
    act(() => { root!.render(view({ ...start, cels: { ...start.cels, 7: 'face' } })); });
    expect(select).not.toHaveBeenCalled();
    act(() => { root!.render(view({ ...start, currentFrame: 1 })); });
    expect(select).toHaveBeenCalledWith('face');
  });

  it('looks as before with one track, apart from a button that adds one', async () => {
    const view = mount({ ...twoTracks(), tracks: undefined });
    expect(view.find('animation-track-list')).toBeNull();
    expect(view.find('animation-cel-span-0')).not.toBeNull();
    await view.click('animation-add-track');
    const next = view.latest();
    expect(next.tracks).toEqual([{ id: 'track-2', name: 'Track 2', cels: {} }]);
    expect(next.activeTrackId).toBe('track-2');
    expect(view.changes[view.changes.length - 1]?.[1]).toBeTruthy();
    expect(view.find('animation-track-list')).not.toBeNull();
  });

  it('shows one row per track, the top track first, and the full editor on the active one', () => {
    const view = mount(twoTracks());
    const names = dom.container.findAllByTestIdPrefix('animation-track-name-').map((el) => el.textContent);
    expect(names).toEqual(['Mouth', 'Track 1']);
    expect(view.find('animation-cel-resize-handle-0')).not.toBeNull();
    expect(view.find('animation-track-row-track-2')).not.toBeNull();
    expect(view.find('animation-track-row-main')).toBeNull();
    expect(view.find('animation-track-row-track-2')!.findByTestId('animation-track-cel-4')).not.toBeNull();
  });

  it('makes a row active on the clicked frame, and selects its drawing there', async () => {
    const view = mount(twoTracks());
    // The mini DOM is 960 px wide: frame 4 of 12 starts at 320 px.
    await act(async () => {
      invokeReactProp(view.find('animation-track-row-track-2'), 'onPointerDown',
        { button: 0, clientX: 330, preventDefault() {}, stopPropagation() {} });
    });
    expect(view.latest()).toMatchObject({ activeTrackId: 'track-2', currentFrame: 4 });
    expect(view.selected[view.selected.length - 1]).toBe('o');
    expect(view.find('animation-track-row-main')).not.toBeNull();
    expect(view.find('animation-cel-span-4')?.getAttribute('data-cel-layer-id')).toBe('o');
  });

  it('keeps the other track\'s timing when the active track is edited', async () => {
    const view = mount({ ...twoTracks(), activeTrackId: 'track-2' });
    await act(async () => {
      invokeReactProp(view.find('animation-cel-duration-inc'), 'onClick', { stopPropagation() {}, preventDefault() {} });
    });
    expect(view.latest().cels).toEqual(twoTracks().cels);
    expect(view.latest().tracks![0].cels).toEqual({ 0: 'a', 1: 'a', 2: 'a', 4: 'o' });
  });

  it('renames, hides and deletes a track from its row, asking before drawings are lost', async () => {
    const confirm = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValue(false);
    const view = mount(twoTracks());
    await view.click('animation-track-hide-track-2');
    expect(view.latest().tracks![0].hidden).toBe(true);
    await view.click('animation-track-hide-main');
    expect(view.latest().mainTrackHidden).toBe(true);
    await view.click('animation-track-rename-main');
    await act(async () => {
      invokeReactProp(view.find('animation-track-input'), 'onChange', { target: { value: 'Face' } });
    });
    await act(async () => {
      invokeReactProp(view.find('animation-track-input'), 'onKeyDown',
        { key: 'Enter', nativeEvent: {}, preventDefault() {}, stopPropagation() {} });
    });
    expect(view.latest().mainTrackName).toBe('Face');
    expect(view.find('animation-track-delete-main')!.getAttribute('disabled')).not.toBeNull();
    await view.click('animation-track-delete-track-2');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(view.latest().tracks).toHaveLength(1);
    confirm.mockResolvedValue(true);
    await view.click('animation-track-delete-track-2');
    expect(view.latest().tracks).toBeUndefined();
    expect(view.latest().mainTrackHidden).toBeUndefined();
  });

  it('deletes nothing when the artist is in another document by the time the question is answered', async () => {
    let answer!: (yes: boolean) => void;
    vi.spyOn(uiStoreActions, 'confirmDialog').mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const before = useDocumentStore.getState().activeDocumentId;
    const view = mount(twoTracks());
    await view.click('animation-track-delete-track-2');
    act(() => useDocumentStore.setState({ activeDocumentId: 'another-document' }));
    await act(async () => answer(true));
    expect(view.changes).toEqual([]);
    act(() => useDocumentStore.setState({ activeDocumentId: before }));
  });

  it('re-renders no cell, drawing or row for a playhead step at 480 frames and 8 tracks', async () => {
    let reads = 0;
    // Each drawing's block reads its layer's name when it renders.
    const many = Array.from({ length: 320 }, (_, i) => new Proxy(makeLayer(`d${i}`, `d${i}`), {
      get: (target, key, receiver) => { if (key === 'name') reads++; return Reflect.get(target, key, receiver); },
    }));
    const cels = (track: number) => Object.fromEntries(
      Array.from({ length: 480 }, (_, f) => [f, `d${track * 40 + Math.floor(f / 12)}`])
    );
    const start: TimelineData = {
      ...createDefaultAnimationTimeline(), totalFrames: 480, fps: 24, cels: cels(0),
      tracks: Array.from({ length: 7 }, (_, i) => ({ id: `track-${i + 2}`, name: `T${i + 2}`, cels: cels(i + 1) })),
    };
    const view = (currentFrame: number) => (
      <AnimationTimeline timeline={{ ...start, currentFrame }} onChangeTimeline={() => {}} layers={many}
        dimensions={{ width: 800, height: 600 }} onAddCel={() => {}} onDeleteCel={() => {}} />
    );
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(view(3));
    });
    expect(countNodes(dom.container)).toBeLessThan(3200);
    reads = 0;
    act(() => { root!.render(view(4)); });
    // Only what stands outside the rows, such as the current drawing's name, is read again.
    expect(reads).toBeLessThanOrEqual(8);
    reads = 0;
    // Into the next drawing: on each of the 8 tracks only the block left and the block entered.
    act(() => { root!.render(view(12)); });
    expect(reads).toBeLessThanOrEqual(8 * 2 + 8);
    await act(async () => {
      invokeReactProp(dom.container.findByTestId('animation-view-drawings'), 'onClick', { preventDefault() {} });
    });
    reads = 0;
    // The Drawings strip stays as it is while the playhead is on the same drawing.
    act(() => { root!.render(view(13)); });
    expect(reads).toBeLessThanOrEqual(8);
  });
});

describe('AnimationTimeline UI — Cel Rearrangement & Individual Frame Counts', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installMiniDom();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    dom.cleanup();
  });

  const layers: LayerItem[] = [
    makeLayer('pose-1', 'Pose 1'),
    makeLayer('pose-2', 'Pose 2'),
    makeLayer('pose-3', 'Pose 3'),
  ];

  function createHarness(
    initial: TimelineData,
    onCommit?: (tl: TimelineData) => void,
    handlers?: {
      onAddCel?: (frameIndex: number) => void;
      onCelAction?: (mode: AnimationCelInsertMode, targetFrame: number) => void;
      onSelectCelLayer?: (layerId: string) => void;
    }
  ) {
    let latest = initial;
    const Harness: React.FC = () => {
      const [tl, setTl] = useState<TimelineData>(initial);
      latest = tl;
      return (
        <AnimationTimeline
          timeline={tl}
          onChangeTimeline={(next) => {
            latest = next;
            onCommit?.(next);
            setTl(next);
          }}
          layers={layers}
          dimensions={{ width: 800, height: 600 }}
          onAddCel={handlers?.onAddCel ?? (() => {})}
          onCelAction={handlers?.onCelAction}
          onSelectCelLayer={handlers?.onSelectCelLayer}
          onDeleteCel={() => {}}
        />
      );
    };
    return { Harness, getLatest: () => latest };
  }

  it('keeps the work of drawing the timeline linear up to 480 frames, and reads no drawing on a step', () => {
    // A drawing per frame is the most spans a timeline can have.
    const draw = (frames: number) => {
      let reads = 0;
      const cels = new Proxy(
        Object.fromEntries(Array.from({ length: frames }, (_, f) => [f, `pose-${(f % 3) + 1}`])),
        { get: (target, key, receiver) => { reads++; return Reflect.get(target, key, receiver); } }
      );
      const start = { ...createDefaultAnimationTimeline(layers), fps: 24, totalFrames: frames, cels };
      const view = (currentFrame: number) => (
        <AnimationTimeline timeline={{ ...start, currentFrame }} onChangeTimeline={() => {}} layers={layers}
          dimensions={{ width: 800, height: 600 }} onAddCel={() => {}} onDeleteCel={() => {}} />
      );
      act(() => {
        root ??= createRoot(dom.container as unknown as Element);
        root.render(view(0));
      });
      const work = { reads, step: 0, elements: countNodes(dom.container) };
      reads = 0;
      act(() => { root!.render(view(1)); });
      work.step = reads;
      act(() => { root!.render(null); });
      return work;
    };

    const short = draw(240);
    const long = draw(480);
    expect(long.step).toBeLessThanOrEqual(8);
    expect(short.reads).toBeGreaterThanOrEqual(240);
    expect(long.reads).toBeLessThanOrEqual(2 * short.reads + 100);
    expect(long.reads).toBeLessThanOrEqual(8 * 480);
    expect(long.elements).toBeLessThanOrEqual(2 * short.elements + 100);
  });

  it('offers video export at higher dimensions and FPS without retiming the project', async () => {
    const start = { ...createDefaultAnimationTimeline(layers), totalFrames: 24, fps: 12 };
    const { Harness, getLatest } = createHarness(start);
    const find = (key: string) => dom.container.findByTestId(`animation-export-${key}`);
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
    });
    await act(async () => { invokeReactProp(find('open'), 'onClick'); });
    expect(useUiStore.getState().isAnimationExportModalOpen).toBe(true);
    expect(find('mp4')?.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      invokeReactProp(find('size'), 'onChange', { target: { value: '1920' } });
      invokeReactProp(find('fps'), 'onChange', { target: { value: '60' } });
    });
    expect(find('summary')?.textContent).toContain('1920×1440 · 60 FPS · 120 frames · 2.00s');
    act(() => { invokeReactProp(find('gif'), 'onClick'); });
    expect(find('fps')?.textContent).not.toContain('60 FPS');
    expect(getLatest()).toEqual(start);
    act(() => { root!.render(null); });
    expect(useUiStore.getState().isAnimationExportModalOpen).toBe(false);
  });

  it('stops playback without writing the old timeline back over a closed or switched document', () => {
    const onCommit = vi.fn();
    const { Harness, getLatest } = createHarness(createDefaultAnimationTimeline(layers), onCommit);
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
    });
    act(() => {
      dom.window.dispatchEvent({
        type: 'keydown',
        code: 'Space',
        altKey: true,
        preventDefault: vi.fn(),
      });
    });
    expect(getLatest().isPlaying).toBe(true);
    onCommit.mockClear();
    act(() => {
      root!.render(null);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('browses held drawings across gaps without changing exposures or selecting a missing layer', () => {
    const initial = {
      ...createDefaultAnimationTimeline(),
      currentFrame: 1,
      cels: { 0: 'pose-1', 1: 'pose-1', 3: 'missing', 6: 'pose-2', 9: 'pose-1' },
    };
    const onSelectCelLayer = vi.fn();
    const onChange = vi.fn();
    const { Harness, getLatest } = createHarness(initial, onChange, { onSelectCelLayer });
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
    });
    const find = (id: string) => dom.container.findByTestId(id);
    act(() => {
      invokeReactProp(find('animation-view-drawings'), 'onClick');
    });
    expect(find('animation-drawing-0')?.getAttribute('aria-pressed')).toBe('true');
    expect(find('animation-drawing-1')).toBeNull();
    expect(find('animation-drawing-3')).toBeNull();
    expect(find('animation-drawing-9')?.textContent).toContain('Pose 1');
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      invokeReactProp(find('animation-drawing-6'), 'onClick');
    });
    expect(getLatest().currentFrame).toBe(6);
    expect(onSelectCelLayer).toHaveBeenLastCalledWith('pose-2');
    expect(find('animation-drawing-6')?.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      invokeReactProp(find('animation-toggle-compact'), 'onClick');
    });
    expect(find('animation-drawing-6')).toBeNull();
    expect(find('animation-add-cel-btn')).not.toBeNull();
    act(() => {
      invokeReactProp(find('animation-toggle-compact'), 'onClick');
    });
    expect(find('animation-drawing-6')).not.toBeNull();
    act(() => {
      invokeReactProp(find('animation-view-timing'), 'onClick');
    });
    expect(find('animation-cel-track')).not.toBeNull();
    expect(getLatest().cels).toEqual(initial.cels);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('can split at the playhead from a held drawing in the context menu', () => {
    const initial = {
      ...createDefaultAnimationTimeline(),
      currentFrame: 1,
      cels: { 0: 'pose-1', 1: 'pose-1', 2: 'pose-1' },
    };
    const onCelAction = vi.fn();
    const { Harness } = createHarness(initial, undefined, { onCelAction });
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
    });
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-cel-span-0'), 'onContextMenu', {
        clientX: 50, preventDefault: vi.fn(), stopPropagation: vi.fn(),
      });
    });
    const split = dom.container.findByTestId('animation-cel-action-duplicate-split-current');
    expect(split?.disabled).toBe(false);
    act(() => {
      invokeReactProp(split, 'onClick');
    });
    expect(onCelAction).toHaveBeenCalledWith('duplicate-split-current', 1);
  });

  it('displays per-cel frame counts and lets users adjust exposure with +/- buttons and numeric input', async () => {
    let initial = createDefaultAnimationTimeline();
    initial = { ...initial, totalFrames: 24, currentFrame: 0 };
    initial = setCelSpanDuration(setFrameCel(initial, 0, 'pose-1'), 0, 3); // F1-F3 (3f)
    initial = setCelSpanDuration(setFrameCel(initial, 3, 'pose-2'), 3, 2); // F4-F5 (2f)
    initial = setFrameCel(initial, 5, 'pose-3'); // F6 (1f)

    const { Harness, getLatest } = createHarness(initial);

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
      await Promise.resolve();
    });

    // Individual cel blocks render their own frame counts
    expect(dom.container.findByTestId('animation-cel-frame-count-0')?.textContent).toBe('3f');
    expect(dom.container.findByTestId('animation-cel-frame-count-3')?.textContent).toBe('2f');
    expect(dom.container.findByTestId('animation-cel-frame-count-5')?.textContent).toBe('1f');

    // Increase Pose 1 frame count via '+' button (3f -> 4f, rippling Pose 2 & Pose 3 right)
    const incBtn = dom.container.findByTestId('animation-cel-duration-inc');
    expect(incBtn).not.toBeNull();
    act(() => {
      invokeReactProp(incBtn, 'onClick');
    });

    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 4, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 4, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 6, duration: 1, layerId: 'pose-3', celIndex: 3 },
    ]);
    expect(dom.container.findByTestId('animation-cel-frame-count-0')?.textContent).toBe('4f');
    expect(dom.container.findByTestId('animation-cel-frame-count-4')?.textContent).toBe('2f');

    // Decrease Pose 1 frame count via '-' button (4f -> 3f, keeping Pose 2 at frame 4)
    const decBtn = dom.container.findByTestId('animation-cel-duration-dec');
    act(() => {
      invokeReactProp(decBtn, 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 3, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 4, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 6, duration: 1, layerId: 'pose-3', celIndex: 3 },
    ]);

    // Typing an explicit frame count in the numeric input updates Pose 1 directly to 6f
    const durInput = dom.container.findByTestId('animation-cel-duration-input');
    act(() => {
      invokeReactProp(durInput, 'onChange', { target: { value: '6' } });
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 6, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 6, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 8, duration: 1, layerId: 'pose-3', celIndex: 3 },
    ]);
  });

  it('rearranges drawings via drag-and-drop, right-edge duration drag, Reorder buttons, Shift+Arrows, and cancels drag on Escape', async () => {
    let initial = createDefaultAnimationTimeline();
    initial = { ...initial, totalFrames: 24, currentFrame: 0 };
    initial = setCelSpanDuration(setFrameCel(initial, 0, 'pose-1'), 0, 2); // F1-F2 (2f)
    initial = setCelSpanDuration(setFrameCel(initial, 2, 'pose-2'), 2, 2); // F3-F4 (2f)
    initial = setFrameCel(initial, 4, 'pose-3'); // F5 (1f)

    const onCommit = vi.fn();
    const { Harness, getLatest } = createHarness(initial, onCommit);

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
      await Promise.resolve();
    });

    // Track rectWidth = 960px over 24 frames -> 40px per frame.
    // 1. Drag Pose 3 (frame 4, x = 180) left onto Pose 1 (frame 0, x = 20)
    onCommit.mockClear();
    const pose3Span = dom.container.findByTestId('animation-cel-span-4');
    expect(pose3Span).not.toBeNull();

    act(() => {
      invokeReactProp(pose3Span, 'onPointerDown', {
        button: 0,
        clientX: 180,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 20 });
    });
    // Live preview updates DOM before pointerup without committing to undo history yet
    expect(onCommit).not.toHaveBeenCalled();
    expect(dom.container.findByTestId('animation-cel-span-0')?.getAttribute('data-cel-layer-id')).toBe('pose-3');

    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 20 });
    });
    // Committed ONCE on pointerup
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 1, layerId: 'pose-3', celIndex: 1 },
      { startFrame: 1, duration: 2, layerId: 'pose-1', celIndex: 2 },
      { startFrame: 3, duration: 2, layerId: 'pose-2', celIndex: 3 },
    ]);

    // 2. Escape mid-drag cancels cleanly without mutating timeline
    onCommit.mockClear();
    const pose2Span = dom.container.findByTestId('animation-cel-span-3');
    act(() => {
      invokeReactProp(pose2Span, 'onPointerDown', {
        button: 0,
        clientX: 140,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 400 });
    });
    act(() => {
      dom.window.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 400 });
    });
    expect(onCommit).not.toHaveBeenCalled();
    expect(getCelSpans(getLatest())[2].startFrame).toBe(3);

    // 3. Drag right edge of Pose 3 (frame 0, 1f) right to x = 160 (4 frames -> duration 4f)
    onCommit.mockClear();
    const resizeHandle = dom.container.findByTestId('animation-cel-resize-handle-0');
    expect(resizeHandle).not.toBeNull();
    act(() => {
      invokeReactProp(resizeHandle, 'onPointerDown', {
        button: 0,
        clientX: 40,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 160 });
    });
    expect(dom.container.findByTestId('animation-cel-frame-count-0')?.textContent).toBe('4f');
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 160 });
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 4, layerId: 'pose-3', celIndex: 1 },
      { startFrame: 4, duration: 2, layerId: 'pose-1', celIndex: 2 },
      { startFrame: 6, duration: 2, layerId: 'pose-2', celIndex: 3 },
    ]);

    // 4. Reorder Later button swaps Pose 3 (at frame 0, 4f) past Pose 1 (at frame 4, 2f)
    const moveRightBtn = dom.container.findByTestId('animation-cel-move-right');
    act(() => {
      invokeReactProp(moveRightBtn, 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 2, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 2, duration: 4, layerId: 'pose-3', celIndex: 2 },
      { startFrame: 6, duration: 2, layerId: 'pose-2', celIndex: 3 },
    ]);

    // 5. Shift+ArrowLeft keyboard shortcut moves Pose 3 back before Pose 1
    act(() => {
      dom.window.dispatchEvent({
        type: 'keydown',
        key: 'ArrowLeft',
        code: 'ArrowLeft',
        shiftKey: true,
        target: dom.document.body,
        preventDefault: vi.fn(),
      });
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 4, layerId: 'pose-3', celIndex: 1 },
      { startFrame: 4, duration: 2, layerId: 'pose-1', celIndex: 2 },
      { startFrame: 6, duration: 2, layerId: 'pose-2', celIndex: 3 },
    ]);
  });

  it('triggers Add Cel at playhead and exposes the 6 Split / Duplicate cel actions with accurate disabled states via header menu and right-click', async () => {
    let initial = createDefaultAnimationTimeline();
    initial = { ...initial, totalFrames: 24, currentFrame: 0 };
    initial = setCelSpanDuration(setFrameCel(initial, 0, 'pose-1'), 0, 4); // F1-F4 (4f)
    initial = setFrameCel(initial, 4, 'pose-2'); // F5 (1f)

    const onAddCel = vi.fn();
    const onCelAction = vi.fn();
    const { Harness } = createHarness(initial, undefined, { onAddCel, onCelAction });

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
      await Promise.resolve();
    });

    // 1. Clicking + Add Cel calls onAddCel with current playhead frame
    const addCelBtn = dom.container.findByTestId('animation-add-cel-btn');
    expect(addCelBtn).not.toBeNull();
    act(() => {
      invokeReactProp(addCelBtn, 'onClick');
    });
    expect(onAddCel).toHaveBeenCalledWith(0);

    // 2. Open header Split/Duplicate menu while playhead is at startFrame (0) of 4f cel (Photo 1 state)
    const actionsBtn = dom.container.findByTestId('animation-cel-actions-btn');
    act(() => {
      invokeReactProp(actionsBtn, 'onClick');
    });
    expect(dom.container.findByTestId('animation-cel-actions-menu')).not.toBeNull();
    expect(dom.container.findByTestId('animation-cel-action-add-after')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-add-split-halfway')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-add-split-current')?.disabled).toBe(true);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-after')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-split-halfway')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-split-current')?.disabled).toBe(true);

    // Trigger Duplicate split halfway
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-cel-action-duplicate-split-halfway'), 'onClick');
    });
    expect(onCelAction).toHaveBeenCalledWith('duplicate-split-halfway', 0);
    expect(dom.container.findByTestId('animation-cel-actions-menu')).toBeNull();

    // 3. Move playhead strictly inside Pose 1 (frame 2) and reopen menu -> all 6 options enabled!
    const ruler = dom.container.findByTestId('animation-frame-ruler');
    act(() => {
      invokeReactProp(ruler, 'onPointerDown', {
        button: 0,
        clientX: 100, // 960 / 24 = 40px per frame -> frame 2
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 100 });
    });
    act(() => {
      invokeReactProp(actionsBtn, 'onClick');
    });
    expect(dom.container.findByTestId('animation-cel-action-add-split-current')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-split-current')?.disabled).toBe(false);
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-cel-action-add-split-current'), 'onClick');
    });
    expect(onCelAction).toHaveBeenCalledWith('add-split-current', 2);

    // 4. Right-click 1-frame Pose 2 -> split actions disabled, add/duplicate after enabled
    const pose2Span = dom.container.findByTestId('animation-cel-span-4');
    act(() => {
      invokeReactProp(pose2Span, 'onContextMenu', {
        clientX: 180,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    expect(dom.container.findByTestId('animation-cel-action-add-after')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-add-split-halfway')?.disabled).toBe(true);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-after')?.disabled).toBe(false);
    expect(dom.container.findByTestId('animation-cel-action-duplicate-split-halfway')?.disabled).toBe(true);
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-cel-action-duplicate-after'), 'onClick');
    });
    expect(onCelAction).toHaveBeenCalledWith('duplicate-after', 4);
  });

  it('drag-selects multiple cels via marquee (Shift+Drag or Select mode) and simultaneously adds, removes, sets, or edge-drags frames', async () => {
    let initial = createDefaultAnimationTimeline();
    initial = { ...initial, totalFrames: 24, currentFrame: 0 };
    initial = setFrameCel(initial, 0, 'pose-1'); // F1 (1f)
    initial = setFrameCel(initial, 1, 'pose-2'); // F2 (1f)
    initial = setFrameCel(initial, 2, 'pose-3'); // F3 (1f)

    const onCommit = vi.fn();
    const { Harness, getLatest } = createHarness(initial, onCommit);

    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
      await Promise.resolve();
    });

    // 1. Shift+Drag marquee from frame 0 (x=20) to frame 2 (x=100) selects all 3 cels
    const pose1Span = dom.container.findByTestId('animation-cel-span-0');
    act(() => {
      invokeReactProp(pose1Span, 'onPointerDown', {
        button: 0,
        shiftKey: true,
        clientX: 20,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 100 });
    });
    expect(dom.container.findByTestId('animation-cel-marquee')).not.toBeNull();
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 100 });
    });

    expect(dom.container.findByTestId('animation-cel-marquee')).toBeNull();
    expect(dom.container.findByTestId('animation-multi-cel-badge')?.textContent).toBe('3 cels selected');
    expect(dom.container.findByTestId('animation-cel-span-0')?.getAttribute('data-cel-selected')).toBe('true');
    expect(dom.container.findByTestId('animation-cel-span-1')?.getAttribute('data-cel-selected')).toBe('true');
    expect(dom.container.findByTestId('animation-cel-span-2')?.getAttribute('data-cel-selected')).toBe('true');

    // 2. Click batch '+' twice -> 1s -> 2s -> 3s simultaneously while keeping all 3 cels selected!
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-batch-duration-inc'), 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 2, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 2, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 4, duration: 2, layerId: 'pose-3', celIndex: 3 },
    ]);
    expect(dom.container.findByTestId('animation-multi-cel-badge')?.textContent).toBe('3 cels selected');

    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-batch-duration-inc'), 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 3, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 3, duration: 3, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 6, duration: 3, layerId: 'pose-3', celIndex: 3 },
    ]);

    // 3. Click batch '-' -> 3s -> 2s tightly with no blank gaps
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-batch-duration-dec'), 'onClick');
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 2, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 2, duration: 2, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 4, duration: 2, layerId: 'pose-3', celIndex: 3 },
    ]);

    // 4. Drag right edge of ANY selected cel (pose-1, frames 0..1 -> drag to x=160 = 4f, delta +2f) adjusts ALL 3 selected cels simultaneously!
    onCommit.mockClear();
    const batchResizeHandle = dom.container.findByTestId('animation-cel-resize-handle-0');
    act(() => {
      invokeReactProp(batchResizeHandle, 'onPointerDown', {
        button: 0,
        clientX: 80,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 160 });
    });
    expect(onCommit).not.toHaveBeenCalled();
    expect(dom.container.findByTestId('animation-cel-frame-count-0')?.textContent).toBe('4f');
    expect(dom.container.findByTestId('animation-cel-frame-count-4')?.textContent).toBe('4f');
    expect(dom.container.findByTestId('animation-cel-frame-count-8')?.textContent).toBe('4f');
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 160 });
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 4, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 4, duration: 4, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 8, duration: 4, layerId: 'pose-3', celIndex: 3 },
    ]);

    // 5. Clear selection button returns to normal single-cel bar
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-clear-selection-btn'), 'onClick');
    });
    expect(dom.container.findByTestId('animation-multi-cel-badge')).toBeNull();
    expect(dom.container.findByTestId('animation-cel-duration-control')).not.toBeNull();

    // 6. Drag-Select Mode toggle lets pen/mouse users marquee-select directly across cels without holding Shift
    const selectToggle = dom.container.findByTestId('animation-drag-select-toggle');
    act(() => {
      invokeReactProp(selectToggle, 'onClick');
    });
    expect(selectToggle?.getAttribute('aria-pressed')).toBe('true');

    const pose1After = dom.container.findByTestId('animation-cel-span-0');
    act(() => {
      invokeReactProp(pose1After, 'onPointerDown', {
        button: 0,
        clientX: 20,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointermove', clientX: 220 }); // spans frame 0..5 -> Pose 1 & Pose 2
    });
    act(() => {
      dom.window.dispatchEvent({ type: 'pointerup', clientX: 220 });
    });
    expect(dom.container.findByTestId('animation-multi-cel-badge')?.textContent).toBe('2 cels selected');

    // Type '1' in batch numeric input -> sets both Pose 1 & Pose 2 to 1f simultaneously
    act(() => {
      invokeReactProp(dom.container.findByTestId('animation-batch-duration-input'), 'onChange', {
        target: { value: '1' },
      });
    });
    expect(getCelSpans(getLatest())).toEqual([
      { startFrame: 0, duration: 1, layerId: 'pose-1', celIndex: 1 },
      { startFrame: 1, duration: 1, layerId: 'pose-2', celIndex: 2 },
      { startFrame: 2, duration: 4, layerId: 'pose-3', celIndex: 3 },
    ]);
  });
});
