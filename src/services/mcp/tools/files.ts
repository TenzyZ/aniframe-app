/**
 * Documents, pictures in and files out. Agents write only new files in Documents/Aniframe
 * (`src-tauri/src/agent_files.rs` enforces it), and never touch the artist's own file.
 */
import { sanitizeImportedLayerName } from '../../../utils/fileDropImport';
import { sanitizeDocumentStem } from '../../../utils/saveManager/fileNameUtils';
import { MCP_LIMITS, coordinate, frame, layerId, objectSchema, revision, unitInterval, type JsonSchema } from '../mcpSchema';
import {
  ToolError,
  findLayer,
  isBackgroundLayer,
  isHiddenCel,
  hiddenCelMessage,
  isLockedWithAncestors,
  requireTimeline,
  textResult,
  type McpCrop,
  type McpEditorSnapshot,
  type McpTool,
} from '../mcpToolKit';
import { getTimelineCelIds } from '../../../utils/animationEngine';
import { guardCommit, requireIdle } from './commitGuard';

interface DocumentList {
  tabs: Array<{
    id: string;
    name: string;
    width: number;
    height: number;
    mode: 'animation' | 'drawing';
    unsaved: boolean;
    active: boolean;
  }>;
  recent: Array<{ id: string; name: string; lastOpened: string }>;
  folder: Array<{ file: string; bytes: number; modified: string }>;
}

interface ImageImportRequest {
  bytes: Uint8Array;
  name: string;
  fit: 'contain' | 'cover' | 'original';
  /** Top left of the placed picture; centred when left out. */
  x?: number;
  y?: number;
  opacity?: number;
  belowLayerId: string | null;
  /** Asked after the slow steps, right before the layer is added. */
  beforeCommit?: () => Promise<void>;
}

export interface ImageExportRequest {
  format: 'png' | 'jpeg' | 'webp';
  name?: string;
  frame?: number;
  layerId: string | null;
  transparent: boolean;
  scale: number;
  crop: McpCrop | null;
}

export interface AnimationExportRequest {
  format: 'mp4' | 'webm' | 'gif' | 'png_sequence';
  name?: string;
  /** Longest side in pixels; the canvas size when left out. */
  size?: number;
  fps?: number;
  transparent: boolean;
  perDrawing: boolean;
}

export interface ExportStatus {
  status: 'running' | 'done' | 'failed';
  format: AnimationExportRequest['format'];
  done: number;
  total: number;
  width: number;
  height: number;
  /** The movie or GIF, or the folder of a PNG sequence. */
  path?: string;
  bytes?: number;
  fps?: number;
  error?: string;
}

export interface RestorePoint {
  name: string;
  file: string;
  saved: string;
}

export interface FilesAdapter {
  listDocuments(): Promise<DocumentList>;
  /** Every restore point, newest first; `listDocuments` leaves them out. */
  listRestorePoints(): Promise<RestorePoint[]>;
  /**
   * Switches to an open tab or opens a document, and returns its tab ID. A restore point always
   * opens as a new copy. `beforeOpen` is asked once the file is read, right before the tab opens.
   */
  openDocument(target: { id: string } | { file: string }, beforeOpen?: () => Promise<void>): Promise<string>;
  saveCopy(docId: string, format: 'ink' | 'psd', name?: string): Promise<{ path: string; bytes: number }>;
  readImage(path: string): Promise<Uint8Array>;
  importImage(
    docId: string,
    request: ImageImportRequest
  ): Promise<{ layerId: string; x: number; y: number; width: number; height: number }>;
  exportImage(docId: string, request: ImageExportRequest): Promise<{ path: string; width: number; height: number; bytes: number }>;
  /** Starts an export; refused while another one runs. */
  startExport(docId: string, request: AnimationExportRequest): Promise<void>;
  /** The running or last export, after waiting up to `waitMs` for it to finish. */
  exportStatus(waitMs: number): Promise<ExportStatus | null>;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    files: FilesAdapter;
  }
}

/** Leaves the client an answer well before the native call deadline. */
const EXPORT_WAIT_MS = 15_000;
const MAX_NAME_LENGTH = 80;
/** The server takes 12 MiB a request, base64 included. */
const MAX_DATA_LENGTH = 12 * 1024 * 1024;

const fileName: JsonSchema = {
  type: 'string',
  minLength: 1,
  maxLength: MAX_NAME_LENGTH,
  description: 'File name without folder or extension. Defaults to the document name. A number is added if it is taken.',
};

