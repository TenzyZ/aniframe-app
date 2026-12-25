/**
 * Turns an SVG drawing into strokes for a vector layer. The file is only read as XML: nothing in
 * it is put into the page, run or fetched. What strokes cannot show is counted and reported.
 */
import type { VectorKnot, VectorStroke } from '../types/editor';
import { computeStrokeBounds } from './vectorEngine';

export interface XmlElement {
  localName: string;
  getAttribute(name: string): string | null;
  children: ArrayLike<XmlElement>;
  textContent: string | null;
}

export interface SvgImportOptions {
  canvas: { width: number; height: number };
  fit: 'contain' | 'cover' | 'original';
  /** Left and top edge of the placed drawing. Centred without them. */
  x?: number;
  y?: number;
  /** What `currentColor` means where the file does not say. */
  currentColor: string;
}

export interface SvgImportResult {
  strokes: VectorStroke[];
  /** Everything left out or simplified, and how often. */
  skipped: { what: string; count: number }[];
  /** Where the drawing landed. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export const MAX_SVG_BYTES = 8 * 1024 * 1024;
const MAX_ELEMENTS = 50_000;
const MAX_DEPTH = 64;
const MAX_STROKES = 5_000;
const MAX_POINTS = 200_000;
const MAX_COORDINATE = 1_000_000;
const MAX_WIDTH = 4_096;
const MAX_STYLE_CHARS = 128 * 1024;
const MAX_STYLE_RULES = 2_000;

const refuse = (message: string): never => {
  throw new Error(`${message} Nothing was changed.`);
};

/** A point of an outline, with the Bezier handles on either side of it. */
interface Anchor {
  x: number;
  y: number;
  in?: [number, number];
  out?: [number, number];
}
interface Outline {
  anchors: Anchor[];
  closed: boolean;
}

/** `[a, b, c, d, e, f]` as in SVG's `matrix()`. */
type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const times = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const translate = (x: number, y: number): Matrix => [1, 0, 0, 1, x, y];
const scaling = (x: number, y: number): Matrix => [x, 0, 0, y, 0, 0];
const place = (m: Matrix, x: number, y: number): [number, number] => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];

const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;
const numbers = (text: string | null) => (text?.match(NUMBER) ?? []).map(Number);

function transformOf(text: string | null): Matrix {
  let matrix = IDENTITY;
  for (const [, name, args] of (text ?? '').matchAll(/(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^()]*)\)/g)) {
    const v = numbers(args);
    const angle = ((v[0] ?? 0) * Math.PI) / 180;
    const next: Matrix =
      name === 'matrix' && v.length === 6
        ? (v as Matrix)
        : name === 'translate'
          ? translate(v[0] ?? 0, v[1] ?? 0)
          : name === 'scale'
            ? scaling(v[0] ?? 1, v[1] ?? v[0] ?? 1)
            : name === 'rotate'
              ? times(
                  times(translate(v[1] ?? 0, v[2] ?? 0), [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 0, 0]),
                  translate(-(v[1] ?? 0), -(v[2] ?? 0))
                )
              : name === 'skewX'
                ? [1, 0, Math.tan(angle), 1, 0, 0]
                : name === 'skewY'
                  ? [1, Math.tan(angle), 0, 1, 0, 0]
                  : IDENTITY;
    matrix = times(matrix, next);
  }
  return matrix;
}

const UNITS: Record<string, number> = { px: 1, pt: 96 / 72, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, em: 16, ex: 8 };

/** A length in pixels; `whole` is what a percentage is of. */
function length(text: string | null | undefined, whole: number, fallback: number): number {
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(px|pt|pc|mm|cm|in|em|ex|%)?\s*$/.exec(text ?? '');
  if (!match) return fallback;
  const value = Number(match[1]);
  return match[2] === '%' ? (value * whole) / 100 : value * (UNITS[match[2] ?? 'px'] ?? 1);
}

/** The matrix that fits a viewBox into a viewport, as `preserveAspectRatio` says. */
function fitViewBox(box: number[], width: number, height: number, aspect: string | null): Matrix {
  const [minX, minY, boxWidth, boxHeight] = box;
  const [align, meet] = (aspect ?? 'xMidYMid meet').replace(/^\s*defer\s+/, '').trim().split(/\s+/);
  let sx = width / boxWidth;
  let sy = height / boxHeight;
  if (align !== 'none') sx = sy = meet === 'slice' ? Math.max(sx, sy) : Math.min(sx, sy);
  const free = (size: number, used: number, axis: string) =>
    align.includes(`${axis}Mid`) ? (size - used) / 2 : align.includes(`${axis}Max`) ? size - used : 0;
  return times(
    translate(free(width, boxWidth * sx, 'x'), free(height, boxHeight * sy, 'Y')),
    times(scaling(sx, sy), translate(-minX, -minY))
  );
}

