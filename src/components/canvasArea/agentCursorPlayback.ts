import type { CursorBatch } from '../../services/mcp/mcpSession';

type Point = { x: number; y: number };

// Sample by distance: pen samples can be very unevenly spaced or repeated.
export function cursorPath(points: readonly Point[]) {
  const distances = [0];
  for (let i = 1; i < points.length; i++) {
    distances.push(distances[i - 1] + Math.hypot(
      points[i].x - points[i - 1].x, points[i].y - points[i - 1].y
    ));
  }
  const length = distances[distances.length - 1];
  return {
    length,
    at(progress: number): Point | undefined {
      if (!length || progress >= 1) return points[points.length - 1];
      const target = length * Math.max(0, progress);
      let lo = 0;
      let hi = points.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (distances[mid] <= target) lo = mid;
        else hi = mid;
      }
      const t = (target - distances[lo]) / (distances[hi] - distances[lo]);
      return {
        x: points[lo].x + (points[hi].x - points[lo].x) * t,
        y: points[lo].y + (points[hi].y - points[lo].y) * t,
      };
    },
  };
}

// Batches commit atomically. Keep visual playback independent of IPC, undo and the artist's input.
export function createCursorPlayback(
  move: (point: Point | undefined) => void,
  reduced: () => boolean
) {
  const queue: CursorBatch[] = [];
  let current: CursorBatch | undefined;
  let visibleRequest: string | undefined;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let index = 0;

  function cancel() {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    current = undefined;
    index = 0;
  }

  function play() {
    if (!current || index === current.steps.length) {
      current = queue.shift();
      index = 0;
    }
    // The grant, not a timeout between MCP calls, owns the pointer's lifetime.
    if (!current) return;
    visibleRequest = current.requestId;
    const path = cursorPath(current.steps[index++]);
    const duration = Math.max(16, Math.min(1200 / current.steps.length,
      Math.max(80, Math.min(650, path.length / 1.4)) / (1 + queue.length)));
    if (!path.length || reduced()) {
      move(path.at(1));
      timer = setTimeout(play, duration);
      return;
    }
    move(path.at(0));
    const start = performance.now();
    const tick = (now: number) => {
      const progress = reduced() ? 1 : (now - start) / duration;
      move(path.at(progress));
      if (progress < 1) frame = requestAnimationFrame(tick);
      else frame = requestAnimationFrame(play);
    };
    frame = requestAnimationFrame(tick);
  }

  function clear() {
    cancel();
    queue.length = 0;
    visibleRequest = undefined;
    move(undefined);
  }

  function push(batch: CursorBatch) {
    if (!batch.steps.length) {
      const pending = queue.findIndex(item => item.requestId === batch.requestId);
      if (pending >= 0) queue.splice(pending, 1);
      if (visibleRequest === batch.requestId) {
        cancel();
        visibleRequest = undefined;
        if (queue.length) play();
      }
      return;
    }
    // Drop stale backlog rather than replay edits long after the agent has moved on.
    if (queue.length >= 8) {
      cancel();
      queue.length = 0;
    }
    queue.push(batch);
    if (!current) {
      clearTimeout(timer);
      play();
    }
  }

  return { clear, push };
}
