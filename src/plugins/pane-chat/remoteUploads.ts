import {
  CHAT_REMOTE_FILES as RPC, CHAT_UPLOAD_CHUNK_BYTES, MAX_CHAT_UPLOAD_BYTES,
} from '../../shared/chatRemoteFiles';

type Invoke = <T>(method: string, payload?: unknown) => Promise<T>;

export async function uploadChatFile(
  hostId: string, invoke: Invoke, file: Blob, name: string, signal?: AbortSignal,
): Promise<{ id: string; path: string }> {
  if (file.size > MAX_CHAT_UPLOAD_BYTES) throw new Error('첨부 파일은 최대 20 MiB야.');
  signal?.throwIfAborted();
  const { id } = await invoke<{ id: string }>(RPC.begin, { hostId, name, size: file.size });
  try {
    for (let offset = 0; offset < file.size; offset += CHAT_UPLOAD_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const chunk = file.slice(offset, offset + CHAT_UPLOAD_CHUNK_BYTES, 'application/octet-stream');
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('첨부 파일을 읽지 못했습니다.'));
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.readAsDataURL(chunk);
      });
      signal?.throwIfAborted();
      await invoke(RPC.append, { hostId, id, offset, base64 });
    }
    signal?.throwIfAborted();
    const result = await invoke<{ path: string }>(RPC.finish, { hostId, id });
    return { id, path: result.path };
  } catch (error) {
    void invoke(RPC.discard, { hostId, id }).catch(() => {});
    throw error;
  }
}
