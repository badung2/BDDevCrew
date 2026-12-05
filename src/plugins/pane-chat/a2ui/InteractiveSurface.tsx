import React, { useContext, useEffect, useId, useRef, useState } from 'react';
import { ChatPaneActiveContext } from '../AttachmentThumbnail';
import {
  isA2uiBinding, materializeA2uiAction, resolveA2uiValue,
  type A2uiAction, type A2uiNode, type A2uiSegment,
} from '../../../shared/a2ui';

type Surface = Extract<A2uiSegment, { type: 'surface' }>;
type Value = string | number | boolean | string[];
type Dynamic<T extends Value> = T | { path: string };
type Data = Surface['data'];
type Controls = {
  data: Data;
  setValue: (path: string, value: Value) => void;
  send?: (node: Extract<A2uiNode, { component: 'Button' }>) => void;
};

const fieldClass = 'min-w-0 w-full rounded-lg border px-2.5 py-1.5 text-[13px]';
const alignment = { start: 'flex-start', end: 'flex-end', center: 'center', stretch: 'stretch' };
const justification = { start: 'flex-start', end: 'flex-end', center: 'center', spaceBetween: 'space-between', spaceAround: 'space-around', spaceEvenly: 'space-evenly' };
const fieldStyle = { borderColor: 'var(--border)', background: 'var(--bg)', color: 'var(--fg)' };
const surfaceStyle = {
  borderColor: 'color-mix(in srgb, var(--border) 90%, transparent)',
  background: 'var(--card)',
  color: 'var(--fg)',
  boxShadow: 'var(--shadow-sm)',
};
const innerCardStyle = {
  borderColor: 'color-mix(in srgb, var(--border) 80%, transparent)',
  background: 'var(--surface)',
  color: 'var(--fg)',
};
const buttonClass = 'inline-flex shrink-0 max-w-full items-center justify-center rounded-lg border px-3 py-1.5 text-[12.5px] font-medium cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed';
const buttonStyle = { borderColor: 'var(--border)', background: 'var(--surface)', color: 'var(--fg)' };
const primaryButtonStyle = { borderColor: 'var(--accent)', background: 'var(--accent)', color: '#ffffff' };

function valueOf<T extends Value>(value: Dynamic<T> | undefined, data: Data, fallback: T): T {
  const resolved = isA2uiBinding(value) ? resolveA2uiValue(data, value.path) : value;
  return typeof resolved === typeof fallback && Array.isArray(resolved) === Array.isArray(fallback) ? resolved as T : fallback;
}

function useField<T extends Value>(value: Dynamic<T> | undefined, controls: Controls, fallback: T): [T, (next: T) => void] {
  const [local, setLocal] = useState<T>(() => valueOf(value, controls.data, fallback));
  if (!isA2uiBinding(value)) return [local, setLocal];
  return [valueOf(value, controls.data, fallback), (next) => controls.setValue(value.path, next)];
}

// ponytail: Inline subset only; use the full markdown renderer if nested syntax is needed.
function inlineMarkdown(text: string, links: boolean): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index;
    parts.push(text.slice(last, index));
    if (match[1]) parts.push(<code key={index} className="rounded bg-black/10 px-1">{match[1]}</code>);
    else if (match[2]) parts.push(<strong key={index}>{match[2]}</strong>);
    else {
      let file: string | undefined;
      let lines: string | undefined;
      try {
        const url = new URL(match[4]);
        if (links && /^file:\/\/\//i.test(match[4]) && url.protocol === 'file:' && !url.hostname && !/[\u0000-\u001f\u007f]/.test(match[4])) {
          file = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:\/)/, '$1');
          const anchor = url.hash.match(/^#L?(\d+)(?:-L?(\d+))?$/i);
          if (anchor) lines = anchor[2] ? anchor[1] + '-' + anchor[2] : anchor[1];
        }
      } catch { /* Invalid URLs remain text. */ }
      parts.push(file ? <a key={index} href="#local-file" data-local-file={file} data-local-lines={lines} className="underline" style={{ color: 'var(--accent-fg)' }}>{match[3]}</a> : match[0]);
    }
    last = index + match[0].length;
  }
  parts.push(text.slice(last));
  return parts;
}

