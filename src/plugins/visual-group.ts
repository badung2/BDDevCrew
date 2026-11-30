import type { BuiltinPluginPackage } from '../kernel/shared/types';
import { pluginStudioClientPackage } from './plugin-studio';
import { projectFilesClientPackage } from './pane-project-files';

export const VISUAL_CLIENT_PLUGINS: readonly BuiltinPluginPackage[] = [pluginStudioClientPackage, projectFilesClientPackage];

export { pluginStudioClientPackage };
export { usePluginStudioUiStore } from './plugin-studio/studioState';
