import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { getShownCelIds, getTimelineCelIds } from '../../../utils/animationEngine';
import type { RgbaImage } from '../../../utils/contactSheet';
import { MCP_CATALOG, buildMcpToolDefinitions, getToolSchema, isActionTool } from '../mcpCatalog';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import type { McpCallToolResult } from '../mcpIpc';
import { areaAround, findDifference } from '../liveView/pixels';
import { LIVE_VIEWS } from '../liveView/registry';
import { McpSessionController, useMcpSessionStore, type McpSessionDeps } from '../mcpSession';

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };

interface Rect { x: number; y: number; width: number; height: number; color: number }

const layer = (id: string, extra: Partial<LayerItem> = {}): LayerItem =>
  ({
    id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false,
    collapsed: false, parentId: null, ...extra,
  }) as LayerItem;

const timeline = (cels: Record<number, string>): AnimationTimeline => ({
  fps: 12, totalFrames: 8, currentFrame: 0, cels, isPlaying: false, loop: true,
  onionSkin: { enabled: true, prevFrames: 1, nextFrames: 1, prevTint: '#000', nextTint: '#fff', opacity: 0.3 },
});

/** An editor whose pictures follow its drawing: each layer is a list of grey rectangles. */
function editor(snap: Partial<McpEditorSnapshot> = {}) {
  let history = 1;
  let inputs = 0;
  const paint: Record<string, Rect[]> = {};
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Test', width: 800, height: 600, colorMode: 'color',
    layers: [layer('top'), layer('ink'), layer('paper')], activeLayerId: 'ink', timeline: null, ...snap,
  };
  const add = (layerId: string, rect: Rect) => {
    (paint[layerId] ??= []).push(rect);
    history++;
    return { modified: true };
  };
  const draw = (only: Set<string> | null, maxSize: number, view: { frame?: number; crop?: Omit<Rect, 'color'> }) => {
    const area = view.crop ?? { x: 0, y: 0, width: snapshot.width, height: snapshot.height };
    const scale = Math.min(1, maxSize / Math.max(area.width, area.height));
    const width = Math.max(1, Math.round(area.width * scale));
    const height = Math.max(1, Math.round(area.height * scale));
    const rgba = new Uint8Array(width * height * 4).fill(only ? 0 : 255);
    const tl = snapshot.timeline;
    const cels = new Set(tl ? getTimelineCelIds(tl) : []);
    const shown = new Set(tl ? getShownCelIds(tl, view.frame ?? tl.currentFrame) : []);
    for (const l of [...snapshot.layers].reverse()) {
      if (only ? !only.has(l.id) : !l.visible || l.opacity === 0 || (cels.has(l.id) && !shown.has(l.id))) continue;
      for (const r of paint[l.id] ?? []) {
        const left = Math.max(0, Math.floor((r.x - area.x) * scale));
        const right = Math.min(width, Math.ceil((r.x + r.width - area.x) * scale));
        const top = Math.max(0, Math.floor((r.y - area.y) * scale));
        const bottom = Math.min(height, Math.ceil((r.y + r.height - area.y) * scale));
        for (let y = top; y < bottom; y++) {
          for (let x = left; x < right; x++) rgba.set([r.color, r.color, r.color, 255], (y * width + x) * 4);
        }
      }
    }
    return { width, height, rgba };
  };
  const renderPreview = vi.fn(async (_doc: string, maxSize: number, view: { frame?: number; crop?: Omit<Rect, 'color'> } = {}) => ({
    ...draw(null, maxSize, view), frame: view.frame ?? null,
  }));
  const drawStrokes = vi.fn(async (_ctx: unknown, layerId: string, strokes: Array<{ points: Array<{ x: number; y: number }> }>) => {
    for (const { points } of strokes) {
      const xs = points.map((p) => p.x);
      const ys = points.map((p) => p.y);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      add(layerId, { x, y, width: Math.max(...xs) - x + 4, height: Math.max(...ys) - y + 4, color: 0 });
    }
    return { modified: true };
  });
  const adapter = {
    getActiveDocId: () => snapshot.docId,
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `h${history}`,
    getBusyReason: vi.fn(async () => null as string | null),
    getArtistInputCount: () => inputs,
    isLayerEffectivelyVisible: (id: string) => snapshot.layers.find((l) => l.id === id)?.visible ?? false,
    renderPreview,
    drawStrokes,
    paintTransaction: vi.fn(async ({ operations }: { operations: Array<{ tool: string; params: Record<string, unknown> }> }) => {
      for (const { params } of operations) {
        await drawStrokes(ctx, params.layerId as string, params.strokes as never);
      }
      return { modified: true, entryId: `h${history}`, changedLayerIds: ['ink'] };
    }),
    fillArea: vi.fn(async (_doc: string, fill: { layerId: string }) =>
      add(fill.layerId, { x: 0, y: 0, width: snapshot.width, height: snapshot.height, color: 90 })),
    arrangeLayers: vi.fn(async (_doc: string, next: LayerItem[]) => {
      snapshot.layers = next;
      history++;
    }),
    updateLayer: vi.fn(async (_doc: string, id: string, patch: Partial<LayerItem>) => {
      snapshot.layers = snapshot.layers.map((l) => (l.id === id ? { ...l, ...patch } : l));
      history++;
    }),
    selectFrame: vi.fn(),
    setColor: vi.fn((_slot: string, color: string) => color),
    selectLayer: vi.fn(),
    setTimeline: vi.fn(),
    afterAgentEdit: vi.fn(),
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    resolveBrush: vi.fn(async () => null),
    groups: {
      storyboard: {
        renderLayers: vi.fn(async (_doc: string, ids: string[], maxSize: number) => draw(new Set(ids), maxSize, {})),
      },
    },
  };
  return {
    adapter: adapter as typeof adapter & McpEditorAdapter,
    snapshot,
    paint,
    add,
    renderPreview,
    artistTouches: () => inputs++,
  };
}

