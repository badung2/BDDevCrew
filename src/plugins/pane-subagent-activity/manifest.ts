import type { PluginManifest } from '../../kernel/shared/types';

export const subagentActivityManifest: PluginManifest = {
  id: 'pane-subagent-activity',
  name: '서브에이전트 활동내역',
  version: '1.0.0',
  apiVersion: '^1.0.0',
  description: '가동 중 및 완료된 워크플로우 서브에이전트 실시간 현황·대화 열람·추가 지시 패널',
  layer: 'app',
  category: 'pane',
  icon: 'Bot',
  impactClass: 'instant',
  defaultEnabled: true,
  entry: { client: './src/plugins/pane-subagent-activity/index.tsx' },
  capabilities: [],
  contributes: {
    slots: ['pane.type'],
    paneTypes: [{ type: 'subagent-activity', label: '서브에이전트 활동내역', icon: 'Bot' }],
  },
};
