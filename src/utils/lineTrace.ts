/**
 * Turns the ink of a picture or layer into editable strokes: lines that carry their own width, and
 * filled shapes for ink too thick to be a line. Coordinates are those of the pixels given, with
 * (0.5, 0.5) the middle of the first one, as the engine paints them.
 */
import { extractInk } from './scanCleanup';

export interface TraceOptions {
  /** 0..1: how closely strokes follow the ink. */
  detail?: number;
  /** Loose bits shorter than this are dropped. */
  minLength?: number;
  /** Thicker ink becomes a filled shape. */
  maxLineWidth?: number;
  /** #RRGGBB for every stroke, instead of the ink's own colour. */
  color?: string;
}

/** x, y and width. */
export type TraceKnot = [number, number, number];

export interface TracedStroke {
  knots: TraceKnot[];
  closed: boolean;
  color: string;
  opacity: number;
  /** Set on filled shapes, whose `knots` are then the outline: corners joined by straight edges. */
  holes?: TraceKnot[][];
}

export interface TraceResult {
  strokes: TracedStroke[];
  dropped: number;
  /** Set instead of strokes: the ends and forks of an input far past anything a layer holds. */
  busy?: number;
}

/** A layer holds 5,000 strokes; past this many ends and forks there is no use going on. */
const MAX_FORKS = 120_000;

/** Empty pixels kept around the ink, so that no neighbour lookup needs a bounds check. */
const PAD = 2;

interface Ink {
  alpha: Uint8Array;
  W: number;
  H: number;
  /** Where pixel (0, 0) of `alpha` lies in the source. */
  left: number;
  top: number;
  /**
   * The alpha that counts as solid ink: below 255 only for a drawing on transparency that is faint
   * all over. A cleaned picture is never boosted, or blank paper's grain would become ink.
   */
  full: number;
  paper: boolean;
}

/** The grey of the paper where an area is a picture of ink on paper, or null where it is ink itself. */
function paperIn(rgba: Uint8ClampedArray, width: number, x0: number, y0: number, x1: number, y1: number): number | null {
  const found = new Uint32Array(256);
  let opaque = 0;
  let chroma = 0;
  for (let y = y0; y < y1; y++) {
    for (let at = (y * width + x0) * 4, end = (y * width + x1) * 4; at < end; at += 4) {
      if (rgba[at + 3] < 250) continue;
      const r = rgba[at];
      const g = rgba[at + 1];
      const b = rgba[at + 2];
      found[(r * 77 + g * 150 + b * 29) >> 8]++;
      chroma += Math.max(r, g, b) - Math.min(r, g, b);
      opaque++;
    }
  }
  const area = (x1 - x0) * (y1 - y0);
  if (opaque < 0.35 * area) return null;
  const quantile = (share: number) => {
    let value = 0;
    for (let below = 0; value < 255 && (below += found[value]) < share * opaque; ) value++;
    return value;
  };
  const median = quantile(0.5);
  if (median < 96) return null;
  const inked = quantile(0.001) < median - 48;
  // A scan rotated on its layer has see-through corners. A pale shape has them too, but no ink on it.
  if (opaque < 0.98 * area) return median >= 128 && inked ? median : null;
  return inked || (median >= 192 && chroma / opaque < 40) ? median : null;
}

function inkOf(rgba: Uint8ClampedArray, width: number, height: number): Ink | null {
  let x0 = width;
  let y0 = height;
  let x1 = 0;
  let y1 = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!rgba[(y * width + x) * 4 + 3]) continue;
      if (x < x0) x0 = x;
      if (x >= x1) x1 = x + 1;
      if (y < y0) y0 = y;
      y1 = y + 1;
    }
  }
  if (x1 <= x0) return null;

  const w = x1 - x0;
  const h = y1 - y0;
  const W = w + PAD * 2;
  const H = h + PAD * 2;
  const grey = paperIn(rgba, width, x0, y0, x1, y1);
  const paper = grey !== null;
  let pixels = rgba;
  let stride = width;
  let dx = x0;
  let dy = y0;
  if (paper) {
    const cut = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      const from = ((y + y0) * width + x0) * 4;
      cut.set(rgba.subarray(from, from + w * 4), y * w * 4);
    }
    // More of the same paper where there is none, so that the sheet's own edge is not a line.
    for (let at = 0; at < cut.length; at += 4) {
      const a = cut[at + 3] / 255;
      if (a === 1) continue;
      for (let c = 0; c < 3; c++) cut[at + c] = cut[at + c] * a + grey * (1 - a);
      cut[at + 3] = 255;
    }
    pixels = extractInk(cut, w, h, {
      method: 'adaptive', threshold: 160, window: 31, bias: 20, despeckle: 4, color: [0, 0, 0],
    });
    stride = w;
    dx = dy = 0;
  }

  const alpha = new Uint8Array(W * H);
  const found = new Uint32Array(256);
  let total = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = pixels[((y + dy) * stride + x + dx) * 4 + 3];
      if (!a) continue;
      alpha[(y + PAD) * W + x + PAD] = a;
      found[a]++;
      total++;
    }
  }
  let peak = 0;
  for (let below = 0; peak < 255 && (below += found[peak]) < total * 0.98; ) peak++;
  return { alpha, W, H, left: x0 - PAD, top: y0 - PAD, full: paper || peak >= 204 ? 255 : Math.max(8, peak), paper };
}

/** Distance from each set pixel to the nearest unset one, centre to centre (Felzenszwalb and Huttenlocher). */
function distance(mask: Uint8Array, W: number, H: number): Float32Array {
  const FAR = 1e10;
  const out = new Float32Array(mask.length);
  for (let x = 0; x < W; x++) {
    let run = FAR;
    for (let p = x; p < mask.length; p += W) out[p] = run = mask[p] ? run + 1 : 0;
    run = FAR;
    for (let p = x + (H - 1) * W; p >= 0; p -= W) {
      run = mask[p] ? run + 1 : 0;
      const d = Math.min(run, out[p]);
      out[p] = Math.min(FAR, d * d);
    }
  }
  const f = new Float64Array(W);
  const v = new Int32Array(W);
  const z = new Float64Array(W + 1);
  for (let row = 0; row < mask.length; row += W) {
    for (let x = 0; x < W; x++) f[x] = out[row + x];
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    for (let q = 1; q < W; q++) {
      let s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * (q - v[k]));
      while (s <= z[k]) {
        k--;
        s = (f[q] + q * q - f[v[k]] - v[k] * v[k]) / (2 * (q - v[k]));
      }
      v[++k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < W; q++) {
      while (z[k + 1] < q) k++;
      out[row + q] = Math.sqrt((q - v[k]) * (q - v[k]) + f[v[k]]);
    }
  }
  return out;
}

const around = (W: number) => [-W, -W + 1, 1, W + 1, W, W - 1, -1, -W - 1];

/** The 8-connected groups of set pixels, each given to `visit` as its pixel indices. */
function components(mask: Uint8Array, W: number, visit: (pixels: Int32Array) => void) {
  const seen = new Uint8Array(mask.length);
  const queue = new Int32Array(mask.length);
  const offsets = around(W);
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    let size = 1;
    queue[0] = start;
    seen[start] = 1;
    for (let next = 0; next < size; next++) {
      for (const offset of offsets) {
        const q = queue[next] + offset;
        if (!mask[q] || seen[q]) continue;
        seen[q] = 1;
        queue[size++] = q;
      }
    }
    visit(queue.subarray(0, size));
  }
}

