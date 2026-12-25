/**
 * Where a storyboard's pictures and notes go on a page, and the page itself (white paper with
 * a border around every picture). Pure, so it can be tested without a canvas.
 */
export const PANEL_ASPECTS = {
  '16:9': 16 / 9,
  '2.39:1': 2.39,
  '4:3': 4 / 3,
  '9:16': 9 / 16,
  '1:1': 1,
} as const;

export type PanelAspect = keyof typeof PANEL_ASPECTS;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The line height the text engine uses for horizontal text, in ems. */
const LINE_HEIGHT = 1.25;
/** Narrower than this, in ems, and notes are hard to read. */
const MIN_NOTE_EMS = 16;
/** Latin letters average a little over half an em; kana, kanji and hangul take a whole one. */
const advance = (char: string) => (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]/u.test(char) ? 1 : 0.58);
const textWidth = (text: string) => [...text].reduce((sum, char) => sum + advance(char), 0);

/** The largest rectangle of this aspect ratio centred in the box. */
export function fitRect(box: Rect, aspect: number): Rect {
  const width = Math.floor(Math.min(box.width, box.height * aspect));
  const height = Math.floor(Math.min(box.height, box.width / aspect));
  return {
    x: box.x + Math.floor((box.width - width) / 2),
    y: box.y + Math.floor((box.height - height) / 2),
    width,
    height,
  };
}

/** Breaks a line at spaces, or inside a word only when the word is longer than the line. */
export function wrapText(text: string, maxEms: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.trim().split(/\s+/)) {
    const joined = line ? `${line} ${word}` : word;
    if (textWidth(joined) <= maxEms) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const char of word) {
      if (line && textWidth(line + char) > maxEms) {
        lines.push(line);
        line = '';
      }
      line += char;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function clip(lines: string[], count: number, maxEms: number): string[] {
  if (lines.length <= count) return lines;
  const shown = lines.slice(0, count);
  let last = shown[count - 1];
  while (last && textWidth(`${last}…`) > maxEms) last = last.slice(0, -1);
  shown[count - 1] = `${last}…`;
  return shown;
}

interface StoryboardPanelLayout {
  picture: Rect;
  /** Top left of the notes under the picture, and the width they wrap in: the picture's, unless it is tall or narrow. */
  text: { x: number; y: number; width: number };
  lines: string[];
  truncated: boolean;
}

interface StoryboardLayout {
  columns: number;
  rows: number;
  fontSize: number;
  panels: StoryboardPanelLayout[];
}

/**
 * The grid that gives the biggest pictures while still showing the notes. `notes` holds each
 * panel's lines before wrapping. Null when the canvas is too small for that many panels.
 */
export function layoutStoryboard(
  width: number,
  height: number,
  aspect: number,
  notes: string[][]
): StoryboardLayout | null {
  const count = notes.length;
  const short = Math.min(width, height);
  const margin = Math.max(4, Math.round(short * 0.02));
  const minFont = Math.max(10, Math.round(short / 90));
  const maxFont = Math.max(minFont, Math.round(short / 40));
  let best: { score: number; layout: StoryboardLayout } | null = null;

  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const cellW = Math.floor((width - margin * (columns + 1)) / columns);
    const cellH = Math.floor((height - margin * (rows + 1)) / rows);
    if (cellW < 48 || cellH < 48) continue;
    const fontSize = Math.min(maxFont, Math.max(minFont, Math.round(cellW / 26)));
    const lineHeight = fontSize * LINE_HEIGHT;
    const gap = Math.ceil(fontSize / 2);
    const fit = (noteWidth: number) => {
      const ems = noteWidth / fontSize;
      const wrapped = notes.map((lines) => lines.flatMap((line) => wrapText(line, ems)));
      const wanted = Math.max(...wrapped.map((lines) => lines.length));
      // The notes may take up to 45% of a cell, but always get one line.
      const shown = Math.min(wanted, Math.max(1, Math.floor((cellH * 0.45) / lineHeight)));
      const pictureBox = { x: 0, y: 0, width: cellW, height: cellH - gap - Math.ceil(shown * lineHeight) };
      return { noteWidth, ems, wrapped, wanted, shown, size: fitRect(pictureBox, aspect) };
    };
    // Notes as wide as the picture take more lines, which can make the picture narrower again.
    // Tall pictures, and any too narrow to read under, keep the width of the cell.
    let cell = fit(cellW);
    while (aspect >= 1 && cell.size.width < cell.noteWidth) {
      if (cell.size.width < MIN_NOTE_EMS * fontSize) {
        cell = fit(cellW);
        break;
      }
      cell = fit(cell.size.width);
    }
    const { noteWidth, ems, wrapped, wanted, shown, size } = cell;
    if (size.width < 32 || size.height < 24) continue;
    const score = size.width * size.height * (0.4 + (0.6 * shown) / wanted);
    if (best && score <= best.score) continue;
    const panels = wrapped.map((lines, i) => {
      const x = margin + (i % columns) * (cellW + margin);
      const y = margin + Math.floor(i / columns) * (cellH + margin);
      const picture = { x: x + Math.floor((cellW - size.width) / 2), y, width: size.width, height: size.height };
      return {
        picture,
        text: { x: x + Math.floor((cellW - noteWidth) / 2), y: y + size.height + gap, width: noteWidth },
        lines: clip(lines, shown, ems),
        truncated: lines.length > shown,
      };
    });
    best = { score, layout: { columns, rows, fontSize, panels } };
  }
  return best?.layout ?? null;
}

/** RGBA pixels of a white page with a dark border just outside every picture. */
export function paintStoryboardPage(width: number, height: number, pictures: Rect[]): Uint8Array {
  const rgba = new Uint8Array(width * height * 4).fill(255);
  const pixels = new Uint32Array(rgba.buffer);
  // #333333, the same in either byte order apart from alpha, which stays 255.
  const ink = new Uint32Array(new Uint8Array([51, 51, 51, 255]).buffer)[0];
  const fill = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = Math.max(0, y0); y < Math.min(height, y1); y++) {
      pixels.fill(ink, y * width + Math.max(0, x0), y * width + Math.min(width, x1));
    }
  };
  const t = Math.max(1, Math.round(Math.min(width, height) / 540));
  for (const { x, y, width: w, height: h } of pictures) {
    fill(x - t, y - t, x + w + t, y);
    fill(x - t, y + h, x + w + t, y + h + t);
    fill(x - t, y, x, y + h);
    fill(x + w, y, x + w + t, y + h);
  }
  return rgba;
}
