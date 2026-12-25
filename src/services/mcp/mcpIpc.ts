/**
 * Typed Tauri calls for the local MCP endpoint. These are the only places the
 * frontend talks to the `mcp_*` commands, and none of them take a command name
 * from agent input.
 */
import { isTauriEnvironment } from '../../utils/tauriEnv';
import type { PaintReceipt, PaintTransaction } from './batchTransaction';

export const MCP_REQUEST_EVENT = 'aniframe-mcp-request';
/** Sent when native code ends a session itself (document closed, window gone). */
export const MCP_STOPPED_EVENT = 'aniframe-mcp-stopped';

export interface McpStoppedEvent {
  sessionId: string;
  reason: string;
}

/** Shape agreed with the Rust server for each tool in `tools/list`. */
export interface McpToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpStartResult {
  docId: string;
  url: string;
  token: string;
  sessionId: string;
}

/** The permanent connection, and the command an AI client runs to use it. */
export interface McpLinkResult {
  sessionId: string;
  command: string;
  args: string[];
}

export interface McpRequestEvent {
  sessionId: string;
  requestId: string;
  /** Empty for the permanent connection, which follows the active tab. */
  docId: string;
  name: string;
  arguments: unknown;
  /** Tells apart the AI clients that share a connection. */
  clientId?: string;
}

export type McpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: 'image/png' };

export interface McpCallToolResult {
  content: McpContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpStrokePoint {
  x: number;
  y: number;
  pressure: number;
}

export interface McpStroke {
  color: string;
  size: number;
  opacity: number;
  points: McpStrokePoint[];
  eraser?: boolean;
  /** Round brush only: edge hardness and paint per dab, 0..1. */
  hardness?: number;
  flow?: number;
  /** Round brush only: how much it catches on the paper, like graphite. */
  grain?: number;
  /** A brush preset in the native format the artist's own strokes use. */
  brush?: Record<string, unknown>;
}

/** A tip image that brush presets refer to by key, as base64 PNG. */
export interface McpBrushTip {
  key: string;
  png: string;
}

type InvokeFn = typeof import('@tauri-apps/api/core').invoke;
type ListenFn = typeof import('@tauri-apps/api/event').listen;

let invokePromise: Promise<InvokeFn> | null = null;
let listenPromise: Promise<ListenFn> | null = null;

function getInvoke(): Promise<InvokeFn> {
  invokePromise ??= import('@tauri-apps/api/core').then((m) => m.invoke);
  return invokePromise;
}

function getListen(): Promise<ListenFn> {
  listenPromise ??= import('@tauri-apps/api/event').then((m) => m.listen);
  return listenPromise;
}

function requireDesktop(): void {
  if (!isTauriEnvironment()) {
    throw new Error('Agent access needs the Aniframe desktop app.');
  }
}

export async function mcpStart(docId: string | null, tools: McpToolDefinition[]): Promise<McpStartResult> {
  requireDesktop();
  const invoke = await getInvoke();
  return invoke<McpStartResult>('mcp_start', { docId, tools });
}

export async function mcpLinkStart(tools: McpToolDefinition[]): Promise<McpLinkResult> {
  requireDesktop();
  const invoke = await getInvoke();
  return invoke<McpLinkResult>('mcp_link_start', { tools });
}

/** Without a session ID, stops whatever session an earlier page load left running. */
export async function mcpStop(sessionId?: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  const invoke = await getInvoke();
  await invoke('mcp_stop', sessionId ? { sessionId } : {});
}

/** Records that the artist turned the permanent connection off, so clients do not reopen the app. */
export async function mcpLinkOff(): Promise<void> {
  if (!isTauriEnvironment()) return;
  const invoke = await getInvoke();
  await invoke('mcp_stop', { turnedOff: true });
}

export async function mcpClaim(sessionId: string, requestId: string): Promise<boolean> {
  requireDesktop();
  const invoke = await getInvoke();
  return Boolean(await invoke<boolean>('mcp_claim', { sessionId, requestId }));
}

export async function mcpRespond(
  sessionId: string,
  requestId: string,
  result: McpCallToolResult
): Promise<void> {
  requireDesktop();
  const invoke = await getInvoke();
  await invoke('mcp_respond', { sessionId, requestId, result });
}

/** Commits agent strokes through the native brush path. Only valid during a claimed request. */
export async function mcpDrawStrokes(params: {
  sessionId: string;
  requestId: string;
  docId: string;
  layerId: string;
  strokes: McpStroke[];
  tips?: McpBrushTip[];
}): Promise<{ modified: boolean }> {
  requireDesktop();
  const invoke = await getInvoke();
  const res = await invoke<{ modified?: boolean }>('mcp_draw_strokes', params);
  return { modified: Boolean(res?.modified) };
}

/** Commits one or more paint steps as a single history entry, or nothing. Only valid during a claimed request. */
export async function mcpPaintTransaction(transaction: PaintTransaction): Promise<PaintReceipt> {
  requireDesktop();
  const invoke = await getInvoke();
  return invoke<PaintReceipt>('mcp_paint_transaction', { transaction });
}

export function subscribeMcpRequests(handler: (ev: McpRequestEvent) => void): () => void {
  return subscribe(MCP_REQUEST_EVENT, handler);
}

export function subscribeMcpStopped(handler: (ev: McpStoppedEvent) => void): () => void {
  return subscribe(MCP_STOPPED_EVENT, handler);
}

function subscribe<T>(eventName: string, handler: (payload: T) => void): () => void {
  if (!isTauriEnvironment()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void getListen()
    .then((listen) =>
      listen<T>(eventName, (event) => {
        if (!disposed) handler(event.payload);
      })
    )
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {
      // Not running inside Tauri.
    });
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}
