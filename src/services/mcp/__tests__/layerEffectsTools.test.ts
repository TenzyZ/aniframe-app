import { describe, expect, it } from 'vitest';
import { editor, layer } from './layerToolsFixture';

const layers = () => [
  layer('ink'),
  layer('locked', { locked: true }),
  layer('hidden', { visible: false }),
  layer('folder', { type: 'folder' }),
  layer('words', { type: 'text' }),
  layer('layer-bg'),
];

describe('layer effect tools', () => {
  it('layer_style sets, changes and removes styles, and agent_undo takes it back', async () => {
    const ink = layer('ink', { styles: { stroke: { enabled: true, size: 9, color: '#000000', position: 'outside', opacity: 1 } } });
    const e = editor([ink, layer('folder', { type: 'folder' })]);
    await e.call('layer_style', { layerId: 'ink', outline: { color: '#ff0000' }, outerGlow: { blur: 20 } });
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith('doc-1', 'ink', {
      styles: {
        stroke: { enabled: true, size: 9, color: '#FF0000', position: 'outside', opacity: 1 },
        outerGlow: expect.objectContaining({ enabled: true, blur: 20 }),
      },
    }, 'Layer Styles');
    await e.call('layer_style', { layerId: 'ink', remove: ['outline'] });
    expect(e.effects.patchLayer.mock.lastCall?.[2]).toMatchObject({ styles: { stroke: { enabled: false, size: 9 } } });
    expect((await e.call('agent_undo', {})).isError).toBeFalsy();
    expect(e.undoTo).toHaveBeenCalledWith('doc-1', 2, expect.anything());
    expect(await e.error('layer_style', { layerId: 'ink' })).toMatch(/Give outline/);
    expect(await e.error('layer_style', { layerId: 'ink', outline: {}, remove: ['outline'] })).toMatch(/set and removed/);
    expect(await e.error('layer_style', { layerId: 'folder', outline: {} })).toMatch(/pixels/);
  });

  it('refuses locked, hidden and Background layers', async () => {
    const e = editor(layers());
    for (const [name, args] of [
      ['layer_style', { outline: {} }],
      ['layer_mask', { action: 'add' }],
      ['layer_tone', {}],
      ['layer_color', { expression: 'gray' }],
      ['layer_rasterize', {}],
    ] as const) {
      expect(await e.error(name, { layerId: 'locked', ...args }), name).toMatch(/locked/);
      expect(await e.error(name, { layerId: 'hidden', ...args }), name).toMatch(/hidden/);
      expect(await e.error(name, { layerId: 'layer-bg', ...args }), name).toMatch(/Background/);
    }
    expect(e.effects.patchLayer).not.toHaveBeenCalled();
  });

  it('layer_mask adds, paints, toggles and removes, only where that makes sense', async () => {
    const e = editor([layer('ink'), layer('masked', { hasMask: true })]);
    const region = { shape: 'rectangle', x: 0, y: 0, width: 10, height: 10 };
    await e.call('layer_mask', { layerId: 'ink', action: 'add', region });
    expect(e.effects.addMask).toHaveBeenCalledWith('doc-1', 'ink', expect.objectContaining(region));
    await e.call('layer_mask', { layerId: 'masked', action: 'hide', region });
    expect(e.effects.paintMask).toHaveBeenCalledWith('doc-1', 'masked', expect.objectContaining(region), false);
    await e.call('layer_mask', { layerId: 'masked', action: 'disable' });
    expect(e.effects.patchLayer).toHaveBeenCalledWith('doc-1', 'masked', { maskEnabled: false }, 'Toggle Layer Mask');
    await e.call('layer_mask', { layerId: 'masked', action: 'remove' });
    expect(e.effects.removeMask).toHaveBeenCalledWith('doc-1', 'masked');
    expect(await e.error('layer_mask', { layerId: 'masked', action: 'add' })).toMatch(/already has a mask/);
    expect(await e.error('layer_mask', { layerId: 'ink', action: 'show', region })).toMatch(/no mask/);
    expect(await e.error('layer_mask', { layerId: 'masked', action: 'hide' })).toMatch(/needs a region/);
    expect(await e.error('layer_mask', { layerId: 'masked', action: 'remove', region })).toMatch(/does not apply/);
    expect(await e.error('layer_mask', { layerId: 'ink', action: 'add', region: { ...region, x: 900 } })).toMatch(/outside/);
    const enabled = await e.call('layer_mask', { layerId: 'masked', action: 'enable' });
    expect(enabled.content[0]).toMatchObject({ text: expect.stringMatching(/already enabled/) });
  });

  it('layer_tone tones a layer, turns it off and makes tone layers', async () => {
    const e = editor([layer('ink'), layer('toned', { toneEnabled: true, isToneLayer: true, toneDensity: 30 })]);
    await e.call('layer_tone', { layerId: 'ink', linesPerInch: 32 });
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith('doc-1', 'ink', {
      toneEnabled: true, toneFrequency: 32, toneAngle: 45, toneDotShape: 'circle', toneDensity: 40, toneDensityType: 'image',
    }, 'Screentone');
    await e.call('layer_tone', { layerId: 'toned', density: 70 });
    expect(e.effects.patchLayer.mock.lastCall?.[2]).toMatchObject({ toneDensity: 70, toneDensityType: 'specified' });
    await e.call('layer_tone', { layerId: 'toned', off: true });
    expect(e.effects.patchLayer.mock.lastCall?.[2]).toEqual({ toneEnabled: false });
    const made = await e.call('layer_tone', { name: 'Shade', density: 20 });
    expect(made.structuredContent).toMatchObject({ layerId: 'tone-new' });
    expect(e.effects.addToneLayer).toHaveBeenCalledWith('doc-1', expect.objectContaining({
      name: 'Shade',
      tone: expect.objectContaining({ isToneLayer: true, toneDensity: 20, toneDensityType: 'specified' }),
      region: expect.objectContaining({ shape: 'rectangle', width: 800, height: 600 }),
    }));
    expect(await e.error('layer_tone', { layerId: 'ink', density: 10 })).toMatch(/density only applies/);
    expect(await e.error('layer_tone', { layerId: 'ink', region: { shape: 'layer_pixels' } })).toMatch(/new tone layer/);
    expect(await e.error('layer_tone', { layerId: 'toned', off: true, angle: 10 })).toMatch(/cannot be combined/);
    expect(await e.error('layer_tone', { off: true })).toMatch(/needs a layerId/);
    expect(await e.error('layer_tone', { region: { shape: 'layer_pixels' } })).toMatch(/no pixels/);
    expect(await e.error('layer_tone', { region: { shape: 'magic_wand', x: 1, y: 1 } })).toMatch(/allLayers/);
  });

  it('adjustment_layer creates and updates, refusing fields of another kind', async () => {
    const levels = { type: 'levels' as const, blackPoint: 10, gamma: 1, whitePoint: 240, outputMin: 0, outputMax: 255, channel: 'rgb' as const };
    const e = editor([layer('ink'), layer('levels', { type: 'adjustment', adjustmentData: levels })]);
    const made = await e.call('adjustment_layer', { type: 'curves', clipped: true, curves: { rgb: [[255, 255], [0, 40]] } });
    expect(made.structuredContent).toMatchObject({ layerId: 'adj-new' });
    expect(e.effects.addAdjustmentLayer).toHaveBeenCalledWith('doc-1', expect.objectContaining({
      clipped: true,
      data: expect.objectContaining({ type: 'curves', curves: expect.objectContaining({ rgb: [[0, 40], [255, 255]] }) }),
    }));
    await e.call('adjustment_layer', { layerId: 'levels', gamma: 2 });
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith('doc-1', 'levels', { adjustmentData: { ...levels, gamma: 2 } }, 'Update Adjustment');
    expect(await e.error('adjustment_layer', {})).toMatch(/type/);
    expect(await e.error('adjustment_layer', { type: 'curves', gamma: 2 })).toMatch(/does not apply to curves/);
    expect(await e.error('adjustment_layer', { layerId: 'ink', gamma: 2 })).toMatch(/not an adjustment layer/);
    expect(await e.error('adjustment_layer', { layerId: 'levels', inBlack: 250 })).toMatch(/inBlack below/);
    expect(await e.error('adjustment_layer', { layerId: 'levels', name: 'x' })).toMatch(/new layer/);
    expect(await e.error('adjustment_layer', { type: 'curves', curves: { r: [[0, 1], [0, 9]] } })).toMatch(/same input/);
  });

  it('layer_color tints and changes the expression colour', async () => {
    const e = editor([layer('ink')]);
    await e.call('layer_color', { layerId: 'ink', color: '#abcdef' });
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith(
      'doc-1', 'ink', { layerColorEnabled: true, layerColor: '#ABCDEF', layerSubColor: '#FFFFFF' }, 'Color'
    );
    await e.call('layer_color', { layerId: 'ink', expression: 'monochrome', threshold: 90 });
    expect(e.effects.patchLayer.mock.lastCall?.[2]).toEqual({ expressionColor: 'monochrome', monoThreshold: 90 });
    expect(await e.error('layer_color', { layerId: 'ink' })).toMatch(/Give tint/);
    expect(await e.error('layer_color', { layerId: 'ink', threshold: 9 })).toMatch(/monochrome/);
    expect(await e.error('layer_color', { layerId: 'ink', tint: false, color: '#000000' })).toMatch(/tint is false/);
  });

  it('counts colour settings in the revision, so an artist change is noticed', async () => {
    const e = editor([layer('ink')]);
    const before = await e.revision();
    e.snapshot.layers = [layer('ink', { layerColorEnabled: true, layerColor: '#000000' })];
    expect(await e.revision()).not.toBe(before);
  });

  it('layer_rasterize turns text into paint', async () => {
    const e = editor(layers());
    await e.call('layer_rasterize', { layerId: 'words' });
    expect(e.effects.rasterizeLayer).toHaveBeenCalledWith('doc-1', 'words');
    expect((await e.call('layer_rasterize', { layerId: 'ink' })).content[0]).toMatchObject({ text: expect.stringMatching(/already paint/) });
    expect(await e.error('layer_rasterize', { layerId: 'folder' })).toMatch(/cannot be rasterized/);
    expect(e.effects.rasterizeLayer).toHaveBeenCalledTimes(1);
  });

  it('lets agents delete and move the adjustment layers they make', async () => {
    const e = editor([layer('adj', { type: 'adjustment' }), layer('ink')]);
    Object.assign(e.adapter, { deleteLayer: async () => {} });
    expect((await e.call('layer_delete', { layerId: 'adj' })).isError).toBeFalsy();
  });
});
