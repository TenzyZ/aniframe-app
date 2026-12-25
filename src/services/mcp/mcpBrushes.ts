/**
 * The artist's brush library for agents: a short list to choose from, and one brush in the
 * native format with its tip images. The artist's own tuned settings apply; the brush selected
 * in the editor does not change.
 */
import { getEffectiveBrushSettings } from '../../utils/brushPresetManager';
import { getCachedCustomBrushes, hydrateCustomBrush, isBuiltinBrushDeleted } from '../../utils/brushStorage';
import { buildNativeBrushConfigPayload, fnv1aHashHex } from '../../utils/nativeEngineBridge';
import { BUILTIN_BRUSHES } from '../../utils/presetBrushes';
import { MCP_BRUSH_CATEGORIES, type McpBrushCategory } from './mcpCatalog';
import type { McpBrushTip } from './mcpIpc';

export interface McpBrushInfo {
  id: string;
  name: string;
  category: McpBrushCategory;
  description: string;
  /** Diameter the artist uses it at, in document pixels. */
  defaultSize: number;
}

export interface McpResolvedBrush {
  name: string;
  config: Record<string, unknown>;
  tips: McpBrushTip[];
}

const PNG_DATA_URL = 'data:image/png;base64,';

function isAgentCategory(category: string): category is McpBrushCategory {
  return (MCP_BRUSH_CATEGORIES as readonly string[]).includes(category);
}

export function listAgentBrushes(category?: McpBrushCategory): McpBrushInfo[] {
  const builtin = BUILTIN_BRUSHES.flatMap((b): McpBrushInfo[] =>
    isAgentCategory(b.category) && !isBuiltinBrushDeleted(b.id)
      ? [{
          id: b.id,
          name: b.name,
          category: b.category,
          description: b.desc,
          defaultSize: Math.round(getEffectiveBrushSettings(b.id).size ?? b.settings.size ?? 12),
        }]
      : []
  );
  const custom = getCachedCustomBrushes().map((b): McpBrushInfo => ({
    id: b.id,
    name: b.name,
    category: 'custom',
    description: b.desc ?? '',
    defaultSize: Math.round(b.size),
  }));
  return [...builtin, ...custom].filter((b) => !category || b.category === category);
}

/** The PNG behind a tip URL as base64. Imported tips can be WebP or JPEG, so those are redrawn. */
async function tipPng(url: string): Promise<string> {
  if (url.startsWith(PNG_DATA_URL)) return url.slice(PNG_DATA_URL.length);
  const img = new Image();
  img.src = url;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.min(1024, img.naturalWidth));
  canvas.height = Math.max(1, Math.min(1024, img.naturalHeight));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('The brush tip could not be read.');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png').slice(PNG_DATA_URL.length);
}

export async function resolveAgentBrush(id: string): Promise<McpResolvedBrush | null> {
  const info = listAgentBrushes().find((b) => b.id === id);
  if (!info) return null;
  // Imported brushes keep their images on disk until they are used.
  if (info.category === 'custom') await hydrateCustomBrush(id);
  const settings = getEffectiveBrushSettings(id);
  const config = await buildNativeBrushConfigPayload('brush', settings, '#000000', '#ffffff');
  // Tip images go along with the strokes, because agent strokes are painted apart from the GPU
  // that holds the artist's uploaded tips. Keys match those in the config.
  const urls = settings.subTips?.length
    ? settings.subTips.map((tip) => tip.dataUrl)
    : settings.customTipDataUrl
      ? [settings.customTipDataUrl]
      : [];
  const keys = urls.map((url) => `tip:${fnv1aHashHex(url)}`);
  const tips = await Promise.all(urls.map(async (url, i) => ({ key: keys[i], png: await tipPng(url) })));
  return {
    name: info.name,
    config: settings.subTips?.length ? { ...config, subTipKeys: keys } : { ...config, tipKey: keys[0] ?? null },
    tips: [...new Map(tips.map((tip) => [tip.key, tip])).values()],
  };
}
