/**
 * Agent access, in one of two forms.
 *
 * The permanent connection ("link") is a setting the artist turns on once. It
 * comes back on every start, follows the tab they work in, and lets agents open
 * new canvases. Their AI app needs no new setup when Aniframe closes or restarts.
 *
 * A grant covers one open document or one reserved blank canvas, once. It ends
 * when the artist stops it, switches tabs, closes the document or reloads the
 * window. Its bearer token lives only in memory for the connection panel. It is
 * never logged, persisted or put in the activity list.
 */
import { createStore } from '../../stores/createStore';
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from '../../utils/safeStorage';
import { MCP_APP_TOOLS, MCP_WRITE_TOOLS, buildMcpToolDefinitions, getToolSchema, parseCanvasOptions, validateAgainstSchema } from './mcpCatalog';
import { dispatchMcpTool, type CursorStep, type McpEditorAdapter } from './mcpDispatcher';
import { withLiveView } from './liveView';
import {
  mcpClaim,
  mcpLinkOff,
  mcpLinkStart,
  mcpRespond,
  mcpStart,
  mcpStop,
  subscribeMcpRequests,
  subscribeMcpStopped,
  type McpCallToolResult,
  type McpRequestEvent,
} from './mcpIpc';

export type McpEndReason = 'stopped' | 'tab-changed' | 'document-closed' | 'error';

export interface McpActivityEntry {
  id: number;
  at: number;
  tool: string;
  ok: boolean;
  message: string;
}

export interface McpSessionState {
  status: 'off' | 'starting' | 'on';
  /** The permanent connection rather than a grant. `docId` is then the tab it currently follows. */
  link: boolean;
  /** What an AI app runs to use the permanent connection. */
  linkCommand: { command: string; args: string[] } | null;
  docId: string | null;
  docName: string | null;
  pendingCanvas: { from: string | null } | null;
  url: string | null;
  token: string | null;
  sessionId: string | null;
  activity: McpActivityEntry[];
  cursorAction: string | null;
  lastEnded: McpEndReason | null;
  /** False when the permanent connection is on without the artist having allowed files. */
  fileAccess?: boolean;
  /** The artist lets agents see and use the pictures in the References panel. */
  references?: boolean;
  error: string | null;
  agentEditsSinceCheckpoint: boolean;
}

const MAX_ACTIVITY = 40;
const LINK_STORAGE_KEY = 'aniframe_keep_agents_connected_v1';
/** A connection turned on before agents could reach files does not carry that permission. */
const FILE_ACCESS_STORAGE_KEY = 'aniframe_agent_file_access_v1';
/** Off until the artist shares the panel, whatever else agents may do. */
const REFERENCES_STORAGE_KEY = 'aniframe_agent_references_v1';

const initialState = (): McpSessionState => ({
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
  references: safeLocalStorageGetItem(REFERENCES_STORAGE_KEY) === '1',
});

export const useMcpSessionStore = createStore<McpSessionState>(initialState);

export interface McpSessionDeps {
  start: typeof mcpStart;
  startLink: typeof mcpLinkStart;
  stop: typeof mcpStop;
  claim: typeof mcpClaim;
  respond: typeof mcpRespond;
  subscribe: typeof subscribeMcpRequests;
  subscribeStopped: typeof subscribeMcpStopped;
  linkOff?: typeof mcpLinkOff;
}

const defaultDeps: McpSessionDeps = {
  start: mcpStart,
  startLink: mcpLinkStart,
  stop: mcpStop,
  claim: mcpClaim,
  respond: mcpRespond,
  subscribe: subscribeMcpRequests,
  subscribeStopped: subscribeMcpStopped,
  linkOff: mcpLinkOff,
};

function firstText(result: McpCallToolResult): string {
  const text = result.content.find((c) => c.type === 'text');
  let raw = text && text.type === 'text' ? text.text : result.isError ? 'Failed' : 'Done';
  if (raw.startsWith('{')) raw = 'Read the canvas state.';
  return raw.length > 140 ? `${raw.slice(0, 137)}...` : raw;
}

