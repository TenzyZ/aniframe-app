import { describe, expect, it, vi } from 'vitest';
import type { ComicFrame, TextLayerData } from '../../../types/editor';
import { editor, layer } from './layerToolsFixture';

const square: ComicFrame = {
  id: 'f1', layerId: 'frames', borderWidth: 4, gutterVertical: 10, gutterHorizontal: 20, clipChildren: true,
  polygon: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 400 }, { x: 0, y: 400 }],
};
const group = () => [
  layer('group', { type: 'folder' }),
  layer('a', { parentId: 'group' }),
  layer('b', { parentId: 'group' }),
  layer('ink'),
];

describe('layer shape tools', () => {
  it('layer_merge merges a folder or the visible picture, and is undone as one', async () => {
    const e = editor(group());
    const merged = await e.call('layer_merge', { folderId: 'group' });
    expect(merged.structuredContent).toMatchObject({ layerId: 'merged' });
    expect(e.shapes.mergeFolder).toHaveBeenCalledWith('doc-1', 'group');
    await e.call('layer_merge', { visible: true });
    expect(e.shapes.mergeVisible).toHaveBeenCalledWith('doc-1', 'Merged');
    expect((await e.call('agent_undo', {})).isError).toBeFalsy();
    expect(await e.error('layer_merge', {})).toMatch(/either/);
    expect(await e.error('layer_merge', { folderId: 'ink' })).toMatch(/not a folder/);
    expect(await e.error('layer_merge', { folderId: 'group', name: 'x' })).toMatch(/name only/);
  });

  it('layer_merge refuses what a merge would drop', async () => {
    for (const [extra, message] of [
      [{ visible: false }, /discarded/],
      [{ toneEnabled: true }, /screentone/],
      [{ styles: { stroke: { enabled: true } } }, /styles/],
      [{ locked: true }, /locked/],
      [{ type: 'vector' }, /strokes/],
    ] as const) {
      const layers = group();
      Object.assign(layers[1], extra);
      const e = editor(layers);
      expect(await e.error('layer_merge', { folderId: 'group' })).toMatch(message);
      expect(e.shapes.mergeFolder).not.toHaveBeenCalled();
    }
    const cels = { fps: 12, totalFrames: 2, currentFrame: 0, cels: { 0: 'ink' } } as never;
    expect(await editor(group(), { timeline: cels }).error('layer_merge', { visible: true })).toMatch(/every frame/);
  });

  it('text_update sends only what changes', async () => {
    const textData = { text: 'Hi', x: 1, y: 2 } as TextLayerData;
    const e = editor([layer('words', { type: 'text', textData }), layer('ink')]);
    await e.call('text_update', { layerId: 'words', text: 'Bye', size: 50, vertical: true, outlineWidth: 0 });
    expect(e.shapes.updateText).toHaveBeenCalledWith('doc-1', 'words', {
      text: 'Bye', fontSize: 50, writingMode: 'vertical-rl', outline: false,
    });
    expect(await e.error('text_update', { layerId: 'words' })).toMatch(/at least one/);
    expect(await e.error('text_update', { layerId: 'words', text: '  ' })).toMatch(/blank/);
    expect(await e.error('text_update', { layerId: 'words', maxWidth: 5 })).toMatch(/at least 24/);
    expect(await e.error('text_update', { layerId: 'ink', text: 'x' })).toMatch(/not a text layer/);
  });

  it('liquify_stroke cuts paths into short steps and holds a point', async () => {
    const e = editor(group());
    await e.call('liquify_stroke', {
      layerId: 'group',
      strokes: [
        { mode: 'push', size: 100, points: [{ x: 0, y: 0 }, { x: 500, y: 0 }] },
        { mode: 'expand', size: 80, points: [{ x: 9, y: 9 }], repeat: 3 },
      ],
    });
    const [, ids, strokes] = e.shapes.liquify.mock.lastCall as [string, string[], Array<{ steps: Array<{ from: { x: number }; to: { x: number }; dwell: boolean }> }>];
    expect(ids).toEqual(['a', 'b']);
    expect(strokes[0].steps).toHaveLength(5);
    expect(strokes[0].steps.every((s) => s.to.x - s.from.x <= 120 && !s.dwell)).toBe(true);
    expect(strokes[0].steps[4].to.x).toBe(500);
    expect(strokes[1].steps).toHaveLength(3);
    expect(strokes[1].steps[0].dwell).toBe(true);
    const push = { mode: 'push', size: 20, points: [{ x: 1, y: 1 }] };
    expect(await e.error('liquify_stroke', { layerId: 'ink', strokes: [push] })).toMatch(/points that move/);
    expect(await e.error('liquify_stroke', { layerId: 'ink', strokes: [{ ...push, mode: 'reconstruct' }] })).toMatch(/same call/);
    const long = { mode: 'expand', size: 8, points: [{ x: 0, y: 0 }, { x: 30000, y: 0 }] };
    expect(await e.error('liquify_stroke', { layerId: 'ink', strokes: [long] })).toMatch(/too long/);
    expect((await e.call('agent_undo', {})).isError).toBeFalsy();
  });

  it('layer_warp takes corners or pins', async () => {
    const e = editor(group());
    const corners = [{ x: 0, y: 0 }, { x: 100, y: 10 }, { x: 100, y: 90 }, { x: 0, y: 100 }];
    await e.call('layer_warp', { layerId: 'ink', corners });
    expect(e.shapes.warp).toHaveBeenLastCalledWith('doc-1', ['ink'], { mode: 'perspective', corners });
    const pins = [{ from: { x: 1, y: 1 }, to: { x: 5, y: 5 } }];
    await e.call('layer_warp', { layerId: 'group', pins });
    expect(e.shapes.warp).toHaveBeenLastCalledWith('doc-1', ['a', 'b'], { mode: 'puppet', pins });
    expect(await e.error('layer_warp', { layerId: 'ink' })).toMatch(/either/);
    expect(await e.error('layer_warp', { layerId: 'ink', corners, pins })).toMatch(/either/);
    const crossed = [corners[0], corners[2], corners[1], corners[3]];
    expect(await e.error('layer_warp', { layerId: 'ink', corners: crossed })).toMatch(/convex/);
    const locked = editor([layer('group', { type: 'folder' }), layer('a', { parentId: 'group', locked: true })]);
    expect(await locked.error('layer_warp', { layerId: 'group', pins })).toMatch(/locked/);
  });

  it('comic_panels makes a page and cuts its panels', async () => {
    const e = editor([layer('ink'), layer('frames', { type: 'frame-folder', comicFrames: [square] })]);
    const made = await e.call('comic_panels', { panels: [{ x: 10, y: 10, width: 300, height: 200 }] });
    expect(made.structuredContent).toMatchObject({ layerId: 'frames', newLayerId: 'panel-layer' });
    expect(e.shapes.addPanels).toHaveBeenCalledWith('doc-1', expect.objectContaining({
      panels: [[{ x: 10, y: 10 }, { x: 310, y: 10 }, { x: 310, y: 210 }, { x: 10, y: 210 }]],
    }));
    const cut = await e.call('comic_panels', { folderId: 'frames', cuts: [{ start: { x: 200, y: -10 }, end: { x: 200, y: 410 } }] });
    expect(cut.structuredContent?.panels).toEqual(expect.arrayContaining([
      { x: 0, y: 0, width: 195, height: 400 },
      { x: 205, y: 0, width: 195, height: 400 },
    ]));
    expect(e.shapes.setPanels.mock.lastCall?.[2]).toHaveLength(2);
    expect(await e.error('comic_panels', {})).toMatch(/Give panels/);
    expect(await e.error('comic_panels', { panels: [{ x: 1 }] })).toMatch(/needs x, y/);
    expect(await e.error('comic_panels', { panels: [{ x: 900, y: 0, width: 20, height: 20 }] })).toMatch(/outside/);
    expect(await e.error('comic_panels', { folderId: 'ink', cuts: [{ start: { x: 0, y: 0 }, end: { x: 1, y: 1 } }] })).toMatch(/frame folder/);
    expect(await e.error('comic_panels', { folderId: 'frames', cuts: [{ start: { x: 700, y: 0 }, end: { x: 700, y: 10 } }] })).toMatch(/splits no panel/);
  });

  it('fill_enclosed fills inside an outline or brushes over gaps', async () => {
    const e = editor([layer('ink'), layer('words', { type: 'text' })]);
    const points = [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }];
    await e.call('fill_enclosed', { layerId: 'ink', points, gapsOnly: true });
    expect(e.shapes.encloseFill).toHaveBeenCalledWith('doc-1', expect.objectContaining({
      gapsOnly: true, brushRadius: null, color: '#AA3311', closeGap: 4, referAllLayers: true,
    }));
    await e.call('fill_enclosed', { layerId: 'ink', points: [points[0]], brushRadius: 12 });
    expect(e.shapes.encloseFill.mock.lastCall?.[1]).toMatchObject({ brushRadius: 12 });
    expect(await e.error('fill_enclosed', { layerId: 'ink', points: [points[0]] })).toMatch(/at least 3/);
    expect(await e.error('fill_enclosed', { layerId: 'ink', points, brushRadius: 5, gapsOnly: true })).toMatch(/does not apply/);
    expect(await e.error('fill_enclosed', { layerId: 'words', points })).toMatch(/raster/);
  });
});

