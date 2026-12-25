import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createStore } from '../../../stores/createStore';
import { useSubViewStore } from '../../../stores/useSubViewStore';
import { AgentAccessPanel } from '../../../components/AgentAccessControl';
import { buildMcpToolDefinitions } from '../mcpCatalog';
import type { McpCallToolResult, McpRequestEvent, McpToolDefinition } from '../mcpIpc';
import { McpSessionController, type McpSessionDeps, type McpSessionState } from '../mcpSession';
import { editor, layer } from './layerToolsFixture';

const memory = new Map<string, string>();
beforeEach(() => {
  memory.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => void memory.set(k, v),
    removeItem: (k: string) => void memory.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

function link() {
  const listed: string[][] = [];
  let emit: (ev: McpRequestEvent) => void = () => {};
  const responses: McpCallToolResult[] = [];
  const deps = {
    start: vi.fn(),
    startLink: vi.fn(async (tools: McpToolDefinition[]) => {
      listed.push(tools.map((tool) => tool.name));
      return { sessionId: `s${listed.length}`, command: 'aniframe', args: ['--mcp'] };
    }),
    stop: vi.fn(async () => {}),
    claim: vi.fn(async () => true),
    respond: vi.fn(async (_s: string, _r: string, result: McpCallToolResult) => void responses.push(result)),
    subscribe: (handler: (ev: McpRequestEvent) => void) => {
      emit = handler;
      return () => {};
    },
    subscribeStopped: () => () => {},
  };
  const store = createStore<McpSessionState>(() => ({
    status: 'off', link: false, linkCommand: null, docId: null, docName: null, pendingCanvas: null,
    url: null, token: null, sessionId: null, activity: [], cursorAction: null, lastEnded: null,
    error: null, agentEditsSinceCheckpoint: false,
  }));
  const session = new McpSessionController(store, deps as unknown as McpSessionDeps);
  const e = editor([layer('ink')]);
  session.setAdapter(e.adapter);
  const event = (name: string, args = {}): McpRequestEvent => ({
    sessionId: store.getState().sessionId!, requestId: `q${Math.random()}`, docId: '', name, arguments: args,
  });
  return {
    session, store, listed, responses, deps, ...e,
    emit: (name: string, args = {}) => emit(event(name, args)),
    call: async (name: string, args = {}) => {
      await session.handle(event(name, args));
      return responses[responses.length - 1];
    },
  };
}

describe('file access of a connection turned on before agents could reach files', () => {
  it('waits for the artist to allow it', async () => {
    memory.set('aniframe_keep_agents_connected_v1', '1');
    const l = link();
    await l.session.restoreLink();
    expect(l.listed[0]).toContain('canvas_new');
    expect(l.listed[0]).not.toContain('document_open');
    expect((await l.call('document_list')).isError).toBe(true);
    expect((await l.call('image_import', { expectedRevision: 'r', path: 'C:/a.png' })).isError).toBe(true);
    const html = renderToStaticMarkup(
      React.createElement(AgentAccessPanel, {
        state: l.store.getState(), activeDocName: 'x', onStart() {}, onStop() {}, onClose() {}, onAllowFileAccess() {},
      })
    );
    expect(html).toContain('Allow file access');

    await l.session.allowFileAccess();
    expect(l.listed[1]).toContain('document_open');
    const next = link();
    await next.session.restoreLink();
    expect(next.listed[0]).toContain('document_open');
  });

  it('is given when the artist turns the connection on', async () => {
    const l = link();
    await l.session.setLinkEnabled(true);
    expect(l.listed[0]).toContain('document_open');
  });
});

describe('a call that waited in the queue', () => {
  it('does not run in the tab the artist switched to meanwhile', async () => {
    const l = link();
    await l.session.setLinkEnabled(true);
    l.emit('canvas_preview');
    l.adapter.getActiveDocId = () => 'doc-2';
    l.adapter.getSnapshot = () => ({ ...l.snapshot, docId: 'doc-2' });
    const preview = vi.fn(async () => null);
    l.adapter.renderPreview = preview;
    await vi.waitFor(() => expect(l.responses).toHaveLength(1));
    expect(l.responses[0].isError).toBe(true);
    expect(preview).not.toHaveBeenCalled();
  });
});

describe('sharing the References panel', () => {
  const picture = { id: 'sheet', name: 'sheet.png', src: 'data:image/png;base64,AAAA', width: 2, height: 2 };
  beforeEach(() => useSubViewStore.setState({ items: [picture as never], activeId: 'sheet' }));

  it('is off until the artist turns it on, apart from file access, and is remembered', async () => {
    const l = link();
    await l.session.setLinkEnabled(true);
    expect((await l.call('reference_list')).isError).toBe(true);
    l.session.setReferencesAllowed(true);
    expect((await l.call('reference_list')).isError).toBeFalsy();

    const next = link();
    await next.session.restoreLink();
    expect((await next.call('reference_list')).isError).toBeFalsy();
    next.session.setReferencesAllowed(false);
    expect((await next.call('reference_list')).isError).toBe(true);
  });

  it('covers a one-time grant too', async () => {
    const l = link();
    l.deps.start.mockResolvedValue({ docId: 'doc-1', url: 'u', token: 't', sessionId: 'g1' });
    await l.session.start('doc-1', 'Doc');
    const call = async () => {
      await l.session.handle({ sessionId: 'g1', requestId: `q${Math.random()}`, docId: 'doc-1', name: 'reference_list', arguments: {} });
      return l.responses[l.responses.length - 1];
    };
    expect((await call()).isError).toBe(true);
    l.session.setReferencesAllowed(true);
    expect((await call()).isError).toBeFalsy();
  });

  it('turned off, stops a call that is already running', async () => {
    const l = link();
    await l.session.setLinkEnabled(true);
    l.session.setReferencesAllowed(true);
    (l.adapter as { groups: unknown }).groups = {
      raster: {
        decodePicture: async () => {
          l.session.setReferencesAllowed(false);
          return { width: 2, height: 2, rgba: new Uint8ClampedArray(16).fill(255) };
        },
      },
    };
    const result = await l.call('reference_view', { id: 'sheet' });
    expect(result.isError).toBe(true);
    expect(result.content.some((part) => part.type === 'image')).toBe(false);
  });
});

describe('tool list', () => {
  it('stays small enough to sit in a model context', () => {
    expect(JSON.stringify(buildMcpToolDefinitions('link')).length).toBeLessThan(105_000);
  });
});
