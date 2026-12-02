import manifest from '../package.json';
import {
  BUILTIN_PLUGIN_IDS,
  type RuntimeAssetProvider,
  type RuntimeContextAsset,
} from '../src/kernel/shared/types';
import type { DaemonManagementStatus } from '../src/plugins/daemon-connection/managementTypes';

export const runningVersion = process.env.BDDEVCREW_PORTABLE_VERSION || manifest.version;
const AGY_PLUGIN_ID = /^plugin:[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/;
const MAX_ASSETS_PER_PROVIDER = 500;

export function createManagement() {
  const providers = new Map<string, RuntimeAssetProvider>();
  let changing = false;
  const canChange = (provider: RuntimeAssetProvider, asset: RuntimeContextAsset) =>
    provider.adapterPluginId === BUILTIN_PLUGIN_IDS.AGENT_AGY && Boolean(provider.toggleAsset) &&
    asset.kind === 'plugin-bundle' && asset.scope === 'global' && asset.controlMode === 'global-only' &&
    !asset.isSymlink && AGY_PLUGIN_ID.test(asset.id);
  const isPortable = process.env.BDDEVCREW_PORTABLE_MODE === 'serv' || process.env.BDDEVCREW_PORTABLE_MODE === 'ui';

  return {
    isChanging: () => changing,
    register(provider: RuntimeAssetProvider) {
      providers.set(provider.adapterPluginId, provider);
      return () => { if (providers.get(provider.adapterPluginId) === provider) providers.delete(provider.adapterPluginId); };
    },
    async get(): Promise<DaemonManagementStatus> {
      const observed = isPortable ? process.env.BDDEVCREW_UPDATE_RESULT : '';
      const update = observed === 'current' || observed === 'updated' || observed === 'unavailable'
        ? observed : 'not-checked';
      return {
        version: runningVersion,
        platform: process.platform,
        arch: process.arch,
        mode: process.argv.includes('--local') ? 'local' : 'serv',
        uptimeSeconds: Math.floor(process.uptime()),
        update,
        capabilities: {
          runtimeInventory: providers.size > 0,
          installedAgyPluginControl: Boolean(providers.get(BUILTIN_PLUGIN_IDS.AGENT_AGY)?.toggleAsset),
        },
        inventory: await Promise.all(Array.from(providers.values(), async (provider) => {
          try {
            const { assets, scannedAt } = await provider.scanAssets();
            const list = assets.slice(0, MAX_ASSETS_PER_PROVIDER).map((asset) => ({
              // Only expose display metadata; don't serialize providers' paths, config data, or bodies.
              kind: asset.kind,
              name: asset.name.slice(0, 180),
              scope: asset.scope,
              enabled: asset.enabled,
              controlId: canChange(provider, asset) ? asset.id : undefined,
            }));
            return { id: provider.adapterPluginId, name: provider.adapterLabel, scannedAt, total: assets.length, assets: list };
          } catch {
            return { id: provider.adapterPluginId, name: provider.adapterLabel, error: true as const };
          }
        })),
      };
    },
    async setAgyPluginEnabled(input: unknown) {
      const { assetId, enabled } = (input ?? {}) as { assetId?: unknown; enabled?: unknown };
      if (typeof assetId !== 'string' || !AGY_PLUGIN_ID.test(assetId) || typeof enabled !== 'boolean') {
        throw new Error('올바른 서버 플러그인 상태를 지정해 주세요.');
      }
      const provider = providers.get(BUILTIN_PLUGIN_IDS.AGENT_AGY);
      if (!provider?.toggleAsset) throw new Error('서버에서 이 플러그인을 제어할 수 없습니다.');
      if (changing) throw new Error('서버에서 다른 플러그인 상태를 변경 중이야.');
      changing = true;
      try {
        // Only a registered, currently installed bundle may be passed to the existing native adapter.
        const inventory = await provider.scanAssets();
        const asset = inventory.assets.find((item) => item.id === assetId && canChange(provider, item));
        if (!asset) throw new Error('전환할 수 있는 서버 설치 플러그인이 아니야.');
        if (asset.enabled === enabled) return { enabled, changed: false };
        const result = await provider.toggleAsset({ assetId, enabled, scope: 'global' });
        if (!result.ok) throw new Error('서버 하네스가 플러그인 상태를 바꾸지 못했습니다.');
        const next = (await provider.scanAssets()).assets.find((item) => item.id === assetId && canChange(provider, item));
        if (next?.enabled !== enabled) throw new Error('서버 재조회에서 새 플러그인 상태가 확인되지 않았어.');
        return { enabled, changed: true };
      } finally {
        changing = false;
      }
    },
  };
}
