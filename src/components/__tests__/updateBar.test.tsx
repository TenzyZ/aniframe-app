import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadEvent } from '@tauri-apps/plugin-updater';
import { WelcomeScreen } from '../WelcomeScreen';
import { updaterService } from '../../services/updaterService';
import { useDocumentStore } from '../../stores/useDocumentStore';
import { useUpdaterStore } from '../../stores/useUpdaterStore';
import type { DocumentTab } from '../../types/editor';

const mockCheck = vi.fn();
const mockDownload = vi.fn();

vi.mock('@tauri-apps/plugin-updater', () => ({ check: () => mockCheck() }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn().mockResolvedValue('1.0.0') }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(true) }));
vi.mock('../../utils/recentDocumentsManager', () => ({
  loadRecentDocuments: vi.fn().mockResolvedValue([]),
  toggleStarDocument: vi.fn(),
  removeRecentDocument: vi.fn(),
  permanentlyDeleteDocument: vi.fn(),
  formatFileSize: (bytes: number) => `${bytes} B`,
}));

class MiniText {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniComment {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniStyle {
  private map = new Map<string, string>();
  [key: string]: unknown;
  setProperty(k: string, v: string) {
    this.map.set(k, String(v));
    this[k] = String(v);
  }
  getPropertyValue(k: string): string {
    return this.map.get(k) ?? (typeof this[k] === 'string' ? (this[k] as string) : '');
  }
  removeProperty(k: string) {
    this.map.delete(k);
    delete this[k];
  }
}

class MiniEl extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style = new MiniStyle();
  className = '';
  disabled = false;
  type = '';
  checked = false;
  attrs = new Map<string, string>();

  constructor(
    tag: string,
    public ownerDocument: MiniDoc
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get children(): MiniEl[] {
    return this.childNodes.filter((n): n is MiniEl => n instanceof MiniEl);
  }

  get textContent(): string {
    return this.childNodes
      .map((n) => (n instanceof MiniText ? n.nodeValue : n instanceof MiniEl ? n.textContent : ''))
      .join('');
  }

  set textContent(v: string) {
    this.childNodes = v ? [new MiniText(v, this.ownerDocument)] : [];
  }

  appendChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    child: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name: string, value: string) {
    const val = String(value);
    this.attrs.set(name, val);
    if (name === 'class') this.className = val;
  }

  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || this.attrs.get('class') || null;
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
    if (name === 'class') this.className = '';
  }

  override dispatchEvent(event: Event): boolean {
    if (!event.target) {
      Object.defineProperty(event, 'target', { value: this, configurable: true });
    }
    let cur: MiniEl | null = this;
    while (cur) {
      Object.defineProperty(event, 'currentTarget', { value: cur, configurable: true });
      EventTarget.prototype.dispatchEvent.call(cur, event);
      if (!event.bubbles || event.cancelBubble) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }

  click() {
    const ev = new Event('click', { bubbles: true, cancelable: true });
    this.dispatchEvent(ev);
  }
}

class MiniDoc extends EventTarget {
  nodeType = 9;
  defaultView: unknown = globalThis;
  documentElement: MiniEl;
  head: MiniEl;
  body: MiniEl;
  activeElement: MiniEl | null = null;