type Editor = ReturnType<typeof editor>;

const revisionOf = async (e: Editor) => computeMcpRevision(e.snapshot, await e.adapter.getHistoryKey('doc-1'));
const stroke = (x: number, y: number) => ({ color: '#000000', size: 4, points: [{ x, y }, { x: x + 40, y: y + 20 }] });

async function call(e: Editor, tool: string, args: Record<string, unknown> = {}, options = {}) {
  return dispatchMcpTool(ctx, tool, { expectedRevision: await revisionOf(e), ...args }, e.adapter, options);
}
const draw = (e: Editor, extra: Record<string, unknown> = {}) =>
  call(e, 'draw_strokes', { layerId: 'ink', strokes: [stroke(100, 100)], ...extra });

const images = (res: McpCallToolResult) => res.content.filter((c) => c.type === 'image');
const texts = (res: McpCallToolResult) => res.content.flatMap((c) => (c.type === 'text' ? [c.text] : []));
const lastText = (res: McpCallToolResult) => texts(res).slice(-1)[0];
const view = (res: McpCallToolResult) => res.structuredContent?.view as Record<string, any>;
/** The size in a PNG's header. */
function sizeOf(res: McpCallToolResult) {
  const [image] = images(res);
  const bytes = Uint8Array.from(atob(image.type === 'image' ? image.data : ''), (c) => c.charCodeAt(0));
  const header = new DataView(bytes.buffer);
  return [header.getUint32(16), header.getUint32(20)];
}

afterEach(() => vi.restoreAllMocks());