// ----------------------------------------------------------------------------
// Colours
// ----------------------------------------------------------------------------

const NAMED = new Map(
  (
    'aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 ' +
    'black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 ' +
    'chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff ' +
    'darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 ' +
    'darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 ' +
    'darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f ' +
    'darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 ' +
    'dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ' +
    'ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 ' +
    'honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa ' +
    'lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff ' +
    'lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 ' +
    'lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 ' +
    'lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff ' +
    'maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db ' +
    'mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc ' +
    'mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 ' +
    'navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 ' +
    'orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee palevioletred db7093 ' +
    'papayawhip ffefd5 peachpuff ffdab9 peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 ' +
    'rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 ' +
    'sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb ' +
    'slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa springgreen 00ff7f steelblue 4682b4 ' +
    'tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 ' +
    'white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32'
  )
    .split(' ')
    .reduce<[string, string][]>((all, word, i, words) => (i % 2 ? all : [...all, [word, words[i + 1]]]), [])
);

/** `[r, g, b, alpha 0..1]`, or null for a colour that cannot be read. */
function rgba(text: string): [number, number, number, number] | null {
  const value = text.trim().toLowerCase();
  if (value === 'transparent') return [0, 0, 0, 0];
  const named = NAMED.get(value);
  const hex = named ?? /^#([0-9a-f]{3,8})$/.exec(value)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex;
    if (full.length !== 6 && full.length !== 8) return null;
    const byte = (i: number) => parseInt(full.slice(i, i + 2), 16);
    return [byte(0), byte(2), byte(4), full.length === 8 ? byte(6) / 255 : 1];
  }
  const call = /^(rgb|hsl)a?\(([^)]*)\)$/.exec(value);
  if (!call) return null;
  const parts = call[2].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const amount = (part: string, whole: number) => (part.endsWith('%') ? (parseFloat(part) / 100) * whole : parseFloat(part));
  const alpha = parts[3] === undefined ? 1 : amount(parts[3], 1);
  let color: number[];
  if (call[1] === 'rgb') {
    color = parts.slice(0, 3).map((p) => amount(p, 255));
  } else {
    const hue = ((parseFloat(parts[0]) % 360) + 360) % 360;
    const [saturation, light] = [parseFloat(parts[1]) / 100, parseFloat(parts[2]) / 100];
    const chroma = saturation * Math.min(light, 1 - light);
    color = [0, 8, 4].map((n) => {
      const k = (n + hue / 30) % 12;
      return (light - chroma * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
    });
  }
  if (!color.every(Number.isFinite) || !Number.isFinite(alpha)) return null;
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return [clamp(color[0]), clamp(color[1]), clamp(color[2]), Math.max(0, Math.min(1, alpha))];
}

const hexOf = ([r, g, b, a]: [number, number, number, number], opacity: number) => {
  const byte = (v: number) => Math.round(v).toString(16).padStart(2, '0');
  const alpha = Math.max(0, Math.min(1, a * opacity));
  return `#${byte(r)}${byte(g)}${byte(b)}${alpha >= 1 ? '' : byte(alpha * 255)}`;
};

// ----------------------------------------------------------------------------
// Geometry
// ----------------------------------------------------------------------------

/** Circle quarter as a cubic. */
const KAPPA = 0.5522847498307936;

function ellipse(cx: number, cy: number, rx: number, ry: number): Outline {
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  return {
    closed: true,
    anchors: [
      { x: cx + rx, y: cy, in: [cx + rx, cy - ky], out: [cx + rx, cy + ky] },
      { x: cx, y: cy + ry, in: [cx + kx, cy + ry], out: [cx - kx, cy + ry] },
      { x: cx - rx, y: cy, in: [cx - rx, cy + ky], out: [cx - rx, cy - ky] },
      { x: cx, y: cy - ry, in: [cx - kx, cy - ry], out: [cx + kx, cy - ry] },
    ],
  };
}

function rectangle(x: number, y: number, w: number, h: number, rx: number, ry: number): Outline {
  if (rx <= 0 || ry <= 0) {
    return { closed: true, anchors: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] };
  }
  const [ix, iy] = [rx * (1 - KAPPA), ry * (1 - KAPPA)];
  return {
    closed: true,
    anchors: [
      { x: x + rx, y, in: [x + ix, y] },
      { x: x + w - rx, y, out: [x + w - ix, y] },
      { x: x + w, y: y + ry, in: [x + w, y + iy] },
      { x: x + w, y: y + h - ry, out: [x + w, y + h - iy] },
      { x: x + w - rx, y: y + h, in: [x + w - ix, y + h] },
      { x: x + rx, y: y + h, out: [x + ix, y + h] },
      { x, y: y + h - ry, in: [x, y + h - iy] },
      { x, y: y + ry, out: [x, y + iy] },
    ],
  };
}