function TextNode({ node, data, inline }: { node: Extract<A2uiNode, { component: 'Text' }>; data: Data; inline?: boolean }) {
  const bound = isA2uiBinding(node.text) ? resolveA2uiValue(data, node.text.path) : node.text;
  const text = typeof bound === 'string' || typeof bound === 'number' || typeof bound === 'boolean' ? String(bound) : '';
  const variant = node.variant;
  const content = inlineMarkdown(text, !inline);
  if (inline) return <span className="whitespace-pre-wrap break-words">{content}</span>;
  if (variant && variant !== 'body' && variant !== 'caption') {
    const Tag = variant;
    const sizeClass = variant === 'h1' || variant === 'h2'
      ? 'text-[15px] tracking-tight leading-snug'
      : 'text-[13.5px] tracking-tight leading-snug';
    return <Tag className={`m-0 whitespace-pre-wrap break-words font-semibold ${sizeClass}`}>{content}</Tag>;
  }
  return <p className={`m-0 whitespace-pre-wrap break-words ${variant === 'caption' ? 'text-[11.5px] leading-normal' : 'text-[13px] leading-relaxed'}`}
    style={variant === 'caption' ? { color: 'var(--muted)' } : undefined}>{content}</p>;
}

function Tabs({ node, controls }: { node: Extract<A2uiNode, { component: 'Tabs' }>; controls: Controls }) {
  const [active, setActive] = useState(0);
  const group = useId();
  const labels = useRef<Array<HTMLButtonElement | null>>([]);
  return <div className="min-w-0">
    <div role="tablist" aria-label="카드 보기" className="mb-2 flex flex-wrap gap-1.5">
      {node.tabs.map(({ title, child }, i) => <button key={child.id} ref={(element) => { labels.current[i] = element; }}
        type="button" id={`${group}-tab-${i}`} role="tab" tabIndex={i === active ? 0 : -1}
        aria-selected={i === active} aria-controls={`${group}-panel-${i}`} className={buttonClass}
        style={i === active
          ? {
              borderColor: 'color-mix(in srgb, var(--accent) 55%, var(--border))',
              background: 'color-mix(in srgb, var(--accent) 14%, var(--surface))',
              color: 'var(--accent-fg)',
            }
          : buttonStyle}
        onClick={() => setActive(i)}
        onKeyDown={(event) => {
          const count = node.tabs.length;
          const next = event.key === 'ArrowLeft' ? (i - 1 + count) % count :
            event.key === 'ArrowRight' ? (i + 1) % count : event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : -1;
          if (next < 0) return;
          event.preventDefault();
          setActive(next);
          labels.current[next]?.focus();
        }}>
        {valueOf(title, controls.data, '')}
      </button>)}
    </div>
    {node.tabs.map(({ child }, i) => <div key={child.id} hidden={i !== active} tabIndex={0}
      id={`${group}-panel-${i}`} role="tabpanel" aria-labelledby={`${group}-tab-${i}`}>
      <Node node={child} controls={controls} />
    </div>)}
  </div>;
}