describe('the picture in the reply', () => {
  it('shows the changed area after the tool\'s own text, once', async () => {
    const e = editor();
    const res = await draw(e);
    expect(res.isError).toBeUndefined();
    expect(res.content.map((c) => c.type)).toEqual(['text', 'image', 'text']);
    expect(texts(res)[0]).toMatch(/^Drew 1 stroke/);
    expect(res.structuredContent).toMatchObject({ layerId: 'ink', revision: await revisionOf(e) });
    const { crop, changed, changedShare, changedPixels } = view(res);
    expect(changed.x).toBeLessThanOrEqual(100);
    expect(changed.x + changed.width).toBeGreaterThanOrEqual(144);
    expect(crop.x).toBeLessThanOrEqual(changed.x - 24);
    expect(crop.width).toBeLessThan(200);
    expect(changedShare).toBeGreaterThan(0);
    expect(changedPixels).toBeGreaterThan(0);
    expect(texts(res)[1]).toContain(`add (${crop.x}, ${crop.y}) to get document pixels`);
    expect(sizeOf(res)).toEqual([view(res).width, view(res).height]);
  });

  it('shows the whole frame at 768 for a large change or look wide', async () => {
    const e = editor();
    const wide = await draw(e, { look: 'wide' });
    expect(view(wide).crop).toBeUndefined();
    expect(sizeOf(wide)).toEqual([768, 576]);
    const most = await draw(e, { strokes: [{ ...stroke(0, 0), points: [{ x: 0, y: 0 }, { x: 790, y: 590 }] }] });
    expect(sizeOf(most)).toEqual([768, 576]);
  });

  it('renders nothing for look none, and refuses another word', async () => {
    const e = editor();
    const res = await draw(e, { look: 'none' });
    expect(res.isError).toBeUndefined();
    expect(res.content).toHaveLength(1);
    expect(e.renderPreview).not.toHaveBeenCalled();
    const bad = await draw(e, { look: 'huge' });
    expect(bad.isError).toBe(true);
    expect(texts(bad)[0]).toMatch(/look must be one of: auto, wide, none\. Nothing was changed/);
    expect(e.adapter.drawStrokes).toHaveBeenCalledTimes(1);
  });

  it('renders nothing for a call that is refused, or while the artist works', async () => {
    const e = editor();
    expect((await draw(e, { extra: 1 })).isError).toBe(true);
    e.adapter.getBusyReason.mockResolvedValue('The artist is drawing.');
    const res = await draw(e);
    expect(res.isError).toBe(true);
    expect(res.content).toHaveLength(1);
    expect(e.renderPreview).not.toHaveBeenCalled();
  });

  it('leaves read tools alone', async () => {
    const e = editor();
    const res = await dispatchMcpTool(ctx, 'canvas_state', {}, e.adapter);
    expect(res.content).toHaveLength(1);
    expect(res.structuredContent).not.toHaveProperty('view');
    expect(e.renderPreview).not.toHaveBeenCalled();
  });

  it('says why nothing shows, and sends no picture', async () => {
    const clear = editor({ layers: [layer('top'), layer('ink', { opacity: 0 }), layer('paper')] });
    const faded = await draw(clear);
    expect(images(faded)).toHaveLength(0);
    expect(texts(faded)[1]).toBe('No visible change. "ink" or a folder around it has 0 opacity.');

    const covered = editor();
    covered.paint.top = [{ x: 0, y: 0, width: 800, height: 600, color: 30 }];
    expect(texts(await draw(covered))[1]).toMatch(/"ink" has paint: the change may be under layers above it/);

    const same = editor();
    same.adapter.drawStrokes.mockResolvedValue({ modified: false });
    const none = await draw(same);
    expect(images(none)).toHaveLength(0);
    expect(texts(none)[1]).toBe('No visible change: the tool changed no pixels.');
  });

  it('warns when a fill covered most of the canvas', async () => {
    const e = editor();
    const res = await call(e, 'fill_area', { layerId: 'ink', x: 5, y: 5 });
    expect(texts(res)[1]).toContain('The fill covered 100% of the canvas.');
    expect(texts(res)[1]).toContain('set closeGap or boundaryLayerId');
    expect(sizeOf(res)).toEqual([768, 576]);
    expect(texts(await draw(e))[1]).not.toContain('The fill covered');
  });

  it('shows where a moved layer now sits', async () => {
    const e = editor();
    const res = await call(e, 'layer_move', { layerId: 'ink', targetLayerId: 'top', position: 'above' });
    expect(lastText(res)).toContain('"ink" is at the top and above "top".');
  });

  it('shows a cel at its own frame, beside its neighbours, with the playhead left alone', async () => {
    const snap = { layers: [layer('a'), layer('b'), layer('c'), layer('paper')], timeline: timeline({ 0: 'a', 4: 'b', 6: 'c' }) };
    const e = editor(snap);
    e.paint.a = [{ x: 90, y: 90, width: 20, height: 20, color: 0 }];
    const res = await call(e, 'draw_strokes', { layerId: 'b', strokes: [stroke(100, 100)] });
    expect(view(res)).toMatchObject({ frame: 4, ghosts: [0, 6] });
    expect(texts(res)[1]).toMatch(/^Frame 4\. /);
    expect(texts(res)[1]).toContain('before it (frame 0) is tinted red');
    expect(e.snapshot.timeline!.currentFrame).toBe(0);
    expect(e.adapter.selectFrame).not.toHaveBeenCalled();

    const coloured = await call(e, 'fill_area', { layerId: 'b', x: 5, y: 5 });
    expect(view(coloured)).not.toHaveProperty('ghosts');
  });
});

