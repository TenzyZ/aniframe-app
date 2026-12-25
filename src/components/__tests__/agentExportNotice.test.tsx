import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentExportProgress } from '../AgentExportNotice';

describe('the notice of an agent export', () => {
  it('shows how far it is, with a Cancel button the keyboard reaches', () => {
    const html = renderToStaticMarkup(React.createElement(AgentExportProgress, { done: 3, total: 24, cancel: async () => {} }));
    expect(html).toContain('3 / 24');
    expect(html).toMatch(/<button type="button"[^>]*>Cancel export<\/button>/);
  });
});
