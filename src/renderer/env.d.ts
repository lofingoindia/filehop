import type { FileHopApi } from '../shared/types';

declare global {
  interface Window {
    filehop: FileHopApi;
  }
}