describe('agent_undo', () => {
  it('looks at the frame the undone drawing was on', async () => {
    const e = editor({ layers: [layer('a'), layer('b'), layer('paper')], timeline: timeline({ 0: 'a', 4: 'b' }) });
    let at = 1;
    Object.assign(e.adapter, {
      getHistoryKey: async () => `${at}:e${at}:2`,
      getHistoryPosition: async (_doc: string, entry: string) => Number(entry.slice(1)),
      undoTo: vi.fn(async (_doc: string, index: number) => {
        at = index;
        e.paint.b = [];
      }),
    });
    const draws = e.adapter.drawStrokes.getMockImplementation()!;
    e.adapter.drawStrokes.mockImplementation(async (...args) => {
      at = 2;
      return draws(...args);
    });
    await call(e, 'draw_strokes', { layerId: 'b', strokes: [stroke(100, 100)] });
    const res = await call(e, 'agent_undo');
    expect(res.isError).toBeUndefined();
    expect(view(res)).toMatchObject({ frame: 4 });
    expect(images(res)).toHaveLength(1);
  });
});

describe('agent_undo of a timing change', () => {
  /** An editor whose history holds timelines, so `agent_undo` really brings one back. */
  function timed() {
    const e = editor({ layers: [layer('a'), layer('b'), layer('paper')], timeline: timeline({ 0: 'a', 1: 'a', 2: 'b' }) });
    e.paint.a = [{ x: 90, y: 90, width: 40, height: 40, color: 0 }];
    e.paint.b = [{ x: 400, y: 300, width: 40, height: 40, color: 60 }];
    e.snapshot.timeline!.currentFrame = 7;
    const states = [e.snapshot.timeline!];
    let at = 0;
    Object.assign(e.adapter, {
      getHistoryKey: async () => `${at}:e${at}:${states.length}`,
      getHistoryPosition: async (_doc: string, entry: string) => Number(entry.slice(1)),
      undoTo: vi.fn(async (_doc: string, index: number) => {
        at = index;
        e.snapshot.timeline = states[at];
      }),
    });
    e.adapter.setTimeline.mockImplementation(async (_doc: string, next: AnimationTimeline) => {
      states.splice(++at, Infinity, next);
      e.snapshot.timeline = next;
    });
    const draws = e.adapter.drawStrokes.getMockImplementation()!;
    e.adapter.drawStrokes.mockImplementation(async (...args) => {
      states.splice(++at, Infinity, e.snapshot.timeline!);
      return draws(...args);
    });
    return e;
  }
  const hold = (e: Editor, extra: Record<string, unknown> = {}) => call(e, 'cel_hold', { frame: 0, duration: 4, ...extra });

  it('shows the frames of the action again, before and after', async () => {
    const e = timed();
    const held = await hold(e);
    const res = await call(e, 'agent_undo');
    expect(res.isError).toBeUndefined();
    expect(images(res)).toHaveLength(1);
    expect(view(res).frames).toEqual(expect.arrayContaining(view(held).frames));
    expect(lastText(res)).toContain('Top row before, bottom row after.');
    expect(lastText(res)).not.toContain('No visible change');
    expect(e.adapter.selectFrame).not.toHaveBeenCalled();
  });

  it('says the timing facts when no view of the action is remembered', async () => {
    const e = timed();
    await hold(e, { look: 'none' });
    const res = await call(e, 'agent_undo');
    expect(res.isError).toBeUndefined();
    expect(lastText(res)).toMatch(/held 4/);
    expect(lastText(res)).toContain('moved 2 frames earlier');
  });

  it('remembers nothing for another revision', async () => {
    const e = timed();
    await hold(e);
    await call(e, 'draw_strokes', { layerId: 'a', strokes: [stroke(100, 100)] });
    const res = await call(e, 'agent_undo');
    expect(lastText(res)).not.toContain('Top row before');
  });
});

