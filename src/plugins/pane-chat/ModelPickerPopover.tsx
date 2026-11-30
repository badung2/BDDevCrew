import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BarChart3, Check, RefreshCw, Search } from 'lucide-react';
import type { AgentModelCatalog } from '../../shared/agentProtocol';
import { TIER_KO, type ModelFamilyGroup, type ModelVariant } from './modelCatalog';

export interface ModelPickerPopoverProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  availableModelsCount: number;
  catalog?: AgentModelCatalog;
  modelFamilies: ModelFamilyGroup[];
  currentModel: string;
  currentEffort?: string;
  refreshingModels: boolean;
  onRefreshModels: () => void;
  onSelectModel: (modelValue: string, effort?: string) => void;
  modeOptions?: ReadonlyArray<{ value: string; label: string; desc: string }>;
  currentMode?: string;
  onSelectMode?: (mode: string) => void;
  onOpenUsage?: () => void;
  focusSearchOnOpen?: boolean;
  mobileMode?: boolean;
}

type ModelRow = Pick<ModelFamilyGroup, 'id' | 'name' | 'resolvedModel' | 'description' | 'effortHint' | 'badge' | 'isEffortSubmenu'> & {
  variants: ModelVariant[];
};

const WIDTH = 420;
const HEIGHT = 420;
const GAP = 8;
const VIEWPORT_PAD = 8;
const rowHighlight = 'bg-[color-mix(in_srgb,var(--fg)_19%,var(--bg))]';
const actionClass = 'rounded-md p-1.5 text-[var(--fg-soft)] hover:bg-[var(--surface-active)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] cursor-pointer';

export const ModelPickerPopover: React.FC<ModelPickerPopoverProps> = (props) => (
  props.open ? <OpenPicker {...props} /> : null
);

