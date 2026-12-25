import { describe, expect, it } from 'vitest';
import type { VectorKnot, VectorStroke } from '../../types/editor';
import { importSvg, type SvgImportOptions } from '../svgImport';
import { parseTestXml } from './svgTestXml';

const canvas = { width: 200, height: 100 };
const run = (body: string, options: Partial<SvgImportOptions> = {}, attributes = 'width="200" height="100"') =>
  importSvg(
    `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`,
    { canvas, fit: 'original', currentColor: '#336699', ...options },
    parseTestXml
  );
const xy = (s: { knots: VectorKnot[] }) => s.knots.map((k) => [round(k.x), round(k.y)]);
const handles = (s: VectorStroke) =>
  s.knots.map((k) => [k.handleIn && [round(k.handleIn.x), round(k.handleIn.y)], k.handleOut && [round(k.handleOut.x), round(k.handleOut.y)]]);
const round = (v: number) => Math.round(v * 1000) / 1000;
const reported = (result: ReturnType<typeof run>) => Object.fromEntries(result.skipped.map((s) => [s.what, s.count]));

describe('SVG shapes', () => {
  it('turns every basic shape into exact strokes, named by id', () => {
    const { strokes } = run(`
      <line id="l" x1="1" y1="2" x2="30" y2="40" stroke="#000"/>
      <polyline points="0,0 10,0 10,10" fill="none" stroke="red"/>
      <polygon points="0 0, 20 0, 20 20"/>
      <rect x="5" y="6" width="10" height="20"/>
      <rect x="0" y="0" width="20" height="10" rx="4"/>
      <circle cx="50" cy="50" r="10"/>
      <ellipse cx="100" cy="50" rx="20" ry="10"/>`);
    const [line, polyline, polygon, rect, rounded, circle, ellipse] = strokes;
    expect(line).toMatchObject({ name: 'l', color: '#000000', baseWidth: 1, closed: false, curveType: 'bezier' });
    expect(xy(line)).toEqual([[1, 2], [30, 40]]);
    expect(line.fillColor).toBeUndefined();
    expect(xy(polyline)).toEqual([[0, 0], [10, 0], [10, 10]]);
    expect(polyline).toMatchObject({ color: '#ff0000', closed: false });
    expect(polygon).toMatchObject({ color: 'none', fillColor: '#000000', closed: true, baseWidth: 0 });
    expect(xy(rect)).toEqual([[5, 6], [15, 6], [15, 26], [5, 26]]);
    expect(xy(rounded)).toEqual([[4, 0], [16, 0], [20, 4], [20, 6], [16, 10], [4, 10], [0, 6], [0, 4]]);
    expect(handles(rounded)[1][1]).toEqual([18.209, 0]);
    expect(xy(circle)).toEqual([[60, 50], [50, 60], [40, 50], [50, 40]]);
    expect(handles(circle)[0]).toEqual([[60, 44.477], [60, 55.523]]);
    expect(xy(ellipse)).toEqual([[120, 50], [100, 60], [80, 50], [100, 40]]);
    expect(strokes.every((s) => s.id === '' && s.tool === 'pen')).toBe(true);
  });

  it('reads every path command, absolute and relative', () => {
    const { strokes } = run(`<path fill="none" stroke="#000" d="M10 10 L20 10 h5 v5 H30 V20 l1,1
      C40 20 50 30 60 30 s10 10 20 0 Q90 40 100 30 T120 30 z m5 5 l3 0"/>`);
    expect(strokes).toHaveLength(2);
    const [main, rest] = strokes;
    expect(main.closed).toBe(true);
    expect(xy(main)).toEqual([[10, 10], [20, 10], [25, 10], [25, 15], [30, 15], [30, 20], [31, 21], [60, 30], [80, 30], [100, 30], [120, 30]]);
    const h = handles(main);
    expect(h[6][1]).toEqual([40, 20]);
    expect(h[7]).toEqual([[50, 30], [70, 30]]);
    expect(h[8][0]).toEqual([70, 40]);
    // Quadratics become exact cubics; T mirrors the control point.
    expect(h[8][1]).toEqual([86.667, 36.667]);
    expect(h[9]).toEqual([[93.333, 36.667], [106.667, 23.333]]);
    expect(xy(rest)).toEqual([[15, 15], [18, 15]]);
  });

  it('turns arcs into cubics that stay on the circle, with packed flags', () => {
    const [arc] = run('<path fill="none" stroke="#000" d="M60 50 A10 10 0 1150 40"/>').strokes;
    expect(xy(arc)).toEqual([[60, 50], [50, 60], [40, 50], [50, 40]]);
    expect(handles(arc)[0][1]).toEqual([60, 55.523]);
  });

  it('keeps holes and separate parts of a filled path in one shape', () => {
    const [ring] = run('<path fill-rule="evenodd" d="M0 0h30v30h-30z M10 10h10v10h-10z"/>').strokes;
    expect(ring).toMatchObject({ fillColor: '#000000', fillRule: 'evenodd', closed: true });
    expect(ring.contours).toHaveLength(1);
    expect(xy(ring.contours![0])).toEqual([[10, 10], [20, 10], [20, 20], [10, 20]]);
    expect(ring.contours![0].closed).toBe(true);
  });
});