describe('a layer change that never shows', () => {
  it('is said to change nothing in the picture, without a guess', async () => {
    const e = editor();
    e.paint.ink = [{ x: 10, y: 10, width: 40, height: 40, color: 0 }];
    for (const patch of [{ name: 'lines' }, { alphaLocked: true }, { name: 'x', alphaLocked: false }]) {
      const res = await call(e, 'layer_update', { layerId: 'ink', ...patch });
      expect(res.isError).toBeUndefined();
      expect(images(res)).toHaveLength(0);
      expect(lastText(res)).toBe('This does not change the picture.');
    }
    const batch = await call(e, 'batch_edit', { steps: [{ tool: 'layer_update', arguments: { layerId: 'ink', name: 'ink 2' } }] });
    expect(lastText(batch)).toBe('This does not change the picture.');
    expect(e.renderPreview).not.toHaveBeenCalled();
  });

  it('still looks when the change can show', async () => {
    const e = editor();
    e.paint.ink = [{ x: 10, y: 10, width: 40, height: 40, color: 0 }];
    const res = await call(e, 'layer_update', { layerId: 'ink', name: 'lines', visible: false });
    expect(images(res)).toHaveLength(1);
  });
});

describe('a batch', () => {
  const steps = (...layers: string[]) =>
    layers.map((layerId, i) => ({ tool: 'draw_strokes', arguments: { layerId, strokes: [stroke(100 + i * 80, 100)] } }));

  it('gives one picture for its steps', async () => {
    const e = editor();
    const res = await call(e, 'batch_edit', { steps: steps('ink', 'ink') });
    expect(res.isError).toBeUndefined();
    expect(images(res)).toHaveLength(1);
    expect(view(res).changed.width).toBeGreaterThan(100);
  });

  it('does not put the whole change of a batch down to its fill', async () => {
    const e = editor();
    const res = await call(e, 'batch_edit', { atomic: false, steps: [{ tool: 'fill_area', arguments: { layerId: 'ink', x: 5, y: 5 } }] });
    expect(lastText(res)).toContain('This batch, which has a fill, changed 100% of the canvas.');
  });

  it('shows changed frames on one sheet', async () => {
    const e = editor({ layers: [layer('a'), layer('b'), layer('paper')], timeline: timeline({ 0: 'a', 4: 'b' }) });
    const res = await call(e, 'batch_edit', { steps: steps('a', 'b') });
    expect(view(res).frames).toEqual([0, 4]);
    expect(lastText(res)).toContain('2 changed frames in reading order: 0, 4.');
    expect(Math.max(...sizeOf(res))).toBeLessThanOrEqual(640);
  });

  it('shows what a batch that keeps its steps applied, and nothing for one taken back', async () => {
    const e = editor();
    const failing = [...steps('ink'), { tool: 'draw_strokes', arguments: { layerId: 'gone', strokes: [stroke(1, 1)] } }];
    const kept = await call(e, 'batch_edit', { atomic: false, steps: failing });
    expect(kept.isError).toBe(true);
    expect(kept.structuredContent).toMatchObject({ applied: 1 });
    expect(images(kept)).toHaveLength(1);
    const back = await call(e, 'batch_edit', { steps: failing });
    expect(back.isError).toBe(true);
    expect(images(back)).toHaveLength(0);
  });

  it('gives a batch with timeline steps the frame strip, and one of colour steps the swatches', async () => {
    const e = editor({ layers: [layer('a'), layer('paper')], timeline: timeline({ 0: 'a' }) });
    e.adapter.setTimeline.mockImplementation(async (_doc: string, next: AnimationTimeline) => {
      e.snapshot.timeline = next;
    });
    const res = await call(e, 'batch_edit', { atomic: false, steps: [{ tool: 'timeline_set_length', arguments: { frames: 12 } }] });
    expect(res.isError).toBeUndefined();
    expect(lastText(res)).toMatch(/BEFORE/i);

    const colours = await call(e, 'batch_edit', { atomic: false, steps: [{ tool: 'color_set', arguments: { foreground: '#112233' } }] });
    expect(lastText(colours)).toMatch(/foreground/i);
    expect(lastText(colours)).not.toMatch(/No visible change/);
  });

  it('refuses look on a step', async () => {
    const e = editor();
    const res = await call(e, 'batch_edit', {
      steps: [{ tool: 'draw_strokes', arguments: { layerId: 'ink', look: 'none', strokes: [stroke(1, 1)] } }],
    });
    expect(texts(res)[0]).toMatch(/give look to batch_edit itself/);
    expect(e.adapter.paintTransaction).not.toHaveBeenCalled();
  });
});

