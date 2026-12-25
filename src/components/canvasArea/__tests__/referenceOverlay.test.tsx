import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { useDocumentStore } from '../../../stores/useDocumentStore';
import { useReferenceOverlayStore } from '../../../stores/useReferenceOverlayStore';
import { ReferenceOverlay } from '../ReferenceOverlay';

const image = { width: 1, height: 1, rgba: new Uint8ClampedArray(4) };
const guide = { image, x: 0, y: 0, width: 4, height: 4, opacity: 0.5, visible: true };
const tab = (id: string) => ({ id, name: id }) as never;
const overlay = () =>
  renderToStaticMarkup(
    React.createElement(ReferenceOverlay, {
      canvasProps: { dimensions: { width: 4, height: 4 } },
      livePan: { x: 0, y: 0 }, liveZoom: 1, liveRotation: 0, liveFlipX: false, liveFlipY: false,
    } as never)
  );

beforeEach(() => {
  useDocumentStore.setState({ documents: [tab('a'), tab('b')], activeDocumentId: 'a' });
  useReferenceOverlayStore.getState().set('a', guide);
});

describe('tracing guide', () => {
  it('can be hidden, shown again and removed by hand, and takes no pointer input', () => {
    const shown = overlay();
    expect(shown).toContain('data-testid="tracing-guide"');
    expect(shown).toContain('pointer-events-none');
    expect(shown).toContain('Hide tracing guide');
    expect(shown).toContain('Remove tracing guide');

    useReferenceOverlayStore.getState().set('a', { ...guide, visible: false });
    const hidden = overlay();
    expect(hidden).not.toContain('data-testid="tracing-guide"');
    expect(hidden).toContain('Show tracing guide');
    expect(hidden).toContain('Remove tracing guide');
  });

  it('stays with its own tab and goes when the tab is closed', () => {
    useDocumentStore.setState({ activeDocumentId: 'b' });
    expect(overlay()).toBe('');
    useDocumentStore.setState({ documents: [tab('b')] });
    expect(useReferenceOverlayStore.getState().guides.a).toBeUndefined();
  });
});
