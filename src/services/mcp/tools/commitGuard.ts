/**
 * The dispatcher checks the pen, the session and the history before a tool runs. Reading and
 * resampling pictures can outlast that, so writes ask again right before they commit.
 */
import {
  ToolError,
  type DispatchOptions,
  type McpEditorAdapter,
  type McpEditorSnapshot,
  type McpToolContext,
} from '../mcpToolKit';

/** Throws unless the editor can take a change now and access is still on. */
export async function requireIdle(adapter: McpEditorAdapter, options: DispatchOptions): Promise<void> {
  const busy = await adapter.getBusyReason(adapter.getActiveDocId() === null);
  if (busy) throw new ToolError(`${busy} Nothing was changed. Try again in a moment.`, { retryable: true });
  if (options.isRevoked?.()) throw new ToolError('Agent access was turned off.');
}

/**
 * Call before the first slow step. The check it returns throws if the document has changed since,
 * the pen is down or access is off, and otherwise reads the document again.
 */
export async function guardCommit({ ctx, adapter, options, readSnapshot }: McpToolContext) {
  const history = await adapter.getHistoryKey(ctx.docId);
  return async (): Promise<McpEditorSnapshot> => {
    if ((await adapter.getHistoryKey(ctx.docId)) !== history) {
      throw new ToolError('The document changed meanwhile, so nothing was changed. Call canvas_state and try again.', {
        retryable: true,
      });
    }
    // The pen is asked last, closest to the commit.
    await requireIdle(adapter, options);
    return readSnapshot();
  };
}
