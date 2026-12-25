/**
 * Every action tool answers with a picture of its own result. A viewer runs before the action
 * and returns what runs after it. A view never changes the document, and never makes an action
 * that was done look failed.
 */
import { getToolSchema, MCP_EDITOR_TOOLS, MCP_WRITE_TOOLS } from '../mcpCatalog';
import type { McpCallToolResult } from '../mcpIpc';
import { LOOK_SCHEMA, objectSchema, validateAgainstSchema } from '../mcpSchema';
import {
  computeMcpRevision,
  errorResult,
  type DispatchOptions,
  type McpCallContext,
  type McpEditorAdapter,
} from '../mcpToolKit';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';
import { conflictView } from './pixels';
import { LIVE_VIEWS } from './registry';
import type { LiveView, LiveViewCall } from './types';

/** The native server gives a call 30 s; past this a picture could lose the whole answer. */
const DEADLINE_MS = 22_000;

interface ViewedCall {
  ctx: McpCallContext;
  tool: string;
  /** The arguments as they came, `look` among them. */
  input: unknown;
  adapter: McpEditorAdapter;
  options: DispatchOptions;
}

function addView(result: McpCallToolResult, view: LiveView): McpCallToolResult {
  const { image } = view;
  return {
    ...result,
    content: [
      ...result.content,
      ...(image
        ? [{ type: 'image' as const, data: bytesToBase64(encodeRgbaPng(image.width, image.height, image.rgba)), mimeType: 'image/png' as const }]
        : []),
      { type: 'text', text: view.text },
    ],
    structuredContent: { ...result.structuredContent, view: view.meta },
  };
}

/** The refusal of a stale write, once a picture goes with it: no `canvas_state` round trip is needed. */
function refusedWithPicture(result: McpCallToolResult, revision: string): McpCallToolResult {
  const text = 'The document changed since your last read, so nothing of yours was applied. ' +
    `Look at the picture, and use revision ${revision} if your edit still fits.`;
  return { ...result, content: [{ type: 'text', text }], structuredContent: { ...result.structuredContent, error: text } };
}

const addNote = (result: McpCallToolResult, text: string): McpCallToolResult => ({
  ...result,
  content: [...result.content, { type: 'text', text }],
});

/** Runs `run` with the view of its tool around it. Tools without one are untouched. */
export async function withLiveView(
  { ctx, tool, input, adapter, options }: ViewedCall,
  run: (args: unknown) => Promise<McpCallToolResult>
): Promise<McpCallToolResult> {
  // The name is the client's: only the registry's own entries count.
  const viewer = Object.prototype.hasOwnProperty.call(LIVE_VIEWS, tool) ? LIVE_VIEWS[tool] : undefined;
  if (!viewer) return run(input);
  let args = input;
  let asked: unknown;
  // Only a word is the view's: `scene3d_set` has an object of the same name.
  if (typeof (input as { look?: unknown } | null | undefined)?.look === 'string') {
    const { look, ...rest } = input as Record<string, unknown>;
    asked = look;
    const invalid = validateAgainstSchema({ look }, objectSchema({ look: LOOK_SCHEMA }));
    if (invalid) return errorResult(`${invalid} Nothing was changed.`);
    args = rest;
  }
  if (typeof viewer !== 'function' || asked === 'none') return run(args);
  const look = asked === 'wide' ? 'wide' : 'auto';

  const started = Date.now();
  const given = (args ?? {}) as Record<string, unknown>;
  const schema = getToolSchema(tool);
  // A call that will be refused is not rendered for.
  if (schema && validateAgainstSchema(given, schema)) return run(args);

  const call = (): LiveViewCall => ({
    ctx, tool, args: given, adapter, options, look,
    before: adapter.getActiveDocId() === null ? null : adapter.getSnapshot(),
  });
  const active = adapter.getActiveDocId();
  // Nor while the artist is at work: the action refuses, and rendering would compete with them.
  if (
    (MCP_WRITE_TOOLS.has(tool) || MCP_EDITOR_TOOLS.has(tool))
    && (await adapter.getBusyReason(active === null).catch(() => 'unknown'))
  ) {
    return run(args);
  }
  let finish: Awaited<ReturnType<typeof viewer>> | null = null;
  try {
    const snapshot = MCP_WRITE_TOOLS.has(tool) && active === ctx.docId ? adapter.getSnapshot() : null;
    // A stale write is refused, so it gets the conflict picture below in place of this one.
    const stale = snapshot !== null
      && computeMcpRevision(snapshot, await adapter.getHistoryKey(ctx.docId)) !== given.expectedRevision;
    if (!stale && !options.isRevoked?.()) finish = await viewer(call());
  } catch (err) {
    console.warn('[MCP] The view before the call failed', err);
  }

  const result = await run(args);
  const conflict = result.isError ? (result.structuredContent?.currentRevision as string | undefined) : undefined;
  // A batch that keeps its steps has something to show even though it failed.
  const partial = result.isError && tool === 'batch_edit' && given.atomic === false
    && Number(result.structuredContent?.applied) > 0;
  if (result.isError && !partial && conflict === undefined) return result;
  if (options.isRevoked?.() || result.content.some((c) => c.type === 'image')) return result;
  if (Date.now() - started > DEADLINE_MS) {
    return addNote(result, 'No picture: the call took too long. Look with canvas_preview.');
  }

  const unmade = () => (options.isRevoked?.()
    ? result
    : addNote(result, result.isError ? 'The picture could not be made.' : 'The picture could not be made; the action itself is done.'));
  try {
    let view: LiveView | null;
    if (conflict !== undefined) view = await conflictView(call(), given.expectedRevision, conflict);
    else if (finish) view = await finish(result);
    // The render before the action failed, so there is nothing to compare with.
    else return unmade();
    if (!view || options.isRevoked?.()) return result;
    return addView(conflict !== undefined && view.image ? refusedWithPicture(result, conflict) : result, view);
  } catch (err) {
    console.warn('[MCP] The view after the call failed', err);
    return unmade();
  }
}
