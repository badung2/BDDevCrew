import type { RuntimeAssetKind, RuntimeAssetScope } from '../../kernel/shared/types';

export interface DaemonManagementStatus {
  version: string;
  platform: string;
  arch: string;
  mode: 'local' | 'serv';
  uptimeSeconds: number;
  update: 'current' | 'updated' | 'unavailable' | 'not-checked';
  capabilities: { runtimeInventory: boolean; installedAgyPluginControl: boolean };
  inventory: ({
    id: string;
    name: string;
    scannedAt: number;
    total: number;
    assets: { kind: RuntimeAssetKind; scope: RuntimeAssetScope; name: string; enabled: boolean; controlId?: string }[];
  } | { id: string; name: string; error: true })[];
}
