import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { useLayoutStore } from '../../kernel/client/layoutStore';
import { collectChatRanges, cycleChatMatch, scrollChatMatchIntoView } from './chatSearch';
import './chatSearch.css';

export function ChatSearchBar({ active, groupId, transcriptRef, onQueryActive, onNavigate, onClose }: {
  active: boolean;
  groupId: string;
  transcriptRef: RefObject<HTMLDivElement | null>;
  onQueryActive: (hasQuery: boolean) => void;
  onNavigate: () => void;
  onClose: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [ranges, setRanges] = useState<Range[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const ownsKeys = useLayoutStore((s) => s.focusedGroupId === groupId) && active;
  const current = Math.min(index, Math.max(0, ranges.length - 1));
  const navigate = useRef(false);
  const callbacks = useRef({ onNavigate, onClose, onQueryActive });
  callbacks.current = { onNavigate, onClose, onQueryActive };

  useEffect(() => {
    if (!ownsKeys) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || useLayoutStore.getState().focusedGroupId !== groupId) return;
      const focusedPane = document.activeElement?.closest('[data-pane-group-id]');
      if (focusedPane && focusedPane.getAttribute('data-pane-group-id') !== groupId) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        if (open) { input.current?.focus(); input.current?.select(); }
        else setOpen(true);
      } else if (open && event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        setOpen(false);
        setQuery('');
        callbacks.current.onQueryActive(false);
        callbacks.current.onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ownsKeys, open, groupId]);

  useLayoutEffect(() => { if (open) input.current?.focus(); }, [open]);

  useLayoutEffect(() => {
    const transcript = transcriptRef.current;
    if (!open || !active || !query || !transcript) {
      setRanges((previous) => previous.length ? [] : previous);
      return;
    }
    const update = () => setRanges(collectChatRanges(transcript, query));
    update();
    // Streaming Markdown and expanded work can change after the parent render.
    const observer = new MutationObserver(update);
    observer.observe(transcript, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [active, open, query, transcriptRef]);

  useLayoutEffect(() => {
    if (!ownsKeys || !open || !query || !globalThis.CSS?.highlights) return;
    const selected = ranges[current];
    const matches = new Highlight();
    ranges.forEach((range, i) => { if (i !== current) matches.add(range); });
    CSS.highlights.set('chat-search-match', matches);
    if (selected) CSS.highlights.set('chat-search-current', new Highlight(selected));
    return () => {
      CSS.highlights.delete('chat-search-match');
      CSS.highlights.delete('chat-search-current');
    };
  }, [ownsKeys, open, query, ranges, current]);

  useEffect(() => {
    if (!ownsKeys || !open || !query || !navigate.current || !ranges[current]) return;
    const match = ranges[current];
    const frame = requestAnimationFrame(() => {
      if (!match.startContainer.isConnected) return;
      navigate.current = false;
      callbacks.current.onNavigate();
      scrollChatMatchIntoView(match);
    });
    return () => cancelAnimationFrame(frame);
  }, [ownsKeys, open, query, ranges, current, transcriptRef]);

  if (!open) return null;
  const move = (step: 1 | -1) => {
    navigate.current = ranges.length > 1;
    setIndex(cycleChatMatch(current, step, ranges.length));
  };
  return (
    <div role="search" aria-label="대화 검색" className="chat-search-bar">
      <Search size={15} aria-hidden="true" />
      <input ref={input} aria-label="대화 검색어" placeholder="대화에서 찾기" value={query}
        onChange={(event) => {
          const value = event.target.value;
          navigate.current = Boolean(value);
          setIndex(0);
          setQuery(value);
          onQueryActive(Boolean(value));
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          move(event.shiftKey ? -1 : 1);
        }} />
      <output aria-live="polite">{ranges.length ? current + 1 : 0} / {ranges.length}</output>
      <button type="button" aria-label="위쪽 결과" title="위쪽 결과 (Enter)" disabled={!ranges.length} onClick={() => move(1)}><ChevronUp size={16} /></button>
      <button type="button" aria-label="아래쪽 결과" title="아래쪽 결과 (Shift+Enter)" disabled={!ranges.length} onClick={() => move(-1)}><ChevronDown size={16} /></button>
      <button type="button" aria-label="검색 닫기" title="검색 닫기 (Esc)" onClick={() => {
        setOpen(false); setQuery(''); onQueryActive(false); onClose();
      }}><X size={16} /></button>
    </div>
  );
}