describe('merging and filling without surprises', () => {
  it('refuses to flatten a pass-through folder whose blending reaches the layers below', async () => {
    for (const child of [{ blendMode: 'multiply' as const }, { type: 'adjustment' as const }]) {
      const e = editor([layer('group', { type: 'folder', blendMode: 'pass-through' }), layer('shade', { parentId: 'group', ...child }), layer('below')]);
      expect(await e.error('layer_merge', { folderId: 'group' })).toMatch(/below/);
    }
    const clipped = editor([
      layer('group', { type: 'folder', blendMode: 'pass-through' }),
      layer('shade', { parentId: 'group', blendMode: 'multiply', clipped: true }), layer('flat', { parentId: 'group' }), layer('below'),
    ]);
    expect(await clipped.error('layer_merge', { folderId: 'group' })).toBe('');
  });

  it('names the cels that are not on the current frame to fill_enclosed', async () => {
    const e = editor([layer('flats'), layer('cel-1'), layer('cel-2')], {
      timeline: { cels: { 0: 'cel-1', 1: 'cel-2' }, currentFrame: 0, totalFrames: 2 } as never,
    });
    await e.call('fill_enclosed', { layerId: 'flats', points: [{ x: 0, y: 0 }, { x: 9, y: 0 }, { x: 9, y: 9 }] });
    expect(e.shapes.encloseFill).toHaveBeenCalledWith('doc-1', expect.objectContaining({ hiddenLayerIds: ['cel-2'] }));
  });
});