/** An elliptical arc as cubics, following the SVG conversion from end points to a centre. */
function arc(
  from: [number, number],
  radiusX: number,
  radiusY: number,
  degrees: number,
  large: boolean,
  sweep: boolean,
  to: [number, number]
): { c1: [number, number]; c2: [number, number]; end: [number, number] }[] {
  let rx = Math.abs(radiusX);
  let ry = Math.abs(radiusY);
  if (!rx || !ry) return [{ c1: from, c2: to, end: to }];
  if (from[0] === to[0] && from[1] === to[1]) return [];
  const phi = (degrees * Math.PI) / 180;
  const [cos, sin] = [Math.cos(phi), Math.sin(phi)];
  const [dx, dy] = [(from[0] - to[0]) / 2, (from[1] - to[1]) / 2];
  const [x1, y1] = [cos * dx + sin * dy, -sin * dx + cos * dy];
  const grow = Math.sqrt(Math.max(1, (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry)));
  rx *= grow;
  ry *= grow;
  const under = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const factor = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - under) / under));
  const [cx1, cy1] = [(factor * rx * y1) / ry, (-factor * ry * x1) / rx];
  const cx = cos * cx1 - sin * cy1 + (from[0] + to[0]) / 2;
  const cy = sin * cx1 + cos * cy1 + (from[1] + to[1]) / 2;
  const start = Math.atan2((y1 - cy1) / ry, (x1 - cx1) / rx);
  let delta = Math.atan2((-y1 - cy1) / ry, (-x1 - cx1) / rx) - start;
  if (!sweep && delta > 0) delta -= 2 * Math.PI;
  if (sweep && delta < 0) delta += 2 * Math.PI;
  const count = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-6));
  const step = delta / count;
  const handle = (4 / 3) * Math.tan(step / 4);
  const on = (a: number): [number, number] => [
    cx + rx * Math.cos(a) * cos - ry * Math.sin(a) * sin,
    cy + rx * Math.cos(a) * sin + ry * Math.sin(a) * cos,
  ];
  const tangent = (a: number): [number, number] => [
    -rx * Math.sin(a) * cos - ry * Math.cos(a) * sin,
    -rx * Math.sin(a) * sin + ry * Math.cos(a) * cos,
  ];
  return Array.from({ length: count }, (_, i) => {
    const [a, b] = [start + step * i, start + step * (i + 1)];
    const [p, q, tp, tq] = [on(a), on(b), tangent(a), tangent(b)];
    const end = i === count - 1 ? to : q;
    return {
      c1: [p[0] + handle * tp[0], p[1] + handle * tp[1]] as [number, number],
      c2: [q[0] - handle * tq[0], q[1] - handle * tq[1]] as [number, number],
      end,
    };
  });
}

const ARGUMENTS: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