function checkFileName(name: unknown): string | undefined {
  if (name === undefined) return undefined;
  const text = name as string;
  if (/[/\\]/.test(text)) throw new ToolError('name is a file name, not a path. Files go to Documents/Aniframe.');
  if (!sanitizeDocumentStem(text, '')) throw new ToolError('Give a name with letters or digits, or leave it out.');
  return text;
}

function decodeImageData(data: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(data.replace(/^data:image\/[a-z]+;base64,/, ''));
  } catch {
    throw new ToolError('data is not valid base64.');
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const starts = (text: string, at = 0) => binary.startsWith(text, at);
  const known =
    starts('\x89PNG\r\n\x1a\n') || starts('\xff\xd8\xff') || starts('GIF87a') || starts('GIF89a') || starts('BM') ||
    (starts('RIFF') && starts('WEBP', 8));
  if (!known) throw new ToolError('data must be a PNG, JPEG, WebP, BMP or GIF picture.');
  return bytes;
}

/** A layer that can be exported on its own. */
function requireShownLayer(snapshot: McpEditorSnapshot, visible: (id: string) => boolean, id: string) {
  const layer = findLayer(snapshot, id);
  if (isHiddenCel(snapshot, id)) throw new ToolError(hiddenCelMessage(snapshot, layer));
  if (!visible(id)) throw new ToolError(`Layer "${layer.name}" is hidden.`);
  return layer;
}

function exportAnswer(status: ExportStatus) {
  if (status.status === 'failed') throw new ToolError(`The export failed: ${status.error}`);
  const text =
    status.status === 'running'
      ? `Still exporting: ${status.done} of ${status.total} frames. Call export_status to wait for it, and do not edit the document until it is done.`
      : `Exported to ${status.path} (${status.width}x${status.height}, ${status.bytes} bytes).`;
  return textResult(text, { ...status });
}

