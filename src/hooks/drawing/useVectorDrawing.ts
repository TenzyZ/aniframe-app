import {
  BrushSettings,
  LayerItem,
  Point,
  VectorKnot,
  VectorStroke,
} from '../../types/editor';
import { documentStore } from '../../utils/documentStore';
import { commitNativeVectorEdit, type NativeVectorEdit } from '../../utils/nativeEngineBridge';
import { multiplayerService } from '../../services/multiplayerService';
import {
  computeStrokeBounds,
  eraseVectorStrokes,
  simplifyPathPoints,
  withStrokeWidth,
} from '../../utils/vectorEngine';
import { t, td } from '../../i18n';

/**
 * Sends one change to a vector layer's strokes. The document draws it and records the undo step,
 * and the layer list follows what the document reports back.
 */
export function commitVectorChange(layerId: string, edit: NativeVectorEdit, label: string): void {
  const docId = documentStore.getActiveDocumentId();
  void commitNativeVectorEdit(docId, layerId, edit, { label })
    .then((result) => {
      if (result?.modified && multiplayerService.isConnected()) {
        multiplayerService.sendLayerUpdate(layerId, { vectorStrokes: result.strokes });
      }
    })
    .catch((error) => console.warn('[Vector] The change was not saved:', error));
}

export interface PenStrokeArgs {
  /** The stroke being edited. It keeps its style: the pen only moves its anchors and handles. */
  original?: VectorStroke;
  layerId: string;
  strokeId: string;
  knots: VectorKnot[];
  closed: boolean;
  color: string;
  fillColor: string | null;
  width: number;
  opacity: number;
}

export function penStroke({
  original,
  layerId,
  strokeId,
  knots,
  closed,
  color,
  fillColor,
  width,
  opacity,
}: PenStrokeArgs): VectorStroke {
  const copied = knots.map((k) => ({
    ...k,
    width: original ? k.width : width,
    handleIn: k.handleIn ? { ...k.handleIn } : null,
    handleOut: k.handleOut ? { ...k.handleOut } : null,
  }));
  if (!original) {
    return {
      id: strokeId,
      layerId,
      tool: 'pen',
      curveType: 'bezier',
      closed,
      fillColor,
      knots: copied,
      color,
      baseWidth: color === 'none' ? 0 : width,
      opacity,
      bounds: computeStrokeBounds(copied, closed, 'bezier'),
    };
  }
  const curveType = copied.some((k) => k.handleIn || k.handleOut) ? 'bezier' : original.curveType;
  return {
    ...original,
    knots: copied,
    closed,
    curveType,
    // Opening a closed shape takes its paint with it, as when drawing a new open path.
    fillColor: original.closed && !closed ? null : original.fillColor,
    bounds: computeStrokeBounds(copied, closed, curveType),
  };
}

const replaceStroke = (layerId: string, id: string, strokes: VectorStroke[], label: string) =>
  commitVectorChange(layerId, { replace: [{ id, with: strokes }] }, label);

export function deleteStroke(layerId: string, stroke: VectorStroke): void {
  replaceStroke(layerId, stroke.id, [], t('Delete Stroke'));
}

/** Recolours the line, or the paint of a shape that has no line. */
export function recolorStroke(layerId: string, stroke: VectorStroke, color: string): void {
  const paint = stroke.color === 'none' ? { fillColor: color } : { color };
  replaceStroke(layerId, stroke.id, [{ ...stroke, ...paint }], t('Recolour Stroke'));
}

export function setStrokeWidth(layerId: string, stroke: VectorStroke, width: number): void {
  replaceStroke(layerId, stroke.id, [withStrokeWidth(stroke, width)], t('Change Stroke Width'));
}

export interface CommitVectorStrokeArgs {
  activeLayer: LayerItem;
  currentLayerId: string;
  allPoints: Point[];
  bs: BrushSettings;
  isEraser: boolean;
  isPencil: boolean;
  strokeColor: string;
  strokeId: string | null;
  labelOverride?: string;
}

export function commitVectorStrokeOrErase({
  activeLayer,
  currentLayerId,
  allPoints,
  bs,
  isEraser,
  isPencil,
  strokeColor,
  strokeId,
  labelOverride,
}: CommitVectorStrokeArgs): VectorStroke | undefined {
  if (isEraser) {
    const radius = Math.max(1, (bs.size || 10) * 0.5);
    const replace = eraseVectorStrokes(allPoints, radius, activeLayer.vectorStrokes || []);
    if (replace.length > 0) commitVectorChange(currentLayerId, { replace }, t('Vector Eraser'));
    return undefined;
  }

  const knots: VectorKnot[] = allPoints.map((pt, idx) => ({
    x: pt.x,
    y: pt.y,
    pressure: pt.pressure,
    width: pt.width || Math.max(0.5, (bs.size || 10) * pt.pressure),
    timestamp: Date.now() + idx,
  }));
  const simplifiedKnots = simplifyPathPoints(knots, 0.5);
  const strokeKnots = simplifiedKnots.length >= 2 ? simplifiedKnots : knots;
  const newStroke: VectorStroke = {
    id: strokeId || `vec-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    layerId: currentLayerId,
    tool: isPencil ? 'pencil' : 'brush',
    knots: strokeKnots,
    color: strokeColor,
    baseWidth: bs.size || 10,
    opacity: bs.opacity ?? 1.0,
    hardness: bs.hardness,
    bounds: computeStrokeBounds(strokeKnots),
  };
  commitVectorChange(
    currentLayerId,
    { add: [newStroke] },
    labelOverride || (bs.brushName ? td(bs.brushName) : isPencil ? t('Vector Pencil') : t('Vector Pen'))
  );
  return newStroke;
}
