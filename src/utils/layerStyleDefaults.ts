import type { LayerStyleDropShadow, LayerStyleOuterGlow, LayerStyleStroke } from '../types/editor';

export const DEFAULT_STROKE: LayerStyleStroke = {
  enabled: false,
  size: 4,
  color: '#000000',
  position: 'outside',
  opacity: 1,
};

export const DEFAULT_DROP_SHADOW: LayerStyleDropShadow = {
  enabled: false,
  color: '#000000',
  opacity: 0.75,
  angle: 120,
  distance: 8,
  blur: 10,
  spread: 0,
};

export const DEFAULT_OUTER_GLOW: LayerStyleOuterGlow = {
  enabled: false,
  color: '#ffe600',
  opacity: 0.75,
  blur: 15,
  spread: 10,
};
