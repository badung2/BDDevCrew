import { daemonConnectionClient } from './daemon-connection';
import type { BuiltinPluginPackage } from '../kernel/client';
import { appUpdaterClientPackage } from './app-updater';
import { macosSystemShellClientPackage } from './macos-system-shell';
import { notifyFeedbackClientPackage } from './notify-feedback';
import { paneArtifactClientPackage } from './pane-artifact';
import { paneGitDiffClientPackage } from './pane-git-diff';
import { paneLauncherClientPackage } from './pane-launcher';
import { paneTerminalClientPackage } from './pane-terminal';
import { paneWebviewClientPackage } from './pane-webview';
import { shortcutsPaletteClientPackage } from './shortcuts-palette';
import { themeAppearanceClientPackage } from './theme-appearance';

/**
 * Wave 2 Shell & Workspace Utility Plugins (Client registration bundle — all 8 plugins).
 */
export const SHELL_CLIENT_PLUGINS: readonly BuiltinPluginPackage[] = [
  paneWebviewClientPackage,
  paneTerminalClientPackage,
  paneGitDiffClientPackage,
  paneArtifactClientPackage,
  paneLauncherClientPackage,
  themeAppearanceClientPackage,
  notifyFeedbackClientPackage,
  macosSystemShellClientPackage,
  appUpdaterClientPackage,
  shortcutsPaletteClientPackage,
  daemonConnectionClient,
];