/** Every path command. Reading stops at the first mistake, as browsers do. */
function pathOutlines(data: string): { outlines: Outline[]; broken: boolean } {
  const outlines: Outline[] = [];
  const separator = /[\s,]*/y;
  const number = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
  let at = 0;
  const skip = () => {
    separator.lastIndex = at;
    separator.exec(data);
    at = separator.lastIndex;
  };
  const read = (flag: boolean): number | null => {
    skip();
    if (flag) return data[at] === '0' || data[at] === '1' ? Number(data[at++]) : null;
    number.lastIndex = at;
    const match = number.exec(data);
    if (!match) return null;
    at = number.lastIndex;
    return Number(match[0]);
  };

  let current: Outline | null = null;
  let [x, y, startX, startY] = [0, 0, 0, 0];
  let command = '';
  /** The last control point, which `S` and `T` mirror. */
  let control: [number, number] | null = null;
  let kind = '';
  let points = 0;

  const open = () => {
    if (!current) {
      current = { anchors: [{ x, y }], closed: false };
      outlines.push(current);
    }
    return current;
  };
  const line = (tx: number, ty: number) => {
    open().anchors.push({ x: tx, y: ty });
    [x, y] = [tx, ty];
  };
  const curve = (c1: [number, number], c2: [number, number], end: [number, number]) => {
    const outline = open();
    outline.anchors[outline.anchors.length - 1].out = c1;
    outline.anchors.push({ x: end[0], y: end[1], in: c2 });
    [x, y] = end;
  };

  for (;;) {
    skip();
    if (at >= data.length) break;
    if (/[a-z]/i.test(data[at])) command = data[at++];
    else if (!command || command.toLowerCase() === 'z') return { outlines, broken: true };
    const name = command.toLowerCase();
    if (!(name in ARGUMENTS) || (!outlines.length && name !== 'm')) return { outlines, broken: true };
    const args: number[] = [];
    for (let i = 0; i < ARGUMENTS[name]; i++) {
      const value = read(name === 'a' && (i === 3 || i === 4));
      if (value === null) return { outlines, broken: true };
      args.push(value);
    }
    if ((points += 1) > MAX_POINTS) refuse(`The SVG has more than ${MAX_POINTS} points.`);
    const relative = command === name;
    const px = (v: number) => (relative ? x + v : v);
    const py = (v: number) => (relative ? y + v : v);
    const mirrored: [number, number] = control ? [2 * x - control[0], 2 * y - control[1]] : [x, y];
    let next: [number, number] | null = null;
    let nextKind = '';

    if (name === 'm') {
      [x, y] = [px(args[0]), py(args[1])];
      [startX, startY] = [x, y];
      current = null;
      open();
      // Further pairs after a move are lines.
      command = relative ? 'l' : 'L';
    } else if (name === 'z') {
      const outline = open();
      const [first, last] = [outline.anchors[0], outline.anchors[outline.anchors.length - 1]];
      if (outline.anchors.length > 1 && Math.hypot(first.x - last.x, first.y - last.y) < 1e-6) {
        first.in = last.in;
        outline.anchors.pop();
      }
      outline.closed = true;
      [x, y] = [startX, startY];
      current = null;
    } else if (name === 'l') {
      line(px(args[0]), py(args[1]));
    } else if (name === 'h') {
      line(px(args[0]), y);
    } else if (name === 'v') {
      line(x, py(args[0]));
    } else if (name === 'c' || name === 's') {
      const full = name === 'c';
      const c1: [number, number] = full ? [px(args[0]), py(args[1])] : kind === 'c' ? mirrored : [x, y];
      const rest = full ? args.slice(2) : args;
      next = [px(rest[0]), py(rest[1])];
      nextKind = 'c';
      curve(c1, next, [px(rest[2]), py(rest[3])]);
    } else if (name === 'q' || name === 't') {
      const q: [number, number] = name === 'q' ? [px(args[0]), py(args[1])] : kind === 'q' ? mirrored : [x, y];
      const end: [number, number] = name === 'q' ? [px(args[2]), py(args[3])] : [px(args[0]), py(args[1])];
      const toward = (p: [number, number]): [number, number] => [p[0] + (2 / 3) * (q[0] - p[0]), p[1] + (2 / 3) * (q[1] - p[1])];
      next = q;
      nextKind = 'q';
      curve(toward([x, y]), toward(end), end);
    } else {
      const end: [number, number] = [px(args[5]), py(args[6])];
      for (const piece of arc([x, y], args[0], args[1], args[2], args[3] === 1, args[4] === 1, end)) {
        curve(piece.c1, piece.c2, piece.end);
      }
    }
    control = next;
    kind = nextKind;
  }
  return { outlines, broken: false };
}

/** Whether the outline has a point where its direction changes at once. */
function hasCorner({ anchors, closed }: Outline): boolean {
  const n = anchors.length;
  return anchors.some((a, i) => {
    if (!closed && (i === 0 || i === n - 1)) return false;
    const before = anchors[(i + n - 1) % n];
    const after = anchors[(i + 1) % n];
    const from = a.in ?? before.out ?? [before.x, before.y];
    const to = a.out ?? after.in ?? [after.x, after.y];
    const turn = Math.atan2(to[1] - a.y, to[0] - a.x) - Math.atan2(a.y - from[1], a.x - from[0]);
    return Math.abs(Math.atan2(Math.sin(turn), Math.cos(turn))) > 0.02;
  });
}

// ----------------------------------------------------------------------------
// The document
// ----------------------------------------------------------------------------

/** Properties an element passes on to what is inside it. */
const INHERITED = [
  'fill', 'stroke', 'stroke-width', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'color', 'visibility',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray',
];
const OWN = ['opacity', 'display', 'clip-path', 'mask', 'filter', 'marker', 'marker-start', 'marker-mid', 'marker-end', 'mix-blend-mode', 'transform'];
type Style = Record<string, string>;

interface Rule {
  tag: string;
  classes: string[];
  id: string;
  weight: number;
  style: Style;
}

function declarations(text: string): Style {
  const style: Style = {};
  for (const part of text.split(';')) {
    const colon = part.indexOf(':');
    if (colon > 0) style[part.slice(0, colon).trim().toLowerCase()] = part.slice(colon + 1).replace(/!\s*important/i, '').trim();
  }
  return style;
}

