export type CrewPluginKind = 'mcp' | 'skill' | 'connector';

export type CrewMcpTransport = 'stdio' | 'http' | 'sse';

export interface CrewOAuthStartRequest {
  url: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  connectorId?: string;
}
export interface CrewOAuthStartResult {
  flowId: string;
  authUrl: string;
  redirectUri: string;
  expiresAt: number;
}
export interface CrewMcpOAuth {
  clientId?: string;
  clientSecret?: string;
  tokenEndpoint?: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  connectorId?: string;
}
export interface CrewOAuthPollResult extends Omit<CrewMcpOAuth, 'connectorId'> {
  status: 'pending' | 'completed' | 'error' | 'cancelled';
  message?: string;
  accessToken?: string;
  tokenType?: string;
}

export interface CrewMcpConfig {
  oauth?: CrewMcpOAuth;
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
  OAUTH_START: 'crew-plugins:oauth.start',
  OAUTH_POLL: 'crew-plugins:oauth.poll',
  OAUTH_CANCEL: 'crew-plugins:oauth.cancel',
  MCP_TEST: 'crew-plugins:mcp.test',
  MCP_SAVE: 'crew-plugins:mcp.save',
  MCP_DELETE: 'crew-plugins:mcp.delete',
  MCP_TOGGLE: 'crew-plugins:mcp.toggle',
  SKILL_SAVE: 'crew-plugins:skill.save',
  SKILL_DELETE: 'crew-plugins:skill.delete',
  SKILL_TOGGLE: 'crew-plugins:skill.toggle',
  CONNECTOR_TOGGLE: 'crew-plugins:connector.toggle',
} as const;
