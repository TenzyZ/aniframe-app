import { traceLines, type TraceOptions, type TraceResult } from '../utils/lineTrace';

export interface TraceJob {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  options: TraceOptions;
}

const scope = self as unknown as {
  onmessage: (event: MessageEvent<TraceJob>) => void;
  postMessage(message: TraceResult): void;
};

scope.onmessage = ({ data: { rgba, width, height, options } }) => {
  scope.postMessage(traceLines(rgba, width, height, options));
};