const SILENT = new Set(['title', 'desc', 'metadata', 'defs', 'style', 'symbol', 'linearGradient', 'radialGradient', 'pattern', 'clipPath', 'mask', 'filter', 'marker', 'namedview']);
const LEFT_OUT: Record<string, string> = {
  script: 'script', foreignObject: 'embedded page', text: 'text', image: 'image',
  animate: 'animation', animateTransform: 'animation', animateMotion: 'animation', set: 'animation',
};
const SHAPES = new Set(['path', 'line', 'polyline', 'polygon', 'rect', 'circle', 'ellipse']);

function parseWithDom(text: string): XmlElement {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  if (doc.getElementsByTagName('parsererror').length) refuse('The SVG is not well-formed XML.');
  return doc.documentElement;
}

export function importSvg(
  text: string,
  options: SvgImportOptions,
  parse: (text: string) => XmlElement = parseWithDom
): SvgImportResult {
  if (text.length > MAX_SVG_BYTES || new TextEncoder().encode(text).length > MAX_SVG_BYTES) {
    refuse('The SVG is larger than 8 MB.');
  }
  // Entities can grow a small file without bound, so they are never expanded.
  if (/<!ENTITY/i.test(text)) refuse('The SVG declares entities, which Aniframe does not read.');
  const root = parse(text);
  if (root?.localName !== 'svg') refuse('The file is not an SVG drawing.');

  const skipped = new Map<string, number>();
  const report = (what: string) => skipped.set(what, (skipped.get(what) ?? 0) + 1);

  // Find the targets of references and the style rules, and check the size of the tree.
  const byId = new Map<string, XmlElement>();
  const rules: Rule[] = [];
  let elements = 0;
  let styleChars = 0;
  const survey = (element: XmlElement, depth: number) => {
    if (depth > MAX_DEPTH) refuse(`The SVG is nested more than ${MAX_DEPTH} deep.`);
    if ((elements += 1) > MAX_ELEMENTS) refuse('The SVG has too many elements.');
    const id = element.getAttribute('id');
    if (id && !byId.has(id)) byId.set(id, element);
    if (element.localName === 'style') {
      styleChars += element.textContent?.length ?? 0;
      if (styleChars > MAX_STYLE_CHARS) refuse('The SVG has a stylesheet larger than 128 KB.');
      // These patterns and the split below stay linear on broken CSS. An open comment runs to the end.
      const css = (element.textContent ?? '').replace(/\/\*[\s\S]*?(\*\/|$)/g, '');
      if (css.includes('@')) report('style rule that was not applied');
      // Every part but the last ended in `}`, and the rule in it starts after any brace left over.
      for (const part of css.replace(/@[^{;@]*(\{(?:[^{}]|\{[^{}]*\})*\}|;)/g, '').split('}').slice(0, -1)) {
        const open = part.lastIndexOf('{');
        const selectors = part.slice(part.lastIndexOf('{', open - 1) + 1, open);
        const body = part.slice(open + 1);
        if (open < 0 || !selectors) continue;
        for (const selector of selectors.split(',')) {
          const match = /^([a-zA-Z][\w-]*|\*)?((?:[.#][\w-]+)*)$/.exec(selector.trim());
          if (!match || (!match[1] && !match[2])) {
            report('style rule that was not applied');
            continue;
          }
          const classes = [...match[2].matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
          const target = /#([\w-]+)/.exec(match[2])?.[1] ?? '';
          const tag = match[1] && match[1] !== '*' ? match[1] : '';
          if (rules.length >= MAX_STYLE_RULES) refuse(`The SVG has more than ${MAX_STYLE_RULES} style rules.`);
          rules.push({ tag, classes, id: target, weight: (target ? 100 : 0) + classes.length * 10 + (tag ? 1 : 0), style: declarations(body) });
        }
      }
    }
    for (const child of Array.from(element.children)) survey(child, depth + 1);
  };
  survey(root, 0);
  rules.sort((a, b) => a.weight - b.weight);

  /** Presentation attributes, then style rules, then the style attribute. */
  const styleOf = (element: XmlElement, inherited: Style): Style => {
    const style: Style = {};
    for (const name of INHERITED) if (inherited[name] !== undefined) style[name] = inherited[name];
    const own: Style = {};
    for (const name of [...INHERITED, ...OWN]) {
      const value = element.getAttribute(name);
      if (value !== null && name !== 'transform') own[name] = value.trim();
    }
    const classes = (element.getAttribute('class') ?? '').split(/\s+/);
    for (const rule of rules) {
      if (rule.tag && rule.tag !== element.localName) continue;
      if (rule.id && rule.id !== element.getAttribute('id')) continue;
      if (rule.classes.every((c) => classes.includes(c))) Object.assign(own, rule.style);
    }
    Object.assign(own, declarations(element.getAttribute('style') ?? ''));
    for (const [name, value] of Object.entries(own)) if (value !== 'inherit') style[name] = value;
    if (style.transform) report('CSS transform that was not applied');
    return style;
  };

  // The drawing's own size, then where it goes on the canvas.
  const box = numbers(root.getAttribute('viewBox'));
  const boxed = box.length === 4 && box[2] > 0 && box[3] > 0;
  const natural = {
    width: length(root.getAttribute('width'), options.canvas.width, boxed ? box[2] : options.canvas.width),
    height: length(root.getAttribute('height'), options.canvas.height, boxed ? box[3] : options.canvas.height),
  };
  if (!(natural.width > 0 && natural.height > 0 && natural.width <= MAX_COORDINATE && natural.height <= MAX_COORDINATE)) {
    refuse('The SVG has no usable size.');
  }
  const ratios = [options.canvas.width / natural.width, options.canvas.height / natural.height];
  const scale = options.fit === 'contain' ? Math.min(...ratios) : options.fit === 'cover' ? Math.max(...ratios) : 1;
  const placed = {
    width: natural.width * scale,
    height: natural.height * scale,
    x: options.x ?? (options.canvas.width - natural.width * scale) / 2,
    y: options.y ?? (options.canvas.height - natural.height * scale) / 2,
  };
  const view = boxed ? { width: box[2], height: box[3] } : natural;
  const base = times(
    times(translate(placed.x, placed.y), scaling(scale, scale)),
    boxed ? fitViewBox(box, natural.width, natural.height, root.getAttribute('preserveAspectRatio')) : IDENTITY
  );

  const strokes: VectorStroke[] = [];
  let points = 0;
  // Check repeated references before constructing any points. Definitions only count when used.
  const hrefOf = (element: XmlElement) => element.getAttribute('href') ?? element.getAttribute('xlink:href') ?? '';
  const ancestors = new Set<XmlElement>();
  let visited = 0;
  const checkExpansion = (element: XmlElement, depth: number, referenced = false) => {
    if (ancestors.has(element)) return;
    if (depth > MAX_DEPTH) refuse(`The SVG is nested more than ${MAX_DEPTH} deep.`);
    if (++visited > MAX_ELEMENTS) refuse('The SVG expands to too many elements.');
    const tag = element.localName;
    if (tag === 'use') {
      const href = hrefOf(element);
      const target = href.startsWith('#') && byId.get(href.slice(1));
      if (!target) return;
      ancestors.add(element);
      checkExpansion(target, depth + 1, true);
      ancestors.delete(element);
    } else if (tag === 'svg' || tag === 'g' || tag === 'a' || tag === 'switch' || (tag === 'symbol' && referenced)) {
      ancestors.add(element);
      for (const child of Array.from(element.children)) checkExpansion(child, depth + 1);
      ancestors.delete(element);
    }
  };
  checkExpansion(root, 0);

  /** The first colour of a gradient, following `href` to where its stops are. */
  const gradientColor = (start: XmlElement): { color: string; opacity: number } | null => {
    let element: XmlElement | undefined = start;
    for (let i = 0; element && i < 8; i++) {
      const stop: XmlElement | undefined = Array.from(element.children).find((c) => c.localName === 'stop');
      if (stop) {
        const style = { ...declarations(stop.getAttribute('style') ?? '') };
        const color = style['stop-color'] ?? stop.getAttribute('stop-color') ?? 'black';
        return { color, opacity: parseFloat(style['stop-opacity'] ?? stop.getAttribute('stop-opacity') ?? '1') };
      }
      element = byId.get((element.getAttribute('href') ?? element.getAttribute('xlink:href') ?? '').slice(1));
    }
    return null;
  };

  const opacityOf = (value: string | undefined) => {
    const parsed = value === undefined ? 1 : value.endsWith('%') ? parseFloat(value) / 100 : parseFloat(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 1;
  };

  /** A fill or line colour as `#rrggbb(aa)`, or null for none. */
  const paint = (value: string, style: Style, opacity: number, role: 'fill' | 'line'): string | null => {
    let text = value.trim();
    const reference = /^url\(\s*['"]?#([^'")\s]+)['"]?\s*\)\s*(.*)$/.exec(text);
    if (reference) {
      const target = byId.get(reference[1]);
      const stop = target && /Gradient$/.test(target.localName) ? gradientColor(target) : null;
      if (stop) {
        report('gradient replaced by a plain colour');
        text = stop.color;
        opacity *= Number.isFinite(stop.opacity) ? stop.opacity : 1;
      } else {
        report(target?.localName === 'pattern' ? `pattern ${role} left out` : `${role} with a missing paint left out`);
        text = reference[2] || 'none';
      }
    }
    if (text === 'none') return null;
    if (text.toLowerCase() === 'currentcolor') text = style.color && style.color.toLowerCase() !== 'currentcolor' ? style.color : options.currentColor;
    const color = rgba(text);
    if (!color) {
      report('colour that could not be read');
      return '#000000';
    }
    return color[3] * opacity > 0 ? hexOf(color, opacity) : null;
  };

  const emit = (element: XmlElement, style: Style, matrix: Matrix, opacity: number, outlines: Outline[]) => {
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return report('hidden element');
    const fill = element.localName === 'line' ? null : paint(style.fill ?? '#000000', style, opacityOf(style['fill-opacity']), 'fill');
    const line = paint(style.stroke ?? 'none', style, opacityOf(style['stroke-opacity']), 'line');
    const sx = Math.hypot(matrix[0], matrix[1]);
    const sy = Math.hypot(matrix[2], matrix[3]);
    const widthScale = Math.sqrt(Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]));
    const lineWidth = length(style['stroke-width'], Math.hypot(view.width, view.height) / Math.SQRT2, 1) * widthScale;
    const stroked = line !== null && lineWidth > 0;
    if (!stroked && !fill) return;

    const placedOutlines = outlines
      .filter((o) => o.anchors.length > 1)
      .map((o) => ({
        closed: o.closed,
        anchors: o.anchors.map((a) => {
          const [x, y] = place(matrix, a.x, a.y);
          return {
            x,
            y,
            ...(a.in ? { in: place(matrix, ...a.in) } : {}),
            ...(a.out ? { out: place(matrix, ...a.out) } : {}),
          };
        }),
      }));
    if (!placedOutlines.length) return;
    const inRange = (v: number) => Number.isFinite(v) && Math.abs(v) <= MAX_COORDINATE;
    const drawable = placedOutlines.every((o) =>
      o.anchors.every((a) => [a.x, a.y, ...(a.in ?? []), ...(a.out ?? [])].every(inRange))
    );
    if (!drawable || (stroked && !(lineWidth <= MAX_WIDTH))) return report('shape with numbers out of range');

    if (stroked) {
      if (style['stroke-dasharray'] && style['stroke-dasharray'] !== 'none') report('dashed line drawn solid');
      if ((style['stroke-linecap'] ?? 'butt') !== 'round' && placedOutlines.some((o) => !o.closed)) report('line ends drawn round');
      if ((style['stroke-linejoin'] ?? 'miter') !== 'round' && placedOutlines.some(hasCorner)) report('line corners drawn round');
      if (Math.abs(sx - sy) > 0.01 * Math.max(sx, sy)) report('line width under uneven scaling averaged');
    }

    const width = stroked ? lineWidth : 0;
    const knotsOf = (o: Outline): VectorKnot[] =>
      o.anchors.map((a) => ({
        x: a.x,
        y: a.y,
        pressure: 1,
        width,
        timestamp: 0,
        ...(a.in ? { handleIn: { x: a.in[0], y: a.in[1] } } : {}),
        ...(a.out ? { handleOut: { x: a.out[0], y: a.out[1] } } : {}),
      }));
    const id = element.getAttribute('id');
    const add = (parts: Outline[]) => {
      const [main, ...rest] = parts;
      const knots = knotsOf(main);
      points += parts.reduce((n, o) => n + o.anchors.length, 0);
      if (points > MAX_POINTS) refuse(`The SVG has more than ${MAX_POINTS} points.`);
      if (strokes.length >= MAX_STROKES) refuse(`The SVG has more than ${MAX_STROKES} shapes, the most a layer holds.`);
      strokes.push({
        id: '',
        layerId: '',
        tool: 'pen',
        curveType: 'bezier',
        closed: main.closed,
        color: stroked ? line! : 'none',
        baseWidth: width,
        opacity,
        knots,
        ...(rest.length ? { contours: rest.map((o) => ({ knots: knotsOf(o), closed: o.closed })) } : {}),
        ...(fill ? { fillColor: fill } : {}),
        ...(fill && style['fill-rule'] === 'evenodd' ? { fillRule: 'evenodd' as const } : {}),
        ...(id ? { name: id } : {}),
        bounds: computeStrokeBounds(knots, main.closed, 'bezier'),
      });
    };
    // A filled shape needs its outlines together for the holes; lines are easier to edit apart.
    if (fill) add(placedOutlines);
    else placedOutlines.forEach((o) => add([o]));
  };

  const walk = (element: XmlElement, inherited: Style, matrix: Matrix, opacity: number, inside: Set<XmlElement>, depth: number, referenced: boolean) => {
    const tag = element.localName;
    if (LEFT_OUT[tag]) return report(LEFT_OUT[tag]);
    if (SILENT.has(tag) && !(tag === 'symbol' && referenced)) return;
    const style = styleOf(element, inherited);
    if (style.display === 'none') return report('hidden element');
    for (const [name, what] of [['clip-path', 'clip path'], ['mask', 'mask'], ['filter', 'filter']]) {
      if (style[name] && style[name] !== 'none') report(what);
    }
    if (['marker', 'marker-start', 'marker-mid', 'marker-end'].some((m) => style[m] && style[m] !== 'none')) report('marker');
    if (style['mix-blend-mode'] && style['mix-blend-mode'] !== 'normal') report('blend mode');
    let at = times(matrix, transformOf(element.getAttribute('transform')));
    const own = opacityOf(style.opacity);
    const combined = opacity * own;
    const attr = (name: string, whole: number, fallback = 0) => length(element.getAttribute(name), whole, fallback);
    const w = (name: string, fallback = 0) => attr(name, view.width, fallback);
    const h = (name: string, fallback = 0) => attr(name, view.height, fallback);

    if (SHAPES.has(tag)) {
      for (const child of Array.from(element.children)) if (LEFT_OUT[child.localName]) report(LEFT_OUT[child.localName]);
      let outlines: Outline[] = [];
      if (tag === 'path') {
        const path = pathOutlines(element.getAttribute('d') ?? '');
        if (path.broken) report('path with errors cut short');
        outlines = path.outlines;
      } else if (tag === 'line') {
        outlines = [{ closed: false, anchors: [{ x: w('x1'), y: h('y1') }, { x: w('x2'), y: h('y2') }] }];
      } else if (tag === 'polyline' || tag === 'polygon') {
        const v = numbers(element.getAttribute('points'));
        const anchors = Array.from({ length: Math.floor(v.length / 2) }, (_, i) => ({ x: v[2 * i], y: v[2 * i + 1] }));
        outlines = [{ closed: tag === 'polygon', anchors }];
      } else if (tag === 'rect') {
        const [width, height] = [w('width'), h('height')];
        if (!(width > 0 && height > 0)) return;
        let rx = w('rx', -1);
        let ry = h('ry', -1);
        if (rx < 0) rx = Math.max(0, ry);
        if (ry < 0) ry = rx;
        outlines = [rectangle(w('x'), h('y'), width, height, Math.min(rx, width / 2), Math.min(ry, height / 2))];
      } else {
        const radius = tag === 'circle' ? attr('r', Math.hypot(view.width, view.height) / Math.SQRT2) : 0;
        const rx = tag === 'circle' ? radius : w('rx');
        const ry = tag === 'circle' ? radius : h('ry');
        if (!(rx > 0 && ry > 0)) return;
        outlines = [ellipse(w('cx'), h('cy'), rx, ry)];
      }
      emit(element, style, at, combined, outlines);
      return;
    }

    const children = () => {
      const first = strokes.length;
      inside.add(element);
      for (const child of Array.from(element.children)) walk(child, style, at, combined, inside, depth + 1, false);
      inside.delete(element);
      // Group opacity is applied to each shape, which shows only where they overlap.
      if (own < 1) {
        const made = strokes.slice(first).map((s) => s.bounds);
        const overlap = made.some((a, i) =>
          made.slice(i + 1).some((b) => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY)
        );
        if (overlap) report('group opacity applied to each shape');
      }
    };

    if (tag === 'use') {
      const href = hrefOf(element);
      if (!href.startsWith('#')) return report('link to another file');
      const target = byId.get(href.slice(1));
      if (!target) return report('use of a missing element');
      if (inside.has(target) || target === element) return report('use that refers to itself');
      at = times(at, translate(w('x'), h('y')));
      const targetBox = numbers(target.getAttribute('viewBox'));
      if ((target.localName === 'symbol' || target.localName === 'svg') && targetBox.length === 4 && targetBox[2] > 0 && targetBox[3] > 0) {
        at = times(at, fitViewBox(targetBox, w('width', view.width), h('height', view.height), target.getAttribute('preserveAspectRatio')));
      }
      inside.add(element);
      walk(target, style, at, combined, inside, depth + 1, true);
      inside.delete(element);
      return;
    }
    if (tag === 'svg' && element !== root) {
      at = times(at, translate(w('x'), h('y')));
      const inner = numbers(element.getAttribute('viewBox'));
      if (inner.length === 4 && inner[2] > 0 && inner[3] > 0) {
        at = times(at, fitViewBox(inner, w('width', view.width), h('height', view.height), element.getAttribute('preserveAspectRatio')));
      }
      return children();
    }
    if (tag === 'svg' || tag === 'g' || tag === 'a' || tag === 'switch' || tag === 'symbol') return children();
    report('unsupported element');
  };

  walk(root, {}, base, 1, new Set(), 0, false);
  if (!strokes.length) refuse('There is nothing in this SVG that can become strokes.');
  return { strokes, skipped: [...skipped].map(([what, count]) => ({ what, count })), ...placed };
}
