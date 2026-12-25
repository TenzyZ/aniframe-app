import type { AdjustmentLayerData } from '../types/editor';

export const ADJUSTMENT_NAME_TEMPLATES: Record<AdjustmentLayerData['type'], string> = {
  curves: 'Curves {n}',
  'gradient-map': 'Gradient Map {n}',
  levels: 'Levels {n}',
  'color-balance': 'Color Balance {n}',
};

/** A new adjustment layer of this kind, which changes nothing until edited (except the gradient map). */
export function defaultAdjustmentData(type: AdjustmentLayerData['type']): AdjustmentLayerData {
  switch (type) {
    case 'curves':
      return {
        type: 'curves',
        curves: {
          rgb: [[0, 0], [255, 255]],
          r: [[0, 0], [255, 255]],
          g: [[0, 0], [255, 255]],
          b: [[0, 0], [255, 255]],
        },
      };
    case 'gradient-map':
      return {
        type: 'gradient-map',
        stops: [
          { position: 0, color: '#000000' },
          { position: 1, color: '#ffffff' },
        ],
        interpolation: 'smooth',
      };
    case 'levels':
      return {
        type: 'levels',
        blackPoint: 0,
        gamma: 1.0,
        whitePoint: 255,
        outputMin: 0,
        outputMax: 255,
        channel: 'rgb',
      };
    case 'color-balance':
      return {
        type: 'color-balance',
        shadows: [0, 0, 0],
        midtones: [0, 0, 0],
        highlights: [0, 0, 0],
        preserveLuminosity: true,
      };
  }
}
