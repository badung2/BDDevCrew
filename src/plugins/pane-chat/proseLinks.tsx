import React, { useCallback, useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderOpen, X } from 'lucide-react';
import { getDeskKernelBridge } from '../../kernel/client';
import { isArtifactPreviewablePath, openLocalArtifactInPane, parseLineRange } from '../pane-artifact/openArtifact';
import { ChatPaneActiveContext } from './AttachmentThumbnail';
import { isRenderableLocalImagePath } from './sanitizeMarkdown';

export const InlineImageLightbox: React.FC<{
  src: string;
  alt?: string;
  localPath?: string;
  onClose: () => void;
}> = ({ src, alt, localPath, onClose }) => {
  const paneActive = useContext(ChatPaneActiveContext);
  useEffect(() => {
    if (!paneActive) onClose();
  }, [paneActive, onClose]);

  useEffect(() => {
    if (!paneActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paneActive, onClose]);

  if (!paneActive) return null;

  const fileName = localPath ? localPath.split('/').pop() || localPath : alt || '이미지 미리보기';

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-6"
      style={{ background: 'rgba(0, 0, 0, 0.76)', backdropFilter: 'blur(4px)' }}
      onClick={onClose}
    >
      <div
        className="relative max-w-[90vw] max-h-[88vh] flex flex-col items-center gap-2.5"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute -top-3 -right-3 w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition-transform hover:scale-105"
          style={{
            background: 'var(--card)',
            color: 'var(--fg)',
            border: '1px solid var(--border-strong)',
            boxShadow: 'var(--shadow-popover)',
          }}
          title="닫기 (Esc)"
          aria-label="이미지 미리보기 닫기"
        >
          <X size={14} />
        </button>
        <img
          src={src}
          alt={alt || fileName}
          className="max-w-[88vw] max-h-[78vh] rounded-xl object-contain"
          style={{ background: 'var(--card)', boxShadow: '0 20px 60px rgba(0, 0, 0, 0.45)' }}
        />
        <div
          className="px-3 py-1.5 rounded-full text-[11.5px] flex items-center gap-2.5 max-w-[84vw]"
          style={{ background: 'rgba(18, 20, 24, 0.86)', color: '#f4f4f5' }}
        >
          <span className="truncate font-mono">{fileName}</span>
          {localPath && (
            <button
              type="button"
              onClick={() => {
                void getDeskKernelBridge()?.rpc.invoke('kernel:shell:show-in-finder', { targetPath: localPath });
              }}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] cursor-pointer hover:bg-white/15 shrink-0"
              style={{ color: '#93c5fd' }}
              title={localPath}
            >
              <FolderOpen size={11} />
              <span>Finder</span>
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};

export function useProseLinks(remoteWorkspace: boolean, groupId?: string) {
  const [lightbox, setLightbox] = useState<{ src: string; alt?: string; localPath?: string } | null>(null);

  const handleProseClick = useCallback((e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const img = target.closest('img.md-chat-img') as HTMLImageElement | null;
    if (img) {
      e.preventDefault();
      e.stopPropagation();
      const src = img.getAttribute('src');
      if (src) {
        setLightbox({
          src,
          alt: img.getAttribute('alt') || undefined,
          localPath: img.getAttribute('data-local-path') || undefined,
        });
      }
      return;
    }

    const link = target.closest('a') as HTMLAnchorElement | null;
    if (!link) return;

    const href = link.getAttribute('href') || '';
    const localFile = href === '#local-file' ? link.getAttribute('data-local-file') : null;
    if (localFile) {
      e.preventDefault();
      e.stopPropagation();
      if (!remoteWorkspace && isRenderableLocalImagePath(localFile)) {
        setLightbox({
          src: `desk-app://local-media?path=${encodeURIComponent(localFile)}`,
          alt: link.textContent || undefined,
          localPath: localFile,
        });
      } else if (remoteWorkspace || isArtifactPreviewablePath(localFile)) {
        const range = parseLineRange(link.getAttribute('data-local-lines'));
        const opened = openLocalArtifactInPane({
          filePath: localFile,
          sourceGroupId: groupId,
          ...range,
        });
        if (!opened && !remoteWorkspace) {
          void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-path', { targetPath: localFile });
        }
      } else {
        void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-path', { targetPath: localFile });
      }
      return;
    }

    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      e.stopPropagation();
      void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-external', { url: href });
    }
  }, [remoteWorkspace, groupId]);

  const closeLightbox = useCallback(() => setLightbox(null), []);
  return { handleProseClick, lightbox, closeLightbox };
}
