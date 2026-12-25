/**
 * The tracing guide: a picture shown over the canvas for tracing and alignment. It is view state
 * in `useReferenceOverlayStore`, so it cannot reach a saved file or an export.
 */
import { useReferenceOverlayStore } from '../../../stores/useReferenceOverlayStore';
import { MCP_LIMITS, coordinate, objectSchema, unitInterval, type JsonSchema } from '../mcpSchema';
import { ToolError, textResult, type McpTool } from '../mcpToolKit';
import { requireIdle } from './commitGuard';
import { decodePicture, pictureProperties, readPicture } from './raster';

const size: JsonSchema = { type: 'number', minimum: 1, maximum: MCP_LIMITS.maxCoordinate };

export const referenceOverlayTools: McpTool[] = [
  {
    name: 'guide_set',
    title: 'Set tracing guide',
    description:
      'Show a picture over the canvas to trace or compare against. It is not a layer and is never saved or exported. Give path or data the first time; later calls move, resize, fade or hide it. One side alone keeps the shape.',
    schema: objectSchema({
      ...pictureProperties,
      x: coordinate,
      y: coordinate,
      width: size,
      height: size,
      opacity: unitInterval,
      visible: { type: 'boolean' },
    }),
    kind: 'editor',
    async run(tool) {
      const { args, ctx, snapshot } = tool;
      const store = useReferenceOverlayStore.getState();
      const current = store.guides[ctx.docId];
      const fresh = args.path !== undefined || args.data !== undefined;
      if (!fresh && !current) throw new ToolError('There is no guide yet. Give path or data.');
      const image = fresh ? await decodePicture(tool, await readPicture(tool), 'original') : current.image;
      await requireIdle(tool.adapter, tool.options);
      tool.readSnapshot();
      const aspect = image.width / image.height;
      let width = args.width as number | undefined;
      let height = args.height as number | undefined;
      if (width === undefined && height === undefined) ({ width, height } = fresh ? image : current);
      width ??= height! * aspect;
      height ??= width / aspect;
      const guide = {
        image,
        width,
        height,
        x: (args.x as number | undefined) ?? (fresh ? (snapshot.width - width) / 2 : current.x),
        y: (args.y as number | undefined) ?? (fresh ? (snapshot.height - height) / 2 : current.y),
        opacity: (args.opacity as number | undefined) ?? current?.opacity ?? 0.5,
        visible: (args.visible as boolean | undefined) ?? true,
        fromReferences: fresh ? undefined : current.fromReferences,
      };
      store.set(ctx.docId, guide);
      const { image: _image, ...placement } = guide;
      return textResult(`Tracing guide at (${guide.x}, ${guide.y}), ${guide.width}x${guide.height}. It is not part of the artwork.`, placement);
    },
  },
  {
    name: 'guide_clear',
    title: 'Remove tracing guide',
    description: 'Remove the tracing guide from the canvas.',
    schema: objectSchema({}),
    kind: 'editor',
    async run({ ctx }) {
      useReferenceOverlayStore.getState().clear(ctx.docId);
      return textResult('Removed the tracing guide.');
    },
  },
];

export const referenceOverlayGuide =
  'TRACING: guide_set lays a reference over the canvas for tracing and alignment. It never appears in saves or exports. full_preview guide true shows it to you; canvas_preview does not.';
