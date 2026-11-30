import type { PluginManifest } from '../../kernel/shared/types';

export const projectFilesManifest: PluginManifest = {
  id: 'pane-project-files',
  name: '프로젝트 파일',
  version: '1.0.0',
  apiVersion: '^1.0.0',
  description: '선택한 작업 호스트의 프로젝트 안에서 파일을 열고 편집하는 패널',
  layer: 'app',
  category: 'pane',
  icon: 'Files',
  impactClass: 'instant',
  defaultEnabled: true,
  entry: { client: './src/plugins/pane-project-files/index.tsx' },
  capabilities: ['fs:read', 'fs:write'],
  contributes: { slots: ['pane.type'], paneTypes: [{ type: 'project-files', label: '프로젝트 파일', icon: 'Files' }] },
};
