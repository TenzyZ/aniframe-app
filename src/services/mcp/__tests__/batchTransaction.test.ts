import { expect, it, vi } from 'vitest';
import { runAtomicBatch, type PaintTransaction } from '../batchTransaction';
import { computeMcpRevision } from '../mcpDispatcher';
import { editor, layer } from './layerToolsFixture';

const polygon = {
  tool: 'fill_polygon',
  arguments: { layerId: 'ink', points: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }] },
};

async function fixture() {
  const e = editor([layer('ink')]);
  e.adapter.fillPolygon = vi.fn(async () => ({ modified: true }));
  const ctx = { docId: e.snapshot.docId, sessionId: 'session', requestId: 'request' };
  const commit = vi.fn(async (_transaction: PaintTransaction) => ({
    modified: true, entryId: 'agent-entry', changedLayerIds: ['ink'],
  }));
  const context = {
    adapter: e.adapter, ctx, commit, historyKey: await e.adapter.getHistoryKey(ctx.docId),
    expectedRevision: await e.revision(), revision: computeMcpRevision,
    assertAccess: vi.fn(), prepareStrokes: vi.fn(async () => ({ strokes: [], tips: [] })),
  };
  return { ...e, context, commit };
}

it('does not paint the first polygon when a later polygon is invalid', async () => {
  const e = await fixture();
  await expect(runAtomicBatch([
    polygon, { tool: 'fill_polygon', arguments: { layerId: 'ink', points: [] } },
  ], e.context)).rejects.toThrow(/Step 2.*points/);
  expect(e.commit).not.toHaveBeenCalled();
  expect(e.adapter.fillPolygon).not.toHaveBeenCalled();
  expect(e.undoTo).not.toHaveBeenCalled();
});

it('preflights unsupported steps before even resolving a brush', async () => {
  const e = await fixture();
  await expect(runAtomicBatch([
    { tool: 'draw_strokes', arguments: { layerId: 'ink', strokes: [{ size: 3, points: [{ x: 2, y: 3 }] }] } },
    { tool: 'frame_select', arguments: { frame: 1 } },
  ], e.context)).rejects.toThrow(/Step 2.*frame_select/);
  expect(e.context.prepareStrokes).not.toHaveBeenCalled();
  expect(e.commit).not.toHaveBeenCalled();
});

it('publishes one ordered request carrying the original history guard and returns the native entry ID', async () => {
  const e = await fixture();
  const result = await runAtomicBatch([
    { ...polygon, as: 'line' },
    { ...polygon, arguments: { ...polygon.arguments, layerId: '$line', opacity: 0.2 } },
  ], e.context);
  expect(e.commit).toHaveBeenCalledTimes(1);
  expect(e.commit.mock.calls[0][0]).toMatchObject({
    ...e.context.ctx, historyKey: '1:e1',
    operations: [
      { tool: 'fill_polygon', params: { layerId: 'ink', color: '#AA3311', opacity: 1 } },
      { tool: 'fill_polygon', params: { layerId: 'ink', opacity: 0.2 } },
    ],
  });
  expect(result).toMatchObject({ applied: 2, entryId: 'agent-entry', layers: { line: 'ink' } });
  expect(e.adapter.fillPolygon).not.toHaveBeenCalled();
});

it('says which step a refusal came from', async () => {
  const e = await fixture();
  e.context.prepareStrokes.mockRejectedValueOnce(new Error('Brush "x" does not exist.'));
  const strokes = { tool: 'draw_strokes', arguments: { layerId: 'ink', strokes: [{ size: 3, points: [[2, 3]] }] } };
  await expect(runAtomicBatch([polygon, strokes], e.context)).rejects.toThrow(/Step 2 \(draw_strokes\): Brush/);
  e.snapshot.layers[0].locked = true;
  await expect(runAtomicBatch([polygon], { ...e.context, expectedRevision: await e.revision() }))
    .rejects.toThrow(/Step 1 \(fill_polygon\): .*locked/);
  expect(e.commit).not.toHaveBeenCalled();
});

it.each(['revocation', 'tab switch', 'artist edit', 'dropped history', 'pen down'])('rejects %s before publishing', async (reason) => {
  const e = await fixture();
  e.adapter.getBusyReason = async () => {
    if (reason === 'revocation') e.context.assertAccess.mockImplementation(() => { throw new Error('revoked'); });
    if (reason === 'tab switch') e.adapter.getActiveDocId = () => 'other';
    if (reason === 'artist edit') e.snapshot.layers[0].locked = true;
    if (reason === 'dropped history') e.adapter.getHistoryKey = async () => '1:different';
    return reason === 'pen down' ? 'Artist drawing' : null;
  };
  await expect(runAtomicBatch([polygon], e.context)).rejects.toThrow();
  expect(e.commit).not.toHaveBeenCalled();
  expect(e.undoTo).not.toHaveBeenCalled();
});

it('never jumps history on a native conflict, even if an artist edit arrived during commit', async () => {
  const e = await fixture();
  e.commit.mockImplementationOnce(async () => {
    e.adapter.getHistoryKey = async () => '2:artist';
    throw new Error('stale transaction');
  });
  await expect(runAtomicBatch([polygon], e.context)).rejects.toThrow('stale transaction');
  expect(e.undoTo).not.toHaveBeenCalled();
  expect(e.adapter.afterAgentEdit).not.toHaveBeenCalled();
});
