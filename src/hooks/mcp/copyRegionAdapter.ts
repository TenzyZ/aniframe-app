/**
 * Copies pixels between layers natively. The region becomes the engine's selection, so feather,
 * magic wand and invert work as in every other edit, and the clipboard is never touched.
 */
import type { CopyRegionAdapter } from '../../services/mcp/tools/copyRegion';
import { nativeLayerCopyRegion } from '../../utils/nativeEngineBridge';
import type { AdapterKit } from './adapterKit';

export function createCopyRegionAdapter(kit: AdapterKit): CopyRegionAdapter {
  return {
    async copyPixels(docId, { sourceId, targetId, region, dx, dy, replace }, stillAllowed) {
      kit.ensureActive(docId);
      // A selection is read in the source layer's pixels: magic wand and layer_pixels look there.
      return kit.withRegion(docId, sourceId, region, async () => {
        await stillAllowed();
        kit.ensureActive(docId);
        return kit.requireResult(
          await nativeLayerCopyRegion({
            docId,
            sourceLayerId: sourceId,
            targetLayerId: targetId,
            dx,
            dy,
            replace,
            // Without a region, a selection the artist has just made must not limit the copy.
            selectedOnly: region !== null,
          }),
          'The area could not be copied.'
        );
      });
    },
  };
}
