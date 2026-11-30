export const FILE_EXPLORER_RPC = {
  list: 'file-explorer:list',
  read: 'file-explorer:read',
  write: 'file-explorer:write',
} as const;

export const FILE_EXPLORER_MAX_TEXT_BYTES = 192 * 1024;
export const FILE_EXPLORER_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export interface FileExplorerRequest {
  hostId?: string;
  projectId: string;
  path?: string;
}
export interface FileExplorerEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory';
  size?: number;
  openable: boolean;
}
export interface FileExplorerListing {
  path: string;
  entries: FileExplorerEntry[];
  truncated: boolean;
}
export type FileExplorerRead =
  | { kind: 'text'; path: string; text: string; revision: string }
  | { kind: 'image'; path: string; dataUrl: string };
export interface FileExplorerWriteRequest extends FileExplorerRequest {
  text: string;
  revision: string;
}
export interface FileExplorerWriteResult { revision: string }