describe('when the picture cannot be given', () => {
  it('keeps the success when a render fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const e = editor();
    e.renderPreview.mockRejectedValue(new Error('GPU lost'));
    const res = await draw(e);
    expect(res.isError).toBeUndefined();
    expect(texts(res)).toEqual([expect.stringMatching(/^Drew/), 'The picture could not be made; the action itself is done.']);
  });

  it('sends none once the artist ends access, also while it renders', async () => {
    const e = editor();
    let revoked = false;
    const read = e.renderPreview.getMockImplementation()!;
    let renders = 0;
    e.renderPreview.mockImplementation(async (...args) => {
      // The last render of the view: before, compare, then the shown area.
      if (++renders === 3) revoked = true;
      return read(...args);
    });
    const res = await draw(e, {});
    expect(images(res)).toHaveLength(1);
    revoked = false;
    renders = 1;
    const ended = await call(e, 'draw_strokes', { layerId: 'ink', strokes: [stroke(300, 300)] }, { isRevoked: () => revoked });
    expect(ended.isError).toBeUndefined();
    expect(revoked).toBe(true);
    expect(ended.content).toHaveLength(1);
  });

  it('skips it when the action took close to the native deadline', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const e = editor();
    const read = e.adapter.drawStrokes.getMockImplementation()!;
    e.adapter.drawStrokes.mockImplementation(async (...args) => {
      now += 23_000;
      return read(...args);
    });
    const res = await draw(e);
    expect(res.isError).toBeUndefined();
    expect(images(res)).toHaveLength(0);
    expect(lastText(res)).toBe('No picture: the call took too long. Look with canvas_preview.');
  });
});

