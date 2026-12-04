import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Palette, Search, Settings, X } from 'lucide-react';
import { create } from 'zustand';
import {
  BUILTIN_PLUGIN_IDS,
  SchemaSettingsForm,
  extractSchemaSearchEntries,
  usePluginConfigStore,
  useSlotRegistry,
  type BuiltinPluginPackage,
  type ClientPluginModule,
  type DeskClientContext,
  type Disposer,
  type SettingsSearchEntry,
  type SlotContributionMap,
} from '../../kernel/client';
import { registerOrchestrationSettings } from '../workflow/OrchestrationSettingsPanel';
import { DaemonHostPicker } from '../daemon-connection';
import { getDeskKernelBridge } from '../../kernel/client/sharedRuntime';
import { themeAppearanceConfigSchema, themeAppearanceManifest } from './manifest';

const FONT_STACKS: Record<string, string> = {
  'System UI': '-apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Pretendard", sans-serif',
  Pretendard: '"Pretendard", -apple-system, BlinkMacSystemFont, sans-serif',
  'SF Pro': '"SF Pro Display", "SF Pro Text", -apple-system, sans-serif',
  'JetBrains Mono': '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
};

const LIGHT_PRESETS = [
  { label: '기본 밝은 테마', lightBg: '#FFFFFF', lightFg: '#0A0A0C', lightAccent: '#2F75C3' },
  { label: '아이보리 페이퍼', lightBg: '#FAF8F5', lightFg: '#1F1D1A', lightAccent: '#B45309' },
  { label: '쿨 슬레이트', lightBg: '#F8FAFC', lightFg: '#0F172A', lightAccent: '#2563EB' },
];

interface SettingsModalState {
  open: boolean;
  activeSectionKey: string | null;
  openModal: (sectionKey?: string) => void;
  closeModal: () => void;
  setActiveSectionKey: (key: string | null) => void;
}

export const useDynamicSettingsModalStore = create<SettingsModalState>((set) => ({
  open: getDeskKernelBridge()?.env.showHostSettings === true,
  activeSectionKey: null,
  openModal: (sectionKey) => set((s) => ({ open: true, activeSectionKey: sectionKey ?? (getDeskKernelBridge()?.env.workspaceHostId === 'mobile-remote' ? null : s.activeSectionKey) })),
  closeModal: () => set({ open: false }),
  setActiveSectionKey: (activeSectionKey) => set({ activeSectionKey }),
}));

const AA_CONTRAST = 4.5;

