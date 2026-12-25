import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { McpClientStatus } from '../../services/mcp/mcpClients';
import type { McpSessionState } from '../../services/mcp/mcpSession';
import { AgentAccessPanel, AiAppList, linkSetups, type AiAppListProps } from '../AgentAccessControl';

const linkCommand = { command: 'C:\\Apps\\Aniframe\\aniframe.exe', args: ['--mcp'] };

const apps: McpClientStatus[] = [
  { id: 'devin', name: 'Devin', installed: true, state: 'missing' },
  { id: 'claude', name: 'Claude Code', installed: true, state: 'outdated' },
  { id: 'codex', name: 'Codex', installed: true, state: 'connected' },
];

function list(props: Partial<AiAppListProps> = {}) {
  return renderToStaticMarkup(
    React.createElement(AiAppList, {
      apps, connecting: null, failed: null, connected: null, onConnect() {}, ...props,
    }),
  );
}

/** The markup of one app's row. */
const row = (html: string, id: string) =>
  html.split(`data-testid="agent-app-${id}"`)[1].split('</li>')[0];

function panel(state: Partial<McpSessionState>) {
  const off: McpSessionState = {
    status: 'off', link: false, linkCommand: null, docId: null, docName: null, pendingCanvas: null,
    url: null, token: null, sessionId: null, activity: [], cursorAction: null, lastEnded: null,
    error: null, agentEditsSinceCheckpoint: false,
  };
  return renderToStaticMarkup(
    React.createElement(AgentAccessPanel, {
      state: { ...off, ...state }, activeDocName: 'Walk cycle',
      onStart() {}, onStop() {}, onClose() {}, onKeepConnected() {},
    }),
  );
}

describe('AI app list', () => {
  it('offers Connect, Update or a quiet Connected label', () => {
    const html = list();
    expect(row(html, 'devin')).toMatch(/<button[^>]*>Connect<\/button>/);
    expect(row(html, 'claude')).toMatch(/<button[^>]*>Update<\/button>/);
    expect(row(html, 'codex')).toContain('Connected');
    expect(row(html, 'codex')).not.toContain('<button');
    expect(html).toContain('Your AI apps');
    expect(html).not.toContain('Start a new chat');
  });

  it('leaves out apps that are not installed', () => {
    const html = list({ apps: [apps[0], { ...apps[1], installed: false }] });
    expect(html).not.toContain('Claude Code');
    expect(list({ apps: apps.map((app) => ({ ...app, installed: false })) })).toBe('');
  });

  it('shows progress and lets only one app be set up at a time', () => {
    const html = list({ connecting: 'devin' });
    expect(row(html, 'devin')).toContain('Connecting...');
    expect(row(html, 'claude')).toContain('disabled=""');
  });

  it('shows a failure in its row and keeps the button', () => {
    const html = list({ failed: { id: 'devin', error: 'Error: access denied' } });
    expect(row(html, 'devin')).toContain('role="alert"');
    expect(row(html, 'devin')).toContain('Could not connect: Error: access denied');
    expect(row(html, 'devin')).toContain('<button');
    expect(row(html, 'claude')).not.toContain('role="alert"');
  });

  it('says to start a new chat after connecting', () => {
    expect(list({ connected: 'codex' })).toContain('Start a new chat in Codex to use it.');
  });
});

describe('sharing the References panel', () => {
  it('says where the pictures go, off by default, on the panel in every state', () => {
    const toggle = (html: string) => html.split('data-testid="agent-share-references"')[0].split('<').pop()! +
      html.split('data-testid="agent-share-references"')[1].split('>')[0];
    for (const state of [{}, { status: 'on' as const, link: true }, { status: 'on' as const, url: 'u', token: 't' }]) {
      const html = panel(state);
      expect(html).toContain('Share References with agents');
      expect(html).toContain('provider');
      expect(toggle(html)).toContain('aria-checked="false"');
    }
    expect(toggle(panel({ references: true }))).toContain('aria-checked="true"');
  });
});

describe('manual setup', () => {
  it('is collapsed and includes Devin', () => {
    const html = panel({ status: 'on', link: true, linkCommand, sessionId: 's' });
    expect(html).toContain('<details');
    expect(html).not.toContain('<details open');
    expect(html).toContain('Set up another app by hand');
    expect(html).toContain('Copy for Devin');
    expect(html).toContain('agent-link-command');
    expect(linkSetups(linkCommand).devin).toBe(
      'devin mcp add --scope user aniframe "--" "C:\\Apps\\Aniframe\\aniframe.exe" --mcp',
    );
  });

  it('says that one-time HTTP access is temporary', () => {
    const html = panel({
      status: 'on', docId: 'doc-1', url: 'http://127.0.0.1:4321/mcp', token: 'secret', sessionId: 's',
    });
    expect(html).toContain('stops working when access ends');
    expect(html).toContain('Keep agents connected');
  });
});
