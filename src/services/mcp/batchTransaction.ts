import { paintTarget } from './celTargeting';
import { expandPaintArgs } from './compactGeometry';
import { getToolSchema } from './mcpCatalog';
import type { McpBrushTip, McpStroke } from './mcpIpc';
import { MCP_LIMITS, validateAgainstSchema } from './mcpSchema';
import {
  pair, ToolError,
  type DocPoint, type McpCallContext, type McpEditorAdapter, type McpEditorSnapshot,
  type McpPathRequest, type McpRetouchRequest, type McpShapeRequest,
} from './mcpToolKit';

type Args = Record<string, unknown>;
export type BatchStep = { tool: string; arguments: Args; as?: string };
export type PaintOperation =
  | { tool: 'fill_polygon'; params: Parameters<McpEditorAdapter['fillPolygon']>[1] }
  | { tool: 'draw_shape'; params: McpShapeRequest }
  | { tool: 'draw_path'; params: McpPathRequest }
  | { tool: 'retouch_stroke'; params: McpRetouchRequest }
  | { tool: 'draw_strokes'; params: { layerId: string; strokes: McpStroke[] } };

export interface PaintTransaction extends McpCallContext {
  historyKey: string;
  operations: PaintOperation[];
  tips: McpBrushTip[];
}

export interface PaintReceipt {
  modified: boolean;
  /** Taken under the native write lock, never inferred from a subsequent editor read. */
  entryId: string | null;
  changedLayerIds: string[];
}

interface BatchContext {
  ctx: McpCallContext;
  adapter: McpEditorAdapter;
  historyKey: string;
  expectedRevision: string;
  revision: (snapshot: McpEditorSnapshot, historyKey: string) => string;
  assertAccess: () => void;
  prepareStrokes: (args: Args) => Promise<{ strokes: McpStroke[]; tips: McpBrushTip[] }>;
  commit: (transaction: PaintTransaction) => Promise<PaintReceipt>;
}

export const ATOMIC_PAINT_TOOLS = ['fill_polygon', 'draw_shape', 'draw_path', 'draw_strokes', 'retouch_stroke'] as const;

/** Resolve the same defaults as a single paint call. Input has passed the tool schema. */
export function preparePaint(tool: string, args: Args, foreground: string): PaintOperation {
  const layerId = args.layerId as string;
  const color = (value: unknown) => ((value as string | undefined) ?? foreground).toUpperCase();
  const opacity = (args.opacity as number | undefined) ?? 1;
  const mode = (args.mode as McpShapeRequest['mode'] | undefined) ?? 'stroke';
  const strokeWidth = (args.strokeWidth as number | undefined) ?? 4;
  switch (tool) {
    case 'fill_polygon':
      return { tool, params: { layerId, points: (args.points as DocPoint[]).map(pair), color: color(args.color), opacity } };
    case 'draw_shape':
      return {
        tool,
        params: {
          layerId, kind: args.kind as McpShapeRequest['kind'], mode,
          start: pair(args.start as DocPoint), end: pair(args.end as DocPoint),
          strokeColor: color(args.strokeColor), fillColor: color(args.fillColor ?? args.strokeColor),
          strokeWidth, opacity: Math.max(0.01, opacity),
          cornerRadius: args.cornerRadius as number | undefined,
          polygonSides: (args.polygonSides as number | undefined) ?? (args.kind === 'star' ? 5 : undefined),
          starInnerRatio: args.starInnerRatio as number | undefined,
          dashed: args.dashed as boolean | undefined,
        },
      };
    case 'draw_path': {
      const anchors = args.anchors as Array<DocPoint & { handleIn?: DocPoint; handleOut?: DocPoint }>;
      return {
        tool,
        params: {
          layerId, mode, strokeWidth, opacity, closed: (args.closed as boolean | undefined) ?? false,
          strokeColor: color(args.strokeColor), fillColor: color(args.fillColor),
          anchors: anchors.map(({ x, y, handleIn, handleOut }) => ({
            x, y, handleIn: handleIn ? pair(handleIn) : null, handleOut: handleOut ? pair(handleOut) : null,
          })),
        },
      };
    }
    case 'retouch_stroke':
      return {
        tool,
        params: {
          layerId, effect: args.effect as McpRetouchRequest['effect'], size: args.size as number,
          strength: (args.strength as number | undefined) ?? 0.5,
          hardness: (args.hardness as number | undefined) ?? 0.5,
          points: (args.points as Array<DocPoint & { pressure?: number }>).map(({ x, y, pressure = 1 }) => ({ x, y, pressure })),
        },
      };
    default:
      throw new ToolError(`Unsupported paint operation: ${tool}.`);
  }
}

