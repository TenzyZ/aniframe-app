import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AboutModal } from '../AboutModal';
import { COMMUNITY_LINKS } from '../SocialIcons';
import { WelcomeScreen } from '../WelcomeScreen';
import { uiStoreActions } from '../../stores';
import { DEFAULT_APPEARANCE_CONFIG } from '../../types/appearance';
import {
  GITHUB_ISSUES_URL,
  GITHUB_REPO_URL,
  INK_STUDIO_URL,
} from '../../utils/externalLinks';

const mockOpenExternalUrl = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);

vi.mock('../../utils/externalLinks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/externalLinks')>();
  return {
    ...actual,
    openExternalUrl: (...args: unknown[]) => mockOpenExternalUrl(...args),
  };
});

vi.mock('../../utils/recentDocumentsManager', () => ({
  loadRecentDocuments: vi.fn().mockResolvedValue([]),
  toggleStarDocument: vi.fn(),
  removeRecentDocument: vi.fn(),
  permanentlyDeleteDocument: vi.fn(),
  formatFileSize: (bytes: number) => `${Math.round(bytes / 1024)} KB`,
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

describe('Community & Social Links across surfaces and styles', () => {
  let doc: MiniDoc;
  let container: MiniEl;
  let root: Root | null = null;
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  const origHTMLIFrameElement = (globalThis as Record<string, unknown>).HTMLIFrameElement;
  const origNode = (globalThis as Record<string, unknown>).Node;
  const origElement = (globalThis as Record<string, unknown>).Element;
  const origAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  beforeEach(() => {
    doc = new MiniDoc();
    container = doc.createElement('div');
    doc.body.appendChild(container);
    const winTarget = new EventTarget();
    class HTMLIFrameElementShim extends MiniEl {}
    const mockWindow = {
      document: doc,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      HTMLElement: MiniEl,
      HTMLIFrameElement: HTMLIFrameElementShim,
      Node: MiniEl,
      Element: MiniEl,
    };
    doc.defaultView = mockWindow;
    const g = globalThis as Record<string, unknown>;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = mockWindow;
    g.HTMLElement = MiniEl;
    g.HTMLIFrameElement = HTMLIFrameElementShim;
    g.Node = MiniEl;
    g.Element = MiniEl;
    mockOpenExternalUrl.mockClear();
    uiStoreActions.updateAppearance(DEFAULT_APPEARANCE_CONFIG, { persist: false });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    const g = globalThis as Record<string, unknown>;
    g.document = origDoc;
    g.window = origWin;
    g.HTMLElement = origHTMLElement;
    g.HTMLIFrameElement = origHTMLIFrameElement;
    g.Node = origNode;
    g.Element = origElement;
    g.IS_REACT_ACT_ENVIRONMENT = origAct;
  });

  it('links only to the Aniframe repository', () => {
    expect(COMMUNITY_LINKS.map((l) => l.id)).toEqual(['github']);
    expect(COMMUNITY_LINKS[0].url).toBe(GITHUB_REPO_URL);
    expect(GITHUB_REPO_URL).toContain('/aniframe');
  });

  it('WelcomeScreen links to GitHub and the issue tracker in every chrome style', async () => {
    root = createRoot(container as unknown as HTMLElement);

    for (const chromeStyle of ['flat', 'hairline', 'islands'] as const) {
      await act(async () => {
        uiStoreActions.updateAppearance({ chromeStyle }, { persist: false });
        root!.render(
          <WelcomeScreen
            userName="Mika"
            onNewDocument={vi.fn()}
            onOpenFile={vi.fn()}
            showToast={vi.fn()}
          />
        );
        await Promise.resolve();
      });

      const footer = byTestId(container, 'welcome-community-footer');
      expect(footer?.getAttribute('data-chrome-style')).toBe(chromeStyle);
      expect(byTestId(container, 'welcome-footer-github')?.getAttribute('href')).toBe(GITHUB_REPO_URL);
      expect(byTestId(container, 'welcome-footer-issues')?.getAttribute('href')).toBe(GITHUB_ISSUES_URL);
    }

    act(() => {
      byTestId(container, 'welcome-footer-github')!.click();
      byTestId(container, 'welcome-footer-issues')!.click();
    });
    expect(mockOpenExternalUrl).toHaveBeenNthCalledWith(1, GITHUB_REPO_URL);
    expect(mockOpenExternalUrl).toHaveBeenNthCalledWith(2, GITHUB_ISSUES_URL);
  });

  it('AboutModal links to GitHub and credits Ink Studio', () => {
    root = createRoot(container as unknown as HTMLElement);

    for (const chromeStyle of ['flat', 'hairline', 'islands'] as const) {
      act(() => {
        uiStoreActions.updateAppearance({ chromeStyle }, { persist: false });
        root!.render(<AboutModal isOpen onClose={vi.fn()} />);
      });

      expect(byTestId(container, 'about-modal')?.getAttribute('data-chrome-style')).toBe(chromeStyle);
      const githubBtn = byTestId(container, 'about-link-github');
      expect(githubBtn?.getAttribute('href')).toBe(GITHUB_REPO_URL);
      expect(byTestId(container, 'about-link-issues')?.getAttribute('href')).toBe(GITHUB_ISSUES_URL);
      expect(githubBtn?.className).toContain(chromeStyle === 'islands' ? 'rounded-ui-md' : 'rounded-ui-sm');
      // The GPL requires keeping this credit.
      expect(byTestId(container, 'about-based-on')?.textContent).toContain('Ink Studio, © 2026 Sora');
    }

    act(() => {
      byTestId(container, 'about-link-github')!.click();
      byTestId(container, 'about-based-on')!.click();
    });
    expect(mockOpenExternalUrl).toHaveBeenCalledWith(GITHUB_REPO_URL);
    expect(mockOpenExternalUrl).toHaveBeenCalledWith(INK_STUDIO_URL);
  });
});