/** The ink too thick to be a line: what a disc of the widest line fits into, with its corners. */
function solidInk(mask: Uint8Array, dist: Float32Array, W: number, H: number, maxLineWidth: number): Uint8Array | null {
  const reach = maxLineWidth / 2 + 0.5;
  const outside = new Uint8Array(mask.length).fill(1);
  let any = false;
  for (let p = 0; p < mask.length; p++) {
    if (dist[p] > reach) {
      outside[p] = 0;
      any = true;
    }
  }
  if (!any) return null;
  const toCore = distance(outside, W, H);
  const solid = new Uint8Array(mask.length);
  for (let p = 0; p < mask.length; p++) solid[p] = mask[p] && toCore[p] <= reach ? 1 : 0;
  const toSolid = distance(solid.map((v) => 1 - v), W, H);
  // A round disc leaves slivers in corners and beside holes; they belong to the shape. They lie
  // along it, where a line only starts from it and so has far more ink than contact.
  components(mask.map((v, p) => (v && !solid[p] ? 1 : 0)), W, (pixels) => {
    let contact = 0;
    for (const p of pixels) if (toSolid[p] <= 1.5) contact++;
    if (pixels.length <= contact * reach * 1.2) for (const p of pixels) solid[p] = 1;
  });
  return solid;
}

/** Bits of a neighbourhood: N, NE, E, SE, S, SW, W, NW. */
const THIN_FIRST = new Uint8Array(256);
const THIN_SECOND = new Uint8Array(256);
/** A pixel of the thinned line that its neighbours stay connected without. */
const SPARE = new Uint8Array(256);
const COUNT = new Uint8Array(256);

for (let n = 0; n < 256; n++) {
  const bit = (i: number) => (n >> (i % 8)) & 1;
  let count = 0;
  let turns = 0;
  for (let i = 0; i < 8; i++) {
    count += bit(i);
    if (!bit(i) && bit(i + 1)) turns++;
  }
  COUNT[n] = count;
  // Zhang and Suen.
  if (count >= 2 && count <= 6 && turns === 1) {
    THIN_FIRST[n] = !(bit(0) && bit(2) && bit(4)) && !(bit(2) && bit(4) && bit(6)) ? 1 : 0;
    THIN_SECOND[n] = !(bit(0) && bit(2) && bit(6)) && !(bit(0) && bit(4) && bit(6)) ? 1 : 0;
  }
  const group = [0, 1, 2, 3, 4, 5, 6, 7];
  const root = (i: number): number => (group[i] === i ? i : root(group[i]));
  const join = (a: number, b: number) => {
    if (bit(a) && bit(b)) group[root(a % 8)] = root(b % 8);
  };
  for (let i = 0; i < 8; i++) join(i, (i + 1) % 8);
  for (let i = 0; i < 8; i += 2) join(i, (i + 2) % 8);
  const groups = new Set([0, 1, 2, 3, 4, 5, 6, 7].filter((i) => bit(i)).map(root)).size;
  SPARE[n] = count >= 2 && groups === 1 && !(bit(0) && bit(2) && bit(4) && bit(6)) ? 1 : 0;
}

function neighbourhood(mask: Uint8Array, p: number, W: number): number {
  return (
    mask[p - W] |
    (mask[p - W + 1] << 1) |
    (mask[p + 1] << 2) |
    (mask[p + W + 1] << 3) |
    (mask[p + W] << 4) |
    (mask[p + W - 1] << 5) |
    (mask[p - 1] << 6) |
    (mask[p - W - 1] << 7)
  );
}

/** Thins `mask` in place to lines one pixel wide and returns their pixels, working only at the edges. */
function thin(mask: Uint8Array, W: number): number[] {
  const offsets = around(W);
  const queued = new Uint32Array(mask.length);
  let front: number[] = [];
  for (let p = W; p < mask.length - W; p++) {
    if (mask[p] && !(mask[p - 1] && mask[p + 1] && mask[p - W] && mask[p + W])) front.push(p);
  }
  for (let pass = 1; front.length; pass++) {
    let gone = false;
    const next: number[] = [];
    for (const table of [THIN_FIRST, THIN_SECOND]) {
      const found = front.filter((p) => mask[p] && table[neighbourhood(mask, p, W)]);
      for (const p of found) mask[p] = 0;
      for (const p of found) {
        gone = true;
        for (const offset of offsets) {
          const q = p + offset;
          if (!mask[q] || queued[q] === pass) continue;
          queued[q] = pass;
          next.push(q);
          front.push(q);
        }
      }
    }
    front = gone ? next.filter((p) => mask[p]) : [];
  }
  const skeleton: number[] = [];
  for (let p = W; p < mask.length - W; p++) {
    if (!mask[p]) continue;
    if (SPARE[neighbourhood(mask, p, W)]) mask[p] = 0;
    else skeleton.push(p);
  }
  return skeleton;
}

interface Node {
  x: number;
  y: number;
  index: number;
  /** Half the width of the ink here. */
  thick: number;
  /** How far the meeting of lines distorts the thinned line around it. */
  r: number;
  ends: number[];
  /** Ink that no line leaves. */
  dot?: boolean;
}

interface Edge {
  a: Node;
  b: Node;
  /** x, y pairs between the two nodes, from `a` to `b`. */
  points: number[];
}

/** An end of an edge is `edge * 2`, plus 1 for its `b` side. */
interface Graph {
  edges: (Edge | null)[];
  nodes: Node[];
  loops: number[][];
}

const nodeAt = (graph: Graph, end: number) => {
  const edge = graph.edges[end >> 1]!;
  return end & 1 ? edge.b : edge.a;
};

/** The points of an edge, read away from the given end. */
function pointsFrom(edge: Edge, side: number): number[] {
  if (!side) return edge.points;
  const out: number[] = [];
  for (let i = edge.points.length - 2; i >= 0; i -= 2) out.push(edge.points[i], edge.points[i + 1]);
  return out;
}

function lengthOf(edge: Edge): number {
  let x = edge.a.x;
  let y = edge.a.y;
  let sum = 0;
  for (let i = 0; i <= edge.points.length; i += 2) {
    const nx = i < edge.points.length ? edge.points[i] : edge.b.x;
    const ny = i < edge.points.length ? edge.points[i + 1] : edge.b.y;
    sum += Math.hypot(nx - x, ny - y);
    x = nx;
    y = ny;
  }
  return sum;
}

function addEdge(graph: Graph, edge: Edge) {
  const id = graph.edges.push(edge) - 1;
  edge.a.ends.push(id * 2);
  edge.b.ends.push(id * 2 + 1);
}

function removeEdge(graph: Graph, id: number) {
  const edge = graph.edges[id]!;
  edge.a.ends.splice(edge.a.ends.indexOf(id * 2), 1);
  edge.b.ends.splice(edge.b.ends.indexOf(id * 2 + 1), 1);
  graph.edges[id] = null;
}

/** Thinning can erase a blob of a few pixels altogether; each one keeps its deepest pixel. */
function keepBlobs(line: Uint8Array, skeleton: Uint8Array, pixels: number[], dist: Float32Array, W: number) {
  components(line, W, (blob) => {
    if (blob.some((p) => skeleton[p])) return;
    let deepest = blob[0];
    for (const p of blob) if (dist[p] > dist[deepest]) deepest = p;
    skeleton[deepest] = 1;
    pixels.push(deepest);
  });
}