function OpenPicker({
  anchorRef, onClose, availableModelsCount, catalog, modelFamilies, currentModel, currentEffort,
  refreshingModels, onRefreshModels, onSelectModel, modeOptions, currentMode, onSelectMode, onOpenUsage, focusSearchOnOpen = true, mobileMode,
}: ModelPickerPopoverProps) {
  const isMobilePicker = mobileMode ?? (typeof window !== 'undefined' && (window.matchMedia('(pointer: coarse)').matches || window.innerWidth < 640));
  const id = useId();
  const listId = `${id}-models`;
  const menuRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const effortChoicesRef = useRef<HTMLDivElement | null>(null);
  const focusEffortOnRender = useRef(false);
  const [query, setQuery] = useState('');
  const [cursorId, setCursorId] = useState<string | null>(null);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [stagedModel, setStagedModel] = useState<string>(currentModel);
  const [stagedEffort, setStagedEffort] = useState<string | undefined>(currentEffort);
  const [stagedMode, setStagedMode] = useState<string | undefined>(currentMode);
  const [position, setPosition] = useState<React.CSSProperties>();
  const rows = useMemo<ModelRow[]>(() => modelFamilies.flatMap((family) =>
    // An Orchestrator backend is a distinct model, not a reasoning level.
    family.id === 'orchestrator'
      ? family.variants.map((variant) => ({ ...family, id: variant.key, name: variant.rawLabel, variants: [variant] }))
      : [family]
  ), [modelFamilies]);
  const effectiveModel = isMobilePicker ? stagedModel : currentModel;
  const effectiveEffort = isMobilePicker ? stagedEffort : currentEffort;
  const effectiveMode = isMobilePicker ? stagedMode : currentMode;
  const selectedRow = rows.find((row) => row.variants.some((variant) => variant.value === effectiveModel))
    ?? rows.find((row) => row.id !== 'default' && row.resolvedModel === effectiveModel);
  const effortRow = rows.find((row) => row.id === draftId) ?? selectedRow;
  const activeEffort = effortRow?.id === selectedRow?.id
    ? effortRow?.variants.find((variant) => effortRow.isEffortSubmenu
      ? variant.effort === (effectiveEffort || 'default')
      : variant.value === effectiveModel)
    : undefined;
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const visibleRows = rows.filter((row) => {
    const candidate = [row.name, row.id, row.resolvedModel, ...row.variants.map((variant) => variant.rawLabel)]
      .filter(Boolean).join(' ').toLocaleLowerCase();
    return terms.every((term) => candidate.includes(term));
  });
  const cursor = visibleRows.find((row) => row.id === cursorId);

  const source = {
    live: '서버 실조회', cache: '서버 캐시', settings: '서버 설정',
    fallback: '기본 목록 (미검증)', failed: '서버 응답 실패 (미검증)',
  }[catalog?.source ?? 'fallback'];
  const catalogStatus = [
    `모델 ${availableModelsCount}개`, source,
    catalog?.lookupFailed && catalog.source !== 'failed' ? '실조회 실패' : '',
    catalog?.configuredCount ? `서버 설정 추가 ${catalog.configuredCount}개` : '',
    catalog?.observedAt ? new Date(catalog.observedAt).toLocaleString() : '',
  ].filter(Boolean).join(' · ');

  useLayoutEffect(() => {
    const update = () => {
      const anchor = anchorRef.current?.getBoundingClientRect();
      if (!anchor) return;
      const width = Math.min(WIDTH, Math.max(0, window.innerWidth - VIEWPORT_PAD * 2));
      const left = Math.min(Math.max(anchor.left, VIEWPORT_PAD), window.innerWidth - width - VIEWPORT_PAD);
      const above = anchor.top - GAP - VIEWPORT_PAD;
      const below = window.innerHeight - anchor.bottom - GAP - VIEWPORT_PAD;
      const useAbove = above >= HEIGHT || above >= below;
      setPosition({
        left, width, maxHeight: Math.max(0, Math.min(HEIGHT, useAbove ? above : below)),
        [useAbove ? 'bottom' : 'top']: useAbove
          ? Math.max(VIEWPORT_PAD, window.innerHeight - anchor.top + GAP)
          : Math.max(VIEWPORT_PAD, anchor.bottom + GAP),
      });
    };
    update();
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && menuRef.current?.contains(event.target))) update();
    };
    window.addEventListener('resize', update);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [anchorRef]);

  const ready = Boolean(position);
  useLayoutEffect(() => {
    if (!ready) return;
    if (focusSearchOnOpen && !isMobilePicker) searchRef.current?.focus({ preventScroll: true });
    else menuRef.current?.focus({ preventScroll: true });
    if (selectedRow) document.getElementById(`${listId}-${selectedRow.id}`)?.scrollIntoView({ block: 'nearest' });
  }, [ready, focusSearchOnOpen, isMobilePicker]); // Do not steal focus when the server refreshes the catalog.

  useLayoutEffect(() => {
    if (focusEffortOnRender.current) {
      focusEffortOnRender.current = false;
      const group = effortChoicesRef.current;
      (group?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ??
        group?.querySelector<HTMLButtonElement>('button'))?.focus({ preventScroll: true });
    }
  }, [draftId]);

  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!menuRef.current?.contains(event.target) && !anchorRef.current?.contains(event.target)) onClose();
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [anchorRef, onClose]);

  const apply = (row: ModelRow, variant: ModelVariant) => {
    const model = row.isEffortSubmenu && row.id === selectedRow?.id ? effectiveModel : variant.value;
    if (isMobilePicker) {
      setStagedModel(model);
      setStagedEffort(variant.effort);
      setDraftId(row.id);
      return;
    }
    onSelectModel(model, variant.effort);
    anchorRef.current?.focus({ preventScroll: true });
  };

  const commitMobileSelection = () => {
    if (stagedModel !== currentModel || stagedEffort !== currentEffort) {
      onSelectModel(stagedModel, stagedEffort);
    }
    if (onSelectMode && stagedMode && stagedMode !== currentMode) {
      onSelectMode(stagedMode);
    }
    onClose();
  };

  const choose = (row: ModelRow, keyboard = false) => {
    if (row.variants.length > 1) {
      if (isMobilePicker) {
        const match = row.variants.find((v) => (row.isEffortSubmenu ? v.effort === (stagedEffort || 'default') : v.value === stagedModel)) ?? row.variants[0];
        if (match) {
          setStagedModel(match.value);
          setStagedEffort(match.effort);
        }
        setDraftId(row.id);
        return;
      }
      if (keyboard && draftId === row.id) {
        effortChoicesRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
        return;
      }
      focusEffortOnRender.current = keyboard;
      setDraftId(row.id);
      if (!keyboard && focusSearchOnOpen) searchRef.current?.focus({ preventScroll: true });
    } else if (row.variants[0]) {
      apply(row, row.variants[0]);
    }
  };

  const onSearchKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || !visibleRows.length) return;
    if (event.key === 'Enter' && (cursor || terms.length)) {
      event.preventDefault();
      choose(cursor ?? visibleRows[0], true);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const index = cursor ? visibleRows.indexOf(cursor) : -1;
    const next = event.key === 'ArrowDown'
      ? Math.min(index + 1, visibleRows.length - 1)
      : index < 0 ? visibleRows.length - 1 : Math.max(0, index - 1);
    const row = visibleRows[next];
    setCursorId(row.id);
    document.getElementById(`${listId}-${row.id}`)?.scrollIntoView({ block: 'nearest' });
  };

  if (!position) return null;

  return createPortal(
    <section
      ref={menuRef}
      role="dialog"
      aria-label="모델과 추론 수준 선택"
      tabIndex={-1}
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && !event.currentTarget.contains(next) && !anchorRef.current?.contains(next)) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
        anchorRef.current?.focus({ preventScroll: true });
      }}
      className="fixed z-[120] flex flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg)] shadow-[var(--shadow-popover)]"
      style={position}
    >
      <div className="flex min-h-11 shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[var(--card)] px-3">
        {isMobilePicker ? (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="text-[13px] font-semibold text-[var(--fg)] truncate">모델 · 추론 · 권한</span>
          </div>
        ) : (
          <>
            <Search size={16} aria-hidden="true" className="shrink-0 text-[var(--fg-soft)]" />
            <input
              ref={searchRef}
              role="combobox"
              aria-label="모델 검색"
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={cursor ? `${listId}-${cursor.id}` : undefined}
              aria-describedby={`${id}-catalog`}
              placeholder="모델 검색..."
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setCursorId(null);
                setDraftId(null);
              }}
              onKeyDown={onSearchKey}
              className="min-w-0 flex-1 bg-transparent text-sm placeholder:text-[var(--fg-soft)] outline-none"
            />
          </>
        )}
        <span id={`${id}-catalog`} className="sr-only" role="status">{catalogStatus}</span>
        <button type="button" aria-label="모델 목록 새로고침" title={`모델 목록 새로고침 · ${catalogStatus}`}
          disabled={refreshingModels} className={actionClass} onClick={onRefreshModels}>
          <RefreshCw size={14} className={refreshingModels ? 'animate-spin' : undefined} aria-hidden="true" />
        </button>
        {onOpenUsage && <button type="button" aria-label="사용량 보기" title="사용량 보기" className={actionClass} onClick={onOpenUsage}>
          <BarChart3 size={14} aria-hidden="true" />
        </button>}
      </div>

      <div id={listId} role="listbox" aria-label="모델 목록"
        className="scroll-thin min-h-0 flex-auto overflow-y-auto overscroll-contain p-1">
        {visibleRows.map((row) => (
          <div
            key={row.id}
            id={`${listId}-${row.id}`}
            role="option"
            aria-selected={selectedRow?.id === row.id}
            title={[row.description, row.effortHint].filter(Boolean).join(' · ') || undefined}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose(row)}
            className={`flex min-h-8 cursor-pointer select-none items-center justify-between gap-2 rounded-lg border border-transparent px-2 py-1 text-sm font-medium hover:border-[var(--border-strong)] hover:bg-[color-mix(in_srgb,var(--fg)_19%,var(--bg))] ${cursor?.id === row.id || draftId === row.id ? rowHighlight : ''}`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{row.name}</span>
              {row.badge && <span className={`shrink-0 text-[11px] ${row.badge.tone === 'warn' ? 'text-[var(--warn)]' : 'text-[var(--muted)]'}`}>{row.badge.label}</span>}
            </span>
            {selectedRow?.id === row.id && <Check size={15} className="shrink-0 text-[var(--fg-soft)]" aria-hidden="true" />}
          </div>
        ))}
        {!visibleRows.length && <p className="px-2 py-3 text-sm text-[var(--muted)]">{query.trim() ? '검색 결과 없음' : '표시할 모델 없음'}</p>}
      </div>

      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-[var(--border)] px-3 py-1.5">
        <span id={`${id}-effort`} className="shrink-0 text-xs font-medium text-[var(--fg-soft)]">추론 수준</span>
        {effortRow && effortRow.variants.length > 1 ? (
          <div ref={effortChoicesRef} role="group" aria-labelledby={`${id}-effort`} className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
            {effortRow.variants.map((variant) => {
              const selected = activeEffort?.key === variant.key;
              return (
                <button key={variant.key} type="button" aria-pressed={selected} title={variant.tierLabel}
                  onClick={() => apply(effortRow, variant)}
                  className={`cursor-pointer rounded-lg px-2 py-1 text-xs font-medium whitespace-nowrap hover:bg-[var(--surface-active)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${selected ? `${rowHighlight} text-[var(--fg)]` : 'text-[var(--fg-soft)]'}`}>
                  {variant.tierKey === 'medium' ? '중간' : TIER_KO[variant.tierKey] || variant.tierLabel || variant.rawLabel}
                </button>
              );
            })}
          </div>
        ) : (
          <span className="ml-auto text-right text-xs text-[var(--muted)]">{effortRow?.effortHint || (effortRow ? '선택 가능한 수준 없음' : '모델을 선택해 주세요')}</span>
        )}
      </div>

      {modeOptions && modeOptions.length > 0 && onSelectMode && (
        <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-[var(--border)] px-3 py-1.5">
          <span id={`${id}-mode`} className="shrink-0 text-xs font-medium text-[var(--fg-soft)]">실행 권한</span>
          <div role="group" aria-labelledby={`${id}-mode`} className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
            {modeOptions.map((m) => {
              const selected = effectiveMode === m.value;
              return (
                <button
                  key={m.value}
                  type="button"
                  aria-pressed={selected}
                  title={m.desc}
                  onClick={() => (isMobilePicker ? setStagedMode(m.value) : onSelectMode(m.value))}
                  className={`cursor-pointer rounded-lg px-2 py-1 text-xs font-medium whitespace-nowrap hover:bg-[var(--surface-active)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${selected ? `${rowHighlight} text-[var(--fg)]` : 'text-[var(--fg-soft)]'}`}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {isMobilePicker && (
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border)] bg-[var(--card)] px-3 py-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--fg-soft)] cursor-pointer"
          >
            닫기
          </button>
          <button
            type="button"
            onClick={commitMobileSelection}
            className="rounded-lg px-3.5 py-1.5 text-xs font-semibold text-white cursor-pointer"
            style={{ background: 'var(--accent)' }}
          >
            적용
          </button>
        </div>
      )}
    </section>,
    document.body,
  );
}