  constructor() {
    super();
    this.documentElement = new MiniEl('html', this);
    this.head = new MiniEl('head', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tag: string) {
    return new MiniEl(tag, this);
  }

  createElementNS(_ns: string, tag: string) {
    return new MiniEl(tag, this);
  }

  createTextNode(text: string) {
    return new MiniText(text, this);
  }

  createComment(text: string) {
    return new MiniComment(text, this);
  }
}

function walk(node: MiniEl, predicate: (el: MiniEl) => boolean, out: MiniEl[] = []): MiniEl[] {
  if (predicate(node)) out.push(node);
  for (const child of node.childNodes) {
    if (child instanceof MiniEl) walk(child, predicate, out);
  }
  return out;
}

function byTestId(root: MiniEl, id: string): MiniEl | null {
  return walk(root, (el) => el.getAttribute('data-testid') === id)[0] ?? null;
}

describe('Home screen update bar', () => {
  let doc: MiniDoc;
  let container: MiniEl;
  let root: Root | null = null;
  const g = globalThis as Record<string, unknown>;
  const names = ['document', 'window', 'HTMLElement', 'HTMLIFrameElement', 'Node', 'Element', 'IS_REACT_ACT_ENVIRONMENT'];
  const originals = names.map((name) => g[name]);

  const render = async (hasActiveCollabSession = false) => {
    await act(async () => {
      root!.render(
        <WelcomeScreen
          userName="Mika"
          onNewDocument={vi.fn()}
          onOpenFile={vi.fn()}
          showToast={vi.fn()}
          hasActiveCollabSession={hasActiveCollabSession}
        />
      );
    });
  };
  const bar = () => byTestId(container, 'welcome-update-bar');
  const button = () => byTestId(container, 'welcome-update-btn')!;
  const findUpdate = async () => {
    await act(async () => {
      await updaterService.checkForUpdates({ silent: true });
    });
  };
  const press = async () => {
    await act(async () => {
      button().click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };

  beforeEach(async () => {
    doc = new MiniDoc();
    container = doc.createElement('div');
    doc.body.appendChild(container);
    const winTarget = new EventTarget();
    class HTMLIFrameElementShim extends MiniEl {}
    const mockWindow = {
      __TAURI_INTERNALS__: {},
      document: doc,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
      HTMLElement: MiniEl,
      HTMLIFrameElement: HTMLIFrameElementShim,
      Node: MiniEl,
      Element: MiniEl,
    };
    doc.defaultView = mockWindow;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = mockWindow;
    g.HTMLElement = MiniEl;
    g.HTMLIFrameElement = HTMLIFrameElementShim;
    g.Node = MiniEl;
    g.Element = MiniEl;

    await updaterService.resetUpdaterService();
    useDocumentStore.setState({ documents: [] });
    mockDownload.mockReset();
    mockDownload.mockResolvedValue(undefined);
    mockCheck.mockReset();
    mockCheck.mockImplementation(async () => ({
      version: '1.1.0',
      currentVersion: '1.0.0',
      downloadAndInstall: mockDownload,
      close: async () => {},
    }));
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(async () => {
    act(() => {
      root?.unmount();
    });
    root = null;
    await updaterService.resetUpdaterService();
    names.forEach((name, i) => {
      g[name] = originals[i];
    });
  });

  it('is absent with no update and on the web', async () => {
    await render();
    expect(bar()).toBeNull();

    await findUpdate();
    expect(bar()).not.toBeNull();

    delete (g.window as Record<string, unknown>).__TAURI_INTERNALS__;
    act(() => {
      root!.unmount();
    });
    root = createRoot(container as unknown as HTMLElement);
    await render();
    expect(bar()).toBeNull();
  });

  it('shows an available version even after the toast was dismissed', async () => {
    await render();
    await findUpdate();
    await act(async () => {
      updaterService.skipAvailableVersion();
    });

    expect(bar()?.getAttribute('role')).toBe('status');
    expect(bar()?.textContent).toContain('Aniframe v1.1.0 is ready');
    expect(button().textContent).toBe('Download update');
  });

  it('opens the window and downloads at once when nothing is unsaved', async () => {
    await render();
    await findUpdate();
    await press();

    expect(useUpdaterStore.getState().isModalOpen).toBe(true);
    expect(mockDownload).toHaveBeenCalledTimes(1);
  });

  it('only opens the window with unsaved work or an active session', async () => {
    await render();
    await findUpdate();
    useDocumentStore.setState({ documents: [{ id: 'a', isDirty: true } as DocumentTab] });
    await press();

    useDocumentStore.setState({ documents: [] });
    await render(true);
    await press();

    expect(useUpdaterStore.getState().isModalOpen).toBe(true);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('shows progress with a disabled button, then the installing state', async () => {
    await render();
    await findUpdate();
    let report!: (event: DownloadEvent) => void;
    let finish!: () => void;
    mockDownload.mockImplementation((onEvent: (event: DownloadEvent) => void) => {
      report = onEvent;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await press();
    await act(async () => {
      report({ event: 'Started', data: { contentLength: 100 } });
      report({ event: 'Progress', data: { chunkLength: 40 } });
    });

    expect(bar()?.textContent).toContain('Downloading update... 40%');
    expect(button().getAttribute('disabled')).not.toBeNull();

    await act(async () => {
      finish();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(bar()?.textContent).toContain('Installing update & restarting...');
  });

  it('recovers from a failed download with a fresh check', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockDownload.mockRejectedValueOnce(new Error('connection reset'));
    await render();
    await findUpdate();
    await press();

    expect(bar()?.textContent).toContain('Update failed: connection reset');
    expect(button().textContent).toBe('Try again');

    await press();
    expect(mockCheck).toHaveBeenCalledTimes(2);
    expect(mockDownload).toHaveBeenCalledTimes(2);
    expect(useUpdaterStore.getState().status).toBe('ready');
    warn.mockRestore();
  });
});