describe('SVG coordinates', () => {
  it('applies nested transforms, and scales the line width with them', () => {
    const [s] = run(`<g transform="translate(10,20) scale(2)"><g transform="rotate(90)">
      <line x1="0" y1="0" x2="5" y2="0" stroke="#000" stroke-width="3"/></g></g>`).strokes;
    expect(xy(s)).toEqual([[10, 20], [10, 30]]);
    expect(s).toMatchObject({ baseWidth: 6 });
    expect(s.knots[0].width).toBe(6);
    const [m] = run('<line x1="1" y1="1" x2="2" y2="1" stroke="#000" transform="matrix(1 0 0 1 4 5) skewX(45) rotate(180 1 1)"/>').strokes;
    expect(xy(m)).toEqual([[6, 6], [5, 6]]);
  });

  it('honours viewBox, preserveAspectRatio and units', () => {
    const box = '<rect x="0" y="0" width="10" height="10"/>';
    const meet = run(box, {}, 'width="200" height="100" viewBox="0 0 10 10"').strokes[0];
    expect(xy(meet)).toEqual([[50, 0], [150, 0], [150, 100], [50, 100]]);
    const start = run(box, {}, 'width="200" height="100" viewBox="0 0 10 10" preserveAspectRatio="xMinYMin meet"').strokes[0];
    expect(xy(start)[1]).toEqual([100, 0]);
    const stretched = run(box, {}, 'width="200" height="100" viewBox="0 0 10 10" preserveAspectRatio="none"').strokes[0];
    expect(xy(stretched)[2]).toEqual([200, 100]);
    const units = run('<rect x="1in" y="72pt" width="25.4mm" height="50%"/>', {}, 'width="200" height="100"').strokes[0];
    expect(xy(units)).toEqual([[96, 96], [192, 96], [192, 146], [96, 146]]);
  });

  it('places the drawing: contain, cover, original and a position', () => {
    const box = '<rect width="10" height="10"/>';
    const size = 'width="10" height="10"';
    expect(xy(run(box, { fit: 'contain' }, size).strokes[0])[0]).toEqual([50, 0]);
    expect(xy(run(box, { fit: 'cover' }, size).strokes[0])[0]).toEqual([0, -50]);
    expect(xy(run(box, {}, size).strokes[0])[0]).toEqual([95, 45]);
    const placed = run(box, { x: 3, y: 4 }, size);
    expect(xy(placed.strokes[0])[0]).toEqual([3, 4]);
    expect(placed).toMatchObject({ x: 3, y: 4, width: 10, height: 10 });
  });
});