function graphOf(skeleton: number[], mask: Uint8Array, dist: Float32Array, W: number): Graph {
  const offsets = around(W);
  const graph: Graph = { edges: [], nodes: [], loops: [] };
  const nodeOf = new Map<number, Node>();
  const px = (p: number) => (p % W) + 0.5;
  const py = (p: number) => Math.floor(p / W) + 0.5;
  const members: number[][] = [];
  for (const start of skeleton) {
    const degree = COUNT[neighbourhood(mask, start, W)];
    if (degree === 2 || nodeOf.has(start)) continue;
    const node: Node = { index: graph.nodes.length, x: 0, y: 0, thick: 0, r: 0, ends: [] };
    const pixels = [start];
    nodeOf.set(start, node);
    for (let next = 0; degree > 2 && next < pixels.length; next++) {
      for (const offset of offsets) {
        const q = pixels[next] + offset;
        if (!mask[q] || nodeOf.has(q) || COUNT[neighbourhood(mask, q, W)] < 3) continue;
        nodeOf.set(q, node);
        pixels.push(q);
      }
    }
    for (const p of pixels) {
      node.x += px(p) / pixels.length;
      node.y += py(p) / pixels.length;
      node.r = node.thick = Math.max(node.thick, dist[p]);
    }
    graph.nodes.push(node);
    members.push(pixels);
  }

  const walked = new Uint8Array(mask.length);
  const step = (from: number, at: number) => {
    for (const offset of offsets) if (mask[at + offset] && at + offset !== from) return at + offset;
    return from;
  };
  const touching = new Set<string>();
  graph.nodes.forEach((a, n) => {
    for (const q of members[n]) {
      for (const offset of offsets) {
        let at = q + offset;
        if (!mask[at]) continue;
        const near = nodeOf.get(at);
        if (near) {
          const m = near.index;
          if (m > n && !touching.has(`${n},${m}`)) {
            touching.add(`${n},${m}`);
            addEdge(graph, { a, b: near, points: [] });
          }
          continue;
        }
        if (walked[at]) continue;
        const points: number[] = [];
        let from = q;
        while (!nodeOf.has(at) && !walked[at]) {
          walked[at] = 1;
          points.push(px(at), py(at));
          const next = step(from, at);
          from = at;
          at = next;
        }
        const b = nodeOf.get(at);
        if (b && (b !== a || points.length > 2 * a.r + 4)) addEdge(graph, { a, b, points });
      }
    }
  });
  for (const start of skeleton) {
    if (walked[start] || nodeOf.has(start)) continue;
    const points: number[] = [];
    let from = -1;
    for (let at = start; !walked[at]; ) {
      walked[at] = 1;
      points.push(px(at), py(at));
      const next = step(from, at);
      from = at;
      at = next;
    }
    graph.loops.push(points);
  }
  for (const node of graph.nodes) node.dot = !node.ends.length;
  return graph;
}

/** Removes the short teeth thinning leaves at line ends and along thick lines. */
function prune(graph: Graph) {
  const teeth: { id: number; at: Node; length: number }[] = [];
  graph.edges.forEach((edge, id) => {
    if (!edge) return;
    const at = edge.a.ends.length === 1 ? edge.b : edge.b.ends.length === 1 ? edge.a : null;
    if (!at || at.ends.length < 3) return;
    const length = lengthOf(edge);
    if (length <= at.r * 1.5 + 2) teeth.push({ id, at, length });
  });
  teeth.sort((a, b) => a.length - b.length);
  for (const { id, at } of teeth) {
    if (!graph.edges[id] || at.ends.length < 3) continue;
    removeEdge(graph, id);
    if (at.ends.length !== 2 || at.ends[0] >> 1 === at.ends[1] >> 1) continue;
    const [first, second] = at.ends.map((end) => ({ edge: graph.edges[end >> 1]!, side: end & 1, id: end >> 1 }));
    const joined: Edge = {
      a: first.side ? first.edge.a : first.edge.b,
      b: second.side ? second.edge.a : second.edge.b,
      points: [...pointsFrom(first.edge, 1 - first.side), at.x, at.y, ...pointsFrom(second.edge, second.side)],
    };
    removeEdge(graph, first.id);
    removeEdge(graph, second.id);
    addEdge(graph, joined);
  }
}

/** Two thick lines crossing thin to two forks a short way apart; they are one meeting. */
function gather(graph: Graph) {
  graph.edges.forEach((edge, id) => {
    if (!edge || edge.a === edge.b || edge.a.ends.length < 3 || edge.b.ends.length < 3) return;
    const length = lengthOf(edge);
    const { a, b } = edge;
    const thick = Math.max(a.thick, b.thick);
    if (length > 2 * thick + 2) return;
    removeEdge(graph, id);
    for (const end of b.ends.splice(0)) {
      const other = graph.edges[end >> 1]!;
      if (end & 1) other.b = a;
      else other.a = a;
      a.ends.push(end);
    }
    const x = (a.x + b.x) / 2;
    const y = (a.y + b.y) / 2;
    a.thick = thick;
    a.r = Math.min(Math.max(a.r, b.r) + length / 2, 2 * thick + 3);
    a.x = x;
    a.y = y;
  });
  graph.edges.forEach((edge, id) => {
    if (edge && edge.a === edge.b && lengthOf(edge) <= 2 * edge.a.thick + 6) removeEdge(graph, id);
  });
}

/** The direction a line leaves a meeting in, and how wide it is there. */
function leaving(graph: Graph, end: number, dist: Float32Array, W: number) {
  const edge = graph.edges[end >> 1]!;
  const node = nodeAt(graph, end);
  const far = end & 1 ? edge.a : edge.b;
  const points = pointsFrom(edge, end & 1);
  const from = node.r + 1;
  const to = from + Math.max(10, 3 * node.r);
  let ax = far.x;
  let ay = far.y;
  let bx = far.x;
  let by = far.y;
  let found = false;
  let sum = 0;
  let n = 0;
  let x = node.x;
  let y = node.y;
  for (let i = 0, length = 0; i < points.length && length < to; i += 2) {
    length += Math.hypot(points[i] - x, points[i + 1] - y);
    x = points[i];
    y = points[i + 1];
    if (length < from) continue;
    if (!found) {
      ax = x;
      ay = y;
      found = true;
    }
    bx = x;
    by = y;
    sum += dist[Math.floor(y) * W + Math.floor(x)];
    n++;
  }
  if (!found || (ax === bx && ay === by)) {
    ax = node.x;
    ay = node.y;
    bx = far.x;
    by = far.y;
  }
  const length = Math.hypot(bx - ax, by - ay) || 1;
  return { x: (bx - ax) / length, y: (by - ay) / length, width: n ? (2 * sum) / n : 2 * node.r };
}

/** How far from straight on a line turns when it goes in along one direction and out along another. */
const turn = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.acos(Math.max(-1, Math.min(1, -(a.x * b.x + a.y * b.y))));

interface Link {
  to: number;
  /** x, y pairs walked between the two ends. */
  via: number[];
}