// The color picker stores opaque hex; normalize legacy shorthand as well.
function normalizeHex(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const hex = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  if (/^#[0-9a-f]{3}$/i.test(hex)) return '#' + [...hex.slice(1)].map((digit) => digit.repeat(2)).join('');
  return fallback;
}

function hexChannels(hex: string): number[] {
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
}

function relativeLuminance(channels: readonly number[]): number {
  const weights = [0.2126, 0.7152, 0.0722];
  return channels.reduce((sum, channel, index) => {
    const s = channel / 255;
    return sum + weights[index] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
  }, 0);
}

function contrastRatio(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function toHex(channels: readonly number[]): string {
  return '#' + channels.map((channel) => channel.toString(16).padStart(2, '0')).join('').toUpperCase();
}

// Keep saved accent hues, darkening fills only when white labels fail AA.
function whiteLabelFill(preferred: string): string {
  const channels = hexChannels(normalizeHex(preferred, '#2563EB'));
  while (contrastRatio(1, relativeLuminance(channels)) < AA_CONTRAST) {
    channels.forEach((channel, index) => { channels[index] = Math.max(0, channel - 1); });
  }
  return toHex(channels);
}

function readableAccent(preferred: string, background: string, alternate: string): string {
  const bgLuminance = relativeLuminance(hexChannels(background));
  const passes = (hex: string) => contrastRatio(relativeLuminance(hexChannels(hex)), bgLuminance) >= AA_CONTRAST;
  if (passes(preferred)) return preferred;
  if (passes(alternate)) return alternate;

  // At least one of black and white always passes 4.5:1 against opaque sRGB.
  // Blend toward the stronger endpoint, keeping the first 8-bit blue that passes.
  const target = contrastRatio(1, bgLuminance) >= contrastRatio(0, bgLuminance) ? 255 : 0;
  const channels = hexChannels(target === 255 ? '#7CC0FF' : '#123A86');
  for (let step = 1; step <= 255; step++) {
    const candidate = toHex(channels.map((channel) => Math.round(channel + (target - channel) * step / 255)));
    if (passes(candidate)) return candidate;
  }
  return target === 255 ? '#FFFFFF' : '#000000';
}

function buildThemeTokens(cfg: Record<string, unknown>): {
  cssVars: Record<string, string>;
  datasets: Record<string, string>;
  fontStack: string;
} {
  const theme = typeof cfg.theme === 'string' ? cfg.theme : 'light';
  const contrast = cfg.contrast === 'high' ? 'high' : 'default';
  const prefersDark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const isGray = theme === 'gray';
  const isLightGray = theme === 'light-gray';
  const isMediumGray = theme === 'medium-gray';
  const isDark = isMediumGray || isGray || theme === 'dark' || (theme === 'system' && prefersDark);
  const high = contrast === 'high';
  const isGrayPalette = isLightGray || isMediumGray || isGray;

  const bg = isLightGray ? '#E4E7EC' : isMediumGray ? (high ? '#565D67' : '#606770') : isGray ? '#555B63' : normalizeHex(isDark ? cfg.darkBg : cfg.lightBg, isDark ? '#111317' : '#FFFFFF');
  const fg = isLightGray ? '#1B2028' : isMediumGray ? '#FFFFFF' : isGray ? '#F1F3F5' : String(isDark ? cfg.darkFg || '#EEF1F6' : cfg.lightFg || '#0A0A0C');
  // Filled controls use white text; keep the lighter foreground accents separate.
  const preferredAccent = isLightGray ? '#526783' : isMediumGray ? '#536782' : isGray ? '#50647E' : String(isDark ? cfg.darkAccent || '#2563EB' : cfg.lightAccent || '#2F75C3');
  const accent = whiteLabelFill(preferredAccent);
  const fontSizePx = typeof cfg.fontSizePx === 'number' ? cfg.fontSizePx : 14;
  const fontFamily = typeof cfg.fontFamily === 'string' ? cfg.fontFamily : 'System UI';
  const fontStack = FONT_STACKS[fontFamily] || FONT_STACKS['System UI'];

  const palette: Record<string, string> = isLightGray
    ? {
        '--sidebar': '#D8DDE5',
        '--surface': '#DCE1E8',
        '--surface-hover': '#D5DBE3',
        '--surface-active': '#CFD6DF',
        '--card': '#EDF0F4',
        '--border': high ? '#687587' : '#C4CCD6',
        '--border-strong': high ? '#495669' : '#707D8F',
        '--fg-soft': high ? '#27313F' : '#4B5563',
        '--muted': high ? '#374151' : '#4B5563',
        '--placeholder': high ? '#374151' : '#4B5563',
        '--accent-soft': '#CDD6E2',
        '--accent-fg': '#31517A',
        '--ok': '#334F3F',
        '--warn': '#60452E',
        '--danger': '#6E383E',
      }
    : isMediumGray
    ? {
        '--sidebar': contrast === 'high' ? '#474E57' : '#5B626B',
        '--surface': contrast === 'high' ? '#4E555F' : '#5A616B',
        '--surface-hover': high ? '#535B65' : '#5D646E',
        '--surface-active': high ? '#5D6570' : '#606770',
        '--accent-soft': '#424E5E',
        '--card': contrast === 'high' ? '#424952' : '#575E67',
        '--border': contrast === 'high' ? '#C2CDD9' : '#AAB3BD',
        '--border-strong': contrast === 'high' ? '#E1EBF5' : '#BBC5D0',
        '--fg-soft': '#F7FAFF',
        '--muted': '#FAFCFF',
        '--placeholder': '#FAFCFF',
        '--accent-fg': '#E2ECF7',
        '--ok': '#EFF8F1',
        '--warn': '#FAF3E7',
        '--danger': '#F9EEF0',
      }
    : isGray
    ? {
        '--sidebar': '#43484F',
        '--surface': '#484E56',
        '--surface-hover': '#515861',
        '--surface-active': '#59616A',
        '--accent-soft': '#3C4858',
        '--card': '#3E434A',
        '--border': contrast === 'high' ? '#8A96A1' : '#717981',
        '--border-strong': contrast === 'high' ? '#B0C1D1' : '#7B838B',
        '--fg-soft': '#DCE2E8',
        '--muted': contrast === 'high' ? '#F1F3F5' : '#E0E5EA',
        '--placeholder': '#E0E5EA',
        '--accent-fg': '#D6E6F7',
        '--ok': '#DAEDDF',
        '--warn': '#F0E1C9',
        '--danger': '#F0DBDF',
      }
    : isDark
    ? {
        '--sidebar': '#16181d',
        '--surface': '#1d2027',
        '--surface-active': '#252932',
        '--card': '#181b21',
        '--border': contrast === 'high' ? '#3b4252' : '#252932',
        '--border-strong': contrast === 'high' ? '#4c566a' : '#323846',
        '--fg-soft': '#cbd5e1',
        '--muted': contrast === 'high' ? '#a7b0c0' : '#848d9d',
        '--accent-fg': '#7CC0FF',
        '--ok': '#22C55E',
        '--warn': '#F59E0B',
        '--danger': '#F87171',
      }
    : {
        '--sidebar': '#f7f8fa',
        '--surface': '#f3f4f6',
        '--surface-active': '#eaedf2',
        '--card': bg,
        '--border': contrast === 'high' ? '#cbd2dc' : '#eceef2',
        '--border-strong': contrast === 'high' ? '#9aa5b4' : '#dde1e8',
        '--fg-soft': '#374151',
        '--muted': contrast === 'high' ? '#4b5563' : '#848c99',
        '--accent-fg': '#123A86',
        '--ok': '#16A34A',
        '--warn': '#B45309',
        '--danger': '#B91C1C',
      };

  return {
    cssVars: {
      '--bg': bg,
      '--fg': fg,
      '--accent': accent,
      '--accent-hover': isLightGray ? '#445873' : isMediumGray ? '#495B74' : isGray ? '#455770' : accent,
      ...(isGrayPalette ? { '--text': fg, '--text-secondary': 'var(--fg-soft)' } : {}),
      '--chat-font-size': `${fontSizePx}px`,
      ...palette,
      '--accent-fg': readableAccent(palette['--accent-fg'], bg, isDark ? '#123A86' : '#7CC0FF'),
      '--ok-fill': isMediumGray || isGray ? '#405C4D' : 'var(--ok)',
      '--warn-fill': isMediumGray || isGray ? '#65543E' : 'var(--warn)',
      '--link': 'var(--accent-fg)',
    },
    datasets: {
      theme: isGray ? 'gray' : isDark ? 'dark' : 'light',
      contrast,
    },
    fontStack,
  };
}

function createDynamicSettingsModal(ctx: DeskClientContext): React.FC {
  return function DynamicSettingsModal() {
    const mobile = getDeskKernelBridge()?.env.workspaceHostId === 'mobile-remote';
    const open = useDynamicSettingsModalStore((s) => s.open);
    const activeSectionKey = useDynamicSettingsModalStore((s) => s.activeSectionKey);
    const closeModal = useDynamicSettingsModalStore((s) => s.closeModal);
    const setActiveSectionKey = useDynamicSettingsModalStore((s) => s.setActiveSectionKey);

    const rawSlotEntries = useSlotRegistry((s) => s.bySlot['settings.section']);
    const getEntries = useSlotRegistry((s) => s.getEntries);
    const configsByPlugin = usePluginConfigStore((s) => s.configsByPlugin);
    const setPluginConfig = usePluginConfigStore((s) => s.setPluginConfig);

    const [query, setQuery] = useState('');
    const [saveError, setSaveError] = useState('');
    const searchRef = useRef<HTMLInputElement | null>(null);

    const sections = useMemo(() => {
      void rawSlotEntries;
      return getEntries('settings.section').map((entry) => ({
        key: entry.key,
        pluginId: entry.pluginId,
        contrib: entry.contribution as SlotContributionMap['settings.section'],
      }));
    }, [getEntries, rawSlotEntries]);

    const selected = useMemo(() => {
      if (sections.length === 0) return null;
      return sections.find((s) => s.key === activeSectionKey || s.contrib.id === activeSectionKey) || sections[0];
    }, [activeSectionKey, sections]);

    // Dynamic global search index across ALL active plugins (critic #12-3)
    const searchIndex = useMemo<Array<SettingsSearchEntry & { sectionKey: string; sectionTitle: string }>>(() => {
      const list: Array<SettingsSearchEntry & { sectionKey: string; sectionTitle: string }> = [];
      for (const sec of sections) {
        if (sec.contrib.schema && sec.contrib.schema.length > 0) {
          for (const item of extractSchemaSearchEntries(sec.pluginId, sec.contrib.id, sec.contrib.schema)) {
            list.push({ ...item, sectionKey: sec.key, sectionTitle: sec.contrib.title });
          }
        }
        if (sec.contrib.searchEntries) {
          for (const item of sec.contrib.searchEntries) {
            list.push({
              ...item,
              pluginId: sec.pluginId,
              sectionId: sec.contrib.id,
              keywords: item.keywords.toLowerCase(),
              sectionKey: sec.key,
              sectionTitle: sec.contrib.title,
            });
          }
        }
      }
      return list;
    }, [sections]);

    const qLower = query.trim().toLowerCase();
    const searchResults = useMemo(() => {
      if (!qLower) return [];
      return searchIndex
        .filter(
          (item) =>
            item.keywords.includes(qLower) ||
            item.title.toLowerCase().includes(qLower) ||
            (item.description || '').toLowerCase().includes(qLower) ||
            item.sectionTitle.toLowerCase().includes(qLower)
        )
        .slice(0, 24);
    }, [qLower, searchIndex]);

    useEffect(() => {
      if (!open) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeModal();
        } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          searchRef.current?.focus();
          searchRef.current?.select();
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [closeModal, open]);

    useEffect(() => { if (!open) setQuery(''); }, [open]);

    if (!open) return null;

    const updatePluginCfg = async (pluginId: string, patch: Record<string, unknown>) => {
      const prev = configsByPlugin[pluginId] || {};
      setSaveError('');
      setPluginConfig(pluginId, { ...prev, ...patch });
      try {
        const saved = await ctx.rpc.invoke<Record<string, unknown>>('kernel:config:update', { pluginId, patch });
        setPluginConfig(pluginId, saved);
      } catch {
        setPluginConfig(pluginId, prev);
        setSaveError('설정을 저장하지 못했습니다. 데몬 연결을 확인해 주세요.');
      }
    };

    const mobileDetail = mobile && activeSectionKey !== null;
    const groupedNav = new Map<string, typeof sections>();
    for (const sec of sections) {
      const g = sec.contrib.group || '기타';
      const arr = groupedNav.get(g) || [];
      arr.push(sec);
      groupedNav.set(g, arr);
    }

    const SelectedCustomComp = selected?.contrib.Component;

    return (
      <div
        className={`fixed inset-0 z-50 flex items-center justify-center ${mobile ? '' : 'p-2 sm:p-6'}`}
        style={{ background: 'rgba(10, 12, 16, 0.42)', backdropFilter: 'blur(4px)' }}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) closeModal();
        }}
      >
        <div
          role="dialog" aria-modal="true" aria-label="설정"
          className={mobile ? 'w-full h-full flex flex-col overflow-hidden pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]' : 'w-full max-w-[920px] h-[min(720px,92dvh)] sm:h-[min(720px,88vh)] rounded-2xl border flex flex-col md:flex-row overflow-hidden'}
          style={{
            background: 'var(--bg)',
            borderColor: 'var(--border-strong)',
            boxShadow: 'var(--shadow-popover)',
            color: 'var(--fg)',
          }}
        >
          {/* 좌측: 통합 검색 + 동적 플러그인 설정 네비게이션 */}
          <aside
            className={mobile ? (mobileDetail ? 'hidden' : `flex flex-col gap-3 px-4 py-3 min-h-0 ${qLower ? 'shrink-0' : 'flex-1'}`) : 'w-full max-h-[34%] shrink-0 border-b flex flex-col p-2.5 sm:p-3 gap-2 md:w-[236px] md:max-h-none md:border-r md:border-b-0'}
            style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
          >
            {mobile && <div className="flex items-center justify-between"><h2 className="text-xl font-semibold">설정</h2><button type="button" aria-label="설정 닫기" onClick={closeModal} className="grid size-11 place-items-center"><X size={20} /></button></div>}
            <div
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-[12px]"
              style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
            >
              <Search size={13} style={{ color: 'var(--muted)' }} className="shrink-0" />
              <input
                ref={searchRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="설정 검색" placeholder={mobile ? '설정 검색' : '설정 검색 (⌘F)...'}
                className="flex-1 min-w-0 bg-transparent outline-none text-[12px]"
                style={{ color: 'var(--fg)' }}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="cursor-pointer opacity-60 hover:opacity-100"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <div className={mobile && qLower ? 'hidden' : 'flex-1 min-h-0 overflow-y-auto scroll-thin space-y-3'}>
              {Array.from(groupedNav.entries()).map(([groupLabel, items]) => (
                <div key={groupLabel} className="space-y-0.5">
                  <div className="px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                    {groupLabel}
                  </div>
                  {items.map((item) => {
                    const isActive = !qLower && selected?.key === item.key;
                    const Icon = item.contrib.icon || Settings;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => {
                          setQuery('');
                          setActiveSectionKey(item.key);
                        }}
                        className={`w-full flex items-center gap-2 px-2.5 rounded-lg text-left cursor-pointer hover:bg-[var(--surface-active)] ${mobile ? 'min-h-12 text-sm bg-[var(--card)]' : 'py-1.5 text-[12.5px]'}`}
                        style={{
                          background: isActive ? 'var(--surface-active)' : undefined,
                          color: isActive ? 'var(--fg)' : 'var(--fg-soft)',
                          fontWeight: isActive ? 600 : 400,
                        }}
                      >
                        <Icon size={14} />
                        <span className="min-w-0 flex-1 truncate">{item.contrib.title}</span>
                        {mobile && <ChevronRight size={16} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>

          </aside>

          {/* 우측: 검색 결과 또는 선택된 플러그인 설정 본문 */}
          <div className={mobile && !mobileDetail && !qLower ? 'hidden' : 'flex-1 min-h-0 min-w-0 flex flex-col'}>
            <div
              className="min-h-12 py-2 shrink-0 px-4 sm:px-5 border-b flex items-center justify-between gap-2"
              style={{ borderColor: 'var(--border)' }}
            >
              {mobileDetail && <button type="button" aria-label="설정 목록으로" onClick={() => setActiveSectionKey(null)} className="grid size-11 shrink-0 place-items-center"><ArrowLeft size={20} /></button>}
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold">
                  {qLower ? `검색 결과 (${searchResults.length})` : selected?.contrib.title || '설정'}
                </div>
                {!qLower && selected?.contrib.description && (
                  <div className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
                    {selected.contrib.description}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {!mobile && <DaemonHostPicker invoke={ctx.rpc.invoke} />}
              <button
                type="button"
                onClick={closeModal}
                className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer"
                style={{ color: 'var(--muted)' }}
                title="닫기 (Esc)"
              >
                <X size={16} />
              </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto scroll-thin p-5">
              {saveError && <p role="status" className="mb-2 text-xs text-[var(--muted)]">{saveError}</p>}
              {qLower ? (
                searchResults.length === 0 ? (
                  <div className="py-12 text-center text-[13px]" style={{ color: 'var(--muted)' }}>
                    &ldquo;{query}&rdquo; 와 일치하는 활성 플러그인 설정이 없습니다.
                  </div>
                ) : (
                  <div
                    className="rounded-xl border divide-y overflow-hidden"
                    style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
                  >
                    {searchResults.map((hit) => (
                      <button
                        key={hit.id}
                        type="button"
                        onClick={() => {
                          setQuery('');
                          setActiveSectionKey(hit.sectionKey);
                        }}
                        className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left cursor-pointer hover:bg-[var(--surface)]"
                        style={{ borderColor: 'var(--border)' }}
                      >
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium" style={{ color: 'var(--fg)' }}>
                            {hit.title}
                          </div>
                          {hit.description && (
                            <div className="text-[11.5px] truncate mt-0.5" style={{ color: 'var(--muted)' }}>
                              {hit.description}
                            </div>
                          )}
                        </div>
                        <span
                          className="shrink-0 px-2 py-0.5 rounded-md text-[11px] font-medium"
                          style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                        >
                          {hit.sectionTitle}
                        </span>
                      </button>
                    ))}
                  </div>
                )
              ) : selected ? (
                SelectedCustomComp ? (
                  <SelectedCustomComp />
                ) : selected.contrib.schema ? (
                  <SchemaSettingsForm
                    schema={selected.contrib.schema}
                    values={configsByPlugin[selected.pluginId] || {}}
                    onChange={(patch) => void updatePluginCfg(selected.pluginId, patch)}
                    onPickDirectory={() => ctx.rpc.invoke<string | null>('kernel:dialog:pick-dir').catch(() => null)}
                  />
                ) : (
                  <div className="text-[12.5px]" style={{ color: 'var(--muted)' }}>
                    이 섹션에는 표시할 설정 항목이 없습니다.
                  </div>
                )
              ) : (
                <div className="text-[12.5px]" style={{ color: 'var(--muted)' }}>
                  등록된 설정 섹션이 없습니다.
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };
}

export const themeAppearanceClient: ClientPluginModule = {
  activate(ctx) {
    registerOrchestrationSettings(ctx);
    let activeThemeDisposers: Disposer[] = [];

    const applyScopedTheme = (cfg: Record<string, unknown>) => {
      // Unwind previous scoped CSS vars cleanly before applying new ones
      for (const d of activeThemeDisposers.splice(0).reverse()) {
        void d();
      }
      const { cssVars, datasets, fontStack } = buildThemeTokens(cfg);
      const dVars = ctx.ui.setCssVars(cssVars);
      const dData = ctx.ui.setRootDatasets(datasets);
      ctx.rpc.notify('kernel:window:caption-color', cssVars['--fg']);
      const prevBodyFont = typeof document !== 'undefined' ? document.body.style.fontFamily : '';
      if (typeof document !== 'undefined') {
        document.body.style.fontFamily = fontStack;
      }
      const dFont = ctx.scope.onDispose(() => {
        if (typeof document !== 'undefined') {
          document.body.style.fontFamily = prevBodyFont;
        }
      }, 'theme-body-font');
      activeThemeDisposers = [dVars, dData, dFont];
    };

    applyScopedTheme(ctx.config.get());
    ctx.config.onChange((next) => {
      applyScopedTheme(next);
    });

    // Follow OS theme changes when mode === 'system'
    if (typeof window !== 'undefined' && window.matchMedia) {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      const onMedia = () => {
        if (ctx.config.getKey('theme') === 'system') {
          applyScopedTheme(ctx.config.get());
        }
      };
      mql.addEventListener('change', onMedia);
      ctx.scope.onDispose(() => mql.removeEventListener('change', onMedia), 'theme-media-query');
    }

    // Settings command (`⌘,`)
    ctx.commands.register({
      id: 'settings:open',
      title: '설정 열기',
      shortcut: 'Mod+,',
      run: (args) => {
        const tab = typeof args === 'string' ? args : undefined;
        useDynamicSettingsModalStore.getState().openModal(tab);
      },
    });

    // Dynamic SettingsModal overlay
    ctx.slots.register('overlay.layer', {
      id: 'settings-modal',
      zLayer: 'modal',
      order: 20,
      Component: createDynamicSettingsModal(ctx),
    });

    // Own theme settings section (presets + full schema form)
    const ThemeSectionView: React.FC = () => {
      const values = usePluginConfigStore((s) => s.configsByPlugin[BUILTIN_PLUGIN_IDS.THEME_APPEARANCE] || {});
      return (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <div className="text-[11.5px] font-semibold px-0.5" style={{ color: 'var(--muted)' }}>
              빠른 라이트 프리셋
            </div>
            <div className="flex flex-wrap gap-2">
              {LIGHT_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() =>
                    void ctx.config.set({
                      theme: 'light',
                      lightBg: p.lightBg,
                      lightFg: p.lightFg,
                      lightAccent: p.lightAccent,
                    })
                  }
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-[12px] cursor-pointer hover:bg-[var(--surface)]"
                  style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
                >
                  <span
                    className="w-3.5 h-3.5 rounded-full border"
                    style={{ background: p.lightBg, borderColor: p.lightAccent }}
                  />
                  <span>{p.label}</span>
                </button>
              ))}
            </div>
          </div>

          <SchemaSettingsForm
            schema={themeAppearanceConfigSchema}
            values={values}
            onChange={(patch) => void ctx.config.set(patch)}
          />
        </div>
      );
    };

    ctx.slots.register('settings.section', {
      id: 'appearance',
      group: '화면 · 테마',
      title: '테마 · 화면',
      description: '라이트/다크 테마, 대비, 글꼴, 색상 팔레트 설정',
      icon: Palette,
      order: 10,
      schema: themeAppearanceConfigSchema,
      Component: ThemeSectionView,
    });
  },
};

export const themeAppearanceClientPackage: BuiltinPluginPackage = {
  manifest: themeAppearanceManifest,
  client: themeAppearanceClient,
};
