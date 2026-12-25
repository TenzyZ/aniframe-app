import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createStore } from '../../../stores/createStore';
import type { LayerItem } from '../../../types/editor';
import { computeMcpRevision, type McpEditorAdapter } from '../mcpDispatcher';
import type { McpCallToolResult, McpRequestEvent } from '../mcpIpc';
import { McpSessionController, type McpSessionDeps, type McpSessionState } from '../mcpSession';
import { AgentAccessPanel, linkSetups } from '../../../components/AgentAccessControl';

const TOKEN = 'secret-token-1234567890';

function makeStore() {
  return createStore<McpSessionState>(() => ({
    status: 'off',
    link: false,
    linkCommand: null,
    docId: null,
    docName: null,
    pendingCanvas: null,
    url: null,
    token: null,
    sessionId: null,
    activity: [],
    cursorAction: null,
    lastEnded: null,
    error: null,
    agentEditsSinceCheckpoint: false,
  }));
}

type MockDeps = Record<keyof McpSessionDeps, ReturnType<typeof vi.fn>>;
const asDeps = (d: MockDeps) => d as unknown as McpSessionDeps;

function makeDeps(overrides: Partial<MockDeps> = {}) {
  let handler: ((ev: McpRequestEvent) => void) | null = null;
  let stoppedHandler: ((ev: { sessionId: string; reason: string }) => void) | null = null;
  const deps = {
    start: vi.fn(async () => ({ url: 'http://127.0.0.1:4321/mcp', token: TOKEN, sessionId: 'sess-1' })),
    startLink: vi.fn(async () => ({ sessionId: 'sess-1', command: 'C:\\Apps\\Aniframe\\aniframe.exe', args: ['--mcp'] })),
    stop: vi.fn(async () => {}),
    claim: vi.fn(async () => true),
    respond: vi.fn(async () => {}),
    subscribe: vi.fn((h: (ev: McpRequestEvent) => void) => {
      handler = h;
      return () => {
        handler = null;
      };
    }),
    subscribeStopped: vi.fn((h: (ev: { sessionId: string; reason: string }) => void) => {
      stoppedHandler = h;
      return () => {
        stoppedHandler = null;
      };
    }),
    ...overrides,
  } as MockDeps;
  return {
    deps,
    emit: (ev: McpRequestEvent) => handler?.(ev),
    emitStopped: (ev: { sessionId: string; reason: string }) => stoppedHandler?.(ev),
    hasListener: () => handler !== null,
  };
}