/** Which end each line goes on into. */
function pairUp(graph: Graph, dist: Float32Array, W: number): Map<number, Link> {
  const links = new Map<number, Link>();
  const link = (i: number, j: number, via: number[]) => {
    const back: number[] = [];
    for (let k = via.length - 2; k >= 0; k -= 2) back.push(via[k], via[k + 1]);
    links.set(i, { to: j, via });
    links.set(j, { to: i, via: back });
  };
  const taken = new Set<Node>();

  // Lines crossing at a shallow angle share a stretch: both run through it.
  graph.edges.forEach((edge, id) => {
    if (!edge || edge.a === edge.b || edge.a.ends.length !== 3 || edge.b.ends.length !== 3) return;
    if (taken.has(edge.a) || taken.has(edge.b)) return;
    if (lengthOf(edge) > 14 * Math.max(edge.a.thick, edge.b.thick) + 12) return;
    const sides = [id * 2, id * 2 + 1].map((own) => {
      const node = nodeAt(graph, own);
      const shared = leaving(graph, own, dist, W);
      const others = node.ends.filter((end) => end !== own);
      const ways = others.map((end) => leaving(graph, end, dist, W));
      return { node, others, ways, forks: ways.every((way) => turn(way, shared) < 1) };
    });
    const [u, v] = sides;
    if (!u.forks || !v.forks || u.others.some((end) => v.others.includes(end))) return;
    const straight = turn(u.ways[0], v.ways[0]) + turn(u.ways[1], v.ways[1]);
    const swapped = turn(u.ways[0], v.ways[1]) + turn(u.ways[1], v.ways[0]);
    const order = straight <= swapped ? [0, 1] : [1, 0];
    if (order.some((j, i) => turn(u.ways[i], v.ways[j]) > 0.7)) return;
    order.forEach((j, i) => link(u.others[i], v.others[j], [u.node.x, u.node.y, ...edge.points, v.node.x, v.node.y]));
    taken.add(u.node);
    taken.add(v.node);
    removeEdge(graph, id);
  });

  for (const node of graph.nodes) {
    if (node.ends.length < 2 || taken.has(node)) continue;
    const ways = node.ends.map((end) => leaving(graph, end, dist, W));
    const pairs: { i: number; j: number; cost: number }[] = [];
    for (let i = 0; i < ways.length; i++) {
      for (let j = i + 1; j < ways.length; j++) {
        const bend = turn(ways[i], ways[j]);
        if (node.ends.length > 2 && bend > 1.15) continue;
        const uneven = Math.abs(ways[i].width - ways[j].width) / Math.max(ways[i].width, ways[j].width, 1);
        pairs.push({ i, j, cost: bend + 0.4 * uneven });
      }
    }
    pairs.sort((a, b) => a.cost - b.cost);
    const used = new Set<number>();
    for (const { i, j } of pairs) {
      if (used.has(i) || used.has(j)) continue;
      used.add(i).add(j);
      link(node.ends[i], node.ends[j], []);
    }
  }
  return links;
}

interface Path {
  /** x, y pairs. */
  points: number[];
  closed: boolean;
  /** Whether nothing else is joined to the start and to the end. */
  freeStart: boolean;
  freeEnd: boolean;
}

/** Follows the paired ends into whole lines. */
function paths(graph: Graph, links: Map<number, Link>): Path[] {
  const out: Path[] = [];
  const done = new Set<number>();
  const follow = (start: number, closed: boolean) => {
    const points: number[] = [];
    const first = nodeAt(graph, start);
    let end = start;
    let skip: Node | null = null;
    const push = (more: number[]) => {
      for (let i = 0; i < more.length; i += 2) {
        if (skip && Math.hypot(more[i] - skip.x, more[i + 1] - skip.y) <= skip.r) continue;
        points.push(more[i], more[i + 1]);
      }
    };
    const trim = (node: Node) => {
      while (points.length && Math.hypot(points[points.length - 2] - node.x, points[points.length - 1] - node.y) <= node.r) {
        points.length -= 2;
      }
    };
    if (!closed) points.push(first.x, first.y);
    for (;;) {
      const id = end >> 1;
      done.add(id);
      const edge = graph.edges[id]!;
      push(pointsFrom(edge, end & 1));
      const arrival = end ^ 1;
      const node = nodeAt(graph, arrival);
      const next = links.get(arrival);
      if (!next) {
        points.push(node.x, node.y);
        out.push({ points, closed: false, freeStart: first.ends.length === 1, freeEnd: node.ends.length === 1 });
        return;
      }
      const onward = nodeAt(graph, next.to);
      trim(node);
      skip = node;
      if (next.via.length) {
        push(next.via);
        trim(onward);
        skip = onward;
      }
      if (done.has(next.to >> 1)) {
        out.push({ points, closed: true, freeStart: false, freeEnd: false });
        return;
      }
      end = next.to;
    }
  };
  graph.edges.forEach((edge, id) => {
    for (let side = 0; edge && side < 2; side++) {
      if (!done.has(id) && !links.has(id * 2 + side)) follow(id * 2 + side, false);
    }
  });
  graph.edges.forEach((edge, id) => {
    if (edge && !done.has(id)) follow(id * 2, true);
  });
  for (const points of graph.loops) out.push({ points, closed: true, freeStart: false, freeEnd: false });
  for (const node of graph.nodes) {
    if (node.dot) out.push({ points: [node.x, node.y], closed: false, freeStart: true, freeEnd: true });
  }
  return out;
}

/** The longest stretch of shared ink a line is carried across, in pixels. */
const MAX_JOIN = 90;

/**
 * Where several lines run through one another the pairing at each fork cannot see far enough, and
 * a line stops there and starts again beyond. Two such ends that point at each other over ink are one.
 */
