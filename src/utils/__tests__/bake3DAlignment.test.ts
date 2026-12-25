import { describe, it, expect, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { configureSafeBakeRendererSize } from '../../services/bake3DService';
import { getActiveCssZoom } from '../interfaceScale';
import { screenToCanvas } from '../canvasUtils';

describe('3D Bake Alignment & DrawingBuffer Safety', () => {
  it('scales B4 600 DPI (4961x7016) proactively within safe pixel area while preserving exact aspect ratio', () => {
    const sizes: Array<[number, number]> = [];
    const mockGl = {
      MAX_RENDERBUFFER_SIZE: 0x84e8,
      MAX_VIEWPORT_DIMS: 0x0d3a,
      drawingBufferWidth: 0,
      drawingBufferHeight: 0,
      getParameter: (p: number) => {
        if (p === 0x84e8) return 16384;
        if (p === 0x0d3a) return [16384, 16384];
        return 0;
      },
    };
    const mockRenderer = {
      capabilities: { maxTextureSize: 16384 },
      getContext: () => mockGl,
      setPixelRatio: vi.fn(),
      setSize: vi.fn((w: number, h: number) => {
        sizes.push([w, h]);
        mockGl.drawingBufferWidth = w;
        mockGl.drawingBufferHeight = h;
      }),
      setViewport: vi.fn(),
    } as unknown as THREE.WebGLRenderer;

    const { renderWidth, renderHeight } = configureSafeBakeRendererSize(mockRenderer, 4961, 7016);

    expect(renderWidth * renderHeight).toBeLessThanOrEqual(16 * 1024 * 1024 + 10000);
    expect(renderWidth).toBe(mockGl.drawingBufferWidth);
    expect(renderHeight).toBe(mockGl.drawingBufferHeight);
    expect(renderWidth / renderHeight).toBeCloseTo(4961 / 7016, 3);
    expect(sizes.length).toBeGreaterThanOrEqual(1);
  });

  it('refits renderer size when browser silently clamps gl.drawingBufferWidth/Height below requested canvas size', () => {
    const CLAMP_W = 2400;
    const CLAMP_H = 2400;
    const mockGl = {
      MAX_RENDERBUFFER_SIZE: 0x84e8,
      MAX_VIEWPORT_DIMS: 0x0d3a,
      drawingBufferWidth: 0,
      drawingBufferHeight: 0,
      getParameter: (p: number) => {
        if (p === 0x84e8) return 16384;
        if (p === 0x0d3a) return [16384, 16384];
        return 0;
      },
    };
    const mockRenderer = {
      capabilities: { maxTextureSize: 16384 },
      getContext: () => mockGl,
      setPixelRatio: vi.fn(),
      setSize: vi.fn((w: number, h: number) => {
        // Simulate Chromium silently clamping drawingBuffer below requested w x h
        mockGl.drawingBufferWidth = Math.min(w, CLAMP_W);
        mockGl.drawingBufferHeight = Math.min(h, CLAMP_H);
      }),
      setViewport: vi.fn(),
    } as unknown as THREE.WebGLRenderer;

    const { renderWidth, renderHeight } = configureSafeBakeRendererSize(mockRenderer, 3000, 4000);

    // Must refit to exact 3:4 aspect ratio inside 2400x2400 -> 1800x2400
    expect(renderWidth).toBe(1800);
    expect(renderHeight).toBe(2400);
    expect(mockGl.drawingBufferWidth).toBe(renderWidth);
    expect(mockGl.drawingBufferHeight).toBe(renderHeight);
    expect(renderWidth / renderHeight).toBeCloseTo(3000 / 4000, 4);
  });

  it('respects MAX_RENDERBUFFER_SIZE and MAX_VIEWPORT_DIMS smaller than maxTextureSize', () => {
    const mockGl = {
      MAX_RENDERBUFFER_SIZE: 0x84e8,
      MAX_VIEWPORT_DIMS: 0x0d3a,
      drawingBufferWidth: 0,
      drawingBufferHeight: 0,
      getParameter: (p: number) => {
        if (p === 0x84e8) return 4096;
        if (p === 0x0d3a) return [2048, 2048];
        return 0;
      },
    };
    const mockRenderer = {
      capabilities: { maxTextureSize: 16384 },
      getContext: () => mockGl,
      setPixelRatio: vi.fn(),
      setSize: vi.fn((w: number, h: number) => {
        mockGl.drawingBufferWidth = w;
        mockGl.drawingBufferHeight = h;
      }),
      setViewport: vi.fn(),
    } as unknown as THREE.WebGLRenderer;

    const { renderWidth, renderHeight } = configureSafeBakeRendererSize(mockRenderer, 4000, 2000);

    expect(renderWidth).toBe(2048);
    expect(renderHeight).toBe(1024);
  });
});

describe('CSS Interface Scale Coordinate Alignment', () => {
  const prevDoc = (globalThis as any).document;

  afterEach(() => {
    (globalThis as any).document = prevDoc;
  });

  it('accounts for active root CSS zoom in getActiveCssZoom and screenToCanvas', () => {
    (globalThis as any).document = {
      documentElement: {
        style: { zoom: '1.25' },
      },
    };

    expect(getActiveCssZoom()).toBe(1.25);

    // Viewport local CSS size = 400x400, pan = (200, 200) center, zoom = 0.5, doc = 1000x1000.
    // Under CSS zoom = 1.25, visual viewport rect is 500x500 starting at (100, 50),
    // so the visual center of the viewport is (100 + 250, 50 + 250) = (350, 300).
    const vpRect = { left: 100, top: 50, width: 500, height: 500 } as DOMRect;
    const centerPt = screenToCanvas(
      350,
      300,
      vpRect,
      { x: 200, y: 200 },
      0.5,
      0,
      { width: 1000, height: 1000 }
    );
    expect(centerPt.x).toBeCloseTo(500, 4);
    expect(centerPt.y).toBeCloseTo(500, 4);

    // Resetting CSS zoom back to '' restores 1.0 identity mapping
    (globalThis as any).document.documentElement.style.zoom = '';
    expect(getActiveCssZoom()).toBe(1);
  });
});