describe('SVG paint', () => {
  it('follows attributes, style, simple rules, inheritance and currentColor', () => {
    const { strokes, skipped } = run(`
      <style>rect { fill: #111111 } .hot { fill: hsl(0, 100%, 50%) } #one { stroke: rgb(0 128 0); stroke-width: 4px }</style>
      <g fill="#999999" color="navy">
        <rect width="1" height="1"/>
        <rect class="hot big" width="1" height="1"/>
        <rect id="one" class="hot" width="1" height="1" style="fill: currentColor"/>
        <circle r="1" fill="#abc" fill-opacity="0.5" stroke="currentColor" stroke-opacity="50%" opacity="0.25"/>
        <circle r="1"/>
      </g>
      <circle r="1" fill="currentColor"/>`);
    expect(strokes.map((s) => s.fillColor)).toEqual(['#111111', '#ff0000', '#000080', '#aabbcc80', '#999999', '#336699']);
    expect(strokes[2]).toMatchObject({ color: '#008000', baseWidth: 4 });
    expect(strokes[3]).toMatchObject({ color: '#00008080', opacity: 0.25 });
    expect(skipped).toEqual([{ what: 'line corners drawn round', count: 1 }]);
  });

  it('multiplies group opacity down and says so only when shapes overlap', () => {
    const apart = run('<g opacity="0.5"><rect width="5" height="5"/><rect x="50" width="5" height="5"/></g>');
    expect(apart.strokes.map((s) => s.opacity)).toEqual([0.5, 0.5]);
    expect(reported(apart)).toEqual({});
    const over = run('<g opacity="0.5"><rect width="5" height="5"/><rect x="2" width="5" height="5" opacity="0.5"/></g>');
    expect(over.strokes.map((s) => s.opacity)).toEqual([0.5, 0.25]);
    expect(reported(over)).toEqual({ 'group opacity applied to each shape': 1 });
  });

  it('copies defs through use, with position and style', () => {
    const { strokes, skipped } = run(`
      <defs><g id="dot"><circle r="2"/></g><symbol id="bar" viewBox="0 0 2 2"><rect width="2" height="2"/></symbol></defs>
      <use href="#dot" x="10" y="20" fill="#ff0000"/>
      <use xlink:href="#bar" x="30" y="30" width="20" height="20"/>`);
    expect(strokes).toHaveLength(2);
    expect(strokes[0]).toMatchObject({ fillColor: '#ff0000' });
    expect(xy(strokes[0])[0]).toEqual([12, 20]);
    expect(xy(strokes[1])).toEqual([[30, 30], [50, 30], [50, 50], [30, 50]]);
    expect(skipped).toEqual([]);
  });
});

describe('what SVG has that strokes do not', () => {
  it('imports what it can and lists the rest with counts', () => {
    const result = run(`
      <defs>
        <linearGradient id="g"><stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff"/></linearGradient>
        <linearGradient id="h" href="#g"/>
        <pattern id="p"/><clipPath id="c"><rect width="1" height="1"/></clipPath>
      </defs>
      <rect width="5" height="5" fill="url(#g)"/>
      <rect width="5" height="5" fill="url(#h)" clip-path="url(#c)" filter="url(#f)"/>
      <rect width="5" height="5" fill="url(#p)" mask="url(#m)"/>
      <path d="M0 0L5 5" stroke="#000" stroke-dasharray="2 2" marker-end="url(#a)"/>
      <path d="M0 0L5 5L9 0" fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="1" y="1">hi</text><text>there</text>
      <image href="https://example.invalid/a.png"/>
      <use href="other.svg#x"/>
      <rect width="5" height="5"><animate attributeName="x"/></rect>
      <rect width="5" height="5" display="none"/>`);
    // The pattern-filled rectangle has nothing left to show, so it is not imported.
    expect(result.strokes.map((s) => s.fillColor)).toEqual(['#ff0000', '#ff0000', '#000000', undefined, '#000000']);
    expect(reported(result)).toEqual({
      'gradient replaced by a plain colour': 2,
      'pattern fill left out': 1,
      'clip path': 1,
      filter: 1,
      mask: 1,
      marker: 1,
      'dashed line drawn solid': 1,
      'line ends drawn round': 1,
      text: 2,
      image: 1,
      'link to another file': 1,
      animation: 1,
      'hidden element': 1,
    });
  });
});

