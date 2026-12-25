/** The box around a comic panel's outline, in whole document pixels. */
export function panelBounds(polygon: ReadonlyArray<{ x: number; y: number }>) {
  const xs = polygon.map((p) => p.x);
  const ys = polygon.map((p) => p.y);
  const x = Math.round(Math.min(...xs));
  const y = Math.round(Math.min(...ys));
  return { x, y, width: Math.round(Math.max(...xs)) - x, height: Math.round(Math.max(...ys)) - y };
}
