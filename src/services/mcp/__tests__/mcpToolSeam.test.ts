import { describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import { MCP_BATCH_TOOLS, buildMcpToolDefinitions } from '../mcpCatalog';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { McpSessionController, useMcpSessionStore, type McpSessionDeps } from '../mcpSession';

const run = vi.hoisted(() => vi.fn());

vi.mock('../tools', async () => {
  const { layerId, objectSchema, revision } = await import('../mcpSchema');
  const { findLayer, textResult } = await import('../mcpToolKit');
  return {
    MCP_TOOL_MODULES: [
      {
        name: 'fake_write',
        title: 'Fake write',
        description: 'A tool module that paints nothing, for tests.',
        schema: objectSchema({ expectedRevision: revision, layerId }, ['expectedRevision', 'layerId']),
        kind: 'write',
        destructive: true,
        run: async (tool: import('../mcpToolKit').McpToolContext) => {
          run(tool.args);
          const layer = findLayer(tool.snapshot, tool.args.layerId as string);
          return tool.finishPaint({ modified: true }, layer, 'Painted.', 'Nothing.');
        },
      },
      {
        name: 'fake_link',
        title: 'Fake link',
        description: 'A tool module for the permanent connection only, for tests.',
        schema: objectSchema({}),
        kind: 'editor',
        batch: true,
        linkOnly: true,
        run: async () => textResult('Linked.'),
      },
    ],
  };
});

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };
const ink = { id: 'ink', name: 'Ink', type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal' } as LayerItem;

/** Each write moves the history on by one entry, as the editor would. */
function setup(busy: string | null = null) {
  let history = 1;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 100, height: 100, colorMode: 'color', layers: [ink], activeLayerId: 'ink', timeline: null,
  };
  const undoTo = vi.fn(async (_docId: string, index: number) => {
    history = index;
  });
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${history}:e${history}`,
    getHistoryPosition: async (_docId: string, id: string) => Number(id.slice(1)),
    getBusyReason: async () => busy,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    afterAgentEdit: vi.fn(() => {
      history++;
    }),
    undoTo,
    groups: {},
  } as unknown as McpEditorAdapter;
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  return { adapter, undoTo, revision };
}

describe('MCP tool modules', () => {
  it('are listed with their title and hints, and linkOnly ones only on the permanent connection', () => {
    const named = (access: 'document' | 'new-canvas' | 'link') => buildMcpToolDefinitions(access).map((d) => d.name);
    expect(named('link')).toEqual(expect.arrayContaining(['fake_write', 'fake_link']));
    for (const access of ['document', 'new-canvas'] as const) {
      expect(named(access)).toContain('fake_write');
      expect(named(access)).not.toContain('fake_link');
      expect(JSON.stringify(buildMcpToolDefinitions(access))).not.toContain('fake_link');
    }
    expect(JSON.stringify(buildMcpToolDefinitions('link').find((d) => d.name === 'batch_edit'))).toContain('fake_link');
    expect(buildMcpToolDefinitions().find((d) => d.name === 'fake_write')).toMatchObject({
      title: 'Fake write',
      annotations: { destructiveHint: true, openWorldHint: false },
    });
    expect(MCP_BATCH_TOOLS).toEqual(expect.arrayContaining(['fake_write', 'fake_link']));
  });

  it('are validated, busy-checked and revision-checked before they run', async () => {
    run.mockClear();
    const { adapter, revision } = setup();
    const invalid = await dispatchMcpTool(ctx, 'fake_write', { layerId: 'ink' }, adapter);
    expect(invalid.structuredContent?.error).toMatch(/expectedRevision is required/);
    const stale = await dispatchMcpTool(ctx, 'fake_write', { expectedRevision: 'old', layerId: 'ink' }, adapter);
    expect(stale.structuredContent?.currentRevision).toBe(await revision());
    const busy = setup('The artist is drawing.');
    const refused = await dispatchMcpTool(ctx, 'fake_write', { expectedRevision: 'old', layerId: 'ink' }, busy.adapter);
    expect(refused.structuredContent?.retryable).toBe(true);
    expect(run).not.toHaveBeenCalled();
    // A ToolError thrown inside a module answers the call like any other.
    const missing = await dispatchMcpTool(ctx, 'fake_write', { expectedRevision: await revision(), layerId: 'gone' }, adapter);
    expect(missing.structuredContent?.error).toMatch(/does not exist/);
  });

  it('run in a batch that agent_undo takes back as a whole', async () => {
    const { adapter, undoTo, revision } = setup();
    const step = { tool: 'fake_write', arguments: { layerId: 'ink' } };
    const batch = await dispatchMcpTool(ctx, 'batch_edit', { expectedRevision: await revision(), steps: [step, step] }, adapter);
    expect(batch.structuredContent).toMatchObject({ applied: 2 });
    const undone = await dispatchMcpTool(ctx, 'agent_undo', { expectedRevision: await revision() }, adapter);
    expect(undone.isError).toBeFalsy();
    expect(undoTo).toHaveBeenCalledWith('doc-1', 1, expect.anything());
  });

  it('refuse a linkOnly tool on a one-time grant, also from a batch', async () => {
    const { adapter, revision } = setup();
    const alone = await dispatchMcpTool(ctx, 'fake_link', {}, adapter);
    expect(alone.structuredContent?.error).toMatch(/permanent agent connection/);
    const steps = [{ tool: 'fake_link', arguments: {} }];
    const batch = await dispatchMcpTool(ctx, 'batch_edit', { expectedRevision: await revision(), steps }, adapter);
    expect(batch.structuredContent?.applied).toBe(0);
    expect((await dispatchMcpTool(ctx, 'fake_link', {}, adapter, { link: true })).isError).toBeFalsy();
  });

  it('are told by the session whether it is the permanent connection', async () => {
    for (const link of [true, false]) {
      const respond = vi.fn(async () => {});
      const deps = {
        start: vi.fn(async () => ({ docId: 'doc-1', url: 'u', token: 't', sessionId: 's1' })),
        startLink: vi.fn(async () => ({ sessionId: 's1', command: 'c', args: [] })),
        stop: vi.fn(async () => {}),
        claim: vi.fn(async () => true),
        respond,
        subscribe: () => () => {},
        subscribeStopped: () => () => {},
      } as unknown as McpSessionDeps;
      const controller = new McpSessionController(useMcpSessionStore, deps);
      controller.setAdapter(setup().adapter);
      if (link) await controller.setLinkEnabled(true);
      else await controller.start('doc-1', 'Doc');
      await controller.handle({ sessionId: 's1', requestId: 'q', docId: link ? '' : 'doc-1', name: 'fake_link', arguments: {} });
      expect(respond).toHaveBeenCalledWith('s1', 'q', expect.objectContaining(link ? {} : { isError: true }));
      expect(JSON.stringify(respond.mock.calls)).toContain(link ? 'Linked.' : 'permanent agent connection');
      await controller.stop();
    }
  });
});