describe('hostile SVG', () => {
  const refuses = (text: string, message: RegExp) =>
    expect(() => importSvg(text, { canvas, fit: 'original', currentColor: '#000000' }, parseTestXml)).toThrow(message);

  it('never runs or follows anything, and drops numbers it cannot draw', () => {
    const result = run(`
      <script>window.pwned = true</script><foreignObject><div/></foreignObject>
      <rect width="5" height="5" onload="alert(1)"/>
      <rect width="1e300" height="5"/>
      <path d="M0 0L1e999 4" stroke="#000"/>
      <path d="M0 0 L nonsense" stroke="#000"/>
      <circle r="5" transform="scale(1e200) scale(1e200)"/>`);
    expect(result.strokes.length).toBe(1);
    expect(reported(result)).toMatchObject({ script: 1, 'embedded page': 1, 'shape with numbers out of range': 3 });
  });

  it('bounds recursive and exploding use before expanding', () => {
    const loop = run('<g id="a"><use href="#a"/><rect width="1" height="1"/></g>');
    expect(loop.strokes.length).toBeGreaterThan(0);
    expect(reported(loop)).toMatchObject({ 'use that refers to itself': expect.any(Number) });
    let bomb = '<g id="l0"><rect width="1" height="1"/></g>';
    for (let i = 1; i <= 12; i++) bomb += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(10)}</g>`;
    refuses(`<svg width="10" height="10"><defs>${bomb}</defs><use href="#l12"/></svg>`, /too many elements.*Nothing was changed/i);
  });

  it('bounds repeated references even if the shapes themselves are hidden', () => {
    let chain = '<g id="l0"><rect display="none" width="1" height="1"/></g>';
    for (let i = 1; i <= 6; i++) chain += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(10)}</g>`;
    refuses(`<svg><defs>${chain}</defs><use href="#l6"/></svg>`, /too many elements.*Nothing was changed/i);
  });

  // Every element is matched against every rule, so both are bounded.
  it('refuses a stylesheet that would freeze the window', () => {
    const rect = '<rect width="1" height="1"/>';
    refuses(`<svg width="9" height="9"><style>${'.a{fill:red}'.repeat(2001)}</style>${rect}</svg>`, /style rules.*Nothing was changed/i);
    refuses(`<svg width="9" height="9"><style>${'a'.repeat(70_000)}</style><style>${'b'.repeat(70_000)}</style>${rect}</svg>`, /stylesheet.*Nothing was changed/i);
  });

  it('refuses entities, huge files, deep nesting, too many strokes and non-SVG', () => {
    refuses('<!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;">]><svg><text>&b;</text></svg>', /entities.*Nothing was changed/);
    refuses(`<svg>${' '.repeat(8 * 1024 * 1024)}</svg>`, /8 MB.*Nothing was changed/);
    refuses(`<svg>${'<g>'.repeat(80)}${'</g>'.repeat(80)}</svg>`, /nested.*Nothing was changed/);
    refuses(`<svg width="9" height="9">${'<rect width="1" height="1"/>'.repeat(5001)}</svg>`, /5000.*Nothing was changed/);
    refuses('<html/>', /not an SVG.*Nothing was changed/);
    refuses('<svg width="10" height="10"><text>only words</text></svg>', /nothing.*Nothing was changed/i);
  });
});