describe('a stale write', () => {
  const artistDraws = (e: Editor) => {
    e.add('ink', { x: 600, y: 400, width: 50, height: 50, color: 10 });
    e.artistTouches();
  };

  it('is still refused, with the area the artist changed', async () => {
    const e = editor();
    const held = (await draw(e)).structuredContent!.revision;
    artistDraws(e);
    const res = await dispatchMcpTool(ctx, 'draw_strokes', { expectedRevision: held, layerId: 'ink', strokes: [stroke(1, 1)] }, e.adapter);
    expect(res.isError).toBe(true);
    expect(res.structuredContent?.currentRevision).toBe(await revisionOf(e));
    expect(e.adapter.drawStrokes).toHaveBeenCalledTimes(1);
    expect(images(res)).toHaveLength(1);
    expect(view(res).changed.x).toBeGreaterThan(560);
    const said = `The document changed since your last read, so nothing of yours was applied. Look at the picture, and use revision ${await revisionOf(e)} if your edit still fits.`;
    expect(texts(res)[0]).toBe(said);
    expect(res.structuredContent?.error).toBe(said);
    expect(lastText(res)).toContain('Changed since your last read: the area at (');
    expect(texts(res).join(' ')).not.toContain('canvas_state');
  });

  it('keeps the plain refusal when no picture goes with it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const e = editor();
    const stale = (extra: Record<string, unknown>) =>
      dispatchMcpTool(ctx, 'draw_strokes', { expectedRevision: 'r0', layerId: 'ink', strokes: [stroke(1, 1)], ...extra }, e.adapter);
    const none = await stale({ look: 'none' });
    expect(none.content).toHaveLength(1);
    expect(texts(none)[0]).toContain('Call canvas_state and try again.');
    e.renderPreview.mockRejectedValue(new Error('GPU lost'));
    const failed = await stale({});
    expect(texts(failed)[0]).toContain('Call canvas_state and try again.');
    expect(lastText(failed)).toBe('The picture could not be made.');
  });

  it('shows the whole frame when no picture of the revision is kept', async () => {
    const e = editor();
    const res = await dispatchMcpTool(ctx, 'draw_strokes', { expectedRevision: 'r0', layerId: 'ink', strokes: [stroke(1, 1)] }, e.adapter);
    expect(res.isError).toBe(true);
    expect(sizeOf(res)).toEqual([512, 384]);
    expect(lastText(res)).toMatch(/^No picture of your last read is kept/);
    expect(e.renderPreview).toHaveBeenCalledTimes(1);
  });
});

describe('the kept picture', () => {
  const rendersOf = async (e: Editor, action: () => Promise<unknown>) => {
    const from = e.renderPreview.mock.calls.length;
    await action();
    return e.renderPreview.mock.calls.length - from;
  };

  it('saves the render before the next action', async () => {
    const e = editor();
    expect(await rendersOf(e, () => draw(e))).toBe(3);
    expect(await rendersOf(e, () => call(e, 'draw_strokes', { layerId: 'ink', strokes: [stroke(300, 300)] }))).toBe(2);
  });

  it('is not used for another revision, another document or after the artist did something', async () => {
    const e = editor();
    await draw(e);
    e.add('ink', { x: 600, y: 400, width: 20, height: 20, color: 10 });
    const res = await call(e, 'draw_strokes', { layerId: 'ink', strokes: [stroke(100, 300)] });
    // Only the agent's stroke: the artist's was in the fresh render before the action.
    expect(view(res).changed.x + view(res).changed.width).toBeLessThan(200);

    e.artistTouches();
    expect(await rendersOf(e, () => draw(e, { strokes: [stroke(300, 100)] }))).toBe(3);

    e.snapshot.docId = 'doc-2';
    expect(await rendersOf(e, async () => dispatchMcpTool(
      { ...ctx, docId: 'doc-2' },
      'draw_strokes',
      { expectedRevision: await revisionOf(e), layerId: 'ink', strokes: [stroke(500, 100)] },
      e.adapter
    ))).toBe(3);
  });
});

