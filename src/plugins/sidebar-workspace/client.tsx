import React from 'react';
import { FolderKanban } from 'lucide-react';
import type { ClientPluginModule, DeskClientContext } from '../../kernel/shared/types';
import { SIDEBAR_WORKSPACE_MANIFEST, type SidebarWorkspaceConfig } from './manifest';
import { SidebarWorkspaceView } from './SidebarWorkspaceView';

export const sidebarWorkspaceClientPlugin: ClientPluginModule<SidebarWorkspaceConfig> = {
  activate(ctx: DeskClientContext<SidebarWorkspaceConfig>) {
    const BoundSidebar: React.FC = () => <SidebarWorkspaceView ctx={ctx} />;

    ctx.slots.register('sidebar.section', {
      id: 'sidebar-workspace:body',
      zone: 'body',
      title: '워크스페이스 · 대화',
      order: 20,
      Component: BoundSidebar,
    });

    ctx.slots.register('settings.section', {
      id: 'sidebar-workspace-settings',
      group: '일반 · 입력',
      title: '사이드바 · 프로젝트 폴더',
      description: '프로젝트 목록은 선택된 호스트에 저장됩니다. 표시할 프로젝트별 최근 세션 수는 이 PC에 저장됩니다.',
      icon: FolderKanban,
      order: 15,
      schema: SIDEBAR_WORKSPACE_MANIFEST.configSchema?.filter((field) => field.key !== 'projectFolders'),
    });
  },
};
