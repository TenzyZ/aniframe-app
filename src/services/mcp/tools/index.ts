import type { McpTool } from '../mcpToolKit';
import { canvasSetupGuide, canvasSetupTools } from './canvasSetup';
import { storyboardGuide, storyboardTools } from './storyboard';
import { scene3dGuide, scene3dTools } from './scene3d';
import { layerEffectsGuide, layerEffectsTools } from './layerEffects';
import { layerShapesGuide, layerShapesTools } from './layerShapes';
import { filesGuide, filesTools } from './files';
import { checkpointGuide, checkpointTools } from './checkpoints';
import { rasterGuide, rasterTools } from './raster';
import { referenceOverlayGuide, referenceOverlayTools } from './referenceOverlay';
import { referenceGuide, referenceTools } from './references';
import { vectorGuide, vectorTools } from './vector';
import { copyRegionGuide, copyRegionTools } from './copyRegion';
import { lineTraceTools } from './lineTrace';
import { tracksGuide, trackTools } from './tracks';

// To add tools, export a `McpTool[]` from `./<feature>.ts` and spread it below.
export const MCP_TOOL_MODULES: readonly McpTool[] = [
  ...storyboardTools,
  ...canvasSetupTools,
  ...scene3dTools,
  ...layerEffectsTools,
  ...layerShapesTools,
  ...filesTools,
  ...checkpointTools,
  ...rasterTools,
  ...referenceOverlayTools,
  ...referenceTools,
  ...vectorTools,
  ...lineTraceTools,
  ...copyRegionTools,
  ...trackTools,
];
export const MCP_GUIDES: readonly string[] = [
  storyboardGuide,
  canvasSetupGuide,
  scene3dGuide,
  layerEffectsGuide,
  layerShapesGuide,
  filesGuide,
  checkpointGuide,
  rasterGuide,
  referenceOverlayGuide,
  referenceGuide,
  vectorGuide,
  copyRegionGuide,
  tracksGuide,
];