export interface CursorBatch {
  requestId: string;
  /** An empty batch cancels the matching request (e.g. native refusal). */
  steps: CursorStep[];
}

export class McpSessionController {
  private cursorListeners = new Set<(batch: CursorBatch) => void>();

  subscribeCursor(listener: (batch: CursorBatch) => void): () => void {
    this.cursorListeners.add(listener);
    return () => this.cursorListeners.delete(listener);
  }

  private adapter: McpEditorAdapter | null = null;
  private unsubscribe: (() => void) | null = null;
  private queue: Promise<void> = Promise.resolve();
  private activitySeq = 0;
  private startToken = 0;
  /** Grows each time access ends, so work already under way can tell. */
  revocations = 0;

  constructor(
    private readonly store = useMcpSessionStore,
    private readonly deps: McpSessionDeps = defaultDeps
  ) {}

  setAdapter(adapter: McpEditorAdapter | null): void {
    this.adapter = adapter;
  }

  getState(): McpSessionState {
    return this.store.getState();
  }

  /** Clears any session an earlier page load left behind in the native server. */
  async resetOnStartup(): Promise<void> {
    try {
      await this.deps.stop();
    } catch {
      // The native side may not offer agent access in this build.
    }
  }

  startNew(): Promise<boolean> {
    return this.start(null, null);
  }

  async start(docId: string | null, docName: string | null): Promise<boolean> {
    const state = this.store.getState();
    if (state.status !== 'off') {
      if (!state.link && state.docId === docId) return state.status === 'on';
      await this.stop('tab-changed');
    }
    const pendingCanvas = docId === null ? { from: this.adapter?.getActiveDocId() ?? null } : null;
    return this.open({ docId, docName, pendingCanvas }, async () => {
      const res = await this.deps.start(docId, buildMcpToolDefinitions(pendingCanvas ? 'new-canvas' : 'document'));
      return { docId: docId ?? res.docId, url: res.url, token: res.token, sessionId: res.sessionId };
    });
  }

  /** Whether the artist asked to keep agents connected. */
  isLinkEnabled(): boolean {
    return safeLocalStorageGetItem(LINK_STORAGE_KEY) === '1';
  }

  /** Turns the permanent connection on or off, now and for every later start. */
  async setLinkEnabled(enabled: boolean): Promise<boolean> {
    if (!enabled) {
      safeLocalStorageSetItem(LINK_STORAGE_KEY, '0', 'agent connection');
      if (this.store.getState().link) await this.stop();
      await this.deps.linkOff?.();
      return true;
    }
    // Turning the switch on, under the text that names files, is the consent.
    safeLocalStorageSetItem(FILE_ACCESS_STORAGE_KEY, '1', 'agent file access');
    const started = await this.startLink(true);
    if (started) safeLocalStorageSetItem(LINK_STORAGE_KEY, '1', 'agent connection');
    return started;
  }

  /** Brings the permanent connection back when the app opens. */
  async restoreLink(): Promise<void> {
    if (this.isLinkEnabled()) await this.startLink();
    else if (safeLocalStorageGetItem(LINK_STORAGE_KEY) === '0') await this.deps.linkOff?.();
  }

  /** For the permanent connection and grants alike. Takes effect at once, for a call already running too. */
  setReferencesAllowed(allowed: boolean): void {
    safeLocalStorageSetItem(REFERENCES_STORAGE_KEY, allowed ? '1' : '0', 'agent references');
    this.store.setState({ references: allowed });
  }

  /** Lets a connection that is already on reach files too. */
  async allowFileAccess(): Promise<void> {
    safeLocalStorageSetItem(FILE_ACCESS_STORAGE_KEY, '1', 'agent file access');
    const { link, agentEditsSinceCheckpoint } = this.store.getState();
    if (!link) return;
    // Started again, so that clients are offered the file tools.
    await this.stop();
    if ((await this.startLink(true)) && agentEditsSinceCheckpoint) this.store.setState({ agentEditsSinceCheckpoint });
  }

