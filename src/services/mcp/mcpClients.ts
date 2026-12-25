/**
 * Typed Tauri calls for setting up the AI apps on this computer. The native side
 * runs each app's own command line tool; only the app's ID is passed to it.
 */
import { isTauriEnvironment } from '../../utils/tauriEnv';

export type McpClientId = 'devin' | 'claude' | 'codex';

export interface McpClientStatus {
  id: McpClientId;
  name: string;
  installed: boolean;
  /** `outdated`: the app has an `aniframe` entry that does not run this Aniframe. */
  state: 'connected' | 'outdated' | 'missing';
}

async function invokeDesktop<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriEnvironment()) {
    throw new Error('Agent access needs the Aniframe desktop app.');
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

export function mcpClientsStatus(): Promise<McpClientStatus[]> {
  return invokeDesktop<McpClientStatus[]>('mcp_clients_status');
}

export function mcpClientConnect(client: McpClientId): Promise<McpClientStatus> {
  return invokeDesktop<McpClientStatus>('mcp_client_connect', { client });
}
