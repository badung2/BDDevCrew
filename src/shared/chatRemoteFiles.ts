export const CHAT_REMOTE_FILES = {
  search: 'pane-chat:remoteWorkspaceFiles',
  begin: 'pane-chat:remoteUploadBegin',
  append: 'pane-chat:remoteUploadAppend',
  finish: 'pane-chat:remoteUploadFinish',
  discard: 'pane-chat:remoteUploadDiscard',
  preview: 'pane-chat:remoteImagePreview',
} as const;

export const MAX_CHAT_UPLOAD_BYTES = 20 * 1024 * 1024;
export const CHAT_UPLOAD_CHUNK_BYTES = 192 * 1024;
export const MAX_CHAT_ATTACHMENTS = 12;

export interface MentionFileEntry {
  name: string;
  relPath: string;
  fullPath: string;
  isDir: boolean;
}