function makeAdapter(drawStrokes = vi.fn(async () => ({ modified: true }))): McpEditorAdapter {
  const layers = [{ id: 'ink', name: 'Ink', type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal' } as LayerItem];
  const snapshot = { docId: 'doc-1', name: 'Doc', width: 100, height: 100, colorMode: 'color' as const, layers, activeLayerId: 'ink', timeline: null };
  return {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => 'h',
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: () => true,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    renderPreview: async () => null,
    drawStrokes,
    drawShape: vi.fn(),
    fillArea: vi.fn(),
    transformLayer: vi.fn(),
    createLayer: vi.fn(),
    selectLayer: vi.fn(),
    updateLayer: vi.fn(),
    selectFrame: vi.fn(),
    createCel: vi.fn(),
    duplicateCel: vi.fn(),
    setTimeline: vi.fn(),
    afterAgentEdit: vi.fn(),
  } as unknown as McpEditorAdapter;
}

const rev = computeMcpRevision(makeAdapter().getSnapshot()!, 'h');
const drawEvent = (over: Partial<McpRequestEvent> = {}): McpRequestEvent => ({
  sessionId: 'sess-1',
  requestId: 'req-1',
  docId: 'doc-1',
  name: 'draw_strokes',
  arguments: { expectedRevision: rev, layerId: 'ink', strokes: [{ color: '#000000', size: 3, points: [{ x: 1, y: 1 }] }] },
  ...over,
});

afterEach(() => vi.restoreAllMocks());

describe('McpSessionController', () => {
  function newGrant() {
    const { deps } = makeDeps({
      start: vi.fn(async () => ({ url: 'local', token: TOKEN, sessionId: 'sess-1', docId: 'reserved' })),
    });
    const session = new McpSessionController(makeStore(), asDeps(deps));
    const adapter = makeAdapter();
    const snapshot = adapter.getSnapshot()!;
    adapter.getActiveDocId = () => snapshot.docId;
    const create = vi.fn(async (docId: string) => {
      snapshot.docId = docId;
    });
    adapter.createCanvas = create;
    session.setAdapter(adapter);
    const call = (name: string, args = {}) =>
      session.handle(drawEvent({ docId: 'reserved', name, arguments: args }));
    const result = () => deps.respond.mock.calls[deps.respond.mock.calls.length - 1][2] as McpCallToolResult;
    return { session, deps, adapter, create, call, result };
  }

  it('keeps the original tab private, then creates only one reserved canvas', async () => {
    const { session, deps, create, call, result } = newGrant();
    await session.startNew();
    expect(deps.start.mock.calls[0][1]).toContainEqual(expect.objectContaining({ name: 'canvas_new' }));
    await call('canvas_state');
    expect(result().structuredContent).toMatchObject({ needsCanvas: true });
    expect(JSON.stringify(result())).not.toContain('doc-1');
    await call('canvas_preview');
    expect(result().isError).toBe(true);
    await call('canvas_new', { mode: 'animation', fps: 24, frames: 48 });
    expect(create).toHaveBeenCalledWith('reserved', expect.objectContaining({ startAnimation: true, fps: 24, frames: 48 }));
    expect(result().isError).toBeFalsy();
    await call('canvas_new', { mode: 'drawing' });
    expect(result().isError).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    await call('canvas_state');
    expect(result().structuredContent?.docId).toBe('reserved');
  });

  it('rejects invalid projects before consuming the grant and creates stills without timing', async () => {
    const { session, create, call, result } = newGrant();
    await session.startNew();
    for (const args of [{}, { mode: 'drawing', fps: 12 }, { mode: 'animation', frames: 481 },
      { mode: 'drawing', width: 100000 }, { mode: 'animation', docId: 'doc-1' }]) {
      await call('canvas_new', args);
      expect(result().isError).toBe(true);
    }
    expect(create).not.toHaveBeenCalled();
    await call('canvas_new', { mode: 'drawing', width: 800, height: 600 });
    expect(create).toHaveBeenCalledWith('reserved', expect.objectContaining({ startAnimation: false, width: 800, height: 600 }));
  });

  it('does not open a tab after stop or an artist tab switch', async () => {
    const { session, adapter, create, call } = newGrant();
    await session.startNew();
    adapter.getActiveDocId = () => 'another';
    await call('canvas_new', { mode: 'drawing' });
    expect(create).not.toHaveBeenCalled();
    await session.stop();
    await session.startNew();
    adapter.getBusyReason = async () => { await session.stop(); return null; };
    await call('canvas_new', { mode: 'animation' });
    expect(create).not.toHaveBeenCalled();
  });

  it('waits for an idle editor and revokes a grant if native creation fails', async () => {
    const { session, adapter, create, call, result } = newGrant();
    await session.startNew();
    await call('aniframe_guide');
    expect(result().content[0]).toMatchObject({ text: expect.stringContaining('cel_create') });
    adapter.getBusyReason = async () => 'The artist is drawing.';
    await call('canvas_new', { mode: 'drawing' });
    expect(result().isError).toBe(true);
    expect(create).not.toHaveBeenCalled();
    adapter.getBusyReason = async () => null;
    create.mockRejectedValueOnce(new Error('not ready'));
    await call('canvas_new', { mode: 'drawing' });
    expect(session.getState()).toMatchObject({ status: 'off', token: null });
  });

  it('stays off until the artist allows access, and startup only clears old sessions', async () => {
    const { deps } = makeDeps();
    const session = new McpSessionController(makeStore(), asDeps(deps));
    await session.resetOnStartup();
    expect(deps.stop).toHaveBeenCalledWith();
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.subscribe).not.toHaveBeenCalled();
    expect(session.getState().status).toBe('off');
  });

  it('ignores requests while off, so nothing is claimed or drawn', async () => {
    const { deps } = makeDeps();
    const draw = vi.fn(async () => ({ modified: true }));
    const session = new McpSessionController(makeStore(), asDeps(deps));
    session.setAdapter(makeAdapter(draw));
    await session.handle(drawEvent());
    expect(deps.claim).not.toHaveBeenCalled();
    expect(deps.respond).not.toHaveBeenCalled();
    expect(draw).not.toHaveBeenCalled();
  });

  it('opens a session for exactly one document with the tool catalog', async () => {
    const { deps, hasListener } = makeDeps();
    const store = makeStore();
    const session = new McpSessionController(store, asDeps(deps));
    expect(await session.start('doc-1', 'Doc')).toBe(true);
    const [docId, tools] = deps.start.mock.calls[0] as unknown as [string, Array<{ name: string }>];
    expect(docId).toBe('doc-1');
    expect(tools.map((t) => t.name)).toContain('draw_strokes');
    expect(tools.map((t) => t.name)).not.toContain('canvas_new');
    expect(store.getState()).toMatchObject({ status: 'on', docId: 'doc-1', sessionId: 'sess-1', token: TOKEN });
    expect(hasListener()).toBe(true);
  });

  it('claims, dispatches and answers a call, and logs it without the token', async () => {
    const { deps } = makeDeps();
    const store = makeStore();
    const draw = vi.fn(async () => ({ modified: true }));
    const logs = ['log', 'warn', 'error', 'info', 'debug'].map((m) => vi.spyOn(console, m as 'log'));
    const session = new McpSessionController(store, asDeps(deps));
    session.setAdapter(makeAdapter(draw));
    await session.start('doc-1', 'Doc');
    await session.handle(drawEvent());
    expect(deps.claim).toHaveBeenCalledWith('sess-1', 'req-1');
    expect(draw).toHaveBeenCalledTimes(1);
    const [, , result] = deps.respond.mock.calls[0] as unknown as [string, string, { isError?: boolean }];
    expect(result.isError).toBeFalsy();
    expect(store.getState().agentEditsSinceCheckpoint).toBe(true);
    expect(store.getState().activity[0]).toMatchObject({ tool: 'draw_strokes', ok: true });
    expect(JSON.stringify(store.getState().activity)).not.toContain(TOKEN);
    for (const spy of logs) {
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(TOKEN);
    }
  });

  it('reports non-pointer actions during the call, then keeps the last action for the cursor', async () => {
    const { deps } = makeDeps();
    const session = new McpSessionController(makeStore(), asDeps(deps));
    const adapter = makeAdapter();
    const seen: string[] = [];
    adapter.selectLayer = () => seen.push(session.getState().cursorAction!);
    session.setAdapter(adapter);
    await session.start('doc-1', 'Doc');
    await session.handle(drawEvent({ name: 'layer_select', arguments: { layerId: 'ink' } }));
    expect(seen).toEqual(['layer_select']);
    expect(session.getState().cursorAction).toBeNull();
    expect(session.getState().activity[0]).toMatchObject({ tool: 'layer_select', ok: true });
    await session.handle(drawEvent({ requestId: 'guide', name: 'aniframe_guide', arguments: {} }));
    expect(session.getState().activity[0].tool).toBe('aniframe_guide');
    expect(JSON.stringify(deps.respond.mock.calls[1][2])).toContain('Do the canvas work only');
  });

  it('starts cursor feedback during the native call and cancels it if the engine refuses', async () => {
    const onCursor = vi.fn();
    const { deps } = makeDeps();
    const session = new McpSessionController(makeStore(), asDeps(deps));
    const off = session.subscribeCursor(onCursor);
    const draw = vi.fn(async () => {
      throw new Error('tile unavailable');
    });
    session.setAdapter(makeAdapter(draw));
    await session.start('doc-1', 'Doc');
    await session.handle(drawEvent());
    expect(onCursor.mock.calls[0][0].steps[0]).toMatchObject([{ x: 1, y: 1 }]);
    expect(onCursor).toHaveBeenLastCalledWith({ requestId: 'req-1', steps: [] });
    expect(draw.mock.invocationCallOrder[0]).toBeGreaterThan(onCursor.mock.invocationCallOrder[0]);
    expect(JSON.stringify(onCursor.mock.calls)).not.toContain(TOKEN);
    off();
    await session.handle(drawEvent({ requestId: 'req-2' }));
    expect(onCursor).toHaveBeenCalledTimes(2);
  });

  it('does no late work for a request that expired before it was claimed', async () => {
    const { deps } = makeDeps({ claim: vi.fn(async () => false) });
    const draw = vi.fn(async () => ({ modified: true }));
    const session = new McpSessionController(makeStore(), asDeps(deps));
    session.setAdapter(makeAdapter(draw));
    await session.start('doc-1', 'Doc');
    await session.handle(drawEvent());
    expect(draw).not.toHaveBeenCalled();
    expect(deps.respond).not.toHaveBeenCalled();
  });

  it('ignores other sessions and refuses other documents', async () => {
    const { deps } = makeDeps();
    const draw = vi.fn(async () => ({ modified: true }));
    const session = new McpSessionController(makeStore(), asDeps(deps));
    session.setAdapter(makeAdapter(draw));
    await session.start('doc-1', 'Doc');
    await session.handle(drawEvent({ sessionId: 'old-session' }));
    expect(deps.claim).not.toHaveBeenCalled();
    await session.handle(drawEvent({ docId: 'doc-2' }));
    const [, , result] = deps.respond.mock.calls[0] as unknown as [string, string, { isError?: boolean }];
    expect(result.isError).toBe(true);
    expect(draw).not.toHaveBeenCalled();
  });

  it('revokes on stop and forgets the token', async () => {
    const { deps, hasListener } = makeDeps();
    const store = makeStore();
    const draw = vi.fn(async () => ({ modified: true }));
    const session = new McpSessionController(store, asDeps(deps));
    session.setAdapter(makeAdapter(draw));
    await session.start('doc-1', 'Doc');
    await session.stop('tab-changed');
    expect(deps.stop).toHaveBeenCalledWith('sess-1');
    expect(store.getState()).toMatchObject({ status: 'off', token: null, url: null, sessionId: null, lastEnded: 'tab-changed' });
    expect(hasListener()).toBe(false);
    await session.handle(drawEvent());
    expect(draw).not.toHaveBeenCalled();
  });

  it('revokes at once while a slow checkpoint of the agent edits runs', async () => {
    const { deps, hasListener } = makeDeps();
    const store = makeStore();
    const draw = vi.fn(async () => ({ modified: true }));
    const session = new McpSessionController(store, asDeps(deps));
    session.setAdapter(makeAdapter(draw));
    await session.start('doc-1', 'Doc');
    store.setState({ agentEditsSinceCheckpoint: true });
    let finishCheckpoint!: (ok: boolean) => void;
    const checkpoint = vi.fn(() => new Promise<boolean>((r) => (finishCheckpoint = r)));

    const done = session.stopAndCheckpoint(checkpoint);
    // Synchronously, before the checkpoint settles: no token, no listener, native stop asked for.
    expect(store.getState()).toMatchObject({ status: 'off', token: null, sessionId: null, lastEnded: 'stopped' });
    expect(hasListener()).toBe(false);
    expect(deps.stop).toHaveBeenCalledWith('sess-1');
    expect(checkpoint).toHaveBeenCalledWith('doc-1');
    await session.handle(drawEvent());
    expect(deps.claim).not.toHaveBeenCalled();
    expect(draw).not.toHaveBeenCalled();

    // Access granted again before the old checkpoint finishes keeps its own unsaved-edits flag.
    await session.start('doc-1', 'Doc');
    store.setState({ agentEditsSinceCheckpoint: true });
    finishCheckpoint(true);
    await done;
    expect(store.getState()).toMatchObject({ status: 'on', agentEditsSinceCheckpoint: true });
  });

  it('revokes even when the checkpoint fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { deps } = makeDeps();
    const store = makeStore();
    const draw = vi.fn(async () => ({ modified: true }));
    const session = new McpSessionController(store, asDeps(deps));
    session.setAdapter(makeAdapter(draw));
    await session.start('doc-1', 'Doc');
    store.setState({ agentEditsSinceCheckpoint: true });

    const rejecting = vi.fn(async () => {
      throw new Error('disk full');
    });
    await expect(session.stopAndCheckpoint(rejecting)).resolves.toBeUndefined();
    expect(store.getState()).toMatchObject({ status: 'off', token: null });
    expect(deps.stop).toHaveBeenCalledWith('sess-1');

    await session.start('doc-1', 'Doc');
    store.setState({ agentEditsSinceCheckpoint: true });
    const throwing = vi.fn(() => {
      throw new Error('sync failure');
    });
    await expect(session.stopAndCheckpoint(throwing)).resolves.toBeUndefined();
    expect(store.getState().status).toBe('off');
    await session.handle(drawEvent());
    expect(draw).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('skips the checkpoint when the agent changed nothing', async () => {
    const { deps } = makeDeps();
    const session = new McpSessionController(makeStore(), asDeps(deps));
    await session.start('doc-1', 'Doc');
    const checkpoint = vi.fn(async () => true);
    await session.stopAndCheckpoint(checkpoint);
    expect(checkpoint).not.toHaveBeenCalled();
    expect(deps.stop).toHaveBeenCalledWith('sess-1');
  });

  it('follows a stop that came from the native side', async () => {
    const { deps, emitStopped, hasListener } = makeDeps();
    const store = makeStore();
    const session = new McpSessionController(store, asDeps(deps));
    await session.start('doc-1', 'Doc');
    emitStopped({ sessionId: 'other', reason: 'document closed' });
    expect(store.getState().status).toBe('on');
    emitStopped({ sessionId: 'sess-1', reason: 'document closed' });
    expect(store.getState()).toMatchObject({ status: 'off', token: null, lastEnded: 'document-closed' });
    expect(hasListener()).toBe(false);
  });

  it('shuts a session down if access was stopped while it was starting', async () => {
    let finish!: (v: { url: string; token: string; sessionId: string }) => void;
    const { deps } = makeDeps({ start: vi.fn(() => new Promise((r) => (finish = r as typeof finish))) });
    const store = makeStore();
    const session = new McpSessionController(store, asDeps(deps));
    const started = session.start('doc-1', 'Doc');
    await session.stop('tab-changed');
    finish({ url: 'u', token: TOKEN, sessionId: 'late' });
    expect(await started).toBe(false);
    expect(deps.stop).toHaveBeenCalledWith('late');
    expect(store.getState().token).toBeNull();
  });

  it('runs calls one at a time in arrival order', async () => {
    const { deps, emit } = makeDeps();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => (releaseFirst = r));
    const draw = vi.fn(async (c: { requestId: string }) => {
      order.push(`start:${c.requestId}`);
      if (c.requestId === 'a') await gate;
      order.push(`end:${c.requestId}`);
      return { modified: false };
    });
    const session = new McpSessionController(makeStore(), asDeps(deps));
    session.setAdapter(makeAdapter(draw as never));
    await session.start('doc-1', 'Doc');
    emit(drawEvent({ requestId: 'a' }));
    emit(drawEvent({ requestId: 'b' }));
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(['start:a']);
    releaseFirst();
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });
});

describe('permanent connection', () => {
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

  /** An editor with switchable tabs; `null` is the home screen. */
  function newLink(tab: string | null = 'doc-1') {
    const { deps } = makeDeps();
    const store = makeStore();
    const session = new McpSessionController(store, asDeps(deps));
    const adapter = makeAdapter();
    const snapshot = adapter.getSnapshot()!;
    let active = tab;
    adapter.getActiveDocId = () => active;
    adapter.getSnapshot = () => (active ? { ...snapshot, docId: active } : null);
    const create = vi.fn(async (docId: string) => void (active = docId));
    adapter.createCanvas = create;
    session.setAdapter(adapter);
    return {
      deps, store, session, adapter, create,
      open: (docId: string | null) => {
        active = docId;
        session.followDocument(docId, docId);
      },
      call: async (name: string, args = {}) => {
        await session.handle(drawEvent({ docId: '', name, arguments: args }));
        const calls = deps.respond.mock.calls;
        return calls[calls.length - 1][2] as McpCallToolResult;
      },
    };
  }

  it('comes back on the next start only after the artist turned it on', async () => {
    const first = newLink();
    await first.session.restoreLink();
    expect(first.deps.startLink).not.toHaveBeenCalled();
    expect(await first.session.setLinkEnabled(true)).toBe(true);
    expect(first.session.getState()).toMatchObject({ status: 'on', link: true, docId: 'doc-1', token: null, url: null });

    const next = newLink(null);
    await next.session.restoreLink();
    expect(next.session.getState()).toMatchObject({ status: 'on', link: true, docId: null });
    await next.session.setLinkEnabled(false);
    expect(next.deps.stop).toHaveBeenCalledWith('sess-1');
    expect(next.session.getState().status).toBe('off');

    const last = newLink();
    await last.session.restoreLink();
    expect(last.deps.startLink).not.toHaveBeenCalled();
  });

  it('is not remembered when it could not start', async () => {
    const { session, deps } = newLink();
    deps.startLink.mockRejectedValueOnce(new Error('no port'));
    expect(await session.setLinkEnabled(true)).toBe(false);
    expect(session.isLinkEnabled()).toBe(false);
    expect(session.getState()).toMatchObject({ status: 'off', link: false, error: 'no port' });
  });

  it('follows the artist between tabs, and a revision never carries over', async () => {
    const { session, open, call } = newLink();
    await session.setLinkEnabled(true);
    const state = await call('canvas_state');
    expect(state.structuredContent).toMatchObject({ docId: 'doc-1', needsCanvas: false });
    open('doc-2');
    expect(session.getState()).toMatchObject({ status: 'on', docId: 'doc-2' });
    const stale = await call('layer_update', {
      expectedRevision: state.structuredContent!.revision, layerId: 'ink', visible: false,
    });
    expect(stale.isError).toBe(true);
    expect((await call('canvas_state')).structuredContent).toMatchObject({ docId: 'doc-2' });
  });

  it('opens canvases from Home and beside open tabs, and survives a failed one', async () => {
    const { session, create, call, deps } = newLink(null);
    await session.setLinkEnabled(true);
    const tools = (deps.startLink.mock.calls[0] as unknown as [Array<{ name: string }>])[0];
    expect(tools.map((t) => t.name)).toContain('canvas_new');
    expect((await call('canvas_state')).structuredContent).toMatchObject({ needsCanvas: true });
    expect((await call('draw_strokes', {})).isError).toBe(true);
    expect((await call('canvas_new', { mode: 'drawing' })).isError).toBeFalsy();
    expect((await call('canvas_new', { mode: 'animation' })).isError).toBeFalsy();
    const ids = create.mock.calls.map(([docId]) => docId);
    expect(new Set(ids).size).toBe(2);
    create.mockRejectedValueOnce(new Error('gpu'));
    expect((await call('canvas_new', { mode: 'drawing' })).isError).toBe(true);
    expect(session.getState().status).toBe('on');
  });

  it('does not open a canvas while the artist is busy', async () => {
    const { session, adapter, create, call } = newLink();
    await session.setLinkEnabled(true);
    adapter.getBusyReason = async () => 'The artist is drawing.';
    expect((await call('canvas_new', { mode: 'drawing' })).isError).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('AgentAccessPanel', () => {
  const base = makeStore().getState();

  it('gives setups for the permanent connection that hold no secret', () => {
    const linkCommand = { command: 'C:\\Apps\\Aniframe\\aniframe.exe', args: ['--mcp'] };
    const html = renderToStaticMarkup(
      React.createElement(AgentAccessPanel, {
        state: { ...base, status: 'on', link: true, linkCommand, docId: 'doc-1', docName: 'Walk cycle', sessionId: 's' },
        activeDocName: 'Walk cycle',
        onStart() {}, onStop() {}, onClose() {}, onKeepConnected() {},
      })
    );
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('Walk cycle');
    expect(html).toContain('AI provider');
    expect(html).not.toMatch(/agent-access-token|agent-access-new|Copy HTTP setup/);
    const setups = linkSetups(linkCommand);
    expect(setups.claude).toBe('claude mcp add --scope user aniframe "--" "C:\\Apps\\Aniframe\\aniframe.exe" --mcp');
    expect(JSON.parse(setups.json)).toEqual({ mcpServers: { aniframe: linkCommand } });
  });

  it('explains scope and provider sharing before access is allowed', () => {
    const html = renderToStaticMarkup(
      React.createElement(AgentAccessPanel, { state: base, activeDocName: 'Walk cycle', onStart() {}, onStop() {}, onClose() {} })
    );
    expect(html).toContain('agent-access-start');
    expect(html).toContain('Walk cycle');
    expect(html).toContain('AI provider');
    expect(html).not.toContain('agent-access-token');
  });

  it('offers only HTTP setup, shows the address and keeps the token hidden while on', () => {
    const html = renderToStaticMarkup(
      React.createElement(AgentAccessPanel, {
        state: { ...base, status: 'on', docId: 'doc-1', docName: 'Walk cycle', url: 'http://127.0.0.1:4321/mcp', token: TOKEN, sessionId: 's' },
        activeDocName: 'Walk cycle',
        onStart() {},
        onStop() {},
        onClose() {},
      })
    );
    expect(html).toContain('http://127.0.0.1:4321/mcp');
    expect(html).toContain('Copy HTTP setup');
    expect(html).not.toMatch(/Claude Code|stdio|PowerShell/i);
    expect(html).not.toContain(TOKEN);
    expect(html).toContain('agent-access-stop');
  });

  it('offers only a blank canvas on Home, without requiring a document', () => {
    const html = renderToStaticMarkup(
      React.createElement(AgentAccessPanel, { state: base, activeDocName: null, onStart() {}, onStop() {}, onClose() {} })
    );
    expect(html).not.toContain('agent-access-start');
    expect(html).toContain('Allow one new canvas');
    expect(html).toContain('AI provider');
  });
});