function rejoin(found: Path[], sample: Sample): Path[] {
  const ends: { path: number; side: number; x: number; y: number; dx: number; dy: number }[] = [];
  found.forEach(({ points, closed, freeStart, freeEnd }, path) => {
    const n = points.length / 2;
    for (let side = 0; !closed && n > 6 && side < 2; side++) {
      if (side ? freeEnd : freeStart) continue;
      // The last points are bent by the meeting itself.
      const at = (i: number) => (side ? n - 1 - i : i) * 2;
      const near = at(Math.min(4, n >> 2));
      const far = at(Math.min(24, n - 1));
      const length = Math.hypot(points[near] - points[far], points[near + 1] - points[far + 1]) || 1;
      const dx = (points[near] - points[far]) / length;
      const dy = (points[near + 1] - points[far + 1]) / length;
      ends.push({ path, side, x: points[near], y: points[near + 1], dx, dy });
    }
  });

  const cells = new Map<string, number[]>();
  const cell = (v: number) => Math.floor(v / MAX_JOIN);
  ends.forEach(({ x, y }, i) => {
    const key = `${cell(x)},${cell(y)}`;
    const held = cells.get(key);
    if (held) held.push(i);
    else cells.set(key, [i]);
  });
  const near = (x: number, y: number) =>
    [-1, 0, 1].flatMap((down) => [-1, 0, 1].flatMap((right) => cells.get(`${cell(x) + right},${cell(y) + down}`) ?? []));

  const offers: { a: number; b: number; cost: number }[] = [];
  ends.forEach((a, i) => {
    for (const j of near(a.x, a.y)) {
      if (j <= i) continue;
      const b = ends[j];
      const gx = b.x - a.x;
      const gy = b.y - a.y;
      const gap = Math.hypot(gx, gy);
      if (gap > MAX_JOIN || a.path === b.path) continue;
      const bend = turn({ x: a.dx, y: a.dy }, { x: b.dx, y: b.dy });
      const aim =
        gap < 1 ? 0 : turn({ x: a.dx, y: a.dy }, { x: -gx / gap, y: -gy / gap }) + turn({ x: b.dx, y: b.dy }, { x: gx / gap, y: gy / gap });
      // Curved lines miss each other by more the further apart they were cut.
      if (bend > 0.5 || aim > 0.5 + gap / 200) continue;
      let inked = true;
      for (let s = 2; inked && s < gap; s += 2) inked = sample(a.x + (gx * s) / gap, a.y + (gy * s) / gap) >= 0.4;
      if (inked) offers.push({ a: i, b: j, cost: bend + aim + gap / 300 });
    }
  });
  offers.sort((a, b) => a.cost - b.cost);
  const partner = new Map<string, { path: number; side: number }>();
  const group = found.map((_, i) => i);
  const root = (i: number): number => (group[i] === i ? i : root(group[i]));
  for (const { a, b } of offers) {
    const [p, q] = [ends[a], ends[b]];
    const keys = [`${p.path},${p.side}`, `${q.path},${q.side}`];
    if (keys.some((key) => partner.has(key)) || root(p.path) === root(q.path)) continue;
    group[root(p.path)] = root(q.path);
    partner.set(keys[0], q);
    partner.set(keys[1], p);
  }

  const done = new Set<number>();
  const out: Path[] = [];
  found.forEach((path, i) => {
    for (let side = 0; side < 2; side++) {
      // A joined line is read from an end that nothing was joined to.
      if (done.has(i) || partner.has(`${i},${side}`)) continue;
      let at = i;
      let from = side;
      const points: number[] = [];
      const freeStart = side ? path.freeEnd : path.freeStart;
      for (;;) {
        done.add(at);
        const piece = found[at];
        const read = from ? pointsFrom({ points: piece.points } as Edge, 1) : piece.points;
        const next = partner.get(`${at},${1 - from}`);
        // Its own few points at the fork go: the line runs straight on over them.
        const cut = Math.min(4, (read.length / 2) >> 2) * 2;
        for (let k = points.length ? cut : 0; k < read.length - (next ? cut : 0); k++) points.push(read[k]);
        if (!next) {
          out.push({ points, closed: piece.closed, freeStart, freeEnd: from ? piece.freeStart : piece.freeEnd });
          break;
        }
        at = next.path;
        from = next.side;
      }
    }
  });
  return out;
}

/**
 * Which short lines lie wholly on other lines: slivers left where several run together. Without
 * them the picture is the same, and no strand hides a second stroke.
 */
function hidden(lines: Line[], W: number, H: number): Set<Line> {
  const count = new Uint16Array(W * H);
  const covered = ({ x, y, w }: Line) => {
    const pixels = new Set<number>();
    for (let i = 0; i < x.length; i++) {
      const r = Math.max(0.5, w[i] / 2);
      for (let py = Math.max(0, Math.floor(y[i] - r)); py <= Math.min(H - 1, y[i] + r); py++) {
        for (let px = Math.max(0, Math.floor(x[i] - r)); px <= Math.min(W - 1, x[i] + r); px++) {
          if ((px + 0.5 - x[i]) ** 2 + (py + 0.5 - y[i]) ** 2 <= r * r) pixels.add(py * W + px);
        }
      }
    }
    return pixels;
  };
  for (const line of lines) for (const p of covered(line)) count[p]++;
  const out = new Set<Line>();
  // Shortest first, so that of two slivers on each other one stays.
  for (const line of lines.filter((l) => l.x.length <= 80).sort((a, b) => a.x.length - b.x.length)) {
    const pixels = [...covered(line)];
    if (!pixels.length || pixels.filter((p) => count[p] > 1).length < 0.95 * pixels.length) continue;
    for (const p of pixels) count[p]--;
    out.add(line);
  }
  return out;
}

/** The width of a round dot holding as much ink as the blob around `start`. */
function dotWidth({ alpha, W, full }: Ink, mask: Uint8Array, start: number): number {
  const offsets = around(W);
  const blob = new Set([start]);
  let area = 0;
  for (const p of blob) {
    area += Math.min(1, alpha[p] / full);
    if (!mask[p]) continue;
    for (const offset of offsets) if (blob.size < 4096 && alpha[p + offset]) blob.add(p + offset);
  }
  return Math.max(1, 2 * Math.sqrt(area / Math.PI));
}

/** The ink as the measuring sees it: coverage 0..1 between pixel centres. */
function sampler(ink: Ink) {
  const { alpha, W, H, full } = ink;
  return (x: number, y: number) => {
    const u = Math.max(0, Math.min(W - 1.001, x - 0.5));
    const v = Math.max(0, Math.min(H - 1.001, y - 0.5));
    const i = u | 0;
    const j = v | 0;
    const p = j * W + i;
    const fx = u - i;
    const top = alpha[p] + (alpha[p + 1] - alpha[p]) * fx;
    const bottom = alpha[p + W] + (alpha[p + W + 1] - alpha[p + W]) * fx;
    return Math.min(1, (top + (bottom - top) * (v - j)) / full);
  };
}

type Sample = ReturnType<typeof sampler>;

/**
 * The ink across a line at one point: its width, as the area under the coverage, and how far its
 * middle lies to the side. Null where the line does not end on both sides, as in a crossing.
 */
function across(sample: Sample, x: number, y: number, nx: number, ny: number, reach: number) {
  const middle = sample(x, y);
  let area = middle * 0.5;
  let moment = 0;
  for (const side of [1, -1]) {
    let previous = middle;
    let fading = false;
    let ended = false;
    for (let s = 0.5; s <= reach; s += 0.5) {
      const a = sample(x + nx * s * side, y + ny * s * side);
      // Rising again is the next line, not this one.
      if (fading && a > previous + 0.02) {
        ended = true;
        break;
      }
      area += a * 0.5;
      moment += s * side * a * 0.5;
      fading ||= a < 0.5;
      previous = a;
      if (a < 0.06) {
        ended = true;
        break;
      }
    }
    if (!ended) return null;
  }
  return area > 0 ? { width: area, offset: moment / area } : null;
}

interface Line {
  x: number[];
  y: number[];
  w: number[];
}

/** Places a thinned path on the middle of its ink, with the width it has at each point. */
function measure(path: Path, sample: Sample, dist: Float32Array, W: number): Line {
  const n = path.points.length / 2;
  const x: number[] = [];
  const y: number[] = [];
  const w: number[] = [];
  const reachAt = (px: number, py: number) => dist[Math.floor(py) * W + Math.floor(px)];
  const wrap = (i: number) => (path.closed ? (i + n) % n : Math.max(0, Math.min(n - 1, i)));
  for (let i = 0; i < n; i++) {
    const before = wrap(i - 3) * 2;
    const after = wrap(i + 3) * 2;
    let tx = path.points[after] - path.points[before];
    let ty = path.points[after + 1] - path.points[before + 1];
    const length = Math.hypot(tx, ty);
    tx /= length || 1;
    ty /= length || 1;
    const px = path.points[i * 2];
    const py = path.points[i * 2 + 1];
    const thickness = reachAt(px, py);
    const found = length ? across(sample, px, py, -ty, tx, thickness + 3) : null;
    const good = found && found.width <= 2 * thickness + 2;
    const offset = good ? Math.max(-1.5, Math.min(1.5, found.offset)) : 0;
    x.push(px - ty * offset);
    y.push(py + tx * offset);
    w.push(good ? found.width : NaN);
  }
  fillGaps(w, (i) => Math.max(1, 2 * reachAt(path.points[i * 2], path.points[i * 2 + 1]) - 1));
  return { x, y, w };
}

