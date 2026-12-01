import React from 'react';
import { EyeOff, Gauge } from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  PANE_WIDGET_ANCHORS,
  useIntrospectionStore,
  useLayoutStore,
  type ClientPluginModule,
  type DeskClientContext,
  type PaneComponentProps,
} from '../../kernel/client';
import { HUD_TOKEN_BAR_MANIFEST, type HudTokenBarConfig } from './manifest';
import { openGlobalTokenBandPane } from './quotaModel';
import { TokenBandPane } from './TokenBandPane';
import { TokenBarWidget } from './TokenBarWidget';

export const hudTokenBarClientPlugin: ClientPluginModule<HudTokenBarConfig> = {
  activate(ctx: DeskClientContext<HudTokenBarConfig>) {
    const BoundTokenBar: React.FC<{ groupId: string; tab: import('../../kernel/client').PaneTabRecord }> = (props) => (
      <TokenBarWidget {...props} ctx={ctx} />
    );

    const BoundTokenBandPane: React.FC<PaneComponentProps> = (props) => (
      <TokenBandPane {...props} ctx={ctx} />
    );

    // 1. Local Chat HUD (1:1 matched to active chat tab's adapter & model)
    ctx.slots.register('pane.widget', {
      id: 'token-bar',
      targetPaneType: 'chat',
      anchor: PANE_WIDGET_ANCHORS.CHAT_ABOVE_COMPOSER,
      order: 10,
      Component: BoundTokenBar,
    });

    // 2. Global Token Band Dedicated Pane (all 3 providers + all open sessions + aggregated tools)
    ctx.panes.registerType({
      type: 'token-band',
      label: '토큰 밴드',
      description: '반중력 · Claude · Codex 구독 한도 통합 보드 및 전체 세션 컨텍스트',
      icon: Gauge,
      accentColor: '#3b82f6',
      shortcut: '⌘⇧U',
      keepAlive: 'never',
      showInLauncher: true,
      showInOmnibox: true,
      order: 45,
      createDefaultState: () => ({
        title: '토큰 밴드',
        state: {},
      }),
      matchOmnibox: (q: string) => {
        const lower = q.trim().toLowerCase();
        if (
          lower === 'token' ||
          lower === 'quota' ||
          lower === 'usage' ||
          lower === 'band' ||
          lower === '토큰' ||
          lower === '한도' ||
          lower === '사용량' ||
          lower === '토큰밴드'
        ) {
          return { score: 95, label: '토큰 밴드 통합 보드 열기', init: {} };
        }
        return null;
      },
      Component: BoundTokenBandPane,
    });

    // 5. Global Command & Shortcut (⌘⇧U)
    ctx.commands.register({
      id: 'hud-token-bar:open-global',
      title: '토큰 밴드 통합 보드 열기',
      shortcut: 'Mod+Shift+U',
      run: (payload?: unknown) => {
        const opts = (payload && typeof payload === 'object' ? payload : undefined) as
          | { splitIfMissing?: boolean }
          | undefined;
        openGlobalTokenBandPane({ splitIfMissing: opts?.splitIfMissing ?? false });
      },
    });

    // 6. Chat Context Menu Actions
    ctx.slots.register('context-menu.item', {
      id: 'hud-token-bar:toggle',
      target: 'pane-body',
      order: 60,
      resolve: ({ tab }) => {
        if (tab?.paneType !== 'chat') return [];
        return [
          {
            type: 'item',
            label: '전역 토큰 밴드 보드 열기',
            icon: <Gauge size={13} />,
            onSelect: () => {
              openGlobalTokenBandPane({ splitIfMissing: true });
            },
          },
          {
            type: 'item',
            label: '토큰 바 HUD 플러그인 끄기',
            icon: <EyeOff size={13} />,
            onSelect: () => {
              void useIntrospectionStore.getState().sendCommand({
                type: 'plugin:toggle',
                pluginId: BUILTIN_PLUGIN_IDS.HUD_TOKEN_BAR,
                enabled: false,
              });
            },
          },
        ];
      },
    });

    // 7. Settings Section
    ctx.slots.register('settings.section', {
      id: 'hud-token-bar-settings',
      group: '화면 · 채팅',
      title: '토큰 밴드 · HUD',
      description: '입력창 위 로컬 토큰 바와 전역 토큰 밴드 표시 기준을 설정합니다.',
      icon: Gauge,
      order: 35,
      schema: HUD_TOKEN_BAR_MANIFEST.configSchema,
    });
  },
};
