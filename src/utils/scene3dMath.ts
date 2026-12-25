/**
 * Maths shared by the 3D MCP tools. An orbit camera at yaw 0 and pitch 0 stands on the +Z
 * side of its target and looks towards -Z, the same convention as the 3D lights.
 */
import { studioLightSphericalToCartesian } from './studio3DTypes';

export type Vec3 = [number, number, number];

export interface Orbit {
  yaw: number;
  pitch: number;
  distance: number;
}

const round = (n: number) => Math.round(n * 100) / 100 || 0;

export const roundVec = (v: readonly number[]): Vec3 => [round(v[0]), round(v[1]), round(v[2])];

export function orbitPosition(target: Vec3, { yaw, pitch, distance }: Orbit): Vec3 {
  const [x, y, z] = studioLightSphericalToCartesian(yaw, pitch, distance);
  return [target[0] + x, target[1] + y, target[2] + z];
}

export function orbitFrom(position: Vec3, target: Vec3): Orbit {
  const [x, y, z] = [position[0] - target[0], position[1] - target[1], position[2] - target[2]];
  const distance = Math.hypot(x, y, z);
  return {
    yaw: round((Math.atan2(x, z) * 180) / Math.PI),
    pitch: round((Math.asin(distance ? Math.max(-1, Math.min(1, y / distance)) : 0) * 180) / Math.PI),
    distance: round(distance),
  };
}

/** Lays straight-alpha RGBA pixels of the same size over an opaque picture, at `opacity`. */
export function compositeOver(
  under: Uint8Array | Uint8ClampedArray,
  over: Uint8Array | Uint8ClampedArray,
  opacity = 1
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(under.length);
  for (let i = 0; i < out.length; i += 4) {
    const a = (over[i + 3] / 255) * opacity;
    for (let c = 0; c < 3; c++) out[i + c] = over[i + c] * a + under[i + c] * (1 - a);
    out[i + 3] = 255;
  }
  return out;
}

/** The largest size with the document's shape whose long side is at most `maxSize`. */
export function fitWithin(width: number, height: number, maxSize: number) {
  const scale = Math.min(1, maxSize / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