/** Nothing in preflight or brush resolution writes to the editor. Only native commit can publish. */
export async function runAtomicBatch(steps: BatchStep[], batch: BatchContext) {
  const { ctx, adapter, historyKey, expectedRevision } = batch;
  const deadline = Date.now() + 20_000;
  const check = () => {
    batch.assertAccess();
    if (Date.now() >= deadline) throw new ToolError('Out of time preparing the batch.');
    const snapshot = adapter.getSnapshot();
    if (adapter.getActiveDocId() !== ctx.docId || snapshot?.docId !== ctx.docId) {
      throw new ToolError('The shared document is no longer the active tab.');
    }
    if (batch.revision(snapshot, historyKey) !== expectedRevision) throw new ToolError('The document changed.');
    return snapshot;
  };
  if (!steps.length || steps.length > MCP_LIMITS.maxBatchSteps) throw new ToolError('Invalid batch length.');
  const snapshot = check();
  const layers = new Map<string, string>();
  const prepared = steps.map(({ tool, arguments: input, as }, index) => {
    const prefix = `Step ${index + 1} (${tool})`;
    if (!ATOMIC_PAINT_TOOLS.some((name) => name === tool)) {
      throw new ToolError(`${prefix} cannot be staged in an atomic batch.`);
    }
    const normalized = expandPaintArgs(tool, input);
    const args = { ...normalized, expectedRevision };
    const invalid = validateAgainstSchema(args, getToolSchema(tool)!, prefix);
    if (invalid) throw new ToolError(invalid);
    const id = input.layerId as string;
    const layerId = id.startsWith('$') ? layers.get(id.slice(1)) : id;
    if (!layerId) throw new ToolError(`${prefix}: no earlier step is named ${id.slice(1)}.`);
    try {
      paintTarget(adapter, snapshot, layerId);
    } catch (err) {
      throw new ToolError(`${prefix}: ${(err as Error).message}`);
    }
    if (as) layers.set(as, layerId);
    return { tool, args: { ...normalized, layerId } };
  });

  const operations: PaintOperation[] = [];
  const tips = new Map<string, McpBrushTip>();
  const { foreground } = adapter.getColors();
  for (const [index, { tool, args }] of prepared.entries()) {
    if (tool === 'draw_strokes') {
      const resolved = await batch.prepareStrokes(args).catch((err: Error) => {
        throw new ToolError(`Step ${index + 1} (${tool}): ${err.message}`);
      });
      check();
      for (const tip of resolved.tips) tips.set(tip.key, tip);
      operations.push({ tool, params: { layerId: args.layerId, strokes: resolved.strokes } });
    } else {
      operations.push(preparePaint(tool, args, foreground));
    }
  }
  const busy = await adapter.getBusyReason();
  if (busy) throw new ToolError(busy, { retryable: true });
  check();
  if (await adapter.getHistoryKey(ctx.docId) !== historyKey) throw new ToolError('The document history changed.');
  check();
  // Native must repeat the session, active tab, pen and history checks under its commit lock.
  const receipt = await batch.commit({ ...ctx, historyKey, operations, tips: [...tips.values()] });
  return { ...receipt, applied: steps.length, total: steps.length, layers: Object.fromEntries(layers) };
}
