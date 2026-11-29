import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { XeroClient, type XeroClientOptions } from './xero/client.js';
import { registerTools } from './tools/xero.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: XeroClient;
  clientOptions?: XeroClientOptions;
}

let defaultClient: XeroClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): XeroClient {
  defaultClient ??= new XeroClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'xero',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new XeroClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