function Modal({ node, controls }: { node: Extract<A2uiNode, { component: 'Modal' }>; controls: Controls }) {
  const paneActive = useContext(ChatPaneActiveContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const textNode = node.trigger.component === 'Button' ? node.trigger.child : node.trigger;
  const title = textNode.component === 'Text' ? valueOf(textNode.text, controls.data, '') : '';
  useEffect(() => {
    if (!paneActive && dialog.current?.open) dialog.current.close();
  }, [paneActive]);
  return <div>
    <button type="button" ref={trigger} className={buttonClass} style={buttonStyle} aria-haspopup="dialog"
      onClick={() => { if (paneActive && !dialog.current?.open) dialog.current?.showModal(); }}>{title || '자세히 보기'}</button>
    <dialog ref={dialog} aria-label={title || '자세히 보기'} onClose={() => { if (paneActive) trigger.current?.focus(); }}
      className="m-auto max-h-[80vh] max-w-[min(36rem,90vw)] overflow-auto rounded-lg border p-4 backdrop:bg-black/45"
      style={{ ...fieldStyle, background: 'var(--card)' }}>
      <div className="mb-2 flex justify-end"><button type="button" className={buttonClass} style={buttonStyle}
        onClick={() => dialog.current?.close()}>닫기</button></div>
      <Node node={node.content} controls={controls} />
    </dialog>
  </div>;
}

function TextField({ node, controls }: { node: Extract<A2uiNode, { component: 'TextField' }>; controls: Controls }) {
  const [value, set] = useField(node.value, controls, '');
  const props = {
    value, autoComplete: 'off', maxLength: 2048, className: fieldClass, style: fieldStyle,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(event.target.value.slice(0, 2048)),
  };
  return <label className="block min-w-0 text-sm">
    {valueOf(node.label, controls.data, '')}
    {node.variant === 'longText' ? <textarea {...props} rows={3} /> :
      <input {...props} type={node.variant === 'number' ? 'number' : 'text'} aria-label={valueOf(node.label, controls.data, '')} />}
  </label>;
}

function CheckBox({ node, controls }: { node: Extract<A2uiNode, { component: 'CheckBox' }>; controls: Controls }) {
  const [checked, set] = useField(node.value, controls, false);
  return <label className="flex items-center gap-2 text-sm">
    <input type="checkbox" checked={checked} onChange={(event) => set(event.target.checked)} />
    {valueOf(node.label, controls.data, '')}
  </label>;
}

function ChoicePicker({ node, controls }: { node: Extract<A2uiNode, { component: 'ChoicePicker' }>; controls: Controls }) {
  const [values, set] = useField(node.value, controls, [] as string[]);
  const title = valueOf(node.label, controls.data, '선택');
  return <label className="block min-w-0 text-sm">
    {title}
    <select className={fieldClass} style={fieldStyle} multiple={node.multiple} value={node.multiple ? values : values[0] || ''}
      onChange={(event) => set(Array.from(event.target.selectedOptions, (option) => option.value).filter(Boolean))}>
      {!node.multiple && <option value="">선택…</option>}
      {node.options.map(({ label, value }) => <option key={value} value={value}>{valueOf(label, controls.data, '')}</option>)}
    </select>
  </label>;
}

function Slider({ node, controls }: { node: Extract<A2uiNode, { component: 'Slider' }>; controls: Controls }) {
  const [value, set] = useField(node.value, controls, node.min);
  return <label className="block min-w-0 text-sm">
    {valueOf(node.label, controls.data, '범위')} <output>{value}</output>
    <input type="range" min={node.min} max={node.max} step="any" value={value} className="block w-full"
      onChange={(event) => set(Number(event.target.value))} />
  </label>;
}

function DateTimeInput({ node, controls }: { node: Extract<A2uiNode, { component: 'DateTimeInput' }>; controls: Controls }) {
  const [value, set] = useField(node.value, controls, '');
  const type = node.enableDate ? (node.enableTime ? 'datetime-local' : 'date') : 'time';
  return <input type={type} aria-label={node.enableDate ? (node.enableTime ? '날짜와 시간' : '날짜') : '시간'}
    value={value} min={valueOf(node.min, controls.data, '') || undefined} max={valueOf(node.max, controls.data, '') || undefined}
    className={fieldClass} style={fieldStyle} onChange={(event) => set(event.target.value)} />;
}

function Node({ node, controls, inRow = false, isRoot = false }: { node: A2uiNode; controls: Controls; inRow?: boolean; isRoot?: boolean }): React.ReactElement {
  switch (node.component) {
    case 'Text': return <TextNode node={node} data={controls.data} />;
    case 'Row':
    case 'Column': return <div className={node.component === 'Row' ?
      'flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2' : `flex min-w-0 flex-col gap-2.5 ${inRow ? 'flex-1 min-w-[96px]' : ''}`}
      style={{ alignItems: node.align ? alignment[node.align] : undefined, justifyContent: node.justify ? justification[node.justify] : undefined }}>
      {node.children.map((child) => <Node key={child.id} node={child} controls={controls} inRow={node.component === 'Row'} />)}
    </div>;
    case 'List': {
      const Tag = node.listStyle === 'ordered' ? 'ol' : 'ul';
      return <Tag className={node.listStyle === 'none' ? 'space-y-1.5' : node.listStyle === 'ordered' ? 'list-decimal space-y-1.5 pl-5' : 'list-disc space-y-1.5 pl-5'}>
        {node.children.map((child) => <li key={child.id}><Node node={child} controls={controls} /></li>)}
      </Tag>;
    }
    case 'Card': return isRoot
      ? <div className="min-w-0"><Node node={node.child} controls={controls} /></div>
      : <div className={`min-w-0 rounded-lg border px-3.5 py-2.5 ${inRow ? 'flex-1 min-w-[130px]' : ''}`} style={innerCardStyle}>
          <Node node={node.child} controls={controls} />
        </div>;
    case 'Divider': return <hr className={node.axis === 'vertical' ? 'm-1 w-px self-stretch border-0' : 'my-0.5 border-0 border-t'}
      style={node.axis === 'vertical'
        ? { background: 'color-mix(in srgb, var(--border) 75%, transparent)' }
        : { borderColor: 'color-mix(in srgb, var(--border) 75%, transparent)' }} />;
    case 'Button': return <button type="button" className={buttonClass}
      style={node.variant === 'borderless' ? { ...buttonStyle, borderColor: 'transparent', background: 'transparent', color: 'var(--accent-fg)' } :
        node.variant === 'primary' ? primaryButtonStyle : buttonStyle}
      disabled={!node.event || !controls.send}
      title={node.event ? (controls.send ? '이 카드의 선택을 현재 대화에 보내기' : '현재 대화의 최신 응답에서만 보낼 수 있어.') : '이 버튼에는 전송 동작이 없어.'}
      onClick={(event) => { if (event.nativeEvent.isTrusted) controls.send?.(node); }}>
      {node.child.component === 'Text' ? <TextNode node={node.child} data={controls.data} inline /> : <Node node={node.child} controls={controls} />}
    </button>;
    case 'Tabs': return <Tabs node={node} controls={controls} />;
    case 'Modal': return <Modal node={node} controls={controls} />;
    case 'TextField': return <TextField node={node} controls={controls} />;
    case 'CheckBox': return <CheckBox node={node} controls={controls} />;
    case 'ChoicePicker': return <ChoicePicker node={node} controls={controls} />;
    case 'Slider': return <Slider node={node} controls={controls} />;
    case 'DateTimeInput': return <DateTimeInput node={node} controls={controls} />;
  }
}

const InteractiveSurface = React.memo(function InteractiveSurface({ surface, onAction, onPin, onClick }: {
  onClick: React.MouseEventHandler<HTMLElement>;
  surface: Surface;
  onPin?: () => void;
  onAction?: (action: A2uiAction) => void;
}) {
  const dataRef = useRef<Data>(surface.data);
  const [data, setData] = useState(dataRef.current);
  const [failed, setFailed] = useState(false);
  const setValue = (path: string, value: Value) => {
    const updated = new Map(dataRef.current);
    updated.set(path, value);
    dataRef.current = updated;
    setData(updated);
  };
  const send: Controls['send'] = onAction ? (node) => {
    const action = materializeA2uiAction(surface.surfaceId, node, dataRef.current);
    setFailed(!action);
    if (action) onAction(action);
  } : undefined;
  return <section aria-label="A2UI 응답" onClick={onClick} className={"relative my-2 min-w-0 max-w-full overflow-auto rounded-xl border px-4 py-3.5 md-stream-fade" + (onPin ? " pr-20" : "")} style={surfaceStyle}>
    {onPin && <button type="button" className={buttonClass + " absolute right-3 top-2.5"} style={buttonStyle} onClick={onPin}>고정</button>}
    <Node node={surface.root} controls={{ data, setValue, send }} isRoot />
    {failed && <p role="status" className="text-xs">카드에 보낼 입력이 너무 길어.</p>}
  </section>;
});

export default InteractiveSurface;