export const filesTools: McpTool[] = [
  {
    name: 'document_list',
    title: 'List documents',
    description:
      'List the open tabs (size, animation or drawing, unsaved, which is active), recent documents and the project files in Documents/Aniframe. Use it to find what document_open can open.',
    schema: objectSchema({}),
    kind: 'read',
    linkOnly: true,
    needsDocument: false,
    async run({ adapter }) {
      const list = await adapter.groups.files.listDocuments();
      const summary = `${list.tabs.length} open tab(s), ${list.recent.length} recent document(s), ${list.folder.length} project(s) in the Aniframe folder.`;
      return {
        content: [{ type: 'text', text: summary }, { type: 'text', text: JSON.stringify(list) }],
        structuredContent: { ...list },
      };
    },
  },
  {
    name: 'document_open',
    title: 'Open document',
    description:
      'Switch to another open tab, or open a recent drawing or a project in Documents/Aniframe, then work in it. Give id or file from document_list. Other tabs and their unsaved work stay. Returns the canvas state.',
    schema: objectSchema({
      id: { type: 'string', minLength: 1, maxLength: 200, description: 'A tab or recent document ID.' },
      file: { type: 'string', minLength: 1, maxLength: 120, description: 'A file name in the Aniframe folder, e.g. "Hero.ink".' },
    }),
    kind: 'editor',
    linkOnly: true,
    needsDocument: false,
    async run({ args, adapter, options, showCanvas }) {
      const id = args.id as string | undefined;
      const file = args.file as string | undefined;
      if ((id === undefined) === (file === undefined)) throw new ToolError('Give id or file, not both.');
      const target = id !== undefined ? { id } : { file: file! };
      return showCanvas(await adapter.groups.files.openDocument(target, () => requireIdle(adapter, options)));
    },
  },
  {
    name: 'document_save',
    title: 'Save a copy',
    description:
      "Save a copy of the current document as a new project in Documents/Aniframe: .ink, or layered .psd for other apps. The artist's own file is not changed and the tab stays as it is.",
    schema: objectSchema({ format: { type: 'string', enum: ['ink', 'psd'], description: 'Defaults to ink.' }, name: fileName }),
    kind: 'editor',
    linkOnly: true,
    async run({ args, adapter, ctx }) {
      const format = (args.format as 'ink' | 'psd' | undefined) ?? 'ink';
      const saved = await adapter.groups.files.saveCopy(ctx.docId, format, checkFileName(args.name));
      return textResult(
        `Saved a copy to ${saved.path} (${saved.bytes} bytes). The artist's own file was not changed; saving it stays theirs.`,
        { ...saved }
      );
    },
  },
  {
    name: 'image_import',
    title: 'Import picture',
    description:
      'Put a picture on a new layer, for a reference, background or 3D render guide. Give path (a file on this computer; permanent connection only) or data (base64). PNG, JPEG, WebP, BMP or GIF. In an animation the layer shows in every frame.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        path: { type: 'string', minLength: 1, maxLength: 1024, description: 'Full path of a picture up to 32 MB.' },
        data: { type: 'string', minLength: 1, maxLength: MAX_DATA_LENGTH, description: 'The picture file as base64.' },
        name: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxLayerName },
        fit: {
          type: 'string',
          enum: ['contain', 'cover', 'original'],
          description: 'contain (default): whole picture inside the canvas. cover: fill the canvas. original: its own size.',
        },
        x: { ...coordinate, description: 'Left edge of the placed picture. Defaults to centred.' },
        y: { ...coordinate, description: 'Top edge of the placed picture. Defaults to centred.' },
        opacity: unitInterval,
        belowLayerId: { ...layerId, description: 'Put it under this layer. Leave out for the top.' },
      },
      ['expectedRevision']
    ),
    kind: 'write',
    async run(tool) {
      const { args, adapter, ctx, snapshot, options, finishWrite } = tool;
      const path = args.path as string | undefined;
      const data = args.data as string | undefined;
      if ((path === undefined) === (data === undefined)) throw new ToolError('Give path or data, not both.');
      if (path !== undefined && !options.link) {
        throw new ToolError('Reading a file needs the permanent agent connection. Send the picture as data instead.');
      }
      const check = await guardCommit(tool);
      const findBelow = (current: McpEditorSnapshot) => {
        if (args.belowLayerId === undefined) return null;
        const below = findLayer(current, args.belowLayerId as string);
        if (isBackgroundLayer(below)) throw new ToolError('Nothing shows below the Background paper. Choose another layer.');
        const folder = current.layers.find((l) => l.id === below.parentId);
        if (folder && isLockedWithAncestors(current, folder)) throw new ToolError('That folder is locked by the artist.');
        return below;
      };
      const below = findBelow(snapshot);
      const given = (args.name as string | undefined)?.trim();
      if (given === '') throw new ToolError('The layer name cannot be blank.');
      const bytes = path !== undefined ? await adapter.groups.files.readImage(path) : decodeImageData(data!);
      await check();
      const name = given ?? (path !== undefined ? sanitizeImportedLayerName(path) : 'Reference');
      const placed = await adapter.groups.files.importImage(ctx.docId, {
        bytes,
        name,
        fit: (args.fit as 'contain' | 'cover' | 'original' | undefined) ?? 'contain',
        x: args.x as number | undefined,
        y: args.y as number | undefined,
        opacity: args.opacity as number | undefined,
        belowLayerId: below?.id ?? null,
        beforeCommit: async () => void findBelow(await check()),
      });
      return finishWrite(
        `Placed "${name}" on a new layer at (${placed.x}, ${placed.y}), ${placed.width}x${placed.height}.`,
        [placed.layerId],
        { ...placed }
      );
    },
  },
  {
    name: 'image_export',
    title: 'Export picture',
    description:
      'Save the current picture, one frame or one layer as a PNG, JPEG or WebP file in Documents/Aniframe and return its path. transparent leaves out the Background paper.',
    schema: objectSchema({
      format: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: 'Defaults to png.' },
      name: fileName,
      frame: { ...frame, description: 'Animation only. Defaults to the current frame.' },
      layerId: { ...layerId, description: 'Export this layer or folder alone, without the Background paper.' },
      transparent: { type: 'boolean', description: 'png and webp only. Defaults to false.' },
      scale: { type: 'number', minimum: 0.05, maximum: 1, description: 'Shrink the result. Defaults to 1.' },
      crop: {
        ...objectSchema(
          {
            x: { type: 'integer', minimum: 0, maximum: MCP_LIMITS.maxCoordinate },
            y: { type: 'integer', minimum: 0, maximum: MCP_LIMITS.maxCoordinate },
            width: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxCoordinate },
            height: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxCoordinate },
          },
          ['x', 'y', 'width', 'height']
        ),
        description: 'Export only this area.',
      },
    }),
    kind: 'editor',
    linkOnly: true,
    async run({ args, adapter, ctx, snapshot }) {
      const format = (args.format as 'png' | 'jpeg' | 'webp' | undefined) ?? 'png';
      const at = args.frame as number | undefined;
      const only = args.layerId as string | undefined;
      const transparent = (args.transparent as boolean | undefined) ?? false;
      const crop = (args.crop as McpCrop | undefined) ?? null;
      if (at !== undefined) {
        const { totalFrames } = requireTimeline(snapshot);
        if (at >= totalFrames) throw new ToolError(`The timeline has ${totalFrames} frames (0..${totalFrames - 1}).`);
        if (only !== undefined) throw new ToolError('Give frame or layerId, not both.');
      }
      if (only !== undefined) requireShownLayer(snapshot, (id) => adapter.isLayerEffectivelyVisible(id), only);
      if (transparent && format === 'jpeg') throw new ToolError('JPEG has no transparency. Use png or webp.');
      if (crop && (crop.x + crop.width > snapshot.width || crop.y + crop.height > snapshot.height)) {
        throw new ToolError(`The crop must fit inside the ${snapshot.width}x${snapshot.height} document.`);
      }
      const file = await adapter.groups.files.exportImage(ctx.docId, {
        format,
        name: checkFileName(args.name),
        frame: at,
        layerId: only ?? null,
        transparent,
        scale: (args.scale as number | undefined) ?? 1,
        crop,
      });
      return textResult(`Exported to ${file.path} (${file.width}x${file.height}, ${file.bytes} bytes).`, { ...file });
    },
  },
  {
    name: 'animation_export',
    title: 'Export animation',
    description:
      'Export the animation to Documents/Aniframe as MP4 or WebM (needs FFmpeg), GIF, or a folder of numbered PNGs. A long export answers "running": wait with export_status.',
    schema: objectSchema(
      {
        format: { type: 'string', enum: ['mp4', 'webm', 'gif', 'png_sequence'] },
        name: fileName,
        size: { type: 'integer', minimum: 16, maximum: 3840, description: 'Longest side in pixels. Defaults to the canvas size.' },
        fps: { type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxFps, description: 'Defaults to the timeline. GIF up to 50.' },
        transparent: { type: 'boolean', description: 'png_sequence only: without the Background paper.' },
        perDrawing: { type: 'boolean', description: 'png_sequence only: one PNG per drawing, not per frame.' },
      },
      ['format']
    ),
    kind: 'editor',
    linkOnly: true,
    async run({ args, adapter, ctx, snapshot }) {
      const format = args.format as AnimationExportRequest['format'];
      const fps = args.fps as number | undefined;
      const transparent = (args.transparent as boolean | undefined) ?? false;
      const perDrawing = (args.perDrawing as boolean | undefined) ?? false;
      const timeline = requireTimeline(snapshot);
      if (format !== 'png_sequence' && (args.transparent !== undefined || args.perDrawing !== undefined)) {
        throw new ToolError('transparent and perDrawing only apply to png_sequence.');
      }
      if (perDrawing && fps !== undefined) throw new ToolError('perDrawing writes each drawing once, so fps does not apply.');
      if (perDrawing && getTimelineCelIds(timeline).length === 0) throw new ToolError('The animation has no drawings yet.');
      if (format === 'gif' && (fps ?? 0) > 50) throw new ToolError('GIF plays at 50 fps at most.');
      await adapter.groups.files.startExport(ctx.docId, {
        format,
        name: checkFileName(args.name),
        size: args.size as number | undefined,
        fps,
        transparent,
        perDrawing,
      });
      return exportAnswer((await adapter.groups.files.exportStatus(EXPORT_WAIT_MS))!);
    },
  },
  {
    name: 'export_status',
    title: 'Export status',
    description:
      'Wait up to 15 seconds for the running animation export and report its progress, or the file the last one wrote.',
    schema: objectSchema({}),
    kind: 'read',
    linkOnly: true,
    needsDocument: false,
    async run({ adapter }) {
      const status = await adapter.groups.files.exportStatus(EXPORT_WAIT_MS);
      if (!status) return textResult('No export has run since Aniframe started.', { status: 'none' });
      return exportAnswer(status);
    },
  },
];

export const filesGuide =
  "FILES: These need the permanent connection, except image_import with data. document_list shows the open tabs, recent documents and projects; document_open switches to one, so you need not ask for a new canvas to continue existing work. document_save writes a copy to Documents/Aniframe as .ink or .psd; the artist's own file is never changed. image_import puts a reference picture, background or 3D render on its own layer. image_export and animation_export write PNG, JPEG, WebP, MP4, WebM, GIF or numbered PNGs there and return the full path. After a running answer, wait with export_status and do not edit until it is done.";