/** Widths that could not be measured follow from those around them. */
function fillGaps(w: number[], guess: (i: number) => number) {
  let last = -1;
  for (let i = 0; i <= w.length; i++) {
    if (i < w.length && Number.isNaN(w[i])) continue;
    if (i - last > 1) {
      const from = last >= 0 ? w[last] : i < w.length ? w[i] : null;
      const to = i < w.length ? w[i] : from;
      for (let j = last + 1; j < i; j++) w[j] = from === null ? guess(j) : from + ((to! - from) * (j - last)) / (i - last);
    }
    last = i;
  }
}

/** Walks a free end out to the tip of its ink, which thinning stops short of. */
function reachTip(line: Line, sample: Sample) {
  const { x, y, w } = line;
  const n = x.length;
  const back = Math.max(0, n - 9);
  let tx = x[n - 1] - x[back];
  let ty = y[n - 1] - y[back];
  let length = Math.hypot(tx, ty);
  if (!length) return;
  tx /= length;
  ty /= length;
  const body = w[n - 1];
  let cx = x[n - 1];
  let cy = y[n - 1];
  for (let step = 0; step < 400; step++) {
    let px = cx + tx;
    let py = cy + ty;
    const found = across(sample, px, py, -ty, tx, body / 2 + 3);
    if (!found || found.width < 0.25 || found.width > body * 1.6 + 1.5) break;
    const offset = Math.max(-0.75, Math.min(0.75, found.offset));
    px -= ty * offset;
    py += tx * offset;
    if (sample(px, py) < 0.25) break;
    x.push(px);
    y.push(py);
    w.push(found.width);
    length = Math.hypot(px - cx, py - cy) || 1;
    tx = 0.7 * tx + (0.3 * (px - cx)) / length;
    ty = 0.7 * ty + (0.3 * (py - cy)) / length;
    const scale = Math.hypot(tx, ty) || 1;
    tx /= scale;
    ty /= scale;
    cx = px;
    cy = py;
  }
  let s = 0;
  while (s < body + 4 && sample(cx + tx * (s + 0.25), cy + ty * (s + 0.25)) >= 0.4) s += 0.25;
  const tipX = cx + tx * s;
  const tipY = cy + ty * s;
  // The round end of the stroke must stop at the tip, not beyond it.
  const beyond = () => Math.hypot(tipX - x[x.length - 1], tipY - y[y.length - 1]) - w[w.length - 1] / 2;
  while (x.length > 1 && beyond() < -0.25) {
    x.pop();
    y.pop();
    w.pop();
  }
  const short = beyond();
  if (short > 0.25) {
    x.push(x[x.length - 1] + tx * short);
    y.push(y[y.length - 1] + ty * short);
    w.push(w[w.length - 1]);
  }
}

/** Carries an end that stops at a filled shape into it, so that no gap shows. */
function reachInto(line: Line, solid: Uint8Array, W: number): boolean {
  const { x, y, w } = line;
  const n = x.length;
  const back = Math.max(0, n - 9);
  const length = Math.hypot(x[n - 1] - x[back], y[n - 1] - y[back]);
  if (!length) return false;
  const tx = (x[n - 1] - x[back]) / length;
  const ty = (y[n - 1] - y[back]) / length;
  for (let s = 0; s <= w[n - 1] + 3; s++) {
    if (!solid[Math.floor(y[n - 1] + ty * s) * W + Math.floor(x[n - 1] + tx * s)]) continue;
    for (let more = 1; more <= s + 2; more++) {
      x.push(x[n - 1] + tx * more);
      y.push(y[n - 1] + ty * more);
      w.push(w[n - 1]);
    }
    return true;
  }
  return false;
}

const reverse = (line: Line) => {
  line.x.reverse();
  line.y.reverse();
  line.w.reverse();
};

/** Takes the pixel steps out of positions and the noise out of widths. */
function smooth({ x, y, w }: Line, closed: boolean): Line {
  const n = x.length;
  const at = (v: number[], i: number) => v[closed ? (i + n) % n : i];
  const spread = (i: number, most: number) => (closed ? most : Math.min(most, i, n - 1 - i));
  const blur = (v: number[]) =>
    v.map((value, i) => {
      const k = spread(i, 2);
      if (k === 2) return (at(v, i - 2) + 4 * at(v, i - 1) + 6 * value + 4 * at(v, i + 1) + at(v, i + 2)) / 16;
      return k === 1 ? (at(v, i - 1) + 2 * value + at(v, i + 1)) / 4 : value;
    });
  const steady = w.map((value, i) => {
    const k = spread(i, 3);
    if (!k) return value;
    const around: number[] = [];
    for (let j = -k; j <= k; j++) around.push(at(w, i + j));
    return around.sort((a, b) => a - b)[k];
  });
  return { x: blur(x), y: blur(y), w: blur(steady) };
}

/**
 * The samples from knot `b` to knot `c` as the engine draws them (`tessellate_vector_stroke`):
 * centripetal Catmull-Rom positions with monotone radii, x, y, radius after each other.
 */
function drawnSegment(line: Line, a: number, b: number, c: number, d: number): number[] {
  const { x, y, w } = line;
  const x1 = x[b];
  const y1 = y[b];
  const x2 = x[c];
  const y2 = y[c];
  const hasPrev = a >= 0;
  const hasNext = d >= 0;
  const x0 = hasPrev ? x[a] : 2 * x1 - x2;
  const y0 = hasPrev ? y[a] : 2 * y1 - y2;
  const x3 = hasNext ? x[d] : 2 * x2 - x1;
  const y3 = hasNext ? y[d] : 2 * y2 - y1;
  const radius = (i: number) => Math.max(0.5, w[i] / 2);
  const r1 = radius(b);
  const r2 = radius(c);
  const chord = Math.hypot(x2 - x1, y2 - y1);
  const h0 = Math.sqrt(Math.hypot(x1 - x0, y1 - y0));
  const h1 = Math.sqrt(chord);
  const h2 = Math.sqrt(Math.hypot(x3 - x2, y3 - y2));
  const s1 = (r2 - r1) / (h1 || 1);
  const slope = (s0: number, ha: number, hb: number) => {
    if (s0 * s1 <= 0) return 0;
    const w1 = 2 * hb + ha;
    const w2 = hb + 2 * ha;
    const m = (w1 + w2) / (w1 / s0 + w2 / s1);
    return Math.max(-3 * Math.abs(s1), Math.min(3 * Math.abs(s1), m));
  };
  const m1 = !hasPrev || h0 < 1e-4 ? s1 : slope((r1 - radius(a)) / h0, h0, h1);
  let m2 = s1;
  if (hasNext && h2 >= 1e-4) {
    const s2 = (radius(d) - r2) / h2;
    const w1 = 2 * h2 + h1;
    const w2 = h2 + 2 * h1;
    m2 = s1 * s2 <= 0 ? 0 : Math.max(-3 * Math.abs(s1), Math.min(3 * Math.abs(s1), (w1 + w2) / (w1 / s1 + w2 / s2)));
  }
  const d01 = Math.max(1e-4, h0);
  const d12 = Math.max(1e-4, h1);
  const d23 = Math.max(1e-4, h2);
  const steps = Math.max(2, Math.min(24, Math.ceil(chord / 4)));
  const out: number[] = [];
  for (let s = 0; s <= steps; s++) {
    const u = s / steps;
    const t = d01 + u * d12;
    const mix = (p: number, q: number, f: number) => p + (q - p) * f;
    const curve = (p0: number, p1: number, p2: number, p3: number) => {
      const a1 = mix(p0, p1, t / d01);
      const a2 = mix(p1, p2, (t - d01) / d12);
      const a3 = mix(p2, p3, (t - d01 - d12) / d23);
      const b1 = mix(a1, a2, t / (d01 + d12));
      const b2 = mix(a2, a3, (t - d01) / (d12 + d23));
      return mix(b1, b2, (t - d01) / d12);
    };
    const u2 = u * u;
    const u3 = u2 * u;
    const r = (2 * u3 - 3 * u2 + 1) * r1 + (u3 - 2 * u2 + u) * m1 * h1 + (3 * u2 - 2 * u3) * r2 + (u3 - u2) * m2 * h1;
    out.push(curve(x0, x1, x2, x3), curve(y0, y1, y2, y3), Math.max(Math.min(r1, r2), Math.min(Math.max(r1, r2), r)));
  }
  return out;
}