  private async startLink(
    fileAccess = safeLocalStorageGetItem(FILE_ACCESS_STORAGE_KEY) === '1'
  ): Promise<boolean> {
    const { status, link } = this.store.getState();
    if (status !== 'off') {
      if (link) return status === 'on';
      await this.stop();
    }
    const docId = this.adapter?.getActiveDocId() ?? null;
    const docName = this.adapter?.getSnapshot()?.name ?? null;
    return this.open({ link: true, docId, docName, fileAccess }, async () => {
      const tools = buildMcpToolDefinitions(fileAccess ? 'link' : 'link-no-files');
      const { sessionId, command, args } = await this.deps.startLink(tools);
      return { sessionId, linkCommand: { command, args } };
    });
  }

  /** Points the permanent connection at the tab the artist is in, or at none on Home. */
  followDocument(docId: string | null, docName: string | null): void {
    const state = this.store.getState();
    if (!state.link || state.status === 'off') return;
    if (state.docId === docId && state.docName === docName) return;
    const sameDocument = state.docId === docId;
    this.store.setState({
      docId,
      docName,
      agentEditsSinceCheckpoint: sameDocument && state.agentEditsSinceCheckpoint,
    });
  }

  private async open(
    initial: Partial<McpSessionState>,
    launch: () => Promise<Partial<McpSessionState> & { sessionId: string }>
  ): Promise<boolean> {
    const attempt = ++this.startToken;
    this.store.setState({ ...initialState(), status: 'starting', ...initial });
    try {
      this.ensureSubscribed();
      const started = await launch();
      if (attempt !== this.startToken) {
        // Stopped or replaced while starting: shut the new session straight away.
        void this.deps.stop(started.sessionId).catch(() => {});
        return false;
      }
      this.store.setState({ ...started, status: 'on' });
      return true;
    } catch (err) {
      if (attempt !== this.startToken) return false;
      this.dropSubscription();
      this.store.setState({
        ...initialState(),
        lastEnded: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async stop(reason: McpEndReason = 'stopped'): Promise<void> {
    const { sessionId, status } = this.store.getState();
    if (status === 'off') return;
    this.startToken++;
    this.revocations++;
    this.dropSubscription();
    this.store.setState({
      ...initialState(),
      activity: this.store.getState().activity,
      lastEnded: reason,
    });
    if (sessionId) {
      try {
        await this.deps.stop(sessionId);
      } catch {
        // The session is already gone on the native side.
      }
    }
  }

  /** Capture the old document before stop clears the grant. Recovery must not delay revocation. */
  async stopAndCheckpoint(checkpoint: (docId: string) => Promise<unknown>): Promise<void> {
    const { docId, agentEditsSinceCheckpoint } = this.store.getState();
    const stopped = this.stop();
    if (docId && agentEditsSinceCheckpoint) {
      try {
        await checkpoint(docId);
      } catch (err) {
        console.warn('[MCP] Could not checkpoint agent edits after stopping access:', err);
      }
    }
    await stopped;
  }

  markCheckpointed(): void {
    this.store.setState({ agentEditsSinceCheckpoint: false });
  }

  private ensureSubscribed(): void {
    if (this.unsubscribe) return;
    const offRequests = this.deps.subscribe((ev) => this.enqueue(ev));
    const offStopped = this.deps.subscribeStopped((ev) => this.handleNativeStop(ev.sessionId, ev.reason));
    this.unsubscribe = () => {
      offRequests();
      offStopped();
    };
  }

  /** Native code ended the session (document closed, window gone): reflect it in the panel. */
  handleNativeStop(sessionId: string, reason: string): void {
    const state = this.store.getState();
    if (state.status === 'off' || state.sessionId !== sessionId) return;
    const lower = String(reason).toLowerCase();
    const ended: McpEndReason = lower.includes('clos')
      ? 'document-closed'
      : lower.includes('switch') || lower.includes('tab')
        ? 'tab-changed'
        : 'stopped';
    this.startToken++;
    this.revocations++;
    this.dropSubscription();
    this.store.setState({ ...initialState(), activity: state.activity, lastEnded: ended });
  }

  private dropSubscription(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private enqueue(ev: McpRequestEvent): void {
    // One call at a time, in arrival order.
    const tab = this.store.getState().link ? (this.adapter?.getActiveDocId() ?? null) : null;
    this.queue = this.queue.then(() => this.handle(ev, tab)).catch(() => {});
  }

  private async openCanvas(
    ev: McpRequestEvent,
    adapter: McpEditorAdapter,
    busy: string | null
  ): Promise<McpCallToolResult> {
    const refuse = (text: string): McpCallToolResult => ({ content: [{ type: 'text', text }], isError: true });
    const { link, pendingCanvas } = this.getState();
    // The permanent connection may open a canvas at any time; a grant opens the one it reserved.
    const pending = link ? { from: adapter.getActiveDocId() } : pendingCanvas;
    if (!pending) return refuse('This grant already has a canvas. Read canvas_state.');
    if (ev.name === 'canvas_state') {
      const invalid = validateAgainstSchema(ev.arguments, getToolSchema('canvas_state')!);
      if (invalid) return refuse(invalid);
      const existing = link && this.getState().fileAccess !== false
        ? ' To continue existing work, use document_list and document_open.'
        : '';
      const info = { needsCanvas: true, next: `Call canvas_new: drawing for a still, animation for keyframes or motion.${existing}` };
      return { content: [{ type: 'text', text: JSON.stringify(info) }], structuredContent: info };
    }
    if (ev.name !== 'canvas_new') return refuse('No canvas shared yet. Use canvas_new first.');
    const docId = link ? `doc-agent-${crypto.randomUUID()}` : ev.docId;
    const open = async (args: unknown) => {
      const options = parseCanvasOptions(args);
      if (typeof options === 'string') return refuse(options);
      if (busy) return refuse(busy);
      if (adapter.getActiveDocId() !== pending.from) {
        return refuse('The active tab changed. Ask the artist to allow access again.');
      }
      // Consume before creating the tab: a timeout or failed launch must never create a second one.
      if (!link) this.store.setState({ pendingCanvas: null, docName: options.name });
      try {
        await adapter.createCanvas(docId, options);
        if (this.getState().sessionId !== ev.sessionId) return refuse('Agent access has ended.');
        return await dispatchMcpTool({ ...ev, docId }, 'canvas_state', {}, adapter);
      } catch {
        if (link) return refuse('Could not open the canvas. Call canvas_state to see which tab is open now.');
        if (this.getState().sessionId === ev.sessionId) await this.stop('error');
        return refuse('Could not initialize the canvas. Check Aniframe and start a new grant.');
      }
    };
    const isRevoked = () => {
      const now = this.getState();
      return now.sessionId !== ev.sessionId || now.status !== 'on';
    };
    return withLiveView({ ctx: { ...ev, docId }, tool: ev.name, input: ev.arguments, adapter, options: { isRevoked } }, open);
  }

  /** Exposed for tests. */
  async handle(ev: McpRequestEvent, arrivedIn: string | null = null): Promise<void> {
    const state = this.store.getState();
    if (state.status !== 'on' || !state.sessionId || ev.sessionId !== state.sessionId) return;
    if (typeof ev.requestId !== 'string' || !ev.requestId) return;

    // Claim after checking the native pen, so a timeout during that check cannot open a late tab.
    let busy: string | null = null;
    if (ev.name === 'canvas_new' && (state.pendingCanvas || state.link) && this.adapter) {
      busy = await this.adapter.getBusyReason(true).catch(() => 'Cannot verify that the editor is ready.');
    }
    // A request that expired in the native server must not do late work.
    let claimed = false;
    try {
      claimed = await this.deps.claim(ev.sessionId, ev.requestId);
    } catch {
      claimed = false;
    }
    if (!claimed) return;

    let result: McpCallToolResult;
    const current = this.store.getState();
    // The permanent connection works in whichever tab is open when the call runs. Revisions are
    // tied to a document, so an edit meant for the previous tab is refused as stale.
    const docId = current.link ? (this.adapter?.getActiveDocId() ?? null) : current.docId;
    const needsCanvas = current.link ? docId === null : current.pendingCanvas !== null;
    const worksWithoutCanvas = ev.name === 'aniframe_guide' || (current.link && MCP_APP_TOOLS.has(ev.name));
    if (current.sessionId === ev.sessionId && (current.link || docId === ev.docId) && getToolSchema(ev.name)) {
      // Non-spatial tools have no pointer path. Show their name, never their arguments.
      this.store.setState({ cursorAction: ev.name });
    }
    if (current.sessionId !== ev.sessionId || current.status !== 'on') {
      result = { content: [{ type: 'text', text: 'Agent access has ended.' }], isError: true };
    } else if (!current.link && ev.docId !== docId) {
      result = {
        content: [{ type: 'text', text: 'This session is only allowed to use the document it was opened for.' }],
        isError: true,
      };
    } else if (!this.adapter) {
      result = { content: [{ type: 'text', text: 'The editor is not ready.' }], isError: true };
    } else if (
      // Writes carry a revision; anything else must not act on a tab the client never asked about.
      arrivedIn !== null && arrivedIn !== docId && !worksWithoutCanvas &&
      !MCP_WRITE_TOOLS.has(ev.name) && ev.name !== 'canvas_state' && ev.name !== 'canvas_new'
    ) {
      result = {
        content: [{ type: 'text', text: 'The open tab changed while this call was waiting. Read canvas_state, then call again.' }],
        isError: true,
      };
    } else if (ev.name === 'canvas_new' || (needsCanvas && !worksWithoutCanvas)) {
      result = await this.openCanvas(ev, this.adapter, busy);
    } else {
      // Ephemeral only: never retain geometry, credentials or previews in the activity log.
      const onCursor = (steps: CursorStep[]) => {
        if (this.store.getState().sessionId !== ev.sessionId) return;
        for (const listener of this.cursorListeners) {
          try {
            listener({ requestId: ev.requestId, steps });
          } catch (err) {
            // An overlay failure must not change whether a drawing command succeeds.
            console.warn('[MCP] Cursor update failed', err);
          }
        }
      };
      const { store } = this;
      result = await dispatchMcpTool(
        { sessionId: ev.sessionId, requestId: ev.requestId, docId: docId ?? ev.docId, clientId: ev.clientId },
        ev.name,
        ev.arguments,
        this.adapter,
        {
          link: current.link && current.fileAccess !== false,
          noFileConsent: current.link && current.fileAccess === false,
          // A getter, so a running call sees the artist stop sharing.
          get references() {
            return store.getState().references === true;
          },
          isRevoked: () => {
            const now = this.store.getState();
            return now.sessionId !== ev.sessionId || now.status !== 'on';
          },
          onCursor,
          onAgentEdit: () => {
            if (this.store.getState().sessionId === ev.sessionId) {
              this.store.setState({ agentEditsSinceCheckpoint: true });
            }
          },
        }
      );
      if (result.isError || result.structuredContent?.modified === false) onCursor([]);
    }

    if (this.getState().sessionId === ev.sessionId) {
      this.record(typeof ev.name === 'string' ? ev.name.slice(0, 40) : '?', !result.isError, firstText(result));
    }
    try {
      await this.deps.respond(ev.sessionId, ev.requestId, result);
    } catch {
      // The request timed out or the session closed; the client sees that from the server.
    }
  }

  private record(tool: string, ok: boolean, message: string): void {
    const entry: McpActivityEntry = { id: ++this.activitySeq, at: Date.now(), tool, ok, message };
    const activity = [entry, ...this.store.getState().activity].slice(0, MAX_ACTIVITY);
    this.store.setState({ activity, cursorAction: null });
  }
}

export const mcpSession = new McpSessionController();
