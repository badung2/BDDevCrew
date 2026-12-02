import { projectFilesManifest } from '../../src/plugins/pane-project-files/manifest';
import { subagentActivityManifest } from '../../src/plugins/pane-subagent-activity/manifest';
import type { BuiltinPluginPackage } from '../../src/kernel/shared/types';
import { pluginStudioHostPackage } from './plugin-studio';

export const VISUAL_HOST_PLUGINS: readonly BuiltinPluginPackage[] = [pluginStudioHostPackage, { manifest: projectFilesManifest }, { manifest: subagentActivityManifest }];

export { pluginStudioHostPackage };
