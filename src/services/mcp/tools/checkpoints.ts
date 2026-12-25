/**
 * Named restore points. Each is a full `.ink` copy (timing included) in Documents/Aniframe, so it
 * outlives the tab and the app. Restoring opens another copy, so the restore point never changes.
 */
import { sanitizeDocumentStem } from '../../../utils/saveManager/fileNameUtils';
import { objectSchema, type JsonSchema } from '../mcpSchema';
import { ToolError, textResult, type McpTool } from '../mcpToolKit';
import { requireIdle } from './commitGuard';

const PREFIX = 'checkpoint - ';

/** The restore point a project file name stands for, or null. */
export const restorePointName = (file: string): string | null =>
  file.startsWith(PREFIX) && file.toLowerCase().endsWith('.ink') ? file.slice(PREFIX.length, -4) : null;

const name: JsonSchema = { type: 'string', minLength: 1, maxLength: 60, description: 'The restore point name.' };

export const checkpointTools: McpTool[] = [
  {
    name: 'checkpoint_create',
    title: 'Make restore point',
    description:
      'Save a named restore point of the current document, drawings and timing included, before a risky change. A taken name gets a number.',
    schema: objectSchema({ name }, ['name']),
    kind: 'editor',
    linkOnly: true,
    async run({ args, adapter, ctx }) {
      const wanted = args.name as string;
      if (/[/\\]/.test(wanted)) throw new ToolError('name is a name, not a path.');
      if (!sanitizeDocumentStem(wanted, '')) throw new ToolError('Give a name with letters or digits.');
      const saved = await adapter.groups.files.saveCopy(ctx.docId, 'ink', PREFIX + wanted);
      const file = saved.path.split(/[/\\]/).pop()!;
      const made = restorePointName(file) ?? wanted;
      return textResult(`Made restore point "${made}".`, { name: made, path: saved.path });
    },
  },
  {
    name: 'checkpoint_list',
    title: 'List restore points',
    description: 'List the restore points, newest first.',
    schema: objectSchema({}),
    kind: 'read',
    linkOnly: true,
    needsDocument: false,
    async run({ adapter }) {
      const checkpoints = await adapter.groups.files.listRestorePoints();
      return {
        content: [{ type: 'text', text: `${checkpoints.length} restore point(s).` }, { type: 'text', text: JSON.stringify(checkpoints) }],
        structuredContent: { checkpoints },
      };
    },
  },
  {
    name: 'checkpoint_restore',
    title: 'Open restore point',
    description:
      'Open a restore point as a new copy in its own tab and continue there. The restore point stays as it was saved, and the tab you were in keeps all its work. Returns the canvas state.',
    schema: objectSchema({ name }, ['name']),
    kind: 'editor',
    linkOnly: true,
    needsDocument: false,
    async run({ args, adapter, options, showCanvas }) {
      const point = (await adapter.groups.files.listRestorePoints()).find((p) => p.name === args.name);
      if (!point) throw new ToolError(`There is no restore point "${args.name}". Call checkpoint_list.`);
      return showCanvas(await adapter.groups.files.openDocument({ file: point.file }, () => requireIdle(adapter, options)));
    },
  },
];

export const checkpointGuide =
  'RESTORE POINTS: before a large or risky change, call checkpoint_create. checkpoint_restore opens a new copy of a restore point in its own tab and leaves the current tab as it is.';
