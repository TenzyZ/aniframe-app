/**
 * Several rendered frames on one picture, each labelled with a tiny built-in font, and
 * onion-skin ghosts. Works on raw RGBA, so it needs no canvas.
 */
export interface RgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array | Uint8ClampedArray;
}

/** 3x5 glyphs, one number per row, most significant bit on the left. */
const GLYPHS: Record<string, number[]> = {
  '0': [7, 5, 5, 5, 7],
  '1': [2, 6, 2, 2, 7],
  '2': [7, 1, 7, 4, 7],
  '3': [7, 1, 7, 1, 7],
  '4': [5, 5, 7, 1, 1],
  '5': [7, 4, 7, 1, 7],
  '6': [7, 4, 7, 5, 7],
  '7': [7, 1, 1, 1, 1],
  '8': [7, 5, 7, 5, 7],
  '9': [7, 5, 7, 1, 7],
  F: [7, 4, 7, 4, 4],
  X: [0, 5, 2, 5, 0],
  '-': [0, 0, 7, 0, 0],
};

const SCALE = 2;
const LABEL_HEIGHT = 5 * SCALE + 6;
const GAP = 6;

interface ContactSheetLayout {
  columns: number;
  rows: number;
  /** The size each frame is shown at. */
  tileWidth: number;
  tileHeight: number;
  width: number;
  height: number;
}

/** The grid that shows `count` frames of this shape largest within `maxSize` px. */
export function layoutContactSheet(count: number, frameWidth: number, frameHeight: number, maxSize: number): ContactSheetLayout {
  let best: ContactSheetLayout | null = null;
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const scale = Math.min(
      1,
      (maxSize - GAP * (columns + 1)) / (columns * frameWidth),
      (maxSize - GAP * (rows + 1) - LABEL_HEIGHT * rows) / (rows * frameHeight)
    );
    if (scale <= 0) continue;
    const tileWidth = Math.max(1, Math.floor(frameWidth * scale));
    const tileHeight = Math.max(1, Math.floor(frameHeight * scale));
    const width = columns * tileWidth + GAP * (columns + 1);
    const height = rows * (tileHeight + LABEL_HEIGHT) + GAP * (rows + 1);
    // At the same tile size, the squarer sheet.
    const better =
      !best ||
      tileWidth > best.tileWidth ||
      (tileWidth === best.tileWidth && Math.max(width, height) < Math.max(best.width, best.height));
    if (better) best = { columns, rows, tileWidth, tileHeight, width, height };
  }
  return best!;
}

/**
 * A grid of set rows and columns, for sheets where the place of a tile means something. Tiles are
 * `tileSide` px on their longest side, smaller when the sheet would be wider than `maxWidth`.
 */
export function gridLayout(
  columns: number,
  rows: number,
  frameWidth: number,
  frameHeight: number,
  tileSide: number,
  maxWidth = 1024
): ContactSheetLayout {
  const scale = Math.min(tileSide / Math.max(frameWidth, frameHeight), (maxWidth - GAP * (columns + 1)) / (columns * frameWidth));
  const tileWidth = Math.max(1, Math.floor(frameWidth * scale));
  const tileHeight = Math.max(1, Math.floor(frameHeight * scale));
  return {
    columns,
    rows,
    tileWidth,
    tileHeight,
    width: columns * tileWidth + GAP * (columns + 1),
    height: rows * (tileHeight + LABEL_HEIGHT) + GAP * (rows + 1),
  };
}

function drawLabel(sheet: RgbaImage, text: string, x: number, y: number, maxX: number): void {
  let left = x;
  for (const char of text) {
    const glyph = GLYPHS[char];
    if (glyph && left + 3 * SCALE <= maxX) {
      for (let row = 0; row < 5 * SCALE; row++) {
        for (let column = 0; column < 3 * SCALE; column++) {
          if (!(glyph[Math.floor(row / SCALE)] & (4 >> Math.floor(column / SCALE)))) continue;
          sheet.rgba.set([255, 255, 255, 255], ((y + row) * sheet.width + left + column) * 4);
        }
      }
    }
    left += 4 * SCALE;
  }
}

/** Dark sheet with one labelled tile per image, in reading order. */
export function composeContactSheet(layout: ContactSheetLayout, tiles: Array<{ image: RgbaImage; label: string }>): RgbaImage {
  const { columns, tileWidth, tileHeight, width, height } = layout;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set([40, 40, 40, 255], i);
  const sheet = { width, height, rgba };
  tiles.forEach(({ image, label }, i) => {
    const x = GAP + (i % columns) * (tileWidth + GAP);
    const y = GAP + Math.floor(i / columns) * (tileHeight + LABEL_HEIGHT + GAP);
    // Nearest neighbour: the renderer already scaled the frame, give or take a pixel.
    for (let row = 0; row < tileHeight; row++) {
      const sy = Math.min(image.height - 1, Math.floor((row * image.height) / tileHeight));
      for (let column = 0; column < tileWidth; column++) {
        const sx = Math.min(image.width - 1, Math.floor((column * image.width) / tileWidth));
        const from = (sy * image.width + sx) * 4;
        rgba.set(image.rgba.subarray(from, from + 4), ((y + row) * width + x + column) * 4);
      }
    }
    drawLabel(sheet, label, x, y + tileHeight + 4, x + tileWidth);
  });
  return sheet;
}

/**
 * Tints what is painted on each ghost over the picture. Multiplies, so the picture's own dark
 * lines stay dark. Ghosts have a transparent background and the picture's size.
 */
export function addOnionGhosts(
  picture: RgbaImage,
  ghosts: Array<{ image: RgbaImage; tint: [number, number, number] }>
): RgbaImage {
  const rgba = new Uint8Array(picture.rgba);
  for (const { image, tint } of ghosts) {
    for (let i = 0; i < rgba.length; i += 4) {
      const alpha = (image.rgba[i + 3] / 255) * 0.6;
      if (alpha === 0) continue;
      for (let c = 0; c < 3; c++) rgba[i + c] = Math.round(rgba[i + c] * (1 - alpha * (1 - tint[c] / 255)));
    }
  }
  return { width: picture.width, height: picture.height, rgba };
}