describe('canvas_new', () => {
  async function ask(args: Record<string, unknown>) {
    const e = editor();
    let active: string | null = null;
    const adapter = Object.assign(e.adapter, {
      getActiveDocId: () => active,
      createCanvas: vi.fn(async (docId: string) => {
        active = docId;
        e.snapshot.docId = docId;
      }),
    });
    const sent: McpCallToolResult[] = [];
    const deps = {
      start: vi.fn(),
      startLink: vi.fn(async () => ({ sessionId: 'sess-1', command: 'aniframe.exe', args: ['--mcp'] })),
      stop: vi.fn(async () => {}),
      claim: vi.fn(async () => true),
      respond: vi.fn(async (_session: string, _request: string, result: McpCallToolResult) => {
        sent.push(result);
      }),
      subscribe: vi.fn(() => () => {}),
      subscribeStopped: vi.fn(() => () => {}),
    };
    useMcpSessionStore.setState({ status: 'off', link: false, sessionId: null, docId: null, activity: [] });
    const controller = new McpSessionController(useMcpSessionStore, deps as unknown as McpSessionDeps);
    controller.setAdapter(adapter);
    await controller.setLinkEnabled(true);
    await controller.handle({ sessionId: 'sess-1', requestId: 'q1', docId: '', name: 'canvas_new', arguments: args } as never);
    await controller.stop();
    return { e, sent };
  }

  it('answers with the new canvas', async () => {
    const { sent } = await ask({ mode: 'drawing' });
    expect(sent[0].isError).toBeUndefined();
    expect(images(sent[0])).toHaveLength(1);
  });

  it('takes look none', async () => {
    const { e, sent } = await ask({ mode: 'drawing', look: 'none' });
    expect(sent[0].isError).toBeUndefined();
    expect(images(sent[0])).toHaveLength(0);
    expect(e.renderPreview).not.toHaveBeenCalled();
  });
});

describe('the registry', () => {
  it('has a view for every action tool', () => {
    const actions = [...MCP_CATALOG.map((entry) => entry.name).filter(isActionTool), 'canvas_new'];
    expect(actions).toContain('export_status');
    for (const name of actions) expect(LIVE_VIEWS[name], name).toBeTruthy();
    for (const name of Object.keys(LIVE_VIEWS)) expect(actions, name).toContain(name);
    const silent = Object.entries(LIVE_VIEWS).filter(([, entry]) => typeof entry !== 'function').map(([name]) => name);
    expect(silent.sort()).toEqual(['checkpoint_create', 'document_save']);
  });

  it('advertises look on action tools only, without a description', () => {
    for (const def of buildMcpToolDefinitions('link')) {
      const properties = (def.inputSchema as { properties: Record<string, any> }).properties;
      const look = properties.look;
      if (!isActionTool(def.name)) expect(look, def.name).toBeUndefined();
      else if (def.name !== 'scene3d_set') expect(look, def.name).toEqual({ type: 'string', enum: ['auto', 'wide', 'none'] });
    }
    // `scene3d_set` already had a `look` of its own, which keeps working.
    const both = getToolSchema('scene3d_set')!.properties!.look.anyOf!;
    expect(both.map((branch) => branch.type)).toEqual(['object', 'string']);
  });
});

describe('the changed area', () => {
  const picture = (width: number, marks: number[] = []): RgbaImage => {
    const rgba = new Uint8Array(width * 4 * 4).fill(255);
    for (const at of marks) rgba[at * 4 + 3] = 253;
    return { width, height: 4, rgba };
  };

  it('ignores the one level that scaling a tile down again moves a far pixel', () => {
    const noisy = picture(4);
    noisy.rgba[0] = 254;
    noisy.rgba[4 * 15 + 3] = 254;
    expect(findDifference(picture(4), noisy)).toBeNull();
    noisy.rgba[4 * 5 + 2] = 253;
    expect(findDifference(picture(4), noisy)).toEqual({ x: 1, y: 1, width: 1, height: 1, pixels: 1 });
  });

  it('counts a difference of two levels in any channel', () => {
    expect(findDifference(picture(4), picture(4))).toBeNull();
    expect(findDifference(picture(4), picture(4, [5, 10]))).toEqual({ x: 1, y: 1, width: 2, height: 2, pixels: 2 });
    expect(findDifference(picture(4), picture(6))).toMatchObject({ width: 6, height: 4, pixels: 24 });
  });

  it('grows by 15 percent and at least 24 pixels, inside the canvas', () => {
    const doc = { width: 2000, height: 1000 };
    expect(areaAround({ x: 100, y: 50, width: 10, height: 10 }, { width: 500, height: 250 }, doc))
      .toEqual({ x: 376, y: 176, width: 88, height: 88 });
    expect(areaAround({ x: 0, y: 0, width: 200, height: 100 }, { width: 500, height: 250 }, doc))
      .toEqual({ x: 0, y: 0, width: 920, height: 460 });
  });
});
