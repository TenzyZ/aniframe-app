import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCursorPlayback, cursorPath } from '../agentCursorPlayback';
import { viewportCursor } from '../AgentCursorOverlay';
import type { CursorStep } from '../../../services/mcp/mcpDispatcher';

const stroke: CursorStep = [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 90 }];

describe('agent cursor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('follows corners at even distance, handles repeated samples, single dabs and actions with no position', () => {
    const path = cursorPath(stroke);
    expect(path.at(0)).toEqual({ x: 0, y: 0 });
    expect(path.at(0.1)).toEqual({ x: 10, y: 0 });
    expect(path.at(0.5)).toEqual({ x: 10, y: 40 });
    expect(path.at(1)).toEqual({ x: 10, y: 90 });
    expect(cursorPath([{ x: 6, y: 8 }]).at(0.5)).toEqual({ x: 6, y: 8 });
    expect(cursorPath([]).at(0.5)).toBeUndefined();
  });

  it('plays separate strokes in order, with no movement between the pen lifts', () => {
    const move = vi.fn();
    const player = createCursorPlayback(move, () => false);
    player.push({ requestId: 'a', steps: [stroke, [{ x: 80, y: 50 }]] });
    vi.advanceTimersByTime(50);
    expect(move.mock.lastCall![0].y).toBeGreaterThan(0);
    vi.runAllTimers();
    expect(move.mock.calls.slice(-2)).toEqual([[{ x: 10, y: 90 }], [{ x: 80, y: 50 }]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops cancelled requests and clears pending playback on stop or a context change', () => {
    const move = vi.fn();
    const player = createCursorPlayback(move, () => false);
    player.push({ requestId: 'a', steps: [stroke] });
    player.push({ requestId: 'b', steps: [stroke] });
    player.push({ requestId: 'b', steps: [] });
    player.push({ requestId: 'a', steps: [] });
    vi.runAllTimers();
    expect(move).toHaveBeenCalledTimes(1);
    expect(move).toHaveBeenLastCalledWith({ x: 0, y: 0 });
    player.push({ requestId: 'c', steps: [stroke, stroke] });
    player.clear();
    expect(vi.getTimerCount()).toBe(0);
    expect(move).toHaveBeenLastCalledWith(undefined);
  });

  it('keeps only endpoints in reduced motion mode', () => {
    const move = vi.fn();
    const player = createCursorPlayback(move, () => true);
    player.push({ requestId: 'a', steps: [stroke, [{ x: 42, y: 6 }]] });
    vi.runAllTimers();
    expect(move.mock.calls).toEqual([[{ x: 10, y: 90 }], [{ x: 42, y: 6 }]]);
  });

  it('holds the last point across long pauses and keeps offscreen actions visible at the viewport edge', () => {
    const move = vi.fn();
    const player = createCursorPlayback(move, () => false);
    player.push({ requestId: 'fill', steps: [[{ x: 80, y: 180 }]] });
    vi.advanceTimersByTime(60000);
    expect(move.mock.calls).toEqual([[{ x: 80, y: 180 }]]);
    expect(viewportCursor(80, 180, 640, 480)).toMatchObject({ x: 80, y: 180 });
    expect(viewportCursor(-10, -100, 640, 480)).toMatchObject({ x: 5, y: 5 });
    expect(viewportCursor(2000, 500, 640, 480)).toEqual({ x: 620, y: 460, leftLabel: true, aboveLabel: true });
    player.clear();
    expect(move).toHaveBeenLastCalledWith(undefined);
  });
});
