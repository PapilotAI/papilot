import { Text } from '@codemirror/state';
import { collectSearchMarkOffsets, type SearchScanSpec } from './source-search-scan.ts';

export interface SearchWorkerRequest {
  token: number;
  text: string;
  spec: SearchScanSpec;
}

export interface SearchWorkerResponse {
  token: number;
  offsets: number[];
}

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<SearchWorkerRequest>) => void) | null;
  postMessage(message: SearchWorkerResponse): void;
};

scope.onmessage = ({ data }) => {
  const offsets = collectSearchMarkOffsets(Text.of(data.text.split('\n')), data.spec);
  scope.postMessage({ token: data.token, offsets });
};