describe('reshaping and filling a drawing that is not shown', () => {
  const timeline = { cels: { 0: 'cel-1', 3: 'cel-2' }, currentFrame: 0, totalFrames: 4 } as never;
  const corners = [{ x: 0, y: 0 }, { x: 100, y: 10 }, { x: 100, y: 90 }, { x: 0, y: 100 }];

  it('liquifies, warps and fills it without moving the playhead or the active layer', async () => {
    const e = editor([layer('cel-1'), layer('cel-2')], { timeline });
    const push = { mode: 'push', size: 20, points: [{ x: 1, y: 1 }, { x: 40, y: 1 }] };
    expect(await e.error('liquify_stroke', { layerId: 'cel-2', strokes: [push] })).toBe('');
    expect(await e.error('layer_warp', { layerId: 'cel-2', corners })).toBe('');
    expect(await e.error('fill_enclosed', { layerId: 'cel-2', points: corners })).toBe('');
    expect(e.shapes.liquify.mock.lastCall?.[1]).toEqual(['cel-2']);
    expect(e.shapes.warp.mock.lastCall?.[1]).toEqual(['cel-2']);
    // Its own frame decides which drawings count as lines.
    expect(e.shapes.encloseFill.mock.lastCall?.[1]).toMatchObject({ layerId: 'cel-2', hiddenLayerIds: ['cel-1'] });
    expect(e.snapshot).toMatchObject({ activeLayerId: 'cel-1', timeline: { currentFrame: 0 } });
  });
});

describe('liquify_stroke limits', () => {
  it('refuses an endless path before building its steps', async () => {
    const e = editor([layer('ink')]);
    const points = Array.from({ length: 64 }, (_, i) => ({ x: i % 2 ? 32768 : -32768, y: 0 }));
    const measured = vi.spyOn(Math, 'hypot');
    const error = await e.error('liquify_stroke', { layerId: 'ink', strokes: [{ mode: 'expand', size: 8, points }] });
    const segments = measured.mock.calls.length;
    measured.mockRestore();
    expect(error).toMatch(/too long/);
    expect(segments).toBe(1);
  });
});
