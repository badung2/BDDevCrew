export type CrewPluginKind = 'mcp' | 'skill' | 'connector';

export type CrewMcpTransport = 'stdio' | 'http' | 'sse';

export interface CrewMcpConfig {
  id: string;
  name: string;
  description?: string;
  transport: CrewMcpTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  enabled: boolean;
  updatedAt: number;
}

export interface CrewSkillConfig {
  id: string;
  name: string;
  description?: string;
  path: string;
  enabled: boolean;
  updatedAt: number;
}

export type CrewConnectorMode = 'remote' | 'local';
export type CrewConnectorAuthType = 'oauth' | 'token' | 'none';

export interface CrewConnectorConfig {
  id: string;
  name: string;
  description?: string;
  category?: string;
  mode?: CrewConnectorMode;
  authType?: CrewConnectorAuthType;
  endpointUrl?: string;
  icon?: string;
  status: 'not_installed' | 'connected' | 'unavailable';
  enabled: boolean;
}

export interface CrewPluginStateSnapshot {
  mcps: CrewMcpConfig[];
  skills: CrewSkillConfig[];
  connectors: CrewConnectorConfig[];
}

export interface CrewMcpTestResult {
  ok: boolean;
  toolCount?: number;
  serverName?: string;
  latencyMs: number;
  message: string;
}

export const CREW_PLUGIN_RPC = {
  STATE_GET: 'crew-plugins:state.get',
  MCP_TEST: 'crew-plugins:mcp.test',
  MCP_SAVE: 'crew-plugins:mcp.save',
  MCP_DELETE: 'crew-plugins:mcp.delete',
  MCP_TOGGLE: 'crew-plugins:mcp.toggle',
  SKILL_SAVE: 'crew-plugins:skill.save',
  SKILL_DELETE: 'crew-plugins:skill.delete',
  SKILL_TOGGLE: 'crew-plugins:skill.toggle',
  CONNECTOR_TOGGLE: 'crew-plugins:connector.toggle',
} as const;
