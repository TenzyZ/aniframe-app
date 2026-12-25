import { extractInk, type InkOptions } from '../utils/scanCleanup';

export interface InkJob {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  options: InkOptions;
}

const scope = self as unknown as {
  onmessage: (event: MessageEvent<InkJob>) => void;
  postMessage(message: Uint8ClampedArray, transfer: Transferable[]): void;
};

scope.onmessage = ({ data: { rgba, width, height, options } }) => {
  const ink = extractInk(rgba, width, height, options);
  scope.postMessage(ink, [ink.buffer]);
};
