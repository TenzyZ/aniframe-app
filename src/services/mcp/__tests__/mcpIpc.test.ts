import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { mcpClaim, mcpDrawStrokes, mcpLinkStart, mcpRespond, mcpStart, mcpStop } from '../mcpIpc';

describe('MCP Tauri contract', () => {
  const g = globalThis as any;
  let hadWindow = false;
  beforeEach(() => {
    hadWindow = 'window' in g;
    if (!hadWindow) g.window = {};
    g.window.__TAURI_INTERNALS__ = {};
    invoke.mockClear();
  });
  afterEach(() => {
    delete g.window.__TAURI_INTERNALS__;
    if (!hadWindow) delete g.window;
  });

  it('uses the agreed command names and camelCase payloads', async () => {
    invoke.mockResolvedValueOnce({ url: 'u', token: 't', sessionId: 's' });
    await mcpStart('doc-1', [{ name: 'canvas_state', description: 'd', inputSchema: { type: 'object' } }]);
    expect(invoke).toHaveBeenLastCalledWith('mcp_start', {
      docId: 'doc-1',
      tools: [{ name: 'canvas_state', description: 'd', inputSchema: { type: 'object' } }],
    });

    await mcpLinkStart([]);
    expect(invoke).toHaveBeenLastCalledWith('mcp_link_start', { tools: [] });

    await mcpStop('s');
    expect(invoke).toHaveBeenLastCalledWith('mcp_stop', { sessionId: 's' });
    await mcpStop();
    expect(invoke).toHaveBeenLastCalledWith('mcp_stop', {});

    invoke.mockResolvedValueOnce(true);
    expect(await mcpClaim('s', 'r')).toBe(true);
    expect(invoke).toHaveBeenLastCalledWith('mcp_claim', { sessionId: 's', requestId: 'r' });

    const result = { content: [{ type: 'text' as const, text: 'ok' }] };
    await mcpRespond('s', 'r', result);
    expect(invoke).toHaveBeenLastCalledWith('mcp_respond', { sessionId: 's', requestId: 'r', result });

    invoke.mockResolvedValueOnce({ modified: true });
    const strokes = [{ color: '#000000', size: 1, opacity: 1, points: [{ x: 0, y: 0, pressure: 1 }] }];
    expect(await mcpDrawStrokes({ sessionId: 's', requestId: 'r', docId: 'doc-1', layerId: 'l', strokes })).toEqual({
      modified: true,
    });
    expect(invoke).toHaveBeenLastCalledWith('mcp_draw_strokes', {
      sessionId: 's',
      requestId: 'r',
      docId: 'doc-1',
      layerId: 'l',
      strokes,
    });
  });

  it('does nothing outside the desktop app', async () => {
    delete g.window.__TAURI_INTERNALS__;
    await mcpStop();
    await expect(mcpStart('doc-1', [])).rejects.toThrow(/desktop/);
    expect(invoke).not.toHaveBeenCalled();
  });
});
