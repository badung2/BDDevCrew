import type { PluginManifest } from '../../kernel/shared/types';
export const daemonConnectionManifest: PluginManifest = {
  id: 'daemon-connection',
  name: '로컬 · 원격 연결',
  version: '0.1.0',
  apiVersion: '1.0.0',
  description: '로컬 또는 원격 BDDevCrew 서버 선택',
  layer: 'app',
  category: 'system-ux',
  defaultEnabled: true,
  locked: true,
  entry: { client: 'src/plugins/daemon-connection/index.tsx' },
  contributes: { slots: ['settings.section'] },
};
