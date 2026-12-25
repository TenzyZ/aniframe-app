import type { RgbaImage } from '../../../utils/contactSheet';
import type { McpCallToolResult } from '../mcpIpc';
import type { DispatchOptions, McpCallContext, McpEditorAdapter, McpEditorSnapshot } from '../mcpToolKit';

export interface LiveViewCall {
  ctx: McpCallContext;
  tool: string;
  /** As the tool gets them, without `look`. */
  args: Record<string, unknown>;
  adapter: McpEditorAdapter;
  options: DispatchOptions;
  /** The document before the action, or null when none is open. */
  before: McpEditorSnapshot | null;
  look: 'auto' | 'wide';
}

export interface LiveView {
  /** Null when there is nothing to show; `text` then says why. */
  image: RgbaImage | null;
  /** One or two short sentences: what the picture shows, and any warning. */
  text: string;
  meta: Record<string, unknown>;
}

/** Runs before the action. What it returns runs once the action succeeded. */
export type LiveViewer = (call: LiveViewCall) => Promise<(result: McpCallToolResult) => Promise<LiveView | null>>;
