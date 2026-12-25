/** Animation tracks for agents. Drawings are placed on a track by the `track` argument of the cel tools. */
import { objectSchema, revision, trackId } from '../mcpSchema';
import {
  findLayer,
  isLockedWithAncestors,
  requireTimeline,
  requireTrack,
  ToolError,
  trackName,
  type McpTool,
} from '../mcpToolKit';
import {
  addAnimationTrack,
  deleteAnimationTrack,
  listAnimationTracks,
  MAIN_TRACK_ID,
  MAX_ANIMATION_TRACKS,
  updateAnimationTrack,
} from '../../../utils/animationEngine';
import { guardCommit } from './commitGuard';

const name = { type: 'string', minLength: 1, maxLength: 64 } as const;

function trimmed(value: unknown): string {
  const result = (value as string).trim();
  if (!result) throw new ToolError('A track name cannot be blank. Nothing was changed.');
  return result;
}

const trackCreate: McpTool = {
  name: 'track_create',
  title: 'Add track',
  description:
    'Add an empty animation track above the others, for a part that moves on its own such as a mouth. Draw on it with cel_create and its track ID.',
  schema: objectSchema({ expectedRevision: revision, name }, ['expectedRevision', 'name']),
  kind: 'write',
  async run(tool) {
    const check = await guardCommit(tool);
    const label = trimmed(tool.args.name);
    const added = addAnimationTrack(requireTimeline(await check()), label);
    if (!added) throw new ToolError(`A timeline holds up to ${MAX_ANIMATION_TRACKS} tracks. Nothing was changed.`);
    await tool.adapter.setTimeline(tool.ctx.docId, added.timeline, `Agent: add track ${label}`);
    return tool.finishWrite(`Added the track "${label}" (${added.trackId}).`, [], { trackId: added.trackId });
  },
};

const trackUpdate: McpTool = {
  name: 'track_update',
  title: 'Update track',
  description: 'Rename an animation track, or hide or show all its drawings in the canvas and in exports.',
  schema: objectSchema(
    { expectedRevision: revision, trackId, name, visible: { type: 'boolean' } },
    ['expectedRevision', 'trackId']
  ),
  kind: 'write',
  async run(tool) {
    const { args } = tool;
    const id = args.trackId as string;
    const visible = args.visible as boolean | undefined;
    if (args.name === undefined && visible === undefined) throw new ToolError('Give name or visible. Nothing was changed.');
    const check = await guardCommit(tool);
    const timeline = requireTimeline(await check());
    requireTrack(timeline, id);
    if (visible === false && listAnimationTracks(timeline).length === 1) {
      throw new ToolError('The only track cannot be hidden. Nothing was changed.');
    }
    const next = updateAnimationTrack(timeline, id, {
      ...(args.name !== undefined && { name: trimmed(args.name) }),
      ...(visible !== undefined && { hidden: !visible }),
    });
    const track = requireTrack(next, id);
    const extra = { trackId: id, name: trackName(track), visible: !track.hidden };
    if (JSON.stringify(next) === JSON.stringify(timeline)) {
      return tool.finishWrite('The track already is like that.', [], extra, false);
    }
    await tool.adapter.setTimeline(tool.ctx.docId, next, `Agent: update track ${extra.name}`);
    return tool.finishWrite(`Updated the track "${extra.name}".`, [], extra);
  },
};

const trackDelete: McpTool = {
  name: 'track_delete',
  title: 'Delete track',
  description: 'Delete an animation track with all its drawings, in one undo step. The main track cannot be deleted.',
  schema: objectSchema({ expectedRevision: revision, trackId }, ['expectedRevision', 'trackId']),
  kind: 'write',
  destructive: true,
  async run(tool) {
    const id = tool.args.trackId as string;
    const check = await guardCommit(tool);
    const snapshot = await check();
    const timeline = requireTimeline(snapshot);
    const track = requireTrack(timeline, id);
    if (id === MAIN_TRACK_ID) throw new ToolError('The main track cannot be deleted. Delete its drawings with cel_delete. Nothing was changed.');
    const valid = new Set(snapshot.layers.map((l) => l.id));
    const drawings = [...new Set(Object.values(track.cels))].filter((layerId) => valid.has(layerId));
    const locked = drawings.map((layerId) => findLayer(snapshot, layerId)).find((l) => isLockedWithAncestors(snapshot, l));
    if (locked) throw new ToolError(`Cel "${locked.name}" is locked by the artist. Nothing was changed.`);
    await tool.adapter.setTimeline(tool.ctx.docId, deleteAnimationTrack(timeline, id)!.timeline, `Agent: delete track ${trackName(track)}`);
    return tool.finishWrite(`Deleted the track "${trackName(track)}" and its ${drawings.length} drawing(s).`, [], {
      trackId: id, deletedLayerIds: drawings,
    });
  },
};

export const trackTools: McpTool[] = [trackCreate, trackUpdate, trackDelete];

export const tracksGuide =
  'TRACKS: an animation can have several tracks that keep their own timing, such as a face and a mouth; canvas_state lists them with their cels. track_create adds one above the others. Give its ID as track to the cel tools and to reference_place; without it they work on the main track, never on whichever one the artist has open. Retiming one track never moves another. cel_move with toTrack moves a drawing across.';