/** As few of the measured points as the engine's curve needs to stay within `tolerance` of all of them. */
function fit(line: Line, closed: boolean, tolerance: number): number[] {
  const n = line.x.length;
  if (n < 3) return n === 2 ? [0, 1] : [0];
  const knots = closed ? [...new Set([0, Math.floor(n / 3), Math.floor((2 * n) / 3)])] : [0, n - 1];
  /** Segments already within tolerance, by their four control knots. */
  const fine = new Set<string>();
  for (;;) {
    const count = knots.length;
    const segments = closed ? count : count - 1;
    const knot = (i: number) => (closed ? knots[(i + count) % count] : i < 0 || i >= count ? -1 : knots[i]);
    const found: number[] = [];
    let splitLast = false;
    for (let k = 0; k < segments; k++) {
      const [a, b, c, d] = [knot(k - 1), knot(k), knot(k + 1), knot(k + 2)];
      const key = `${a},${b},${c},${d}`;
      // A split changes the curve on both sides of it: the neighbour waits for the next round.
      if (splitLast || fine.has(key)) {
        splitLast = false;
        continue;
      }
      const span = (c - b + n) % n || n;
      const drawn = drawnSegment(line, a, b, c, d);
      let worst = -1;
      let most = tolerance;
      for (let s = 1; s < span; s++) {
        const i = (b + s) % n;
        let best = Infinity;
        let radius = 0;
        for (let p = 0; p + 3 < drawn.length; p += 3) {
          const dx = drawn[p + 3] - drawn[p];
          const dy = drawn[p + 4] - drawn[p + 1];
          const t = Math.max(0, Math.min(1, ((line.x[i] - drawn[p]) * dx + (line.y[i] - drawn[p + 1]) * dy) / (dx * dx + dy * dy || 1)));
          const ex = line.x[i] - drawn[p] - dx * t;
          const ey = line.y[i] - drawn[p + 1] - dy * t;
          const e = ex * ex + ey * ey;
          if (e < best) {
            best = e;
            radius = drawn[p + 2] + (drawn[p + 5] - drawn[p + 2]) * t;
          }
        }
        const error = Math.max(Math.sqrt(best), 1.6 * Math.abs(radius - Math.max(0.5, line.w[i] / 2)));
        if (error > most) {
          most = error;
          worst = i;
        }
      }
      splitLast = worst >= 0;
      if (worst >= 0) found.push(worst);
      else fine.add(key);
    }
    // Segments are skipped only after a split, so a round without one has looked at all of them.
    if (!found.length) return knots;
    knots.push(...found);
    knots.sort((a, b) => a - b);
  }
}

