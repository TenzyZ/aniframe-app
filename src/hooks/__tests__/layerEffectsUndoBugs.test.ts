import { describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../types/editor';

const native = vi.hoisted(() => ({
  nativeImageOpApply: vi.fn(async () => ({ modified: true })),
  nativeSelectionFillColor: vi.fn(async () => ({ modified: true })),
  syncNativeLayers: vi.fn(async () => null),
  updateNativeLayer: vi.fn(async (..._args: unknown[]) => null),
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useCallback: <T>(fn: T) => fn,
}));
vi.mock('../../utils/nativeEngineBridge', () => native);
vi.mock('../../services/toneTextureLibrary', () => ({ ensureToneTextureRegistered: vi.fn() }));

import { useLayerEffects } from '../layerManager/useLayerEffects';

function effects() {
  const ink = { id: 'ink', name: 'Ink', type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null } as LayerItem;
  const ref = <T>(current: T) => ({ current });
  return useLayerEffects(
    {
      activeSessionIdRef: ref('doc-1'), defaultToneFrequencyRef: ref(60), layersRef: ref([ink]),
      activeLayerIdRef: ref('ink'), setLayers: vi.fn(),
    } as never,
    { updateLayerThumbnail: vi.fn() }
  );
}

describe('the artist\'s own effects can be undone', () => {
  it.each([
    ['screentone', (e: ReturnType<typeof effects>) => e.toggleTone('ink'), { toneEnabled: true }],
    ['layer tint', (e: ReturnType<typeof effects>) => e.toggleLayerColor('ink'), { layerColorEnabled: true }],
    ['expression colour', (e: ReturnType<typeof effects>) => e.setLayerExpressionColor('ink', 'gray'), { expressionColor: 'gray' }],
    ['tone frequency', (e: ReturnType<typeof effects>) => e.setToneFrequency('ink', 40), { toneFrequency: 40 }],
    ['converted colour', (e: ReturnType<typeof effects>) => e.convertLayer('ink', 'monochrome'), { expressionColor: 'monochrome' }],
  ])('%s is recorded in the history', async (_name, change, patch) => {
    vi.clearAllMocks();
    change(effects());
    await vi.waitFor(() =>
      expect(native.updateNativeLayer).toHaveBeenCalledWith('doc-1', 'ink', expect.objectContaining({ ...patch, recordHistory: true }))
    );
    expect(native.syncNativeLayers).not.toHaveBeenCalled();
  });

  it('keeps one slider drag one undo step', () => {
    vi.clearAllMocks();
    const e = effects();
    e.setToneAngle('ink', 10);
    e.setToneAngle('ink', 20);
    const keys = native.updateNativeLayer.mock.calls.map((call) => (call[2] as { coalesceKey?: string }).coalesceKey);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });
});