const hex = (rgb: number[]) => `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase();

/** The middle colour of the pixels given, which a few crossings of another colour do not move. */
function colorOf(pixels: number[], rgba: Uint8ClampedArray): string {
  const rgb = [0, 1, 2].map((c) => {
    const values = pixels.map((at) => rgba[at * 4 + c]).sort((a, b) => a - b);
    return values[values.length >> 1] ?? 0;
  });
  return hex(rgb);
}

/** Ramer, Douglas and Peucker on a ring of x, y pairs. */
function simplifyRing(ring: number[], tolerance: number): number[] {
  const n = ring.length / 2;
  let far = 0;
  for (let i = 1, most = 0; i < n; i++) {
    const d = Math.hypot(ring[i * 2] - ring[0], ring[i * 2 + 1] - ring[1]);
    if (d > most) {
      most = d;
      far = i;
    }
  }
  const keep = new Set([0, far]);
  const stack = [[0, far], [far, n]];
  while (stack.length) {
    const [from, to] = stack.pop()!;
    const ax = ring[from * 2];
    const ay = ring[from * 2 + 1];
    const dx = ring[(to % n) * 2] - ax;
    const dy = ring[(to % n) * 2 + 1] - ay;
    const length = Math.hypot(dx, dy) || 1;
    let split = -1;
    let most = tolerance;
    for (let i = from + 1; i < to; i++) {
      const d = Math.abs((ring[i * 2] - ax) * dy - (ring[i * 2 + 1] - ay) * dx) / length;
      if (d > most) {
        most = d;
        split = i;
      }
    }
    if (split < 0) continue;
    keep.add(split);
    stack.push([from, split], [split, to]);
  }
  return [...keep].sort((a, b) => a - b).flatMap((i) => [ring[i * 2], ring[i * 2 + 1]]);
}

/** Pairs of cell sides a contour crosses: top, right, bottom, left; the ink stays on the left. */
const CROSSINGS = [
  [], [3, 0], [0, 1], [3, 1], [1, 2], [3, 0, 1, 2], [0, 2], [3, 2],
  [2, 3], [2, 0], [0, 1, 2, 3], [2, 1], [1, 3], [1, 0], [0, 3], [],
];

/** The filled shapes: outline and holes of each piece of solid ink, on the half-covered edge. */
function shapes(solid: Uint8Array, mask: Uint8Array, ink: Ink, tolerance: number) {
  const { alpha, W, full } = ink;
  const piece = new Int32Array(solid.length);
  const members: number[][] = [];
  components(solid, W, (pixels) => {
    for (const p of pixels) piece[p] = members.length + 1;
    members.push(Array.from(pixels));
  });
  const nearSolid = (p: number) => around(W).some((offset) => solid[p + offset]);
  const level = (p: number) => {
    if (solid[p]) return Math.max(0.501, alpha[p] / full);
    return mask[p] || !nearSolid(p) ? 0 : Math.min(0.499, alpha[p] / full);
  };
  const next = new Map<number, number>();
  const at = new Map<number, [number, number, number]>();
  const done = new Uint8Array(solid.length);
  for (const pixels of members) {
    for (const s of pixels) {
      for (const cell of [s, s - 1, s - W, s - W - 1]) {
        if (done[cell]) continue;
        done[cell] = 1;
        const corners = [cell, cell + 1, cell + W + 1, cell + W];
        const v = corners.map(level);
        const code = v.reduce((sum, value, i) => sum | (value >= 0.5 ? 1 << i : 0), 0);
        const sides = [2 * cell, 2 * (cell + 1) + 1, 2 * (cell + W), 2 * cell + 1];
        const cross = CROSSINGS[code];
        for (let i = 0; i < cross.length; i += 2) {
          next.set(sides[cross[i]], sides[cross[i + 1]]);
          const side = cross[i];
          const [p, q] = [[0, 1], [1, 2], [3, 2], [0, 3]][side];
          const t = (0.5 - v[p]) / (v[q] - v[p]);
          const x = (corners[p] % W) + 0.5;
          const y = Math.floor(corners[p] / W) + 0.5;
          const flat = side === 0 || side === 2;
          at.set(sides[side], [flat ? x + t : x, flat ? y : y + t, piece[corners[v[p] >= 0.5 ? p : q]]]);
        }
      }
    }
  }

  const loops: { ring: number[]; area: number }[][] = members.map(() => []);
  for (const start of next.keys()) {
    const ring: number[] = [];
    const owner = at.get(start)![2];
    let side = start;
    while (next.has(side)) {
      const [x, y] = at.get(side)!;
      ring.push(x, y);
      const to = next.get(side)!;
      next.delete(side);
      side = to;
    }
    let area = 0;
    for (let i = 0; i < ring.length; i += 2) {
      const j = (i + 2) % ring.length;
      area += ring[i] * ring[j + 1] - ring[j] * ring[i + 1];
    }
    if (ring.length >= 6 && owner) loops[owner - 1].push({ ring, area: Math.abs(area) / 2 });
  }

  return loops.flatMap((found, i) => {
    found.sort((a, b) => b.area - a.area);
    const [outer, ...holes] = found
      .filter((loop, n) => !n || loop.area >= 4)
      .map((loop) => simplifyRing(loop.ring, Math.max(0.25, 0.3 * tolerance)));
    return outer && outer.length >= 6 ? [{ outer, holes: holes.filter((h) => h.length >= 6), pixels: members[i] }] : [];
  });
}

export function traceLines(rgba: Uint8ClampedArray, width: number, height: number, options: TraceOptions): TraceResult {
  const ink = inkOf(rgba, width, height);
  if (!ink) return { strokes: [], dropped: 0 };
  const { alpha, W, H, left, top, full, paper } = ink;
  const tolerance = 8 ** (0.5 - (options.detail ?? 0.5));
  const minLength = options.minLength ?? 6;
  const maxLineWidth = options.maxLineWidth ?? Math.max(24, Math.round(Math.max(width, height) / 80));

  // A little under half, so that a thin line falling between two rows of pixels stays whole.
  const half = Math.max(1, Math.round(full * 0.44));
  const mask = new Uint8Array(alpha.length);
  for (let p = 0; p < alpha.length; p++) mask[p] = alpha[p] >= half ? 1 : 0;
  // Ink on a scan is solid somewhere along it; clumps of paper grain never are.
  if (paper) {
    components(mask, W, (blob) => {
      if (!blob.some((p) => alpha[p] >= 0.65 * full)) for (const p of blob) mask[p] = 0;
    });
  }
  const dist = distance(mask, W, H);
  const solid = solidInk(mask, dist, W, H, maxLineWidth);
  const lines = solid ? mask.map((v, p) => (v && !solid[p] ? 1 : 0)) : mask;
  const skeleton = lines.slice();
  const pixels = thin(skeleton, W);
  keepBlobs(lines, skeleton, pixels, dist, W);
  let forks = 0;
  for (const p of pixels) if (COUNT[neighbourhood(skeleton, p, W)] !== 2) forks++;
  if (forks > MAX_FORKS) return { strokes: [], dropped: 0, busy: forks };
  const graph = graphOf(pixels, skeleton, dist, W);
  prune(graph);
  gather(graph);
  const links = pairUp(graph, dist, W);
  const sample = sampler(ink);

  const round = (v: number) => Math.round(v * 100) / 100;
  const opacity = round(full / 255);
  const source = (p: number) => (Math.floor(p / W) + top) * width + (p % W) + left;
  const inkColor = (found: () => number[]) => options.color ?? (paper ? '#000000' : colorOf(found(), rgba));
  const strokes: TracedStroke[] = [];
  let dropped = 0;

  for (const shape of solid ? shapes(solid, mask, ink, tolerance) : []) {
    const outline = (ring: number[]) =>
      Array.from({ length: ring.length / 2 }, (_, i): TraceKnot => [round(ring[i * 2] + left), round(ring[i * 2 + 1] + top), 1]);
    const step = Math.max(1, Math.floor(shape.pixels.length / 500));
    strokes.push({
      knots: outline(shape.outer),
      holes: shape.holes.map(outline),
      closed: true,
      color: inkColor(() => shape.pixels.filter((_, i) => i % step === 0).map(source)),
      opacity,
    });
  }

  const kept: { path: Path; line: Line }[] = [];
  for (const path of rejoin(paths(graph, links), sample)) {
    let line = measure(path, sample, dist, W);
    let { freeStart, freeEnd } = path;
    if (!path.closed && line.x.length > 1) {
      // Each end in turn is walked as the far one.
      for (let end = 0; end < 2; end++) {
        const free = end ? freeStart : freeEnd;
        if (solid && reachInto(line, solid, W)) {
          if (end) freeStart = false;
          else freeEnd = false;
        } else if (free) reachTip(line, sample);
        reverse(line);
      }
    }
    line = smooth(line, path.closed);
    let length = 0;
    for (let i = 1; i < line.x.length; i++) length += Math.hypot(line.x[i] - line.x[i - 1], line.y[i] - line.y[i - 1]);
    const n = line.x.length;
    const dot = !path.closed && length < 1.2;
    const extent = path.closed ? length : length + (line.w[0] + line.w[n - 1]) / 2;
    if (dot && freeStart && freeEnd) {
      // A dot has no direction to measure across: its width follows from how much ink there is.
      const middle = Math.floor(path.points[1]) * W + Math.floor(path.points[0]);
      line = { x: [line.x[n >> 1]], y: [line.y[n >> 1]], w: [dotWidth(ink, mask, middle)] };
    }
    if ((dot ? line.w[0] : extent) < minLength) dropped++;
    else kept.push({ path, line });
  }

  const slivers = hidden(kept.map((l) => l.line), W, H);
  for (const { path, line } of kept) {
    if (slivers.has(line)) continue;
    const n = line.x.length;
    const knots = fit(line, path.closed, tolerance).map(
      (i): TraceKnot => [round(line.x[i] + left), round(line.y[i] + top), round(Math.max(0.5, line.w[i]))]
    );
    strokes.push({
      knots,
      closed: path.closed,
      color: inkColor(() => {
        const found: number[] = [];
        for (let i = 0; i < n; i++) {
          const p = Math.floor(line.y[i]) * W + Math.floor(line.x[i]);
          if (alpha[p] >= full * 0.8) found.push(source(p));
        }
        if (!found.length) {
          for (let i = 0; i < path.points.length; i += 2) {
            found.push(source(Math.floor(path.points[i + 1]) * W + Math.floor(path.points[i])));
          }
        }
        return found;
      }),
      opacity,
    });
  }
  return { strokes, dropped };
}
